use crate::protocol::{
    is_allowed_helper_core, is_valid_session_id, HttpError, ALLOWED_HELPER_CORES,
};
use std::ffi::{CStr, CString};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

pub const BLESSED_STATE_DIR: &str = "/var/lib/clash-party";
pub const BLESSED_HELPER_NAME: &str = "clash-party-helper";
const MAX_BLESSED_BINARY_SIZE: u64 = 256 * 1024 * 1024;
const MAX_RECLAIM_DEPTH: usize = 16;
const SELINUX_ENFORCE_PATH: &str = "/sys/fs/selinux/enforce";
const SELINUX_XATTR: &CStr = c"security.selinux";
const SELINUX_BIN_TYPE: &str = "bin_t";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserAccount {
    pub uid: u32,
    pub gid: u32,
    pub username: String,
    pub home_dir: String,
}

pub fn clean_posix_path(raw: &str) -> String {
    if raw.is_empty() {
        return ".".into();
    }
    let rooted = raw.starts_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if let Some(last) = stack.last() {
                    if *last != ".." {
                        stack.pop();
                        continue;
                    }
                }
                if !rooted {
                    stack.push("..");
                }
            }
            part => stack.push(part),
        }
    }
    if rooted {
        if stack.is_empty() {
            "/".into()
        } else {
            format!("/{}", stack.join("/"))
        }
    } else if stack.is_empty() {
        ".".into()
    } else {
        stack.join("/")
    }
}

pub fn verify_trusted_dir(dir_path: &Path, expected_uid: u32) -> Result<(), String> {
    let meta = fs::symlink_metadata(dir_path)
        .map_err(|e| format!("lstat directory {:?}: {e}", dir_path))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(format!("ancestor {:?} must be a real directory", dir_path));
    }
    if meta.uid() != expected_uid {
        return Err(format!(
            "directory {:?} owned by uid {}, want {}",
            dir_path,
            meta.uid(),
            expected_uid
        ));
    }
    let perm = meta.mode() & 0o777;
    if perm & 0o022 != 0 {
        return Err(format!(
            "directory {:?} is group/other writable ({:04o})",
            dir_path, perm
        ));
    }
    Ok(())
}

pub fn verify_trusted_binary(
    target_path: &str,
    trusted_root: &str,
    expected_uid: u32,
) -> Result<PathBuf, String> {
    if !target_path.starts_with('/') {
        return Err(format!("binary path {target_path:?} must be absolute"));
    }
    let clean_target = clean_posix_path(target_path);
    if clean_target != target_path {
        return Err(format!("binary path {target_path:?} must be canonical"));
    }
    if !trusted_root.starts_with('/') {
        return Err(format!("trusted root {trusted_root:?} must be absolute"));
    }
    let clean_root = clean_posix_path(trusted_root);
    let root_path = Path::new(&clean_root);
    let target_buf = PathBuf::from(&clean_target);

    let rel = target_buf.strip_prefix(root_path).map_err(|_| {
        format!("binary path {clean_target:?} is outside trusted root {clean_root:?}")
    })?;
    if rel.as_os_str().is_empty() {
        return Err(format!(
            "binary path {clean_target:?} is outside trusted root {clean_root:?}"
        ));
    }

    verify_trusted_dir(root_path, expected_uid)?;

    if let Some(parent_rel) = rel.parent() {
        let mut current = root_path.to_path_buf();
        for comp in parent_rel.components() {
            if let Component::Normal(part) = comp {
                current.push(part);
                verify_trusted_dir(&current, expected_uid)?;
            }
        }
    }

    let meta =
        fs::symlink_metadata(&target_buf).map_err(|e| format!("lstat {:?}: {e}", target_buf))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(format!(
            "binary {clean_target:?} must be a regular file (not symlink or special file)"
        ));
    }
    if meta.uid() != expected_uid {
        return Err(format!(
            "binary {clean_target:?} owned by uid {}, want {}",
            meta.uid(),
            expected_uid
        ));
    }
    let mode = meta.mode();
    let perm = mode & 0o777;
    if perm & 0o022 != 0 {
        return Err(format!(
            "binary {clean_target:?} has group/other write permissions ({perm:04o})"
        ));
    }
    if mode & (libc::S_ISUID | libc::S_ISGID) != 0 {
        return Err(format!(
            "binary {clean_target:?} must not carry setuid or setgid bits"
        ));
    }
    if perm & 0o111 == 0 {
        return Err(format!("binary {clean_target:?} is not executable"));
    }
    Ok(target_buf)
}

pub fn resolve_helper_core_path(
    helper_exe_path: &str,
    state_dir: &str,
    core_name: &str,
    trusted_root: &str,
    expected_uid: u32,
) -> Result<PathBuf, HttpError> {
    if !is_allowed_helper_core(core_name) {
        return Err(HttpError::new(
            400,
            "unsupported_core",
            format!("core {core_name:?} is not an allowed helper core"),
        ));
    }
    let verified_helper = verify_trusted_binary(helper_exe_path, trusted_root, expected_uid)
        .map_err(|e| {
            HttpError::new(
                500,
                "core_verification_failed",
                format!("helper binary verification failed: {e}"),
            )
        })?;

    let base = if state_dir.is_empty() {
        BLESSED_STATE_DIR
    } else {
        state_dir
    };
    let clean_state = PathBuf::from(clean_posix_path(base));
    let blessed_helper = clean_state.join(BLESSED_HELPER_NAME);

    let candidate = if core_name == "mihomo-specific" || verified_helper == blessed_helper {
        clean_state.join("cores").join(core_name)
    } else {
        let resources_dir = verified_helper
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| {
                HttpError::new(
                    500,
                    "core_verification_failed",
                    "invalid helper directory hierarchy",
                )
            })?;
        resources_dir.join("sidecar").join(core_name)
    };

    let candidate_str = candidate
        .to_str()
        .ok_or_else(|| HttpError::new(400, "core_verification_failed", "non-UTF8 core path"))?;
    verify_trusted_binary(candidate_str, trusted_root, expected_uid)
        .map_err(|e| HttpError::new(400, "core_verification_failed", e))
}

fn cstring_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains interior NUL"))
}

pub(crate) fn open_nofollow(
    path: &Path,
    flags: libc::c_int,
    mode: libc::mode_t,
) -> io::Result<OwnedFd> {
    let c_path = cstring_path(path)?;
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn openat_nofollow(
    dir_fd: RawFd,
    name: &CStr,
    flags: libc::c_int,
    mode: libc::mode_t,
) -> io::Result<OwnedFd> {
    let fd = unsafe {
        libc::openat(
            dir_fd,
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

pub(crate) fn fstat_fd(fd: RawFd) -> io::Result<libc::stat> {
    let mut st = std::mem::MaybeUninit::<libc::stat>::zeroed();
    let rc = unsafe { libc::fstat(fd, st.as_mut_ptr()) };
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { st.assume_init() })
}

const fn ficlone_ioctl_op() -> u32 {
    #[cfg(any(
        target_arch = "mips",
        target_arch = "mips32r6",
        target_arch = "mips64",
        target_arch = "mips64r6",
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "sparc",
        target_arch = "sparc64"
    ))]
    {
        0x8004_9409
    }
    #[cfg(not(any(
        target_arch = "mips",
        target_arch = "mips32r6",
        target_arch = "mips64",
        target_arch = "mips64r6",
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "sparc",
        target_arch = "sparc64"
    )))]
    {
        0x4004_9409
    }
}

pub fn try_clone_file(dst_fd: RawFd, src_fd: RawFd) -> io::Result<()> {
    let rc = unsafe {
        libc::syscall(
            libc::SYS_ioctl,
            dst_fd as libc::c_long,
            ficlone_ioctl_op() as usize as libc::c_long,
            src_fd as libc::c_long,
        )
    };
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn stage_core_data<F>(
    dst: &mut File,
    src: &mut File,
    expected_size: u64,
    clone_fn: F,
) -> Result<(), String>
where
    F: FnOnce(RawFd, RawFd) -> io::Result<()>,
{
    if clone_fn(dst.as_raw_fd(), src.as_raw_fd()).is_err() {
        dst.set_len(0)
            .map_err(|e| format!("reset staging file after clone fallback: {e}"))?;
        dst.seek(SeekFrom::Start(0))
            .map_err(|e| format!("rewind staging file after clone fallback: {e}"))?;
        src.seek(SeekFrom::Start(0))
            .map_err(|e| format!("rewind source core: {e}"))?;
        let mut limited = (&*src).take(expected_size.saturating_add(1));
        let written = io::copy(&mut limited, dst).map_err(|e| format!("copy core binary: {e}"))?;
        if written != expected_size {
            return Err(format!(
                "source core size changed during copy ({written} != {expected_size})"
            ));
        }
    }

    let dst_len = dst
        .metadata()
        .map_err(|e| format!("fstat staged core: {e}"))?
        .len();
    if dst_len != expected_size {
        return Err(format!(
            "source core size changed during staging ({dst_len} != {expected_size})"
        ));
    }
    let mut magic = [0u8; 4];
    dst.read_exact_at(&mut magic, 0)
        .map_err(|e| format!("verify staged header: {e}"))?;
    if &magic != b"\x7fELF" {
        return Err("staged core is not an ELF binary".into());
    }
    Ok(())
}

pub(crate) struct TempPathGuard {
    pub path: PathBuf,
    pub armed: bool,
}

impl Drop for TempPathGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn create_staging_temp_file(dir: &Path, dst_name: &str) -> Result<(File, TempPathGuard), String> {
    let pid = std::process::id();
    for _ in 0..64 {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = dir.join(format!(".{dst_name}-{pid}-{seq}"));
        match open_nofollow(
            &candidate,
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
            0o600,
        ) {
            Ok(fd) => {
                return Ok((
                    File::from(fd),
                    TempPathGuard {
                        path: candidate,
                        armed: true,
                    },
                ));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create staging file {:?}: {e}", candidate)),
        }
    }
    Err("exhausted staging file attempts".into())
}

fn ensure_secure_state_dirs(dirs: &[&Path], dst_owner_uid: u32) -> Result<(), String> {
    for dir in dirs {
        match fs::create_dir(dir) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("mkdir {:?}: {e}", dir)),
        }
        let dir_fd = open_nofollow(dir, libc::O_RDONLY | libc::O_DIRECTORY, 0)
            .map_err(|e| format!("open directory {:?}: {e}", dir))?;
        let dir_st =
            fstat_fd(dir_fd.as_raw_fd()).map_err(|e| format!("fstat directory {:?}: {e}", dir))?;
        if (dir_st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
            return Err(format!("directory {:?} is not a real directory", dir));
        }
        if dir_st.st_uid != dst_owner_uid {
            return Err(format!(
                "directory {:?} owned by uid {}, want {dst_owner_uid}",
                dir, dir_st.st_uid
            ));
        }
        if unsafe { libc::fchmod(dir_fd.as_raw_fd(), 0o755) } < 0 {
            return Err(format!("fchmod {:?}: {}", dir, io::Error::last_os_error()));
        }
    }
    Ok(())
}

fn selinux_enforcing() -> Option<bool> {
    match fs::read_to_string(SELINUX_ENFORCE_PATH).ok()?.trim() {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    }
}

fn replace_selinux_type(context: &str, new_type: &str) -> Option<String> {
    let mut parts: Vec<&str> = context
        .trim_end_matches(|c: char| c == '\0' || c.is_whitespace())
        .split(':')
        .collect();
    if parts.len() < 3 || parts[..3].iter().any(|part| part.is_empty()) {
        return None;
    }
    parts[2] = new_type;
    Some(parts.join(":"))
}

fn set_selinux_bin_type_fd(fd: RawFd) -> Result<(), String> {
    let size = unsafe { libc::fgetxattr(fd, SELINUX_XATTR.as_ptr(), std::ptr::null_mut(), 0) };
    if size < 0 {
        return Err(format!("fgetxattr: {}", io::Error::last_os_error()));
    }
    if size == 0 {
        return Err("empty SELinux context".into());
    }
    let mut buf = vec![0u8; size as usize];
    let len = unsafe {
        libc::fgetxattr(
            fd,
            SELINUX_XATTR.as_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    if len < 0 {
        return Err(format!("fgetxattr: {}", io::Error::last_os_error()));
    }
    let raw = String::from_utf8_lossy(&buf[..len as usize]);
    let context = raw.trim_end_matches(|c: char| c == '\0' || c.is_whitespace());
    let next = replace_selinux_type(context, SELINUX_BIN_TYPE)
        .ok_or_else(|| format!("invalid SELinux context: {context:?}"))?;
    if context == next {
        return Ok(());
    }
    let c_next = CString::new(next).map_err(|_| "SELinux context contains NUL".to_string())?;
    let rc = unsafe {
        libc::fsetxattr(
            fd,
            SELINUX_XATTR.as_ptr(),
            c_next.as_ptr().cast(),
            c_next.as_bytes_with_nul().len(),
            0,
        )
    };
    if rc < 0 {
        return Err(format!("fsetxattr: {}", io::Error::last_os_error()));
    }
    Ok(())
}

pub(crate) fn ensure_selinux_bin_type_fd(fd: RawFd) -> Result<(), String> {
    let Some(enforcing) = selinux_enforcing() else {
        return Ok(());
    };
    match set_selinux_bin_type_fd(fd) {
        Ok(()) => Ok(()),
        Err(err) if enforcing => Err(err),
        Err(_) => Ok(()),
    }
}

pub fn stage_verified_elf_file(
    mut src_file: File,
    state_dir: &str,
    sub_dir: Option<&str>,
    dst_name: &str,
    owner_uid: u32,
    dst_owner_uid: u32,
) -> Result<PathBuf, String> {
    if !state_dir.starts_with('/') {
        return Err(format!("state directory {state_dir:?} must be absolute"));
    }

    let euid = unsafe { libc::geteuid() };
    let st =
        fstat_fd(src_file.as_raw_fd()).map_err(|e| format!("fstat source {dst_name:?}: {e}"))?;
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(format!("source binary {dst_name:?} must be a regular file"));
    }
    if st.st_uid != owner_uid && !(euid == 0 && dst_owner_uid == 0 && st.st_uid == 0) {
        return Err(format!(
            "source binary {dst_name:?} owned by uid {}, want {owner_uid}",
            st.st_uid
        ));
    }
    let src_size = u64::try_from(st.st_size)
        .ok()
        .filter(|size| (4..=MAX_BLESSED_BINARY_SIZE).contains(size))
        .ok_or_else(|| format!("source binary {dst_name:?} has invalid size {}", st.st_size))?;

    let mut magic = [0u8; 4];
    src_file
        .read_exact_at(&mut magic, 0)
        .map_err(|e| format!("read header of {dst_name:?}: {e}"))?;
    if &magic != b"\x7fELF" {
        return Err(format!("source binary {dst_name:?} is not an ELF binary"));
    }

    let clean_state = PathBuf::from(clean_posix_path(state_dir));
    let parent_dir = clean_state
        .parent()
        .ok_or_else(|| format!("state directory {state_dir:?} has no parent"))?;
    verify_trusted_dir(parent_dir, dst_owner_uid)?;

    let dst_dir = match sub_dir {
        Some(sub) => {
            let child = clean_state.join(sub);
            ensure_secure_state_dirs(&[&clean_state, &child], dst_owner_uid)?;
            child
        }
        None => {
            ensure_secure_state_dirs(&[&clean_state], dst_owner_uid)?;
            clean_state
        }
    };

    let (mut tmp_file, mut guard) = create_staging_temp_file(&dst_dir, dst_name)?;
    stage_core_data(&mut tmp_file, &mut src_file, src_size, try_clone_file)?;

    if dst_owner_uid == 0 && euid == 0 && unsafe { libc::fchown(tmp_file.as_raw_fd(), 0, 0) } < 0 {
        return Err(format!(
            "chown staged binary: {}",
            io::Error::last_os_error()
        ));
    }
    if unsafe { libc::fchmod(tmp_file.as_raw_fd(), 0o755) } < 0 {
        return Err(format!(
            "chmod staged binary: {}",
            io::Error::last_os_error()
        ));
    }
    if dst_owner_uid == 0 && euid == 0 {
        ensure_selinux_bin_type_fd(tmp_file.as_raw_fd())?;
    }
    tmp_file
        .sync_all()
        .map_err(|e| format!("sync staged binary: {e}"))?;
    drop(tmp_file);

    let dst_path = dst_dir.join(dst_name);
    fs::rename(&guard.path, &dst_path).map_err(|e| format!("commit staged binary: {e}"))?;
    guard.armed = false;
    Ok(dst_path)
}

pub fn stage_verified_core_binary(
    src_path: &str,
    core_name: &str,
    state_dir: &str,
    owner_uid: u32,
    dst_owner_uid: u32,
) -> Result<PathBuf, String> {
    if !is_allowed_helper_core(core_name) {
        return Err(format!("unsupported core name {core_name:?}"));
    }
    if !src_path.starts_with('/') {
        return Err(format!("source binary path {src_path:?} must be absolute"));
    }
    let src_fd = open_nofollow(Path::new(src_path), libc::O_RDONLY | libc::O_NONBLOCK, 0)
        .map_err(|e| format!("open source binary {src_path:?}: {e}"))?;
    stage_verified_elf_file(
        File::from(src_fd),
        state_dir,
        Some("cores"),
        core_name,
        owner_uid,
        dst_owner_uid,
    )
}

pub fn cleanup_blessed_state(state_dir: &str) {
    if state_dir.is_empty() {
        return;
    }
    let clean_state = PathBuf::from(clean_posix_path(state_dir));
    let cores_dir = clean_state.join("cores");
    for core in ALLOWED_HELPER_CORES {
        let _ = fs::remove_file(cores_dir.join(core));
    }
    let _ = fs::remove_dir(&cores_dir);
    let _ = fs::remove_file(clean_state.join(BLESSED_HELPER_NAME));
    let _ = fs::remove_dir(&clean_state);
}

struct DirGuard(*mut libc::DIR);

impl Drop for DirGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                libc::closedir(self.0);
            }
        }
    }
}

fn read_dir_names_at(dir_fd: RawFd) -> io::Result<Vec<CString>> {
    let list_fd = openat_nofollow(dir_fd, c".", libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
    let raw_fd = list_fd.into_raw_fd();
    let dir_ptr = unsafe { libc::fdopendir(raw_fd) };
    if dir_ptr.is_null() {
        let err = io::Error::last_os_error();
        unsafe {
            libc::close(raw_fd);
        }
        return Err(err);
    }
    let _guard = DirGuard(dir_ptr);

    let mut names = Vec::new();
    loop {
        let entry = unsafe { libc::readdir(dir_ptr) };
        if entry.is_null() {
            break;
        }
        let name_cstr = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        let bytes = name_cstr.to_bytes();
        if bytes.is_empty() || bytes == b"." || bytes == b".." {
            continue;
        }
        names.push(name_cstr.to_owned());
    }
    Ok(names)
}

/// Safely cleans `/run/clash-party` (`helper.sock` and `core-<uid>/mihomo-*.sock`) using
/// FD-relative `O_NOFOLLOW` operations so user-owned `core-<uid>` directories cannot redirect
/// root unlinks via symlinks.
pub fn cleanup_runtime_dir(run_base_dir: &str) {
    if run_base_dir.is_empty() {
        return;
    }
    let base_path = PathBuf::from(clean_posix_path(run_base_dir));
    if let Ok(base_fd) = open_nofollow(&base_path, libc::O_RDONLY | libc::O_DIRECTORY, 0) {
        unsafe {
            libc::unlinkat(base_fd.as_raw_fd(), c"helper.sock".as_ptr(), 0);
        }
        if let Ok(entries) = read_dir_names_at(base_fd.as_raw_fd()) {
            for entry in entries {
                let Ok(name) = entry.to_str() else {
                    continue;
                };
                let Some(uid_suffix) = name.strip_prefix("core-") else {
                    continue;
                };
                if uid_suffix.is_empty() || !uid_suffix.bytes().all(|b| b.is_ascii_digit()) {
                    continue;
                }
                if let Ok(sub_fd) = openat_nofollow(
                    base_fd.as_raw_fd(),
                    &entry,
                    libc::O_RDONLY | libc::O_DIRECTORY,
                    0,
                ) {
                    if let Ok(children) = read_dir_names_at(sub_fd.as_raw_fd()) {
                        for child in children {
                            unsafe {
                                libc::unlinkat(sub_fd.as_raw_fd(), child.as_ptr(), 0);
                            }
                        }
                    }
                }
                unsafe {
                    libc::unlinkat(base_fd.as_raw_fd(), entry.as_ptr(), libc::AT_REMOVEDIR);
                }
            }
        }
    }
    let _ = fs::remove_dir(&base_path);
}

pub fn verify_owner_directory(dir_path: &str, owner_uid: u32) -> Result<PathBuf, String> {
    if !dir_path.starts_with('/') {
        return Err(format!("directory {dir_path:?} must be an absolute path"));
    }
    let real_path =
        fs::canonicalize(dir_path).map_err(|e| format!("resolve directory {dir_path:?}: {e}"))?;
    let meta =
        fs::metadata(&real_path).map_err(|e| format!("stat directory {:?}: {e}", real_path))?;
    if !meta.is_dir() {
        return Err(format!("path {:?} is not a directory", real_path));
    }
    if meta.uid() != owner_uid {
        return Err(format!(
            "directory {:?} owned by uid {}, want {owner_uid}",
            real_path,
            meta.uid()
        ));
    }
    Ok(real_path)
}

pub fn ensure_controller_socket_path(
    run_base_dir: &str,
    owner_uid: u32,
    owner_gid: u32,
    session_id: &str,
) -> Result<PathBuf, String> {
    if !is_valid_session_id(session_id) {
        return Err(format!("invalid sessionId {session_id:?}"));
    }
    let base_path = Path::new(run_base_dir);
    let base_fd = open_nofollow(base_path, libc::O_RDONLY | libc::O_DIRECTORY, 0)
        .map_err(|e| format!("open runtime base dir {run_base_dir:?}: {e}"))?;

    let sub_name = format!("core-{owner_uid}");
    let c_sub = CString::new(sub_name.as_str()).unwrap();
    if unsafe { libc::mkdirat(base_fd.as_raw_fd(), c_sub.as_ptr(), 0o700) } < 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EEXIST) {
            return Err(format!("mkdirat {sub_name}: {err}"));
        }
    }

    let sub_fd = openat_nofollow(
        base_fd.as_raw_fd(),
        &c_sub,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    )
    .map_err(|e| format!("openat {sub_name}: {e}"))?;
    let st = fstat_fd(sub_fd.as_raw_fd()).map_err(|e| format!("fstat {sub_name}: {e}"))?;
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(format!("{sub_name} is not a directory"));
    }

    let euid = unsafe { libc::geteuid() };
    if euid == 0 {
        if st.st_uid != 0 && st.st_uid != owner_uid {
            return Err(format!(
                "{sub_name} is owned by unexpected uid {}",
                st.st_uid
            ));
        }
        if (st.st_uid != owner_uid || st.st_gid != owner_gid)
            && unsafe { libc::fchown(sub_fd.as_raw_fd(), owner_uid, owner_gid) } < 0
        {
            return Err(format!("fchown {sub_name}: {}", io::Error::last_os_error()));
        }
    } else if st.st_uid != owner_uid {
        return Err(format!(
            "{sub_name} owned by uid {}, want {owner_uid}",
            st.st_uid
        ));
    }

    if (st.st_mode & 0o7777) != 0o700 && unsafe { libc::fchmod(sub_fd.as_raw_fd(), 0o700) } < 0 {
        return Err(format!("fchmod {sub_name}: {}", io::Error::last_os_error()));
    }

    let sock_name = format!("mihomo-{session_id}.sock");
    let c_sock = CString::new(sock_name.as_str()).unwrap();
    if unsafe { libc::unlinkat(sub_fd.as_raw_fd(), c_sock.as_ptr(), 0) } < 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ENOENT) {
            return Err(format!("unlink stale socket {sock_name}: {err}"));
        }
    }
    Ok(base_path.join(&sub_name).join(&sock_name))
}

pub fn unlink_controller_socket(
    run_base_dir: &str,
    owner_uid: u32,
    session_id: &str,
) -> Result<(), String> {
    if !is_valid_session_id(session_id) {
        return Err(format!("invalid sessionId {session_id:?}"));
    }
    let base_fd = match open_nofollow(
        Path::new(run_base_dir),
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    ) {
        Ok(fd) => fd,
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(()),
        Err(e) => return Err(format!("open runtime base dir {run_base_dir:?}: {e}")),
    };

    let sub_name = format!("core-{owner_uid}");
    let c_sub = CString::new(sub_name.as_str()).unwrap();
    let sub_fd = match openat_nofollow(
        base_fd.as_raw_fd(),
        &c_sub,
        libc::O_RDONLY | libc::O_DIRECTORY,
        0,
    ) {
        Ok(fd) => fd,
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(()),
        Err(e) => return Err(format!("openat {sub_name}: {e}")),
    };

    let st = fstat_fd(sub_fd.as_raw_fd()).map_err(|e| format!("fstat {sub_name}: {e}"))?;
    if st.st_uid != owner_uid {
        return Err(format!(
            "{sub_name} owned by uid {}, want {owner_uid}",
            st.st_uid
        ));
    }

    let sock_name = format!("mihomo-{session_id}.sock");
    let c_sock = CString::new(sock_name.as_str()).unwrap();
    if unsafe { libc::unlinkat(sub_fd.as_raw_fd(), c_sock.as_ptr(), 0) } < 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ENOENT) {
            return Err(format!("unlinkat {sock_name}: {err}"));
        }
    }
    Ok(())
}

pub fn reclaim_directory_ownership(root_dir: &Path, owner_uid: u32, owner_gid: u32) {
    let euid = unsafe { libc::geteuid() };
    if euid != 0 || owner_uid == 0 || root_dir.as_os_str().is_empty() {
        return;
    }
    reclaim_directory_tree(root_dir, owner_uid, owner_gid, &mut |fd| {
        if unsafe { libc::fchown(fd, owner_uid, owner_gid) } < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    });
}

pub fn reclaim_directory_tree<F>(
    root_dir: &Path,
    owner_uid: u32,
    owner_gid: u32,
    reclaim_fd: &mut F,
) where
    F: FnMut(RawFd) -> io::Result<()>,
{
    let Ok(root_fd) = open_nofollow(root_dir, libc::O_RDONLY | libc::O_DIRECTORY, 0) else {
        return;
    };
    let Ok(root_st) = fstat_fd(root_fd.as_raw_fd()) else {
        return;
    };
    if (root_st.st_mode & libc::S_IFMT) != libc::S_IFDIR || root_st.st_uid != owner_uid {
        return;
    }
    reclaim_children_at(
        root_fd.as_raw_fd(),
        root_st.st_dev,
        owner_uid,
        owner_gid,
        0,
        reclaim_fd,
    );
}

fn reclaim_children_at<F>(
    dir_fd: RawFd,
    root_dev: libc::dev_t,
    owner_uid: u32,
    owner_gid: u32,
    depth: usize,
    reclaim_fd: &mut F,
) where
    F: FnMut(RawFd) -> io::Result<()>,
{
    if depth >= MAX_RECLAIM_DEPTH {
        return;
    }
    let Ok(names) = read_dir_names_at(dir_fd) else {
        return;
    };

    for name in names {
        let Ok(child_fd) = openat_nofollow(dir_fd, &name, libc::O_RDONLY | libc::O_NONBLOCK, 0)
        else {
            continue;
        };
        let Ok(st) = fstat_fd(child_fd.as_raw_fd()) else {
            continue;
        };
        if st.st_dev != root_dev || (st.st_uid != 0 && st.st_uid != owner_uid) {
            continue;
        }
        match st.st_mode & libc::S_IFMT {
            libc::S_IFDIR => {
                if st.st_uid != owner_uid || st.st_gid != owner_gid {
                    let _ = reclaim_fd(child_fd.as_raw_fd());
                }
                reclaim_children_at(
                    child_fd.as_raw_fd(),
                    root_dev,
                    owner_uid,
                    owner_gid,
                    depth + 1,
                    reclaim_fd,
                );
            }
            libc::S_IFREG
                if st.st_nlink <= 1 && (st.st_uid != owner_uid || st.st_gid != owner_gid) =>
            {
                let _ = reclaim_fd(child_fd.as_raw_fd());
            }
            _ => {}
        }
    }
}

pub fn parse_passwd_entry(line: &str, expected_uid: u32) -> Result<UserAccount, String> {
    let first_line = line.split('\n').next().unwrap_or(line);
    let fields: Vec<&str> = first_line.split(':').collect();
    if fields.len() < 7 {
        return Err("malformed passwd entry".into());
    }
    let uid: u32 = fields[2]
        .parse()
        .map_err(|_| "passwd uid mismatch".to_string())?;
    if uid != expected_uid {
        return Err("passwd uid mismatch".into());
    }
    let gid: u32 = fields[3]
        .parse()
        .map_err(|e| format!("invalid passwd gid: {e}"))?;
    let home = if fields[5].is_empty() {
        "/tmp".to_string()
    } else {
        fields[5].to_string()
    };
    Ok(UserAccount {
        uid: expected_uid,
        gid,
        username: fields[0].to_string(),
        home_dir: home,
    })
}

pub fn lookup_user_account(uid: u32) -> Result<UserAccount, String> {
    if let Ok(passwd_raw) = fs::read_to_string("/etc/passwd") {
        for line in passwd_raw.lines() {
            if let Ok(acc) = parse_passwd_entry(line, uid) {
                return Ok(acc);
            }
        }
    }

    let uid_str = uid.to_string();
    if let Ok(out) = Command::new("getent").args(["passwd", &uid_str]).output() {
        if out.status.success() {
            if let Ok(text) = std::str::from_utf8(&out.stdout) {
                if let Ok(acc) = parse_passwd_entry(text.trim(), uid) {
                    return Ok(acc);
                }
            }
        }
    }

    let gid_out = Command::new("id")
        .args(["-g", &uid_str])
        .output()
        .map_err(|e| format!("lookup user uid {uid} failed: {e}"))?;
    if !gid_out.status.success() {
        return Err(format!(
            "lookup user uid {uid} failed: id -g exited non-zero"
        ));
    }
    let gid: u32 = std::str::from_utf8(&gid_out.stdout)
        .unwrap_or("")
        .trim()
        .parse()
        .map_err(|e| format!("parse gid for uid {uid}: {e}"))?;

    let mut username = uid_str.clone();
    if let Ok(name_out) = Command::new("id").args(["-un", &uid_str]).output() {
        if name_out.status.success() {
            if let Ok(text) = std::str::from_utf8(&name_out.stdout) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    username = trimmed.to_string();
                }
            }
        }
    }
    Ok(UserAccount {
        uid,
        gid,
        username,
        home_dir: "/tmp".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let pid = std::process::id();
            let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("cph-test-{label}-{pid}-{seq}"));
            fs::create_dir_all(&dir).unwrap();
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn verify_trusted_binary_and_stage_specific_core() {
        let uid = unsafe { libc::getuid() };
        let root_tmp = TempDir::new("trusted");
        let root = root_tmp.path();
        let helper_dir = root.join("resources/helper");
        let sidecar_dir = root.join("resources/sidecar");
        let state_dir = root.join("var/lib/clash-party");
        fs::create_dir_all(&helper_dir).unwrap();
        fs::create_dir_all(&sidecar_dir).unwrap();
        fs::create_dir_all(state_dir.parent().unwrap()).unwrap();
        for d in [
            root.to_path_buf(),
            root.join("resources"),
            helper_dir.clone(),
            sidecar_dir.clone(),
            root.join("var"),
            root.join("var/lib"),
        ] {
            fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let helper_exe = helper_dir.join("clash-party-helper");
        let core_exe = sidecar_dir.join("mihomo-smart");
        fs::write(&helper_exe, b"#!/bin/sh\n").unwrap();
        fs::write(&core_exe, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&helper_exe, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&core_exe, fs::Permissions::from_mode(0o755)).unwrap();

        let helper_str = helper_exe.to_str().unwrap();
        let state_str = state_dir.to_str().unwrap();
        let root_str = root.to_str().unwrap();

        let resolved =
            resolve_helper_core_path(helper_str, state_str, "mihomo-smart", root_str, uid).unwrap();
        assert_eq!(resolved, core_exe);

        let err = resolve_helper_core_path(helper_str, state_str, "mihomo-unknown", root_str, uid)
            .unwrap_err();
        assert_eq!(err.code, "unsupported_core");

        let err = resolve_helper_core_path(helper_str, state_str, "mihomo-specific", root_str, uid)
            .unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.code, "core_verification_failed");

        // Staging validation: non-ELF, symlink, wrong owner rejected; valid ELF staged with distinct inode & CoW immutability
        let user_tmp = TempDir::new("user-cores");
        let non_elf = user_tmp.path().join("bad-script");
        fs::write(&non_elf, b"#!/bin/sh\nid\n").unwrap();
        fs::set_permissions(&non_elf, fs::Permissions::from_mode(0o755)).unwrap();
        let non_elf_str = non_elf.to_str().unwrap();
        assert!(
            stage_verified_core_binary(non_elf_str, "mihomo-specific", state_str, uid, uid)
                .is_err()
        );

        let valid_elf = user_tmp.path().join("mihomo-specific");
        let mut elf_payload = b"\x7fELF".to_vec();
        elf_payload.extend_from_slice(b"fake-mihomo-binary-payload");
        fs::write(&valid_elf, &elf_payload).unwrap();
        fs::set_permissions(&valid_elf, fs::Permissions::from_mode(0o755)).unwrap();
        let valid_str = valid_elf.to_str().unwrap();

        // Symlinked state_dir must be rejected without mutating symlink target permissions
        let sym_target = user_tmp.path().join("secret-dir");
        fs::create_dir(&sym_target).unwrap();
        fs::set_permissions(&sym_target, fs::Permissions::from_mode(0o700)).unwrap();
        symlink(&sym_target, &state_dir).unwrap();
        assert!(
            stage_verified_core_binary(valid_str, "mihomo-specific", state_str, uid, uid).is_err()
        );
        assert_eq!(
            fs::symlink_metadata(&sym_target).unwrap().mode() & 0o777,
            0o700
        );
        fs::remove_file(&state_dir).unwrap();

        let link_elf = user_tmp.path().join("link-specific");
        symlink(&valid_elf, &link_elf).unwrap();
        let link_str = link_elf.to_str().unwrap();
        assert!(
            stage_verified_core_binary(link_str, "mihomo-specific", state_str, uid, uid).is_err()
        );
        assert!(
            stage_verified_core_binary(valid_str, "mihomo-specific", state_str, uid + 1, uid)
                .is_err()
        );
        assert!(
            stage_verified_core_binary(valid_str, "mihomo-unknown", state_str, uid, uid).is_err()
        );

        stage_verified_core_binary(valid_str, "mihomo-specific", state_str, uid, uid).unwrap();
        let want_specific = state_dir.join("cores/mihomo-specific");
        let resolved_specific =
            resolve_helper_core_path(helper_str, state_str, "mihomo-specific", root_str, uid)
                .unwrap();
        assert_eq!(resolved_specific, want_specific);

        let src_meta = fs::symlink_metadata(&valid_elf).unwrap();
        let dst_meta = fs::symlink_metadata(&want_specific).unwrap();
        assert_ne!(src_meta.ino(), dst_meta.ino());

        let mut_file = fs::OpenOptions::new().write(true).open(&valid_elf).unwrap();
        mut_file.write_all_at(b"MUTATED!", 0).unwrap();
        drop(mut_file);
        assert_eq!(fs::read(&want_specific).unwrap(), elf_payload);

        // Staged helper mode (dev / user-directory install): resolves all cores from state_dir/cores
        let user_core = user_tmp.path().join("mihomo");
        fs::write(&user_core, &elf_payload).unwrap();
        fs::set_permissions(&user_core, fs::Permissions::from_mode(0o755)).unwrap();

        let staged_helper = stage_verified_elf_file(
            File::open(&user_core).unwrap(),
            state_str,
            None,
            BLESSED_HELPER_NAME,
            uid,
            uid,
        )
        .unwrap();
        let staged_helper_str = staged_helper.to_str().unwrap();
        assert!(
            resolve_helper_core_path(staged_helper_str, state_str, "mihomo", root_str, uid)
                .is_err()
        );

        let staged_core =
            stage_verified_core_binary(user_core.to_str().unwrap(), "mihomo", state_str, uid, uid)
                .unwrap();
        assert_eq!(
            resolve_helper_core_path(staged_helper_str, state_str, "mihomo", root_str, uid)
                .unwrap(),
            staged_core
        );

        cleanup_blessed_state(state_str);
        assert!(!state_dir.exists());

        // Group-writable and setuid binaries must be rejected
        fs::set_permissions(&core_exe, fs::Permissions::from_mode(0o775)).unwrap();
        assert!(
            resolve_helper_core_path(helper_str, state_str, "mihomo-smart", root_str, uid).is_err()
        );
        fs::set_permissions(&core_exe, fs::Permissions::from_mode(0o4755)).unwrap();
        assert!(
            resolve_helper_core_path(helper_str, state_str, "mihomo-smart", root_str, uid).is_err()
        );
        fs::set_permissions(&core_exe, fs::Permissions::from_mode(0o755)).unwrap();

        let symlink_core = sidecar_dir.join("mihomo");
        symlink(&core_exe, &symlink_core).unwrap();
        assert!(resolve_helper_core_path(helper_str, state_str, "mihomo", root_str, uid).is_err());
    }

    #[test]
    fn stage_core_data_fallback_and_post_clone_validation() {
        let dir = TempDir::new("clone");
        let mut elf_payload = b"\x7fELF".to_vec();
        elf_payload.extend_from_slice(b"reflink-or-fallback-core-payload");
        let src_path = dir.path().join("src-core");
        fs::write(&src_path, &elf_payload).unwrap();
        let mut src = File::open(&src_path).unwrap();

        for errno in [libc::EOPNOTSUPP, libc::EXDEV] {
            let dst_path = dir.path().join(format!("dst-{errno}"));
            let mut dst = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(true)
                .open(&dst_path)
                .unwrap();
            stage_core_data(&mut dst, &mut src, elf_payload.len() as u64, |dst_fd, _| {
                unsafe {
                    libc::write(dst_fd, b"dirty".as_ptr().cast(), 5);
                }
                Err(io::Error::from_raw_os_error(errno))
            })
            .unwrap();
            assert_eq!(fs::read(&dst_path).unwrap(), elf_payload);
        }

        let bad_size_path = dir.path().join("dst-badsize");
        let mut dst_bad_size = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&bad_size_path)
            .unwrap();
        let err = stage_core_data(
            &mut dst_bad_size,
            &mut src,
            elf_payload.len() as u64,
            |dst_fd, _| {
                let short = &elf_payload[..elf_payload.len() - 1];
                let rc = unsafe { libc::write(dst_fd, short.as_ptr().cast(), short.len()) };
                assert_eq!(rc, short.len() as isize);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.contains("size changed"), "got {err}");

        let bad_magic_path = dir.path().join("dst-badmagic");
        let mut dst_bad_magic = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&bad_magic_path)
            .unwrap();
        let mut corrupted = b"NOPE".to_vec();
        corrupted.extend_from_slice(&elf_payload[4..]);
        let err = stage_core_data(
            &mut dst_bad_magic,
            &mut src,
            corrupted.len() as u64,
            |dst_fd, _| {
                let rc = unsafe { libc::write(dst_fd, corrupted.as_ptr().cast(), corrupted.len()) };
                assert_eq!(rc, corrupted.len() as isize);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.contains("not an ELF binary"), "got {err}");
    }

    #[test]
    fn controller_socket_cleanup_and_reclaim_tree_isolation() {
        let uid = unsafe { libc::getuid() };
        let gid = unsafe { libc::getgid() };
        let tmp = TempDir::new("runtime");
        let run_dir = tmp.path().join("run");
        fs::create_dir_all(&run_dir).unwrap();
        let session = "abcdef0123456789abcdef0123456789";

        let sock_path =
            ensure_controller_socket_path(run_dir.to_str().unwrap(), uid, gid, session).unwrap();
        fs::write(&sock_path, b"stale").unwrap();
        fs::write(run_dir.join("helper.sock"), b"sock").unwrap();

        // Symlinked core-9999 pointing outside must not have its target files deleted
        let outside = TempDir::new("outside");
        let outside_keep = outside.path().join("keep.txt");
        fs::write(&outside_keep, b"secret").unwrap();
        symlink(outside.path(), run_dir.join("core-9999")).unwrap();

        cleanup_runtime_dir(run_dir.to_str().unwrap());
        assert!(!sock_path.exists());
        assert!(outside_keep.exists());
        let _ = fs::remove_file(run_dir.join("core-9999"));
        cleanup_runtime_dir(run_dir.to_str().unwrap());
        assert!(!run_dir.exists());

        // Reclaim directory tree skips symlinks, hardlinks (nlink > 1), and FIFOs
        let work_tmp = TempDir::new("work");
        let work = work_tmp.path();
        let cache = work.join("cache.db");
        fs::write(&cache, b"cache").unwrap();
        let ruleset = work.join("ruleset");
        fs::create_dir_all(&ruleset).unwrap();
        let rule = ruleset.join("direct.yaml");
        fs::write(&rule, b"payload: []\n").unwrap();

        let hard_src = outside.path().join("hard-src");
        fs::write(&hard_src, b"shared").unwrap();
        let hard_dst = work.join("hardlinked.db");
        fs::hard_link(&hard_src, &hard_dst).unwrap();
        symlink(&outside_keep, work.join("file-link")).unwrap();
        symlink(outside.path(), work.join("dir-link")).unwrap();
        let fifo = work.join("pipe.fifo");
        let c_fifo = cstring_path(&fifo).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);

        let mut reclaimed = HashSet::new();
        reclaim_directory_tree(work, uid, gid.wrapping_add(1), &mut |fd| {
            reclaimed.insert(fstat_fd(fd)?.st_ino);
            Ok(())
        });

        let ino = |p: &Path| fs::symlink_metadata(p).unwrap().ino();
        for must in [&cache, &ruleset, &rule] {
            assert!(reclaimed.contains(&ino(must)), "missing {:?}", must);
        }
        for skip in [&hard_dst, &outside_keep, &fifo] {
            assert!(!reclaimed.contains(&ino(skip)), "unexpected {:?}", skip);
        }
        assert_eq!(reclaimed.len(), 3);

        // User account lookup and passwd parsing
        let acc = parse_passwd_entry("alice:x:1000:1001:Alice:/home/alice:/bin/zsh", 1000).unwrap();
        assert_eq!(acc.gid, 1001);
        assert_eq!(acc.home_dir, "/home/alice");
        assert!(parse_passwd_entry("alice:x:1000:1001::/home/alice:/bin/sh", 1001).is_err());
        let self_acc = lookup_user_account(uid).unwrap();
        assert_eq!(self_acc.uid, uid);
    }

    #[test]
    fn selinux_context_replacement() {
        assert_eq!(
            replace_selinux_type("unconfined_u:object_r:var_lib_t:s0\0", SELINUX_BIN_TYPE),
            Some("unconfined_u:object_r:bin_t:s0".to_string())
        );
        assert_eq!(
            replace_selinux_type(
                "system_u:object_r:var_lib_t:s0-s0:c0.c1023",
                SELINUX_BIN_TYPE
            ),
            Some("system_u:object_r:bin_t:s0-s0:c0.c1023".to_string())
        );
        assert_eq!(
            replace_selinux_type("u:r:var_lib_t", SELINUX_BIN_TYPE),
            Some("u:r:bin_t".to_string())
        );
        assert_eq!(replace_selinux_type("bin_t", SELINUX_BIN_TYPE), None);
        assert_eq!(replace_selinux_type("u:r::s0", SELINUX_BIN_TYPE), None);
    }
}
