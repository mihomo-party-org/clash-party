use crate::paths::{
    fstat_fd, lookup_user_account, verify_trusted_binary, UserAccount, BLESSED_STATE_DIR,
};
use crate::protocol::{
    decode_json_body, is_valid_session_id, parse_duration_str, AttachRequest, DetachRequest,
    HttpError, PingResponse, StartRequest, StopRequest, MAX_JSON_BODY_SIZE, PROTOCOL_HEADER,
    PROTOCOL_VERSION,
};
use crate::supervisor::{CoreSession, CoreSupervisor, DiagLogger, SupervisorConfig};
use crate::systemd::{are_installed_units_up_to_date, HELPER_RUNTIME_DIR, SYSTEMD_UNIT_DIR};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const SYSTEMD_LISTEN_FDS_START: RawFd = 3;
const MAX_HEADER_BYTES: usize = 16 * 1024;

static SIGNAL_WAKE_FD: AtomicI32 = AtomicI32::new(-1);
static RECEIVED_SIGNAL: AtomicI32 = AtomicI32::new(0);

extern "C" fn handle_termination_signal(sig: libc::c_int) {
    RECEIVED_SIGNAL.store(sig, Ordering::Relaxed);
    let fd = SIGNAL_WAKE_FD.load(Ordering::Relaxed);
    if fd >= 0 {
        unsafe {
            let errno_ptr = libc::__errno_location();
            let saved_errno = *errno_ptr;
            let _ = libc::write(fd, b"S".as_ptr().cast(), 1);
            *errno_ptr = saved_errno;
        }
    }
}

struct SignalInstallGuard;

impl SignalInstallGuard {
    fn install(wake_write_fd: RawFd) -> Self {
        RECEIVED_SIGNAL.store(0, Ordering::Relaxed);
        SIGNAL_WAKE_FD.store(wake_write_fd, Ordering::SeqCst);
        unsafe {
            let mut sa: libc::sigaction = std::mem::zeroed();
            sa.sa_sigaction = handle_termination_signal as *const () as libc::sighandler_t;
            sa.sa_flags = libc::SA_RESTART;
            libc::sigemptyset(&mut sa.sa_mask);
            libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
            libc::sigaction(libc::SIGINT, &sa, std::ptr::null_mut());
        }
        Self
    }
}

impl Drop for SignalInstallGuard {
    fn drop(&mut self) {
        SIGNAL_WAKE_FD.store(-1, Ordering::SeqCst);
    }
}

struct WakeupPipe {
    read_fd: OwnedFd,
    write_fd: OwnedFd,
}

impl WakeupPipe {
    fn new() -> Result<Self, String> {
        let mut fds = [-1; 2];
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } < 0 {
            return Err(format!("pipe2: {}", io::Error::last_os_error()));
        }
        Ok(unsafe {
            Self {
                read_fd: OwnedFd::from_raw_fd(fds[0]),
                write_fd: OwnedFd::from_raw_fd(fds[1]),
            }
        })
    }

    fn wake(&self, tag: u8) {
        let buf = [tag];
        unsafe {
            let _ = libc::write(self.write_fd.as_raw_fd(), buf.as_ptr().cast(), 1);
        }
    }

    fn drain(&self) {
        let mut buf = [0u8; 32];
        loop {
            let n =
                unsafe { libc::read(self.read_fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
        }
    }
}

pub fn verify_unix_peer_uid(stream: &UnixStream, expected_uid: u32) -> bool {
    let mut cred = libc::ucred {
        pid: 0,
        uid: u32::MAX,
        gid: u32::MAX,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    rc == 0
        && len == std::mem::size_of::<libc::ucred>() as libc::socklen_t
        && cred.uid == expected_uid
}

pub fn adopt_systemd_unix_listener() -> Result<UnixListener, String> {
    let expected_pid = std::process::id().to_string();
    let listen_pid = std::env::var("LISTEN_PID").unwrap_or_default();
    if listen_pid != expected_pid {
        return Err("LISTEN_PID does not match current pid".into());
    }
    let listen_fds = std::env::var("LISTEN_FDS").unwrap_or_default();
    if listen_fds != "1" {
        return Err(format!("expected LISTEN_FDS=1, got {listen_fds:?}"));
    }

    let st = fstat_fd(SYSTEMD_LISTEN_FDS_START)
        .map_err(|e| format!("fstat systemd fd {SYSTEMD_LISTEN_FDS_START}: {e}"))?;
    if (st.st_mode & libc::S_IFMT) != libc::S_IFSOCK {
        return Err(format!(
            "systemd fd {SYSTEMD_LISTEN_FDS_START} is not a socket"
        ));
    }

    let mut addr: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let mut addr_len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockname(
            SYSTEMD_LISTEN_FDS_START,
            (&mut addr as *mut libc::sockaddr_storage).cast(),
            &mut addr_len,
        )
    };
    if rc < 0 || addr.ss_family != libc::AF_UNIX as libc::sa_family_t {
        return Err("systemd listener is not an AF_UNIX socket".into());
    }

    let flags = unsafe { libc::fcntl(SYSTEMD_LISTEN_FDS_START, libc::F_GETFD) };
    if flags < 0
        || unsafe {
            libc::fcntl(
                SYSTEMD_LISTEN_FDS_START,
                libc::F_SETFD,
                flags | libc::FD_CLOEXEC,
            )
        } < 0
    {
        return Err(format!(
            "set FD_CLOEXEC on systemd socket: {}",
            io::Error::last_os_error()
        ));
    }

    Ok(unsafe { UnixListener::from_raw_fd(SYSTEMD_LISTEN_FDS_START) })
}

pub fn listen_dev_unix_socket(sock_path: &Path) -> Result<UnixListener, String> {
    if let Some(parent) = sock_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {:?}: {e}", parent))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o755));
    }
    let _ = fs::remove_file(sock_path);
    let listener =
        UnixListener::bind(sock_path).map_err(|e| format!("bind {:?}: {e}", sock_path))?;
    fs::set_permissions(sock_path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod {:?}: {e}", sock_path))?;
    Ok(listener)
}

struct IdleState {
    active_conns: usize,
    shutting_down: bool,
    timer_stopped: bool,
    generation: u64,
    idle_since: Option<Instant>,
}

pub struct HelperServer {
    version: String,
    owner: UserAccount,
    pub supervisor: Arc<CoreSupervisor>,
    logger: Arc<DiagLogger>,
    idle_timeout: Duration,
    idle_mu: Mutex<IdleState>,
    idle_cond: Condvar,
    stream_cancelled: AtomicBool,
    wakeup: WakeupPipe,
}

struct ConnGuard(Arc<HelperServer>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.end_connection();
    }
}

enum RouteOutcome {
    Json(u16, Vec<u8>),
    Text(u16, String),
    StreamEvents { sess: Arc<CoreSession>, cursor: u64 },
}

struct ParsedRequest {
    method: String,
    path: String,
    query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl HelperServer {
    pub fn new(
        version: impl Into<String>,
        owner: UserAccount,
        mut sup_cfg: SupervisorConfig,
        idle_timeout: Duration,
        logger: Arc<DiagLogger>,
    ) -> Result<Arc<Self>, String> {
        sup_cfg.owner = owner.clone();
        sup_cfg.logger = Arc::clone(&logger);
        let supervisor = CoreSupervisor::new(sup_cfg);
        let wakeup = WakeupPipe::new()?;

        let srv = Arc::new(Self {
            version: version.into(),
            owner,
            supervisor: Arc::clone(&supervisor),
            logger,
            idle_timeout,
            idle_mu: Mutex::new(IdleState {
                active_conns: 0,
                shutting_down: false,
                timer_stopped: false,
                generation: 0,
                idle_since: None,
            }),
            idle_cond: Condvar::new(),
            stream_cancelled: AtomicBool::new(false),
            wakeup,
        });

        let weak_srv = Arc::downgrade(&srv);
        supervisor.set_on_state_change(Arc::new(move || {
            if let Some(s) = weak_srv.upgrade() {
                s.refresh_idle_timer();
            }
        }));

        srv.refresh_idle_timer();
        if !idle_timeout.is_zero() {
            let timer_srv = Arc::clone(&srv);
            std::thread::spawn(move || timer_srv.run_idle_timer_loop());
        }

        Ok(srv)
    }

    fn run_idle_timer_loop(&self) {
        let mut guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if guard.shutting_down || guard.timer_stopped {
                return;
            }
            let Some(since) = guard.idle_since else {
                guard = self
                    .idle_cond
                    .wait(guard)
                    .unwrap_or_else(|e| e.into_inner());
                continue;
            };
            let gen = guard.generation;
            let elapsed = since.elapsed();
            if elapsed < self.idle_timeout {
                let remaining = self.idle_timeout - elapsed;
                let (next_guard, _) = self
                    .idle_cond
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                guard = next_guard;
                continue;
            }
            if guard.generation == gen
                && !guard.shutting_down
                && guard.active_conns == 0
                && self.supervisor.is_idle()
            {
                guard.shutting_down = true;
                self.idle_cond.notify_all();
                drop(guard);
                self.logger.log(format!(
                    "idle timeout ({:?}) reached; shutting down",
                    self.idle_timeout
                ));
                self.cancel_streams_and_wake(b'I');
                return;
            }
            guard.idle_since = None;
        }
    }

    pub fn stop(&self) {
        {
            let mut guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutting_down = true;
            guard.timer_stopped = true;
            self.idle_cond.notify_all();
        }
        self.cancel_streams_and_wake(b'X');
    }

    fn cancel_streams_and_wake(&self, tag: u8) {
        self.stream_cancelled.store(true, Ordering::SeqCst);
        self.supervisor.wake_all_sessions();
        self.wakeup.wake(tag);
    }

    fn is_stream_cancelled(&self) -> bool {
        self.stream_cancelled.load(Ordering::Relaxed)
    }

    fn track_connection(self: &Arc<Self>) -> ConnGuard {
        let mut guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_conns += 1;
        guard.generation += 1;
        guard.idle_since = None;
        self.idle_cond.notify_all();
        ConnGuard(Arc::clone(self))
    }

    fn end_connection(&self) {
        let mut guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_conns = guard.active_conns.saturating_sub(1);
        self.arm_idle_locked(&mut guard);
        self.idle_cond.notify_all();
    }

    fn is_shutting_down(&self) -> bool {
        self.idle_mu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .shutting_down
    }

    fn refresh_idle_timer(&self) {
        let mut guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
        self.arm_idle_locked(&mut guard);
        self.idle_cond.notify_all();
    }

    fn arm_idle_locked(&self, guard: &mut IdleState) {
        if self.idle_timeout.is_zero() || guard.shutting_down {
            return;
        }
        guard.generation += 1;
        if guard.active_conns == 0 && self.supervisor.is_idle() {
            guard.idle_since = Some(Instant::now());
        } else {
            guard.idle_since = None;
        }
    }

    #[cfg(test)]
    fn wait_for_idle_shutdown(&self, timeout: Duration) -> bool {
        let guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
        let (guard, _) = self
            .idle_cond
            .wait_timeout_while(guard, timeout, |st| !st.shutting_down)
            .unwrap_or_else(|e| e.into_inner());
        guard.shutting_down
    }

    pub fn serve(self: &Arc<Self>, listener: UnixListener) -> Result<(), String> {
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("set listener nonblocking: {e}"))?;
        let _sig_guard = SignalInstallGuard::install(self.wakeup.write_fd.as_raw_fd());

        let mut poll_fds = [
            libc::pollfd {
                fd: listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: self.wakeup.read_fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let mut serve_err: Option<String> = None;

        loop {
            if self
                .idle_mu
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .shutting_down
            {
                break;
            }

            let rc =
                unsafe { libc::poll(poll_fds.as_mut_ptr(), poll_fds.len() as libc::nfds_t, -1) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                serve_err = Some(format!("poll listener: {err}"));
                break;
            }

            if poll_fds[1].revents & libc::POLLIN != 0 {
                self.wakeup.drain();
                let sig = RECEIVED_SIGNAL.swap(0, Ordering::Relaxed);
                if sig != 0 {
                    self.logger
                        .log(format!("received signal {sig}; shutting down"));
                }
                self.stop();
                break;
            }

            if poll_fds[0].revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
                break;
            }

            if poll_fds[0].revents & libc::POLLIN != 0 {
                loop {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            if !verify_unix_peer_uid(&stream, self.owner.uid) {
                                self.logger
                                    .log("rejected unix connection from non-owner peer");
                                drop(stream);
                                continue;
                            }
                            let conn_guard = self.track_connection();
                            let srv = Arc::clone(self);
                            std::thread::spawn(move || {
                                srv.handle_connection_with_guard(stream, conn_guard);
                            });
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(e)
                            if matches!(
                                e.kind(),
                                io::ErrorKind::Interrupted | io::ErrorKind::ConnectionAborted
                            ) =>
                        {
                            continue
                        }
                        Err(e) => {
                            if !self
                                .idle_mu
                                .lock()
                                .unwrap_or_else(|err| err.into_inner())
                                .shutting_down
                            {
                                serve_err = Some(format!("accept unix socket: {e}"));
                            }
                            break;
                        }
                    }
                }
                if serve_err.is_some() {
                    break;
                }
            }
        }

        self.stop();
        {
            let guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
            let _ = self
                .idle_cond
                .wait_timeout_while(guard, Duration::from_millis(500), |st| st.active_conns > 0);
        }
        self.supervisor.shutdown();

        match serve_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    #[cfg(test)]
    fn handle_connection(self: &Arc<Self>, stream: UnixStream) {
        let conn_guard = self.track_connection();
        self.handle_connection_with_guard(stream, conn_guard);
    }

    fn handle_connection_with_guard(&self, mut stream: UnixStream, _conn_guard: ConnGuard) {
        let req = match read_http_request(&mut stream) {
            Ok(Some(req)) => req,
            Ok(None) => return,
            Err(http_err) => {
                let _ = write_error_response(&mut stream, &http_err);
                return;
            }
        };

        if self.is_shutting_down() {
            let err = HttpError::new(503, "shutting_down", "helper is shutting down");
            let _ = write_error_response(&mut stream, &err);
            return;
        }

        match self.dispatch_request(&req) {
            Ok(RouteOutcome::Json(status, body)) => {
                let _ = write_http_response(
                    &mut stream,
                    status,
                    "application/json; charset=utf-8",
                    &body,
                );
            }
            Ok(RouteOutcome::Text(status, text)) => {
                let _ = write_http_response(
                    &mut stream,
                    status,
                    "text/plain; charset=utf-8",
                    text.as_bytes(),
                );
            }
            Ok(RouteOutcome::StreamEvents { sess, cursor }) => {
                self.stream_ndjson_events(&mut stream, &sess, cursor);
            }
            Err(http_err) => {
                let _ = write_error_response(&mut stream, &http_err);
            }
        }
    }

    fn dispatch_request(&self, req: &ParsedRequest) -> Result<RouteOutcome, HttpError> {
        if req.headers.contains_key("origin") {
            return Err(HttpError::new(
                403,
                "forbidden_origin",
                "Origin header is not permitted",
            ));
        }
        let host = req.headers.get("host").map(String::as_str).unwrap_or("");
        if !host.eq_ignore_ascii_case("localhost")
            && !host.eq_ignore_ascii_case("clash-party-helper")
        {
            return Err(HttpError::new(
                403,
                "invalid_host",
                "Host must be localhost or clash-party-helper",
            ));
        }

        let content_type = req.headers.get("content-type").map(String::as_str);

        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/ping") => {
                let (exe_path, deleted) = read_self_executable(&self.supervisor.cfg.helper_exe);
                let unit_up_to_date = are_installed_units_up_to_date(
                    &self.supervisor.cfg.unit_dir,
                    &self.supervisor.cfg.helper_exe,
                    self.owner.uid,
                    self.owner.gid,
                );
                encode_json_outcome(
                    200,
                    &PingResponse {
                        protocol_version: PROTOCOL_VERSION,
                        helper_version: self.version.clone(),
                        executable_path: exe_path,
                        executable_deleted: deleted,
                        unit_up_to_date,
                        platform: "linux".into(),
                        owner_uid: self.owner.uid,
                        owner_gid: self.owner.gid,
                        capabilities: vec![
                            "CAP_NET_ADMIN".into(),
                            "CAP_NET_BIND_SERVICE".into(),
                            "CAP_NET_RAW".into(),
                            "CAP_KILL".into(),
                            "CAP_DAC_OVERRIDE".into(),
                        ],
                    },
                )
            }
            ("GET", "/status") => encode_json_outcome(200, &self.supervisor.status()),
            ("POST", "/start") => {
                let body: StartRequest = decode_json_body(content_type, &req.body)?;
                let resp = self.supervisor.start(body)?;
                encode_json_outcome(200, &resp)
            }
            ("POST", "/stop") => {
                let body: StopRequest = decode_json_body(content_type, &req.body)?;
                let resp = self.supervisor.stop(body)?;
                encode_json_outcome(200, &resp)
            }
            ("POST", "/detach") => {
                let body: DetachRequest = decode_json_body(content_type, &req.body)?;
                let resp = self.supervisor.detach(body)?;
                encode_json_outcome(200, &resp)
            }
            ("POST", "/attach") => {
                let body: AttachRequest = decode_json_body(content_type, &req.body)?;
                let resp = self.supervisor.attach(body)?;
                encode_json_outcome(200, &resp)
            }
            ("GET", "/events") => {
                let params = parse_query_params(&req.query);
                let session_id = params.get("sessionId").map(String::as_str).unwrap_or("");
                if !is_valid_session_id(session_id) {
                    return Err(HttpError::new(400, "invalid_request", "invalid sessionId"));
                }
                let sess = self
                    .supervisor
                    .find_session(session_id)
                    .ok_or_else(|| HttpError::new(404, "session_not_found", "session not found"))?;

                let cursor = match params.get("after").map(String::as_str) {
                    None | Some("") => 0,
                    Some("latest") => sess.current_seq(),
                    Some(raw) => raw.parse::<u64>().map_err(|_| {
                        HttpError::new(400, "invalid_request", "invalid after cursor")
                    })?,
                };
                Ok(RouteOutcome::StreamEvents { sess, cursor })
            }
            ("GET", "/logs") => Ok(RouteOutcome::Text(200, self.logger.snapshot())),
            (
                _,
                "/ping" | "/status" | "/start" | "/stop" | "/detach" | "/attach" | "/events"
                | "/logs",
            ) => Err(HttpError::new(
                405,
                "method_not_allowed",
                "method not allowed",
            )),
            _ => Err(HttpError::new(404, "not_found", "endpoint not found")),
        }
    }

    fn stream_ndjson_events(
        &self,
        stream: &mut UnixStream,
        sess: &Arc<CoreSession>,
        mut cursor: u64,
    ) {
        let _ = stream.set_read_timeout(None);
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

        let header = format!(
            "HTTP/1.1 200 OK\r\n\
Content-Type: application/x-ndjson; charset=utf-8\r\n\
Cache-Control: no-store\r\n\
{PROTOCOL_HEADER}: {PROTOCOL_VERSION}\r\n\
Transfer-Encoding: chunked\r\n\
Connection: close\r\n\r\n"
        );
        if stream.write_all(header.as_bytes()).is_err() || stream.flush().is_err() {
            return;
        }

        let mut last_write = Instant::now();
        let mut frame_buf = Vec::with_capacity(512);

        loop {
            if self.is_stream_cancelled() {
                return;
            }
            let (batch, next_cursor, done) =
                sess.wait_events_or_wake(cursor, Duration::from_millis(200));
            cursor = next_cursor;

            if !batch.is_empty() {
                frame_buf.clear();
                for ev in &batch {
                    if serde_json::to_writer(&mut frame_buf, ev).is_err() {
                        return;
                    }
                    frame_buf.push(b'\n');
                }
                if write_chunk(stream, &frame_buf).is_err() {
                    return;
                }
                last_write = Instant::now();
            }

            if done {
                let _ = stream.write_all(b"0\r\n\r\n");
                let _ = stream.flush();
                return;
            }

            if is_peer_closed(stream.as_raw_fd()) {
                return;
            }

            if last_write.elapsed() >= Duration::from_secs(10) {
                if write_chunk(stream, b"\n").is_err() {
                    return;
                }
                last_write = Instant::now();
            }
        }
    }
}

impl Drop for HelperServer {
    fn drop(&mut self) {
        let mut guard = self.idle_mu.lock().unwrap_or_else(|e| e.into_inner());
        guard.timer_stopped = true;
        self.idle_cond.notify_all();
    }
}

fn write_chunk(stream: &mut UnixStream, payload: &[u8]) -> io::Result<()> {
    write!(stream, "{:x}\r\n", payload.len())?;
    stream.write_all(payload)?;
    stream.write_all(b"\r\n")?;
    stream.flush()
}

fn is_peer_closed(fd: RawFd) -> bool {
    let mut pfd = libc::pollfd {
        fd,
        events: 0,
        revents: 0,
    };
    let rc = unsafe { libc::poll(&mut pfd, 1, 0) };
    rc > 0 && (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0
}

fn encode_json_outcome<T: Serialize>(status: u16, value: &T) -> Result<RouteOutcome, HttpError> {
    let mut body = serde_json::to_vec(value)
        .map_err(|e| HttpError::new(500, "encode_failed", e.to_string()))?;
    body.push(b'\n');
    Ok(RouteOutcome::Json(status, body))
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        431 => "Request Header Fields Too Large",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

fn write_http_response(
    stream: &mut UnixStream,
    status: u16,
    content_type: &str,
    body: &[u8],
) -> io::Result<()> {
    let reason = status_reason(status);
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
Content-Type: {content_type}\r\n\
Cache-Control: no-store\r\n\
{PROTOCOL_HEADER}: {PROTOCOL_VERSION}\r\n\
Content-Length: {}\r\n\
Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn write_error_response(stream: &mut UnixStream, err: &HttpError) -> io::Result<()> {
    let mut body = serde_json::to_vec(err).unwrap_or_else(|_| {
        br#"{"error":"internal_error","message":"serialization failed"}"#.to_vec()
    });
    body.push(b'\n');
    write_http_response(stream, err.status, "application/json; charset=utf-8", &body)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn read_http_request(stream: &mut UnixStream) -> Result<Option<ParsedRequest>, HttpError> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        match stream.read(&mut chunk) {
            Ok(0) => {
                if buf.is_empty() {
                    return Ok(None);
                }
                return Err(HttpError::new(
                    400,
                    "invalid_request",
                    "incomplete HTTP request header",
                ));
            }
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = find_header_end(&buf) {
                    if pos > MAX_HEADER_BYTES {
                        return Err(HttpError::new(
                            431,
                            "headers_too_large",
                            "HTTP request headers exceed 16 KiB limit",
                        ));
                    }
                    break pos;
                }
                if buf.len() > MAX_HEADER_BYTES {
                    return Err(HttpError::new(
                        431,
                        "headers_too_large",
                        "HTTP request headers exceed 16 KiB limit",
                    ));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                return Err(HttpError::new(
                    400,
                    "invalid_request",
                    format!("read HTTP header: {e}"),
                ))
            }
        }
    };

    let header_text = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| HttpError::new(400, "invalid_request", "non-UTF8 HTTP header"))?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| HttpError::new(400, "invalid_request", "empty request line"))?;
    let mut req_parts = request_line.split_whitespace();
    let (Some(method), Some(target), Some(version), None) = (
        req_parts.next(),
        req_parts.next(),
        req_parts.next(),
        req_parts.next(),
    ) else {
        return Err(HttpError::new(
            400,
            "invalid_request",
            "malformed HTTP request line",
        ));
    };
    if !version.starts_with("HTTP/1.") || !target.starts_with('/') {
        return Err(HttpError::new(
            400,
            "invalid_request",
            "unsupported HTTP version or target",
        ));
    }

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            return Err(HttpError::new(
                400,
                "invalid_request",
                "malformed HTTP header line",
            ));
        };
        let key = name.trim().to_ascii_lowercase();
        if matches!(key.as_str(), "host" | "content-length" | "origin")
            && headers.contains_key(&key)
        {
            return Err(HttpError::new(
                400,
                "invalid_request",
                format!("duplicate {key} header"),
            ));
        }
        headers.insert(key, val.trim().to_string());
    }

    if headers.contains_key("transfer-encoding") {
        return Err(HttpError::new(
            400,
            "invalid_request",
            "Transfer-Encoding is not supported; use Content-Length",
        ));
    }

    let content_length = match headers.get("content-length") {
        None => 0usize,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| HttpError::new(400, "invalid_request", "invalid Content-Length"))?,
    };
    if content_length > MAX_JSON_BODY_SIZE {
        return Err(HttpError::new(
            413,
            "request_too_large",
            "request body exceeds 16 KiB limit",
        ));
    }

    let body_start = header_end + 4;
    let already = buf.len().saturating_sub(body_start);
    if already > content_length {
        return Err(HttpError::new(
            400,
            "invalid_request",
            "trailing bytes after request body",
        ));
    }

    let mut body = Vec::with_capacity(content_length);
    body.extend_from_slice(&buf[body_start..]);
    if body.len() < content_length {
        let remaining = content_length - body.len();
        body.resize(content_length, 0);
        stream
            .read_exact(&mut body[content_length - remaining..])
            .map_err(|e| {
                HttpError::new(400, "invalid_request", format!("read request body: {e}"))
            })?;
    }

    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.to_string(), String::new()),
    };

    Ok(Some(ParsedRequest {
        method: method.to_string(),
        path,
        query,
        headers,
        body,
    }))
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn read_self_executable(fallback: &str) -> (String, bool) {
    let Ok(link) = fs::read_link("/proc/self/exe") else {
        return (fallback.to_string(), false);
    };
    let Some(link_str) = link.to_str() else {
        return (fallback.to_string(), false);
    };
    if let Some(clean) = link_str.strip_suffix(" (deleted)") {
        (clean.to_string(), true)
    } else {
        (link_str.to_string(), false)
    }
}

pub fn run_serve(args: &[String], version: &str) -> Result<(), String> {
    let mut dev_socket: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--dev-socket" && i + 1 < args.len() {
            dev_socket = Some(PathBuf::from(&args[i + 1]));
            i += 2;
        } else {
            return Err(format!("unknown serve flag {:?}", args[i]));
        }
    }

    let (listener, owner_uid, trusted_uid, run_dir, state_dir, unit_dir, is_dev) =
        if let Some(sock_path) = dev_socket {
            let uid = unsafe { libc::getuid() };
            let parent = sock_path
                .parent()
                .ok_or_else(|| format!("invalid --dev-socket {:?}", sock_path))?
                .to_path_buf();
            let state = parent.join("state");
            let ln = listen_dev_unix_socket(&sock_path)?;
            (
                ln,
                uid,
                uid,
                parent.to_string_lossy().into_owned(),
                state.to_string_lossy().into_owned(),
                String::new(),
                true,
            )
        } else {
            if unsafe { libc::geteuid() } != 0 {
                return Err("serve without --dev-socket requires root privileges".into());
            }
            unsafe {
                libc::umask(0o007);
            }
            let raw_uid = std::env::var("CLASH_PARTY_HELPER_OWNER_UID").unwrap_or_default();
            let trimmed = raw_uid.trim();
            let parsed_uid: u32 = trimmed
                .parse()
                .ok()
                .filter(|&u| u > 0)
                .ok_or_else(|| format!("invalid CLASH_PARTY_HELPER_OWNER_UID={trimmed:?}"))?;
            let ln = adopt_systemd_unix_listener()?;
            (
                ln,
                parsed_uid,
                0,
                HELPER_RUNTIME_DIR.to_string(),
                BLESSED_STATE_DIR.to_string(),
                SYSTEMD_UNIT_DIR.to_string(),
                false,
            )
        };

    let mut account = lookup_user_account(owner_uid)?;
    if let Ok(raw_gid) = std::env::var("CLASH_PARTY_HELPER_OWNER_GID") {
        if let Ok(parsed_gid) = raw_gid.trim().parse::<u32>() {
            if parsed_gid > 0 {
                account.gid = parsed_gid;
            }
        }
    }

    if !is_dev && account.gid == 0 {
        return Err("refusing to run helper service for root group (gid 0)".into());
    }

    let self_exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let real_exe =
        fs::canonicalize(&self_exe).map_err(|e| format!("canonicalize {:?}: {e}", self_exe))?;
    let trusted_root = if is_dev {
        real_exe
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .ok_or_else(|| "invalid dev helper path depth".to_string())?
            .to_string_lossy()
            .into_owned()
    } else {
        "/".to_string()
    };

    let real_exe_str = real_exe
        .to_str()
        .ok_or_else(|| "helper executable path is not valid UTF-8".to_string())?;
    let verified_exe = verify_trusted_binary(real_exe_str, &trusted_root, trusted_uid)
        .map_err(|e| format!("helper executable verification failed: {e}"))?;
    let verified_exe_str = verified_exe
        .to_str()
        .ok_or_else(|| "verified helper path is not valid UTF-8".to_string())?
        .to_string();

    let mut idle_timeout = Duration::from_secs(20);
    if let Ok(raw_idle) = std::env::var("CLASH_PARTY_HELPER_IDLE_TIMEOUT") {
        let trimmed = raw_idle.trim();
        if !trimmed.is_empty() {
            if let Ok(parsed) = parse_duration_str(trimmed) {
                idle_timeout = parsed;
            }
        }
    }

    let logger = Arc::new(DiagLogger::new());
    logger.log(format!(
        "helper={verified_exe_str} version={version} owner={}:{}",
        account.uid, account.gid
    ));

    let srv = HelperServer::new(
        version,
        account.clone(),
        SupervisorConfig {
            helper_exe: verified_exe_str,
            trusted_root,
            trusted_uid,
            run_dir,
            state_dir,
            unit_dir,
            owner: account,
            logger: Arc::clone(&logger),
            stop_grace: Duration::from_secs(2),
            kill_grace: Duration::from_secs(1),
            watchdog_interval: Duration::from_secs(2),
        },
        idle_timeout,
        logger,
    )?;

    srv.serve(listener)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{CoreEvent, StartResponse, StatusResponse};
    use crate::supervisor::{STATE_IDLE, STATE_RUNNING_DETACHED};
    use std::io::{BufRead, BufReader};
    use std::process::Command;
    use std::sync::atomic::AtomicU64;
    use std::sync::mpsc;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TestEnv {
        root: PathBuf,
        sock_path: PathBuf,
        work_dir: PathBuf,
        srv: Arc<HelperServer>,
        done_rx: mpsc::Receiver<Result<(), String>>,
    }

    impl Drop for TestEnv {
        fn drop(&mut self) {
            self.srv.stop();
            self.srv.supervisor.shutdown();
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn setup_test_env(idle_timeout: Duration) -> TestEnv {
        let uid = unsafe { libc::getuid() };
        let pid = std::process::id();
        let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!("cph-srv-test-{pid}-{seq}"));
        let helper_dir = root.join("resources/helper");
        let sidecar_dir = root.join("resources/sidecar");
        let run_dir = root.join("run");
        let work_dir = root.join("work");

        for d in [
            root.clone(),
            root.join("resources"),
            helper_dir.clone(),
            sidecar_dir.clone(),
            run_dir.clone(),
            work_dir.clone(),
        ] {
            fs::create_dir_all(&d).unwrap();
            fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let helper_exe = helper_dir.join("clash-party-helper");
        fs::write(&helper_exe, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&helper_exe, fs::Permissions::from_mode(0o755)).unwrap();

        let core_script = b"#!/bin/sh
echo \"RESTful API unix listening at: $4\"
echo \"Start initial compatible provider default\"
if [ \"$CLASH_AGE_SECRET_KEY\" = \"CRASH_NOW\" ]; then
  echo \"fatal config error\" >&2
  exit 2
fi
trap 'exit 0' TERM INT
while :; do
  sleep 0.05
done
";
        let core_exe = sidecar_dir.join("mihomo");
        fs::write(&core_exe, core_script).unwrap();
        fs::set_permissions(&core_exe, fs::Permissions::from_mode(0o755)).unwrap();

        let sock_path = run_dir.join("helper.sock");
        let listener = listen_dev_unix_socket(&sock_path).unwrap();
        let account = lookup_user_account(uid).unwrap();
        let logger = Arc::new(DiagLogger::new());

        let srv = HelperServer::new(
            "2.0.5-test",
            account.clone(),
            SupervisorConfig {
                helper_exe: helper_exe.to_str().unwrap().into(),
                trusted_root: root.to_str().unwrap().into(),
                trusted_uid: uid,
                run_dir: run_dir.to_str().unwrap().into(),
                state_dir: root.join("state").to_str().unwrap().into(),
                unit_dir: String::new(),
                owner: account,
                logger: Arc::clone(&logger),
                stop_grace: Duration::from_millis(300),
                kill_grace: Duration::from_millis(200),
                watchdog_interval: Duration::from_millis(50),
            },
            idle_timeout,
            logger,
        )
        .unwrap();

        let (done_tx, done_rx) = mpsc::sync_channel(1);
        let srv_bg = Arc::clone(&srv);
        std::thread::spawn(move || {
            let _ = done_tx.send(srv_bg.serve(listener));
        });

        TestEnv {
            root,
            sock_path,
            work_dir,
            srv,
            done_rx,
        }
    }

    fn uds_request(
        sock_path: &Path,
        method: &str,
        target: &str,
        extra_headers: &[(&str, &str)],
        body: Option<&[u8]>,
    ) -> (u16, String) {
        let mut stream = UnixStream::connect(sock_path).unwrap();
        let mut req = format!("{method} {target} HTTP/1.1\r\nHost: localhost\r\n");
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        if let Some(b) = body {
            req.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                b.len()
            ));
            stream.write_all(req.as_bytes()).unwrap();
            stream.write_all(b).unwrap();
        } else {
            req.push_str("\r\n");
            stream.write_all(req.as_bytes()).unwrap();
        }
        stream.flush().unwrap();

        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        let (head, rest) = raw.split_once("\r\n\r\n").unwrap();
        let status_line = head.lines().next().unwrap();
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let decoded_body = if head
            .to_ascii_lowercase()
            .contains("transfer-encoding: chunked")
        {
            decode_chunked_str(rest)
        } else {
            rest.to_string()
        };
        (status, decoded_body)
    }

    fn decode_chunked_str(mut rest: &str) -> String {
        let mut out = String::new();
        while let Some((len_hex, after_len)) = rest.split_once("\r\n") {
            let Ok(chunk_len) = usize::from_str_radix(len_hex.trim(), 16) else {
                break;
            };
            if chunk_len == 0 {
                break;
            }
            if after_len.len() < chunk_len + 2 {
                break;
            }
            out.push_str(&after_len[..chunk_len]);
            rest = &after_len[chunk_len + 2..];
        }
        out
    }

    #[test]
    fn peer_cred_rejects_unauthorized_uid() {
        let uid = unsafe { libc::getuid() };
        let pid = std::process::id();
        let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cph-peer-{pid}-{seq}"));
        fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("peer.sock");
        let ln = listen_dev_unix_socket(&sock_path).unwrap();

        let handle = std::thread::spawn(move || {
            let (stream, _) = ln.accept().unwrap();
            assert!(verify_unix_peer_uid(&stream, uid));
            assert!(!verify_unix_peer_uid(&stream, uid.wrapping_add(1)));
        });

        let client = UnixStream::connect(&sock_path).unwrap();
        handle.join().unwrap();
        drop(client);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn end_to_end_lifecycle_events_watchdog_and_idle_exit() {
        let env = setup_test_env(Duration::from_millis(250));
        let uid = unsafe { libc::getuid() };

        // 1. Origin header must be rejected with 403
        let (status, _) = uds_request(
            &env.sock_path,
            "GET",
            "/ping",
            &[("Origin", "http://evil.example")],
            None,
        );
        assert_eq!(status, 403);

        // 2. Ping & initial status
        let (status, ping_raw) = uds_request(&env.sock_path, "GET", "/ping", &[], None);
        assert_eq!(status, 200);
        let ping: PingResponse = serde_json::from_str(&ping_raw).unwrap();
        assert_eq!(ping.protocol_version, 1);
        assert!(ping.unit_up_to_date);
        assert_eq!(ping.owner_uid, uid);

        // 3. Start session -> stream /events -> detach -> attach -> stop
        let session1 = "11111111111111111111111111111111";
        let start_body = serde_json::to_vec(&StartRequest {
            session_id: session1.into(),
            core_name: "mihomo".into(),
            work_dir: env.work_dir.to_str().unwrap().into(),
            safe_path: String::new(),
            age_secret_key: String::new(),
            client_pid: std::process::id() as i32,
        })
        .unwrap();
        let (status, start_raw) =
            uds_request(&env.sock_path, "POST", "/start", &[], Some(&start_body));
        assert_eq!(status, 200, "start failed: {start_raw}");
        let started: StartResponse = serde_json::from_str(&start_raw).unwrap();
        assert!(started.pid > 0);
        assert_eq!(started.controller.endpoint_type, "unix");

        // Open streaming /events connection
        let mut ev_stream = UnixStream::connect(&env.sock_path).unwrap();
        write!(
            ev_stream,
            "GET /events?sessionId={session1}&after=0 HTTP/1.1\r\nHost: localhost\r\n\r\n"
        )
        .unwrap();
        let (ev_tx, ev_rx) = mpsc::channel::<CoreEvent>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(ev_stream);
            let mut line = String::new();
            // Skip HTTP response headers
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
            }
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                let trimmed = line.trim();
                if trimmed.starts_with('{') {
                    if let Ok(ev) = serde_json::from_str::<CoreEvent>(trimmed) {
                        let _ = ev_tx.send(ev);
                    }
                }
            }
        });

        let ev1 = ev_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let ev2 = ev_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(ev1
            .line
            .as_deref()
            .unwrap_or("")
            .contains("RESTful API unix listening at"));
        assert!(ev2
            .line
            .as_deref()
            .unwrap_or("")
            .contains("Start initial compatible provider default"));

        // Detach -> Attach -> Mismatched stop (409) -> Valid stop (200)
        let detach_body = serde_json::to_vec(&DetachRequest {
            session_id: session1.into(),
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/detach", &[], Some(&detach_body));
        assert_eq!(status, 200);

        let attach_body = serde_json::to_vec(&AttachRequest {
            session_id: session1.into(),
            client_pid: std::process::id() as i32,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/attach", &[], Some(&attach_body));
        assert_eq!(status, 200);

        let mismatch_stop = serde_json::to_vec(&StopRequest {
            session_id: "22222222222222222222222222222222".into(),
            force: false,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/stop", &[], Some(&mismatch_stop));
        assert_eq!(status, 409);

        let valid_stop = serde_json::to_vec(&StopRequest {
            session_id: session1.into(),
            force: false,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/stop", &[], Some(&valid_stop));
        assert_eq!(status, 200);

        let exit_ev = ev_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(exit_ev.event_type, "exit");

        // 4. Instant crash before /events connects must replay stderr + exit via last session
        let session_crash = "33333333333333333333333333333333";
        let crash_start = serde_json::to_vec(&StartRequest {
            session_id: session_crash.into(),
            core_name: "mihomo".into(),
            work_dir: env.work_dir.to_str().unwrap().into(),
            safe_path: String::new(),
            age_secret_key: "CRASH_NOW".into(),
            client_pid: std::process::id() as i32,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/start", &[], Some(&crash_start));
        assert_eq!(status, 200);
        std::thread::sleep(Duration::from_millis(80));

        let (status, crash_events) = uds_request(
            &env.sock_path,
            "GET",
            &format!("/events?sessionId={session_crash}&after=0"),
            &[],
            None,
        );
        assert_eq!(status, 200);
        assert!(crash_events.contains("fatal config error"));
        assert!(crash_events.contains("\"type\":\"exit\""));

        // 5. Client crash watchdog: short-lived sleeper -> helper auto-stops core -> idle exit!
        let mut sleeper = Command::new("sleep").arg("0.08").spawn().unwrap();
        let session_wd = "44444444444444444444444444444444";
        let wd_start = serde_json::to_vec(&StartRequest {
            session_id: session_wd.into(),
            core_name: "mihomo".into(),
            work_dir: env.work_dir.to_str().unwrap().into(),
            safe_path: String::new(),
            age_secret_key: String::new(),
            client_pid: sleeper.id() as i32,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/start", &[], Some(&wd_start));
        assert_eq!(status, 200);
        let _ = sleeper.wait();

        let serve_res = env
            .done_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("timed out waiting for watchdog core cleanup and server idle exit");
        assert!(serve_res.is_ok(), "unexpected serve error: {serve_res:?}");
    }

    #[test]
    fn concurrency_races_instant_exit_detach_watchdog_and_shutting_down_gate() {
        let env = setup_test_env(Duration::ZERO);

        // 1. Repeated instant-exit cores must never wedge supervisor in running_attached
        for i in 0..15u8 {
            let sid = format!("{}{i:02x}", "a".repeat(30));
            let body = serde_json::to_vec(&StartRequest {
                session_id: sid,
                core_name: "mihomo".into(),
                work_dir: env.work_dir.to_str().unwrap().into(),
                safe_path: String::new(),
                age_secret_key: "CRASH_NOW".into(),
                client_pid: std::process::id() as i32,
            })
            .unwrap();
            let (status, raw) = uds_request(&env.sock_path, "POST", "/start", &[], Some(&body));
            assert_eq!(status, 200, "iteration {i} failed: {raw}");
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let (_, raw) = uds_request(&env.sock_path, "GET", "/status", &[], None);
            let st: StatusResponse = serde_json::from_str(&raw).unwrap();
            if st.state == STATE_IDLE {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "instant-exit core wedged status in {}",
                st.state
            );
            std::thread::sleep(Duration::from_millis(15));
        }

        // 2. Detached session must survive after original clientPid exits
        let mut short_client = Command::new("sleep").arg("0.2").spawn().unwrap();
        let detached_sid = "55555555555555555555555555555555";
        let start_body = serde_json::to_vec(&StartRequest {
            session_id: detached_sid.into(),
            core_name: "mihomo".into(),
            work_dir: env.work_dir.to_str().unwrap().into(),
            safe_path: String::new(),
            age_secret_key: String::new(),
            client_pid: short_client.id() as i32,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/start", &[], Some(&start_body));
        assert_eq!(status, 200);

        let detach_body = serde_json::to_vec(&DetachRequest {
            session_id: detached_sid.into(),
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/detach", &[], Some(&detach_body));
        assert_eq!(status, 200);
        let _ = short_client.wait();
        std::thread::sleep(Duration::from_millis(180));

        let (_, st_raw) = uds_request(&env.sock_path, "GET", "/status", &[], None);
        let st: StatusResponse = serde_json::from_str(&st_raw).unwrap();
        assert_eq!(st.state, STATE_RUNNING_DETACHED);
        assert_eq!(
            st.session.as_ref().map(|s| s.session_id.as_str()),
            Some(detached_sid)
        );

        let stop_body = serde_json::to_vec(&StopRequest {
            session_id: detached_sid.into(),
            force: false,
        })
        .unwrap();
        let (status, _) = uds_request(&env.sock_path, "POST", "/stop", &[], Some(&stop_body));
        assert_eq!(status, 200);

        // 3. Racing request after idle timer fires must receive 503 shutting_down
        let uid = unsafe { libc::getuid() };
        let acc = lookup_user_account(uid).unwrap();
        let logger = Arc::new(DiagLogger::new());
        let idle_srv = HelperServer::new(
            "test",
            acc.clone(),
            SupervisorConfig {
                helper_exe: String::new(),
                trusted_root: String::new(),
                trusted_uid: uid,
                run_dir: String::new(),
                state_dir: String::new(),
                unit_dir: String::new(),
                owner: acc,
                logger: Arc::clone(&logger),
                stop_grace: Duration::from_millis(100),
                kill_grace: Duration::from_millis(100),
                watchdog_interval: Duration::from_millis(100),
            },
            Duration::from_millis(20),
            logger,
        )
        .unwrap();
        assert!(idle_srv.wait_for_idle_shutdown(Duration::from_secs(1)));
        let (mut client_sock, server_sock) = UnixStream::pair().unwrap();
        let srv_conn = Arc::clone(&idle_srv);
        let handle = std::thread::spawn(move || srv_conn.handle_connection(server_sock));
        client_sock
            .write_all(
                b"POST /start HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
            )
            .unwrap();
        let mut resp_raw = String::new();
        client_sock.read_to_string(&mut resp_raw).unwrap();
        handle.join().unwrap();
        assert!(
            resp_raw.starts_with("HTTP/1.1 503 ") && resp_raw.contains("\"shutting_down\""),
            "expected 503 shutting_down response, got:\n{resp_raw}"
        );

        // 4. Empty Origin header (403) and duplicate security-sensitive headers (400) must be rejected
        let (status, _) = uds_request(&env.sock_path, "GET", "/ping", &[("Origin", "")], None);
        assert_eq!(status, 403);
        let (status, _) = uds_request(
            &env.sock_path,
            "GET",
            "/ping",
            &[("Origin", "http://evil"), ("Origin", "")],
            None,
        );
        assert_eq!(status, 400);
        let (status, _) = uds_request(
            &env.sock_path,
            "GET",
            "/ping",
            &[("Host", "localhost")],
            None,
        );
        assert_eq!(status, 400);
    }
}
