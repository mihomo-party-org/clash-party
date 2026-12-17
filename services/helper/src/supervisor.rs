use crate::paths::{
    ensure_controller_socket_path, reclaim_directory_ownership, resolve_helper_core_path,
    unlink_controller_socket, verify_owner_directory, UserAccount,
};
use crate::protocol::{
    is_valid_session_id, now_rfc3339_utc, now_unix_millis, AttachRequest, AttachResponse,
    ControllerEndpoint, CoreEvent, DetachRequest, DetachResponse, HttpError, SessionInfo,
    StartRequest, StartResponse, StatusResponse, StopRequest, StopResponse,
};
use std::collections::VecDeque;
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

pub const MAX_LOG_LINE_BYTES: usize = 16 * 1024;
const SESSION_EVENT_LIMIT: usize = 1024;
const HELPER_LOG_LIMIT: usize = 200;

pub const STATE_IDLE: &str = "idle";
pub const STATE_RUNNING_ATTACHED: &str = "running_attached";
pub const STATE_RUNNING_DETACHED: &str = "running_detached";

pub struct DiagLogger {
    lines: Mutex<VecDeque<String>>,
}

impl DiagLogger {
    pub fn new() -> Self {
        Self {
            lines: Mutex::new(VecDeque::with_capacity(HELPER_LOG_LIMIT)),
        }
    }

    pub fn log(&self, msg: impl AsRef<str>) {
        let entry = format!("{} {}", now_rfc3339_utc(), msg.as_ref());
        eprintln!("{entry}");
        let mut guard = self.lines.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= HELPER_LOG_LIMIT {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    pub fn snapshot(&self) -> String {
        let guard = self.lines.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        for line in guard.iter() {
            out.push_str(line);
            out.push('\n');
        }
        out
    }
}

pub fn read_bounded_lines<R: Read, F: FnMut(&str)>(mut reader: R, max_len: usize, mut on_line: F) {
    let mut buf = [0u8; 4096];
    let mut line = Vec::with_capacity(512);

    let emit = |line_buf: &mut Vec<u8>, cb: &mut F| {
        let mut end = line_buf.len();
        if end > 0 && line_buf[end - 1] == b'\r' {
            end -= 1;
        }
        let text = String::from_utf8_lossy(&line_buf[..end]);
        cb(&text);
        line_buf.clear();
    };

    loop {
        let (n, read_err) = match reader.read(&mut buf) {
            Ok(0) => (0, true),
            Ok(n) => (n, false),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => (0, true),
        };

        let mut chunk = &buf[..n];
        while !chunk.is_empty() {
            let nl = chunk.iter().position(|&b| b == b'\n');
            let take = match nl {
                Some(idx) => &chunk[..idx],
                None => chunk,
            };
            let space = max_len.saturating_sub(line.len());
            if take.len() > space {
                line.extend_from_slice(&take[..space]);
                chunk = &chunk[space..];
                emit(&mut line, &mut on_line);
                continue;
            }
            line.extend_from_slice(take);
            if let Some(idx) = nl {
                chunk = &chunk[idx + 1..];
                emit(&mut line, &mut on_line);
            } else {
                if line.len() >= max_len {
                    emit(&mut line, &mut on_line);
                }
                chunk = &[];
            }
        }

        if read_err {
            if !line.is_empty() {
                emit(&mut line, &mut on_line);
            }
            return;
        }
    }
}

fn parse_proc_stat_start_time(content: &str, stat_path: &str) -> Result<u64, String> {
    let close_paren = content
        .rfind(')')
        .filter(|&idx| idx + 1 < content.len())
        .ok_or_else(|| format!("malformed {stat_path}"))?;
    let mut fields = content[close_paren + 1..].split_whitespace();
    let proc_state = fields.next().ok_or_else(|| format!("short {stat_path}"))?;
    if matches!(proc_state, "Z" | "X" | "x") {
        return Err(format!("process is zombie or dead ({proc_state})"));
    }
    // Field #22 (starttime) is index 19 after "(comm)"; index 0 was consumed by proc_state.
    let start_field = fields.nth(18).ok_or_else(|| format!("short {stat_path}"))?;
    start_field
        .parse::<u64>()
        .map_err(|e| format!("parse starttime in {stat_path}: {e}"))
}

pub fn read_process_start_time(pid: i32, expected_uid: u32) -> Result<u64, String> {
    if pid <= 0 {
        return Err(format!("invalid pid {pid}"));
    }
    let proc_dir = format!("/proc/{pid}");
    let meta = fs::metadata(&proc_dir).map_err(|e| format!("stat {proc_dir}: {e}"))?;
    if meta.uid() != expected_uid {
        return Err(format!(
            "process {pid} does not belong to uid {expected_uid}"
        ));
    }

    let stat_path = format!("{proc_dir}/stat");
    let content = fs::read_to_string(&stat_path).map_err(|e| format!("read {stat_path}: {e}"))?;
    parse_proc_stat_start_time(&content, &stat_path)
}

fn unix_signal_name(sig: i32) -> String {
    match sig {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGILL => "SIGILL".into(),
        libc::SIGTRAP => "SIGTRAP".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGBUS => "SIGBUS".into(),
        libc::SIGFPE => "SIGFPE".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGUSR1 => "SIGUSR1".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGUSR2 => "SIGUSR2".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGALRM => "SIGALRM".into(),
        libc::SIGTERM => "SIGTERM".into(),
        other => format!("SIG{other}"),
    }
}

struct SessionInner {
    pid: i32,
    state: &'static str,
    client_pid: i32,
    client_start_time: u64,
    next_seq: u64,
    events: VecDeque<CoreEvent>,
    reaped: bool,
    exited: bool,
    finished: bool,
}

pub struct CoreSession {
    pub session_id: String,
    pub core_name: String,
    pub started_at: String,
    pub controller: ControllerEndpoint,
    inner: Mutex<SessionInner>,
    cond: Condvar,
}

impl CoreSession {
    fn new(
        session_id: String,
        core_name: String,
        socket_path: String,
        client_pid: i32,
        client_start_time: u64,
    ) -> Self {
        Self {
            session_id,
            core_name,
            started_at: now_rfc3339_utc(),
            controller: ControllerEndpoint {
                endpoint_type: "unix".into(),
                socket_path: Some(socket_path),
            },
            inner: Mutex::new(SessionInner {
                pid: 0,
                state: STATE_RUNNING_ATTACHED,
                client_pid,
                client_start_time,
                next_seq: 0,
                events: VecDeque::with_capacity(128),
                reaped: false,
                exited: false,
                finished: false,
            }),
            cond: Condvar::new(),
        }
    }

    fn set_pid(&self, pid: i32) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.pid = pid;
    }

    fn pid(&self) -> i32 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).pid
    }

    fn push_event_locked(
        inner: &mut SessionInner,
        event_type: &str,
        line: Option<String>,
        code: Option<i32>,
        signal: Option<String>,
    ) {
        inner.next_seq += 1;
        let ev = CoreEvent {
            seq: inner.next_seq,
            ts: now_unix_millis(),
            event_type: event_type.into(),
            line,
            code,
            signal,
        };
        if inner.events.len() >= SESSION_EVENT_LIMIT {
            inner.events.pop_front();
        }
        inner.events.push_back(ev);
        if event_type == "exit" {
            inner.exited = true;
        }
    }

    fn append_event(
        &self,
        event_type: &str,
        line: Option<String>,
        code: Option<i32>,
        signal: Option<String>,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::push_event_locked(&mut inner, event_type, line, code, signal);
        self.cond.notify_all();
    }

    pub fn wake_subscribers(&self) {
        self.cond.notify_all();
    }

    fn signal(&self, sig: libc::c_int) -> Result<(), String> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.reaped || inner.exited || inner.pid <= 0 {
            return Ok(());
        }
        if unsafe { libc::kill(inner.pid, sig) } < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                return Ok(());
            }
            return Err(err.to_string());
        }
        Ok(())
    }

    fn wait_finished_timeout(&self, timeout: Duration) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.finished {
            return true;
        }
        let (guard, _) = self
            .cond
            .wait_timeout_while(inner, timeout, |st| !st.finished)
            .unwrap_or_else(|e| e.into_inner());
        guard.finished
    }

    pub fn current_seq(&self) -> u64 {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .next_seq
    }

    pub fn wait_events_or_wake(
        &self,
        cursor: u64,
        timeout: Duration,
    ) -> (Vec<CoreEvent>, u64, bool) {
        let collect = |st: &SessionInner| -> (Vec<CoreEvent>, u64, bool) {
            let mut next_cursor = cursor;
            let mut batch = Vec::new();
            for ev in &st.events {
                if ev.seq > cursor {
                    next_cursor = ev.seq;
                    batch.push(ev.clone());
                }
            }
            let done = st.exited && next_cursor >= st.next_seq;
            (batch, next_cursor, done)
        };

        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let initial = collect(&inner);
        if !initial.0.is_empty() || initial.2 || timeout.is_zero() {
            return initial;
        }
        let (inner, _) = self
            .cond
            .wait_timeout(inner, timeout)
            .unwrap_or_else(|e| e.into_inner());
        collect(&inner)
    }

    fn info(&self) -> (String, SessionInfo) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            inner.state.to_string(),
            SessionInfo {
                session_id: self.session_id.clone(),
                core_name: self.core_name.clone(),
                pid: inner.pid,
                started_at: self.started_at.clone(),
                controller: self.controller.clone(),
            },
        )
    }
}

#[derive(Clone)]
pub struct SupervisorConfig {
    pub helper_exe: String,
    pub trusted_root: String,
    pub trusted_uid: u32,
    pub run_dir: String,
    pub state_dir: String,
    pub unit_dir: String,
    pub owner: UserAccount,
    pub logger: Arc<DiagLogger>,
    pub stop_grace: Duration,
    pub kill_grace: Duration,
    pub watchdog_interval: Duration,
}

#[derive(Default)]
struct SupervisorState {
    active: Option<Arc<CoreSession>>,
    last: Option<Arc<CoreSession>>,
}

pub struct CoreSupervisor {
    pub cfg: SupervisorConfig,
    op_mu: Mutex<()>,
    state_mu: Mutex<SupervisorState>,
    on_state_change: OnceLock<Arc<dyn Fn() + Send + Sync>>,
}

impl CoreSupervisor {
    pub fn new(mut cfg: SupervisorConfig) -> Arc<Self> {
        if cfg.stop_grace.is_zero() {
            cfg.stop_grace = Duration::from_secs(2);
        }
        if cfg.kill_grace.is_zero() {
            cfg.kill_grace = Duration::from_secs(1);
        }
        if cfg.watchdog_interval.is_zero() {
            cfg.watchdog_interval = Duration::from_secs(2);
        }
        Arc::new(Self {
            cfg,
            op_mu: Mutex::new(()),
            state_mu: Mutex::new(SupervisorState::default()),
            on_state_change: OnceLock::new(),
        })
    }

    pub fn set_on_state_change(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.on_state_change.set(cb);
    }

    fn notify_state_change(&self) {
        if let Some(cb) = self.on_state_change.get() {
            cb();
        }
    }

    pub fn is_idle(&self) -> bool {
        self.state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .is_none()
    }

    pub fn status(&self) -> StatusResponse {
        let sess = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clone();
        match sess {
            None => StatusResponse {
                state: STATE_IDLE.into(),
                session: None,
            },
            Some(s) => {
                let (state, info) = s.info();
                StatusResponse {
                    state,
                    session: Some(info),
                }
            }
        }
    }

    pub fn find_session(&self, session_id: &str) -> Option<Arc<CoreSession>> {
        let state = self.state_mu.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(active) = &state.active {
            if active.session_id == session_id {
                return Some(Arc::clone(active));
            }
        }
        if let Some(last) = &state.last {
            if last.session_id == session_id {
                return Some(Arc::clone(last));
            }
        }
        None
    }

    pub fn wake_all_sessions(&self) {
        let (active, last) = {
            let state = self.state_mu.lock().unwrap_or_else(|e| e.into_inner());
            (state.active.clone(), state.last.clone())
        };
        if let Some(a) = active {
            a.wake_subscribers();
        }
        if let Some(l) = last {
            l.wake_subscribers();
        }
    }

    pub fn start(self: &Arc<Self>, req: StartRequest) -> Result<StartResponse, HttpError> {
        if !is_valid_session_id(&req.session_id) {
            return Err(HttpError::new(
                400,
                "invalid_request",
                "sessionId must be 32 lowercase hex characters",
            ));
        }
        let client_start =
            read_process_start_time(req.client_pid, self.cfg.owner.uid).map_err(|e| {
                HttpError::new(400, "invalid_request", format!("invalid clientPid: {e}"))
            })?;
        let core_path = resolve_helper_core_path(
            &self.cfg.helper_exe,
            &self.cfg.state_dir,
            &req.core_name,
            &self.cfg.trusted_root,
            self.cfg.trusted_uid,
        )?;
        let work_dir = verify_owner_directory(&req.work_dir, self.cfg.owner.uid)
            .map_err(|e| HttpError::new(400, "invalid_request", format!("invalid workDir: {e}")))?;
        let safe_path = if req.safe_path.is_empty() {
            None
        } else {
            Some(
                verify_owner_directory(&req.safe_path, self.cfg.owner.uid).map_err(|e| {
                    HttpError::new(400, "invalid_request", format!("invalid safePath: {e}"))
                })?,
            )
        };

        let _op_guard = self.op_mu.lock().unwrap_or_else(|e| e.into_inner());

        let prev = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clone();
        if let Some(prev_sess) = prev {
            self.stop_session(&prev_sess, false)
                .map_err(|e| HttpError::new(500, "core_stop_failed", e))?;
        }

        let sock_path = ensure_controller_socket_path(
            &self.cfg.run_dir,
            self.cfg.owner.uid,
            self.cfg.owner.gid,
            &req.session_id,
        )
        .map_err(|e| HttpError::new(500, "process_launch_failed", e))?;
        let sock_str = sock_path
            .to_str()
            .ok_or_else(|| HttpError::new(500, "process_launch_failed", "non-UTF8 socket path"))?
            .to_string();
        let work_str = work_dir
            .to_str()
            .ok_or_else(|| HttpError::new(400, "invalid_request", "non-UTF8 workDir"))?
            .to_string();

        let sess = Arc::new(CoreSession::new(
            req.session_id.clone(),
            req.core_name.clone(),
            sock_str.clone(),
            req.client_pid,
            client_start,
        ));
        let safe_str = safe_path
            .as_ref()
            .and_then(|p| p.to_str())
            .map(str::to_string);
        let env =
            build_sanitized_core_env(&self.cfg.owner, safe_str.as_deref(), &req.age_secret_key);
        let args = vec![
            "-d".to_string(),
            work_str,
            "-ext-ctl-unix".to_string(),
            sock_str,
        ];

        let (started_tx, started_rx) = mpsc::sync_channel::<Result<i32, String>>(1);
        let sup_clone = Arc::clone(self);
        let sess_clone = Arc::clone(&sess);
        std::thread::spawn(move || {
            sup_clone.run_locked_process(
                sess_clone, core_path, args, work_dir, safe_path, env, started_tx,
            );
        });

        let pid = match started_rx.recv() {
            Ok(Ok(pid)) => pid,
            Ok(Err(err)) => {
                let _ = unlink_controller_socket(
                    &self.cfg.run_dir,
                    self.cfg.owner.uid,
                    &req.session_id,
                );
                return Err(HttpError::with_detail(
                    500,
                    "process_launch_failed",
                    err.clone(),
                    "osError",
                    err,
                ));
            }
            Err(_) => {
                let _ = unlink_controller_socket(
                    &self.cfg.run_dir,
                    self.cfg.owner.uid,
                    &req.session_id,
                );
                return Err(HttpError::new(
                    500,
                    "process_launch_failed",
                    "core wait thread terminated before spawn",
                ));
            }
        };

        let already_finished = {
            let mut state = self.state_mu.lock().unwrap_or_else(|e| e.into_inner());
            let inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
            let finished = inner.finished;
            if !finished {
                state.active = Some(Arc::clone(&sess));
            }
            state.last = Some(Arc::clone(&sess));
            finished
        };
        self.notify_state_change();

        if !already_finished {
            let sup_watch = Arc::clone(self);
            let sess_watch = Arc::clone(&sess);
            std::thread::spawn(move || {
                sup_watch.watch_client_process(sess_watch);
            });
        }
        self.cfg.logger.log(format!(
            "started core={} pid={pid} session={}",
            req.core_name, req.session_id
        ));

        Ok(StartResponse {
            session_id: sess.session_id.clone(),
            pid,
            controller: sess.controller.clone(),
        })
    }

    fn reclaim_work_dirs(&self, work_dir: &Path, safe_path: Option<&Path>) {
        reclaim_directory_ownership(work_dir, self.cfg.owner.uid, self.cfg.owner.gid);
        if let Some(sp) = safe_path {
            if sp != work_dir {
                reclaim_directory_ownership(sp, self.cfg.owner.uid, self.cfg.owner.gid);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_locked_process(
        &self,
        sess: Arc<CoreSession>,
        core_path: std::path::PathBuf,
        args: Vec<String>,
        work_dir: std::path::PathBuf,
        safe_path: Option<std::path::PathBuf>,
        env: Vec<(String, String)>,
        started_tx: mpsc::SyncSender<Result<i32, String>>,
    ) {
        self.reclaim_work_dirs(&work_dir, safe_path.as_deref());

        let parent_euid = unsafe { libc::geteuid() };
        let parent_pid = unsafe { libc::getpid() };
        let parent_tid = unsafe { libc::syscall(libc::SYS_gettid) };
        let owner_gid = self.cfg.owner.gid;

        let mut cmd = Command::new(&core_path);
        cmd.args(&args)
            .current_dir(&work_dir)
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        unsafe {
            cmd.pre_exec(move || {
                if parent_euid == 0 {
                    // Run mihomo with root euid (satisfying systemd-resolved Polkit, sysctls,
                    // nftables, and strict find-process) while setting primary GID to owner_gid
                    // under UMask=0007 so the controller socket is owner-accessible.
                    if libc::setgroups(0, std::ptr::null()) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if libc::setgid(owner_gid) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if libc::setuid(0) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                if libc::prctl(
                    libc::PR_SET_PDEATHSIG,
                    libc::SIGTERM as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                ) < 0
                {
                    return Err(io::Error::last_os_error());
                }
                // PR_SET_PDEATHSIG watches the creator OS thread; verify neither parent process
                // nor creator thread exited in the fork..prctl window.
                if libc::getppid() != parent_pid
                    || (parent_tid > 0
                        && libc::syscall(
                            libc::SYS_tgkill,
                            parent_pid as libc::c_long,
                            parent_tid,
                            0 as libc::c_long,
                        ) < 0)
                {
                    libc::_exit(1);
                }
                Ok(())
            });
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = started_tx.send(Err(e.to_string()));
                return;
            }
        };

        let pid = child.id() as i32;
        sess.set_pid(pid);
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let _ = started_tx.send(Ok(pid));

        let cancel_reclaim = Arc::new((Mutex::new(false), Condvar::new()));
        let cancel_reclaim_bg = Arc::clone(&cancel_reclaim);

        let wait_status = std::thread::scope(|scope| {
            let reclaim_handle = scope.spawn(|| {
                let (lock, cvar) = &*cancel_reclaim_bg;
                let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                let (guard, _) = cvar
                    .wait_timeout_while(guard, Duration::from_secs(2), |cancelled| !*cancelled)
                    .unwrap_or_else(|e| e.into_inner());
                if !*guard {
                    drop(guard);
                    self.reclaim_work_dirs(&work_dir, safe_path.as_deref());
                }
            });

            let out_handle = stdout_pipe.map(|pipe| {
                let sess_ref = &sess;
                scope.spawn(move || {
                    read_bounded_lines(pipe, MAX_LOG_LINE_BYTES, |line| {
                        sess_ref.append_event("stdout", Some(line.to_string()), None, None);
                    });
                })
            });
            let err_handle = stderr_pipe.map(|pipe| {
                let sess_ref = &sess;
                scope.spawn(move || {
                    read_bounded_lines(pipe, MAX_LOG_LINE_BYTES, |line| {
                        sess_ref.append_event("stderr", Some(line.to_string()), None, None);
                    });
                })
            });

            if let Some(h) = out_handle {
                let _ = h.join();
            }
            if let Some(h) = err_handle {
                let _ = h.join();
            }

            let status = wait_and_reap_child(&mut child, &sess);

            {
                let (lock, cvar) = &*cancel_reclaim;
                let mut cancelled = lock.lock().unwrap_or_else(|e| e.into_inner());
                *cancelled = true;
                cvar.notify_all();
            }
            let _ = reclaim_handle.join();
            status
        });

        let (code, signal) = match &wait_status {
            Ok(status) => {
                if let Some(sig) = status.signal() {
                    (None, Some(unix_signal_name(sig)))
                } else {
                    (Some(status.code().unwrap_or(1)), None)
                }
            }
            Err(_) => (Some(1), None),
        };

        let _ = unlink_controller_socket(&self.cfg.run_dir, self.cfg.owner.uid, &sess.session_id);
        self.reclaim_work_dirs(&work_dir, safe_path.as_deref());

        {
            let mut state = self.state_mu.lock().unwrap_or_else(|e| e.into_inner());
            let mut inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
            CoreSession::push_event_locked(&mut inner, "exit", None, code, signal);
            if state
                .active
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, &sess))
            {
                state.active = None;
            }
            inner.finished = true;
            sess.cond.notify_all();
        }

        self.notify_state_change();
        self.cfg.logger.log(format!(
            "core exited pid={pid} session={} status={wait_status:?}",
            sess.session_id
        ));
    }

    fn watch_client_process(&self, sess: Arc<CoreSession>) {
        let interval = self.cfg.watchdog_interval;
        loop {
            if sess.wait_finished_timeout(interval) {
                return;
            }
            let (state, client_pid, expected_start) = {
                let inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
                if inner.finished {
                    return;
                }
                (inner.state, inner.client_pid, inner.client_start_time)
            };
            if state != STATE_RUNNING_ATTACHED {
                continue;
            }
            let alive = read_process_start_time(client_pid, self.cfg.owner.uid)
                .is_ok_and(|got| got == expected_start);
            if !alive && self.stop_if_still_attached_to_client(&sess, client_pid, expected_start) {
                return;
            }
        }
    }

    fn stop_if_still_attached_to_client(
        &self,
        sess: &Arc<CoreSession>,
        client_pid: i32,
        expected_start: u64,
    ) -> bool {
        let _op_guard = self.op_mu.lock().unwrap_or_else(|e| e.into_inner());

        let is_active = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .as_ref()
            .is_some_and(|a| Arc::ptr_eq(a, sess));
        if !is_active {
            return true;
        }

        let still_attached = {
            let inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.state == STATE_RUNNING_ATTACHED
                && inner.client_pid == client_pid
                && inner.client_start_time == expected_start
        };
        if !still_attached {
            return false;
        }

        self.cfg.logger.log(format!(
            "attached client pid={client_pid} disappeared; stopping session={}",
            sess.session_id
        ));
        if let Err(err) = self.stop_session(sess, false) {
            self.cfg.logger.log(format!(
                "failed to stop orphaned session={} pid={}: {err}",
                sess.session_id,
                sess.pid()
            ));
            return false;
        }
        true
    }

    pub fn stop(&self, req: StopRequest) -> Result<StopResponse, HttpError> {
        if !is_valid_session_id(&req.session_id) {
            return Err(HttpError::new(
                400,
                "invalid_request",
                "sessionId must be 32 lowercase hex characters",
            ));
        }

        let _op_guard = self.op_mu.lock().unwrap_or_else(|e| e.into_inner());

        let sess = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clone();
        let Some(sess) = sess else {
            return Ok(StopResponse {
                session_id: Some(req.session_id),
                stopped: false,
                reason: Some("not_running".into()),
            });
        };
        if sess.session_id != req.session_id {
            return Err(HttpError::new(
                409,
                "session_mismatch",
                "active session does not match sessionId",
            ));
        }
        self.stop_session(&sess, req.force)
            .map_err(|e| HttpError::new(500, "core_stop_failed", e))?;
        Ok(StopResponse {
            session_id: Some(req.session_id),
            stopped: true,
            reason: None,
        })
    }

    pub fn detach(&self, req: DetachRequest) -> Result<DetachResponse, HttpError> {
        if !is_valid_session_id(&req.session_id) {
            return Err(HttpError::new(
                400,
                "invalid_request",
                "sessionId must be 32 lowercase hex characters",
            ));
        }

        let _op_guard = self.op_mu.lock().unwrap_or_else(|e| e.into_inner());

        let sess = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clone();
        let Some(sess) = sess.filter(|s| s.session_id == req.session_id) else {
            return Err(HttpError::new(
                409,
                "session_mismatch",
                "active session does not match sessionId",
            ));
        };

        let pid = {
            let mut inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.reaped || inner.exited || inner.finished {
                return Err(HttpError::new(
                    409,
                    "session_mismatch",
                    "active session does not match sessionId",
                ));
            }
            inner.state = STATE_RUNNING_DETACHED;
            inner.pid
        };
        self.cfg
            .logger
            .log(format!("detached session={} pid={pid}", sess.session_id));
        Ok(DetachResponse {
            session_id: sess.session_id.clone(),
            state: STATE_RUNNING_DETACHED.into(),
        })
    }

    pub fn attach(&self, req: AttachRequest) -> Result<AttachResponse, HttpError> {
        if !is_valid_session_id(&req.session_id) {
            return Err(HttpError::new(
                400,
                "invalid_request",
                "sessionId must be 32 lowercase hex characters",
            ));
        }
        let client_start =
            read_process_start_time(req.client_pid, self.cfg.owner.uid).map_err(|e| {
                HttpError::new(400, "invalid_request", format!("invalid clientPid: {e}"))
            })?;

        let _op_guard = self.op_mu.lock().unwrap_or_else(|e| e.into_inner());

        let sess = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clone();
        let Some(sess) = sess.filter(|s| s.session_id == req.session_id) else {
            return Err(HttpError::new(
                409,
                "session_mismatch",
                "active session does not match sessionId",
            ));
        };

        let (pid, last_seq) = {
            let mut inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.reaped || inner.exited || inner.finished {
                return Err(HttpError::new(
                    409,
                    "session_mismatch",
                    "active session does not match sessionId",
                ));
            }
            inner.client_pid = req.client_pid;
            inner.client_start_time = client_start;
            inner.state = STATE_RUNNING_ATTACHED;
            (inner.pid, inner.next_seq)
        };
        self.cfg.logger.log(format!(
            "attached session={} pid={pid} clientPid={}",
            sess.session_id, req.client_pid
        ));

        Ok(AttachResponse {
            session_id: sess.session_id.clone(),
            pid,
            controller: sess.controller.clone(),
            state: STATE_RUNNING_ATTACHED.into(),
            last_seq,
        })
    }

    pub fn shutdown(&self) {
        let _op_guard = self.op_mu.lock().unwrap_or_else(|e| e.into_inner());
        let sess = self
            .state_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clone();
        if let Some(s) = sess {
            let _ = self.stop_session(&s, false);
        }
    }

    fn stop_session(&self, sess: &CoreSession, force: bool) -> Result<(), String> {
        let pid = sess.pid();
        if !force {
            match sess.signal(libc::SIGTERM) {
                Ok(()) => {
                    if sess.wait_finished_timeout(self.cfg.stop_grace) {
                        return Ok(());
                    }
                }
                Err(err) => {
                    self.cfg.logger.log(format!(
                        "SIGTERM failed for pid={pid}: {err}; escalating to SIGKILL"
                    ));
                }
            }
        }

        if let Err(err) = sess.signal(libc::SIGKILL) {
            self.cfg
                .logger
                .log(format!("SIGKILL failed for pid={pid}: {err}"));
            return Err(format!("failed to SIGKILL core pid {pid}: {err}"));
        }
        if sess.wait_finished_timeout(self.cfg.kill_grace) {
            return Ok(());
        }
        Err(format!("core pid {pid} did not exit after SIGKILL"))
    }
}

fn wait_and_reap_child(
    child: &mut std::process::Child,
    sess: &CoreSession,
) -> io::Result<std::process::ExitStatus> {
    let pid = child.id() as libc::id_t;
    loop {
        let mut siginfo: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                pid,
                &mut siginfo,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if rc == 0 {
            let mut inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.reaped = true;
            return child.wait();
        }
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        let status = child.wait();
        let mut inner = sess.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.reaped = true;
        return status;
    }
}

fn build_sanitized_core_env(
    owner: &UserAccount,
    safe_path: Option<&str>,
    age_secret_key: &str,
) -> Vec<(String, String)> {
    let mut env = vec![
        ("HOME".into(), owner.home_dir.clone()),
        ("USER".into(), owner.username.clone()),
        ("LOGNAME".into(), owner.username.clone()),
        (
            "PATH".into(),
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into(),
        ),
    ];
    if let Some(sp) = safe_path.filter(|s| !s.is_empty()) {
        env.push(("SAFE_PATHS".into(), sp.to_string()));
    }
    let trimmed_age = age_secret_key.trim();
    if !trimmed_age.is_empty() {
        env.push(("CLASH_AGE_SECRET_KEY".into(), trimmed_age.to_string()));
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_bounded_lines_splits_and_strips_cr() {
        let input = format!("alpha\r\nbeta\n{}\ntail-without-nl", "x".repeat(20));
        let mut got = Vec::new();
        read_bounded_lines(input.as_bytes(), 8, |line| got.push(line.to_string()));
        assert_eq!(
            got,
            vec!["alpha", "beta", "xxxxxxxx", "xxxxxxxx", "xxxx", "tail-wit", "hout-nl"]
        );
    }

    #[test]
    fn process_start_time_checks_owner_uid() {
        let pid = std::process::id() as i32;
        let uid = unsafe { libc::getuid() };
        let start = read_process_start_time(pid, uid).unwrap();
        assert!(start > 0);
        assert!(read_process_start_time(pid, uid.wrapping_add(1)).is_err());
        assert!(read_process_start_time(0, uid).is_err());

        let sample_running =
            "42 (clash party) S 1 42 42 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654321 0 0";
        assert_eq!(
            parse_proc_stat_start_time(sample_running, "/proc/42/stat").unwrap(),
            987_654_321
        );
        let sample_zombie =
            "42 (clash party) Z 1 42 42 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654321 0 0";
        assert!(parse_proc_stat_start_time(sample_zombie, "/proc/42/stat").is_err());
    }
}
