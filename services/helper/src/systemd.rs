use crate::paths::{
    cleanup_blessed_state, cleanup_runtime_dir, lookup_user_account, open_nofollow,
    stage_verified_core_binary, stage_verified_elf_file, verify_trusted_binary, TempPathGuard,
    UserAccount, BLESSED_HELPER_NAME, BLESSED_STATE_DIR,
};
use crate::protocol::{is_allowed_helper_core, ALLOWED_HELPER_CORES};
use std::ffi::CString;
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

pub const SYSTEMD_UNIT_DIR: &str = "/etc/systemd/system";
pub const SOCKET_UNIT_NAME: &str = "clash-party-helper.socket";
pub const SERVICE_UNIT_NAME: &str = "clash-party-helper.service";
pub const HELPER_RUNTIME_DIR: &str = "/run/clash-party";
pub const HELPER_SOCKET_PATH: &str = "/run/clash-party/helper.sock";

const SELINUX_ENFORCE_PATH: &str = "/sys/fs/selinux/enforce";
const SELINUX_BIN_TYPE: &str = "bin_t";

static UNIT_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub fn quoted_unit_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    for ch in arg.chars() {
        match ch {
            '\\' | '"' => {
                out.push('\\');
                out.push(ch);
            }
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

pub fn render_socket_unit(owner_gid: u32) -> String {
    format!(
        "[Unit]\n\
Description=Clash Party Privileged Helper Socket\n\
\n\
[Socket]\n\
ListenStream={HELPER_SOCKET_PATH}\n\
SocketUser=root\n\
SocketGroup={owner_gid}\n\
SocketMode=0660\n\
DirectoryMode=0755\n\
Accept=no\n\
Backlog=64\n\
\n\
[Install]\n\
WantedBy=sockets.target\n"
    )
}

pub fn render_service_unit(helper_path: &str, owner_uid: u32, owner_gid: u32) -> String {
    let quoted_exe = quoted_unit_arg(helper_path);
    format!(
        "[Unit]\n\
Description=Clash Party Privileged Helper Service\n\
Requires={SOCKET_UNIT_NAME}\n\
After={SOCKET_UNIT_NAME} nftables.service iptables.service\n\
StartLimitIntervalSec=60\n\
StartLimitBurst=5\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={quoted_exe} serve\n\
UMask=0007\n\
Environment=CLASH_PARTY_HELPER_OWNER_UID={owner_uid}\n\
Environment=CLASH_PARTY_HELPER_OWNER_GID={owner_gid}\n\
Environment=CLASH_PARTY_HELPER_IDLE_TIMEOUT=20s\n\
KillMode=control-group\n\
TimeoutStopSec=8s\n\
Restart=on-failure\n\
RestartSec=2s\n"
    )
}

pub fn read_installed_unit_owner_uid(service_path: &Path) -> Result<Option<u32>, String> {
    let raw = match fs::read_to_string(service_path) {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read {:?}: {e}", service_path)),
    };
    const PREFIX: &str = "Environment=CLASH_PARTY_HELPER_OWNER_UID=";
    for line in raw.lines() {
        if let Some(val) = line.trim().strip_prefix(PREFIX) {
            if let Ok(uid) = val.trim().parse::<u32>() {
                if uid > 0 {
                    return Ok(Some(uid));
                }
            }
        }
    }
    Ok(None)
}

pub fn check_existing_unit_owner(service_path: &Path, target_owner_uid: u32) -> Result<(), String> {
    if let Some(existing_uid) = read_installed_unit_owner_uid(service_path)? {
        if existing_uid != target_owner_uid {
            return Err(format!(
                "already_installed_for_other_user: service is owned by uid {existing_uid}"
            ));
        }
    }
    Ok(())
}

pub fn are_installed_units_up_to_date(
    unit_dir: &str,
    helper_exe: &str,
    owner_uid: u32,
    owner_gid: u32,
) -> bool {
    if unit_dir.is_empty() {
        return true;
    }
    let dir = Path::new(unit_dir);
    let Ok(socket_raw) = fs::read_to_string(dir.join(SOCKET_UNIT_NAME)) else {
        return false;
    };
    if socket_raw != render_socket_unit(owner_gid) {
        return false;
    }
    let Ok(service_raw) = fs::read_to_string(dir.join(SERVICE_UNIT_NAME)) else {
        return false;
    };
    service_raw == render_service_unit(helper_exe, owner_uid, owner_gid)
}

pub fn resolve_invoker_owner_uid() -> Result<u32, String> {
    for key in ["PKEXEC_UID", "SUDO_UID", "CLASH_PARTY_HELPER_OWNER_UID"] {
        let Ok(val) = std::env::var(key) else {
            continue;
        };
        let raw = val.trim();
        if raw.is_empty() {
            continue;
        }
        let uid: u32 = raw
            .parse()
            .ok()
            .filter(|&u| u > 0)
            .ok_or_else(|| format!("invalid non-root owner uid in {key}={raw:?}"))?;
        return Ok(uid);
    }
    Err("missing non-root caller UID (PKEXEC_UID or SUDO_UID)".into())
}

fn atomic_write_unit_file(target_path: &Path, content: &str) -> Result<(), String> {
    let dir = target_path
        .parent()
        .ok_or_else(|| format!("unit path {:?} has no parent", target_path))?;
    let pid = std::process::id();

    let (mut file, mut guard) = (0..64)
        .find_map(|_| {
            let seq = UNIT_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = dir.join(format!(".clash-party-unit-{pid}-{seq}"));
            match open_nofollow(
                &candidate,
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
                0o600,
            ) {
                Ok(fd) => Some(Ok((
                    File::from(fd),
                    TempPathGuard {
                        path: candidate,
                        armed: true,
                    },
                ))),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => None,
                Err(e) => Some(Err(format!("create temp unit {:?}: {e}", candidate))),
            }
        })
        .unwrap_or_else(|| Err("exhausted temp unit file attempts".into()))?;

    file.write_all(content.as_bytes())
        .map_err(|e| format!("write {:?}: {e}", target_path))?;
    if unsafe { libc::fchmod(file.as_raw_fd(), 0o644) } < 0 {
        return Err(format!(
            "fchmod {:?}: {}",
            target_path,
            io::Error::last_os_error()
        ));
    }
    file.sync_all()
        .map_err(|e| format!("sync {:?}: {e}", target_path))?;
    drop(file);

    fs::rename(&guard.path, target_path).map_err(|e| format!("rename {:?}: {e}", target_path))?;
    guard.armed = false;
    Ok(())
}

fn selinux_enforcing() -> Option<bool> {
    let raw = fs::read_to_string(SELINUX_ENFORCE_PATH).ok()?;
    match raw.trim() {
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

fn ensure_selinux_bin_type(path: &Path) -> Result<(), String> {
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| format!("path contains NUL: {:?}", path))?;
    let mut buf = [0u8; 512];
    let len = unsafe {
        libc::lgetxattr(
            c_path.as_ptr(),
            c"security.selinux".as_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    if len < 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ENOENT) {
            return Ok(());
        }
        return Err(format!("lgetxattr {:?}: {err}", path));
    }
    let raw = String::from_utf8_lossy(&buf[..len as usize]);
    let context = raw.trim_end_matches(|c: char| c == '\0' || c.is_whitespace());
    let next = replace_selinux_type(context, SELINUX_BIN_TYPE)
        .ok_or_else(|| format!("invalid SELinux context for {:?}: {:?}", path, context))?;
    if context == next {
        return Ok(());
    }
    let c_next =
        CString::new(next).map_err(|_| format!("SELinux context contains NUL for {:?}", path))?;
    let result = unsafe {
        libc::lsetxattr(
            c_path.as_ptr(),
            c"security.selinux".as_ptr(),
            c_next.as_ptr().cast(),
            c_next.as_bytes_with_nul().len(),
            0,
        )
    };
    if result < 0 {
        return Err(format!(
            "lsetxattr {:?}: {}",
            path,
            io::Error::last_os_error()
        ));
    }
    Ok(())
}

fn ensure_blessed_selinux_context() -> Result<(), String> {
    let Some(enforcing) = selinux_enforcing() else {
        return Ok(());
    };
    let state_dir = Path::new(BLESSED_STATE_DIR);
    if !state_dir.exists() {
        return Ok(());
    }

    let apply = |path: &Path| -> Result<(), String> {
        match ensure_selinux_bin_type(path) {
            Ok(()) => Ok(()),
            Err(error) if enforcing => Err(error),
            Err(_) => Ok(()),
        }
    };
    apply(state_dir)?;
    apply(&state_dir.join(BLESSED_HELPER_NAME))?;
    let cores_dir = state_dir.join("cores");
    apply(&cores_dir)?;
    for core in ALLOWED_HELPER_CORES {
        apply(&cores_dir.join(core))?;
    }
    Ok(())
}

fn run_systemctl_checked(args: &[&str]) -> Result<(), String> {
    let out = Command::new("systemctl")
        .args(args)
        .output()
        .map_err(|e| format!("systemctl {}: {e}", args.join(" ")))?;
    if !out.status.success() {
        let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
        if !out.stderr.is_empty() {
            if !combined.is_empty() {
                combined.push(' ');
            }
            combined.push_str(&String::from_utf8_lossy(&out.stderr));
        }
        return Err(format!(
            "systemctl {}: {} ({})",
            args.join(" "),
            out.status,
            combined.trim()
        ));
    }
    Ok(())
}

fn resolve_current_executable() -> Result<String, String> {
    let self_exe = std::env::current_exe().map_err(|e| format!("resolve executable: {e}"))?;
    let real_exe = fs::canonicalize(&self_exe)
        .map_err(|e| format!("eval symlinks for {:?}: {e}", self_exe))?;
    real_exe
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "helper executable path is not valid UTF-8".to_string())
}

fn write_and_activate_units(account: &UserAccount, verified_exe: &Path) -> Result<(), String> {
    if account.gid == 0 {
        return Err("refusing to bind helper socket to root group (gid 0)".into());
    }
    let verified_exe_str = verified_exe
        .to_str()
        .ok_or_else(|| "verified helper path is not valid UTF-8".to_string())?;

    let unit_dir = Path::new(SYSTEMD_UNIT_DIR);
    let socket_path = unit_dir.join(SOCKET_UNIT_NAME);
    let service_path = unit_dir.join(SERVICE_UNIT_NAME);
    check_existing_unit_owner(&service_path, account.uid)?;

    atomic_write_unit_file(&socket_path, &render_socket_unit(account.gid))?;
    atomic_write_unit_file(
        &service_path,
        &render_service_unit(verified_exe_str, account.uid, account.gid),
    )?;

    run_systemctl_checked(&["daemon-reload"])?;
    run_systemctl_checked(&["enable", SOCKET_UNIT_NAME])?;
    let _ = Command::new("systemctl")
        .args(["stop", SERVICE_UNIT_NAME])
        .status();
    let _ = Command::new("systemctl")
        .args(["reset-failed", SOCKET_UNIT_NAME, SERVICE_UNIT_NAME])
        .status();
    run_systemctl_checked(&["restart", SOCKET_UNIT_NAME])?;
    Ok(())
}

fn require_root(action: &str) -> Result<(), String> {
    if unsafe { libc::geteuid() } != 0 {
        return Err(format!("{action} requires root privileges"));
    }
    Ok(())
}

fn parse_core_arg_pair<'a>(name: &'a str, path: &'a str) -> Result<(&'a str, &'a str), String> {
    let core_name = name.trim();
    let core_path = path.trim();
    if !is_allowed_helper_core(core_name) {
        return Err(format!("unsupported core name {core_name:?}"));
    }
    if core_path.is_empty() {
        return Err(format!("core {core_name} requires a non-empty path"));
    }
    Ok((core_name, core_path))
}

pub fn run_install(args: &[String]) -> Result<(), String> {
    require_root("install")?;
    let core_to_stage = match args {
        [] => None,
        [flag, name, path] if flag == "--core" => Some(parse_core_arg_pair(name, path)?),
        _ => {
            return Err("usage: clash-party-helper install [--core <core-name> <core-path>]".into())
        }
    };

    let owner_uid = resolve_invoker_owner_uid()?;
    let account = lookup_user_account(owner_uid)?;
    if account.gid == 0 {
        return Err("refusing to bind helper socket to root group (gid 0)".into());
    }
    let service_path = Path::new(SYSTEMD_UNIT_DIR).join(SERVICE_UNIT_NAME);
    check_existing_unit_owner(&service_path, account.uid)?;

    let real_exe_str = resolve_current_executable()?;
    let target_helper_exe = match verify_trusted_binary(&real_exe_str, "/", 0) {
        Ok(verified) => verified,
        Err(_) => {
            let exe_file = File::open("/proc/self/exe")
                .map_err(|e| format!("open /proc/self/exe for staging: {e}"))?;
            let staged = stage_verified_elf_file(
                exe_file,
                BLESSED_STATE_DIR,
                None,
                BLESSED_HELPER_NAME,
                account.uid,
                0,
            )?;
            let staged_str = staged
                .to_str()
                .ok_or_else(|| "staged helper path is not valid UTF-8".to_string())?;
            verify_trusted_binary(staged_str, "/", 0)
                .map_err(|e| format!("staged helper verification failed: {e}"))?
        }
    };

    if let Some((core_name, core_path)) = core_to_stage {
        stage_verified_core_binary(core_path, core_name, BLESSED_STATE_DIR, account.uid, 0)?;
    }
    ensure_blessed_selinux_context()?;
    write_and_activate_units(&account, &target_helper_exe)
}

pub fn run_authorize_core(args: &[String]) -> Result<(), String> {
    require_root("authorize-core")?;
    let [name, path] = args else {
        return Err("usage: clash-party-helper authorize-core <core-name> <core-path>".into());
    };
    let (core_name, core_path) = parse_core_arg_pair(name, path)?;
    let owner_uid = resolve_invoker_owner_uid()?;
    let service_path = Path::new(SYSTEMD_UNIT_DIR).join(SERVICE_UNIT_NAME);
    check_existing_unit_owner(&service_path, owner_uid)?;
    stage_verified_core_binary(core_path, core_name, BLESSED_STATE_DIR, owner_uid, 0)?;
    ensure_blessed_selinux_context()?;
    Ok(())
}

pub fn run_refresh_unit(args: &[String]) -> Result<(), String> {
    if !args.is_empty() {
        return Err(format!("unknown refresh-unit flag {:?}", args[0]));
    }
    require_root("refresh-unit")?;
    let service_path = Path::new(SYSTEMD_UNIT_DIR).join(SERVICE_UNIT_NAME);
    if let Some(owner_uid) = read_installed_unit_owner_uid(&service_path)? {
        let account = lookup_user_account(owner_uid)?;
        let real_exe_str = resolve_current_executable()?;
        let verified_exe = verify_trusted_binary(&real_exe_str, "/", 0)
            .map_err(|e| format!("untrusted helper path: {e}"))?;
        write_and_activate_units(&account, &verified_exe)?;
    }
    Ok(())
}

pub fn run_uninstall(args: &[String]) -> Result<(), String> {
    if !args.is_empty() {
        return Err(format!("unknown uninstall flag {:?}", args[0]));
    }
    require_root("uninstall")?;
    let _ = Command::new("systemctl")
        .args(["disable", "--now", SOCKET_UNIT_NAME, SERVICE_UNIT_NAME])
        .status();
    let unit_dir = Path::new(SYSTEMD_UNIT_DIR);
    let _ = fs::remove_file(unit_dir.join(SOCKET_UNIT_NAME));
    let _ = fs::remove_file(unit_dir.join(SERVICE_UNIT_NAME));
    let _ = Command::new("systemctl").arg("daemon-reload").status();
    let _ = Command::new("systemctl")
        .args(["reset-failed", SOCKET_UNIT_NAME, SERVICE_UNIT_NAME])
        .status();
    cleanup_runtime_dir(HELPER_RUNTIME_DIR);
    cleanup_blessed_state(BLESSED_STATE_DIR);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn systemd_unit_rendering_and_cross_user_protection() {
        let sock_unit = render_socket_unit(1000);
        assert!(!sock_unit.contains("PartOf="));
        assert!(sock_unit.contains("SocketMode=0660"));
        assert!(sock_unit.contains("SocketGroup=1000"));

        let svc_unit = render_service_unit(r"/opt/clash party/100%/helper", 1000, 1000);
        assert!(!svc_unit.contains("RuntimeDirectory="));
        assert!(svc_unit.contains(r#"ExecStart="/opt/clash party/100%%/helper" serve"#));
        assert!(svc_unit.contains("UMask=0007"));
        assert!(svc_unit.contains("CLASH_PARTY_HELPER_IDLE_TIMEOUT=20s"));
        assert!(!svc_unit.contains("NoNewPrivileges="));
        assert!(!svc_unit.contains("CapabilityBoundingSet="));

        let pid = std::process::id();
        let seq = UNIT_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let unit_dir = std::env::temp_dir().join(format!("cph-unit-test-{pid}-{seq}"));
        fs::create_dir_all(&unit_dir).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(unit_dir.clone());

        let sock_file = unit_dir.join(SOCKET_UNIT_NAME);
        let svc_file = unit_dir.join(SERVICE_UNIT_NAME);
        atomic_write_unit_file(&sock_file, &sock_unit).unwrap();
        atomic_write_unit_file(&svc_file, &svc_unit).unwrap();

        let dir_str = unit_dir.to_str().unwrap();
        assert!(are_installed_units_up_to_date(
            dir_str,
            r"/opt/clash party/100%/helper",
            1000,
            1000
        ));
        assert!(!are_installed_units_up_to_date(
            dir_str,
            r"/opt/clash party/100%/helper",
            1000,
            1001
        ));

        atomic_write_unit_file(&svc_file, &format!("{svc_unit}NoNewPrivileges=yes\n")).unwrap();
        assert!(!are_installed_units_up_to_date(
            dir_str,
            r"/opt/clash party/100%/helper",
            1000,
            1000
        ));

        assert_eq!(
            read_installed_unit_owner_uid(&svc_file).unwrap(),
            Some(1000)
        );
        check_existing_unit_owner(&svc_file, 1000).unwrap();
        let cross_err = check_existing_unit_owner(&svc_file, 1001).unwrap_err();
        assert!(cross_err.contains("already_installed_for_other_user"));

        assert_eq!(
            parse_core_arg_pair("mihomo-smart", "/tmp/mihomo-smart").unwrap(),
            ("mihomo-smart", "/tmp/mihomo-smart")
        );
        assert!(parse_core_arg_pair("evil", "/tmp/x").is_err());
        assert!(parse_core_arg_pair("mihomo", "  ").is_err());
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
