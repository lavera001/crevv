//! In-app CLI sign-in (`engine.cli.login.*`).
//!
//! Runs the CLI's own verified login command in a PTY (unix) or pipes
//! (elsewhere) inside the core, streams its output to the embedded Settings
//! panel, and forwards panel input (picker keys, pasted auth codes) to the
//! process. The CLI owns its credential store: Crevv never stores a
//! password, token, or pasted code; input is forwarded only, never logged
//! or persisted, and session output lives in core memory only.
//!
//! Only verified login/probe argv get a Sign in button (see `login_spec`).
//! Every other catalog CLI reports an honest next step instead of a guessed
//! `<id> login` command.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::engine::cli_catalog::{login_shell_path_dirs, lookup_cli};
use crate::engine::cli_exec::{resolve_binary_for_cli, strip_ansi};
use crate::engine::EngineError;

/// Hard cap for one sign-in session; OAuth/device flows finish well inside.
pub const LOGIN_SESSION_TIMEOUT: Duration = Duration::from_secs(600);
/// Exited sessions stay pollable this long so the UI can read the verdict.
const LOGIN_SESSION_RETENTION: Duration = Duration::from_secs(300);
/// Bounded streamed output retained per session (offsets stay stable; once
/// full, `truncated` is set and further output is dropped).
const MAX_LOGIN_OUTPUT_BYTES: usize = 256 * 1024;
/// Bounded panel input per call.
const MAX_LOGIN_INPUT_BYTES: usize = 4096;
/// Bounded live-probe runtime.
const LOGIN_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeKind {
    /// Exit 0 = signed in, exit 1 = signed out.
    ExitCode,
    /// `opencode auth list`: parse the credential count, never echo output.
    OpencodeList,
}

#[derive(Debug, Clone, Copy)]
struct LoginSpec {
    login_args: &'static [&'static str],
    probe_args: &'static [&'static str],
    probe_kind: ProbeKind,
    /// Display label; binary basename is substituted at runtime so an
    /// `antigravity` binary does not claim the command was `agy`.
    label_args: &'static [&'static str],
}

/// Verified login/probe commands only. Sources: opencode/agy `--help` on a
/// real machine; Claude Code and Codex official CLI references
/// (`claude auth login|status`, `codex login`, `codex login status`).
fn login_spec(cli_id: &str) -> Option<LoginSpec> {
    match cli_id {
        "opencode" => Some(LoginSpec {
            login_args: &["auth", "login"],
            probe_args: &["auth", "list"],
            probe_kind: ProbeKind::OpencodeList,
            label_args: &["auth", "login"],
        }),
        "claude" => Some(LoginSpec {
            login_args: &["auth", "login"],
            probe_args: &["auth", "status"],
            probe_kind: ProbeKind::ExitCode,
            label_args: &["auth", "login"],
        }),
        "codex" => Some(LoginSpec {
            login_args: &["login"],
            probe_args: &["login", "status"],
            probe_kind: ProbeKind::ExitCode,
            label_args: &["login"],
        }),
        "antigravity" => Some(LoginSpec {
            login_args: &["login"],
            probe_args: &["login", "--status"],
            probe_kind: ProbeKind::ExitCode,
            label_args: &["login"],
        }),
        _ => None,
    }
}

/// Honest next step for CLIs without a verified in-app sign-in.
pub fn login_next_step(cli_id: &str, name: &str) -> String {
    match cli_id {
        "pi" => "Pi has no standalone sign-in command Crevv can run. Open Pi, use /login there, then run Test here.".to_string(),
        _ => format!(
            "{name} has no verified in-app sign-in in Crevv yet. Sign in with its own app or an API key, then run Test here."
        ),
    }
}

/// Scan-row login fields: `(supported, command label, next step)`.
pub fn login_info(cli_id: &str, name: &str) -> (bool, Option<String>, Option<String>) {
    match login_spec(cli_id) {
        Some(spec) => {
            let bin = lookup_cli(cli_id)
                .and_then(|e| e.commands.first().copied())
                .unwrap_or(cli_id);
            let label = std::iter::once(bin)
                .chain(spec.label_args.iter().copied())
                .collect::<Vec<_>>()
                .join(" ");
            (true, Some(label), None)
        }
        None => (false, None, Some(login_next_step(cli_id, name))),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct CliLoginStartParams {
    pub cli_id: String,
    #[serde(default)]
    pub custom_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CliLoginStartResult {
    pub supported: bool,
    pub cli_id: String,
    pub session_id: Option<String>,
    pub command: Option<String>,
    pub state: String,
    pub next_step: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CliLoginPollParams {
    pub session_id: String,
    #[serde(default)]
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CliLoginPollResult {
    pub session_id: String,
    pub cli_id: String,
    /// running | exited | cancelled | timed_out
    pub state: String,
    pub output: String,
    pub next_offset: usize,
    pub truncated: bool,
    pub exit_code: Option<i32>,
    pub probe: Option<CliLoginProbeResult>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CliLoginInputParams {
    pub session_id: String,
    pub text: String,
    #[serde(default)]
    pub submit: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CliLoginCancelParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CliLoginProbeParams {
    pub cli_id: String,
    #[serde(default)]
    pub custom_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CliLoginProbeResult {
    pub cli_id: String,
    pub supported: bool,
    /// signed_in | signed_out | unknown | unsupported
    pub state: String,
    pub detail: String,
    pub next_step: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionState {
    Running,
    Exited,
    Cancelled,
    TimedOut,
}

impl SessionState {
    fn as_str(self) -> &'static str {
        match self {
            SessionState::Running => "running",
            SessionState::Exited => "exited",
            SessionState::Cancelled => "cancelled",
            SessionState::TimedOut => "timed_out",
        }
    }
}

struct LoginSession {
    cli_id: String,
    child: Option<Child>,
    writer: Option<Box<dyn Write + Send>>,
    output: Arc<Mutex<Vec<u8>>>,
    truncated: Arc<AtomicBool>,
    started: Instant,
    finished_at: Option<Instant>,
    state: SessionState,
    exit_code: Option<i32>,
    binary_path: PathBuf,
    probe: Option<CliLoginProbeResult>,
}

fn sessions() -> &'static Mutex<HashMap<String, LoginSession>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, LoginSession>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_session_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    format!(
        "login-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

/// PATH for the login child: login-shell dirs first so `env node` shebangs
/// resolve under a GUI launch, then the inherited PATH. No Crevv keys added.
fn child_path_env() -> std::ffi::OsString {
    // Login-shell PATH lookup spawns a shell; cache it for the process.
    static CACHED: OnceLock<std::ffi::OsString> = OnceLock::new();
    if let Some(cached) = CACHED.get() {
        return cached.clone();
    }
    let mut dirs = login_shell_path_dirs();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    let joined = std::env::join_paths(dirs).unwrap_or_default();
    let _ = CACHED.set(joined.clone());
    joined
}

fn spawn_reader<R: Read + Send + 'static>(
    mut reader: R,
    output: Arc<Mutex<Vec<u8>>>,
    truncated: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if let Ok(mut guard) = output.lock() {
                        if guard.len() < MAX_LOGIN_OUTPUT_BYTES {
                            let take = n.min(MAX_LOGIN_OUTPUT_BYTES - guard.len());
                            guard.extend_from_slice(&chunk[..take]);
                            if take < n {
                                truncated.store(true, Ordering::Relaxed);
                            }
                        } else {
                            truncated.store(true, Ordering::Relaxed);
                        }
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                // PTY master read returns EIO once the slave side closes.
                Err(_) => break,
            }
        }
    });
}

#[cfg(unix)]
mod pty {
    use std::ffi::c_void;
    use std::fs::File;
    use std::os::unix::io::FromRawFd;
    use std::process::{Child, Command, Stdio};

    #[repr(C)]
    struct Winsize {
        ws_row: u16,
        ws_col: u16,
        ws_xpixel: u16,
        ws_ypixel: u16,
    }

    #[cfg(target_os = "linux")]
    #[link(name = "util")]
    extern "C" {
        fn openpty(
            amaster: *mut i32,
            aslave: *mut i32,
            name: *mut std::ffi::c_char,
            termp: *const c_void,
            winp: *const Winsize,
        ) -> i32;
    }
    #[cfg(not(target_os = "linux"))]
    extern "C" {
        fn openpty(
            amaster: *mut i32,
            aslave: *mut i32,
            name: *mut std::ffi::c_char,
            termp: *const c_void,
            winp: *const Winsize,
        ) -> i32;
    }
    extern "C" {
        fn setsid() -> i32;
        fn ioctl(fd: i32, request: u64, ...) -> i32;
        fn dup(fd: i32) -> i32;
        fn close(fd: i32) -> i32;
    }

    #[cfg(target_os = "macos")]
    const TIOCSCTTY: u64 = 0x2000_7461;
    #[cfg(not(target_os = "macos"))]
    const TIOCSCTTY: u64 = 0x540E;

    /// Spawn `cmd` attached to a fresh PTY. Returns (child, master reader,
    /// master writer). The child is a session leader with the PTY as its
    /// controlling terminal, so interactive pickers and OAuth prompts work
    /// exactly as in a terminal window.
    pub fn spawn(cmd: &mut Command) -> std::io::Result<(Child, File, File)> {
        let mut master: i32 = -1;
        let mut slave: i32 = -1;
        let winsize = Winsize {
            ws_row: 30,
            ws_col: 100,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe {
            openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                &winsize,
            )
        };
        if rc != 0 || master < 0 || slave < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let dup_fd = |fd: i32| -> std::io::Result<File> {
            let copy = unsafe { dup(fd) };
            if copy < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(unsafe { File::from_raw_fd(copy) })
        };
        let stdin = dup_fd(slave)?;
        let stdout = dup_fd(slave)?;
        let stderr = dup_fd(slave)?;
        let writer = dup_fd(master)?;
        let reader = unsafe { File::from_raw_fd(master) };
        cmd.stdin(Stdio::from(stdin))
            .stdout(Stdio::from(stdout))
            .stderr(Stdio::from(stderr));
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(move || {
                    if setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if ioctl(slave, TIOCSCTTY, 0) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let child = cmd.spawn()?;
        unsafe {
            close(slave);
        }
        Ok((child, reader, writer))
    }

    /// Kill the session leader's whole process group (login helpers such as
    /// a browser opener must not outlive a cancel).
    pub fn kill_group(pid: u32) {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if let Ok(pid) = i32::try_from(pid) {
            if pid > 1 {
                unsafe {
                    let _ = kill(-pid, 9);
                    let _ = kill(pid, 9);
                }
            }
        }
    }
}

fn kill_child(session: &mut LoginSession) {
    if let Some(child) = session.child.as_mut() {
        #[cfg(unix)]
        pty::kill_group(child.id());
        let _ = child.kill();
        let _ = child.wait();
    }
    session.child = None;
    session.writer = None;
}

/// Refresh a session's state from its child (reaps zombies, enforces cap).
fn refresh(session: &mut LoginSession) {
    if session.state != SessionState::Running {
        return;
    }
    if session.started.elapsed() >= LOGIN_SESSION_TIMEOUT {
        kill_child(session);
        session.state = SessionState::TimedOut;
        session.finished_at = Some(Instant::now());
        return;
    }
    if let Some(child) = session.child.as_mut() {
        match child.try_wait() {
            Ok(Some(status)) => {
                session.exit_code = status.code();
                session.state = SessionState::Exited;
                session.finished_at = Some(Instant::now());
                session.child = None;
                session.writer = None;
            }
            Ok(None) => {}
            Err(_) => {
                session.state = SessionState::Exited;
                session.finished_at = Some(Instant::now());
                session.child = None;
                session.writer = None;
            }
        }
    }
}

fn prune(map: &mut HashMap<String, LoginSession>) {
    map.retain(|_, s| match s.finished_at {
        Some(at) => at.elapsed() < LOGIN_SESSION_RETENTION,
        None => true,
    });
}

/// Start (or return the running) sign-in session for one CLI.
pub fn cli_login_start(
    root: &Path,
    params: &CliLoginStartParams,
) -> Result<CliLoginStartResult, EngineError> {
    let cli_id = params.cli_id.trim().to_string();
    let entry = lookup_cli(&cli_id)
        .ok_or_else(|| EngineError::InvalidParam(format!("Unknown CLI: {cli_id}")))?;
    let Some(spec) = login_spec(&cli_id) else {
        return Ok(CliLoginStartResult {
            supported: false,
            cli_id: cli_id.clone(),
            session_id: None,
            command: None,
            state: "unsupported".to_string(),
            next_step: Some(login_next_step(&cli_id, entry.name)),
        });
    };

    {
        let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
        prune(&mut map);
        for (id, session) in map.iter_mut() {
            if session.cli_id == cli_id {
                refresh(session);
                if session.state == SessionState::Running {
                    return Ok(CliLoginStartResult {
                        supported: true,
                        cli_id: cli_id.clone(),
                        session_id: Some(id.clone()),
                        command: None,
                        state: "running".to_string(),
                        next_step: None,
                    });
                }
            }
        }
    }

    let (name, binary_path, _, _) =
        resolve_binary_for_cli(root, &cli_id, params.custom_path.as_deref())
            .map_err(|err| EngineError::SaveFailed(err.message))?;
    let bin_label = binary_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| name.clone());
    let command_label = std::iter::once(bin_label.as_str())
        .chain(spec.label_args.iter().copied())
        .collect::<Vec<_>>()
        .join(" ");

    let mut cmd = Command::new(&binary_path);
    cmd.args(spec.login_args)
        .env("PATH", child_path_env())
        .env("TERM", "xterm-256color");
    if let Some(home) = std::env::var_os("HOME") {
        cmd.env("HOME", home);
    }

    let output = Arc::new(Mutex::new(Vec::new()));
    let truncated = Arc::new(AtomicBool::new(false));

    #[cfg(unix)]
    let (child, writer): (Child, Box<dyn Write + Send>) = {
        let (child, reader, writer) = pty::spawn(&mut cmd).map_err(|err| {
            EngineError::SaveFailed(format!("Could not start {name} sign-in: {err}"))
        })?;
        spawn_reader(reader, Arc::clone(&output), Arc::clone(&truncated));
        (child, Box::new(writer))
    };
    #[cfg(not(unix))]
    let (child, writer): (Child, Box<dyn Write + Send>) = {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|err| {
            EngineError::SaveFailed(format!("Could not start {name} sign-in: {err}"))
        })?;
        if let Some(stdout) = child.stdout.take() {
            spawn_reader(stdout, Arc::clone(&output), Arc::clone(&truncated));
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_reader(stderr, Arc::clone(&output), Arc::clone(&truncated));
        }
        let writer: Box<dyn Write + Send> = match child.stdin.take() {
            Some(stdin) => Box::new(stdin),
            None => Box::new(std::io::sink()),
        };
        (child, writer)
    };

    let session_id = next_session_id();
    let mut session = LoginSession {
        cli_id: cli_id.clone(),
        child: Some(child),
        writer: Some(writer),
        output,
        truncated,
        started: Instant::now(),
        finished_at: None,
        state: SessionState::Running,
        exit_code: None,
        binary_path,
        probe: None,
    };
    {
        let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
        // A concurrent start may have won while this one spawned; keep one.
        let existing = map.iter_mut().find_map(|(id, other)| {
            if other.cli_id == cli_id {
                refresh(other);
                if other.state == SessionState::Running {
                    return Some(id.clone());
                }
            }
            None
        });
        if let Some(existing_id) = existing {
            kill_child(&mut session);
            return Ok(CliLoginStartResult {
                supported: true,
                cli_id,
                session_id: Some(existing_id),
                command: Some(command_label),
                state: "running".to_string(),
                next_step: None,
            });
        }
        map.insert(session_id.clone(), session);
    }
    Ok(CliLoginStartResult {
        supported: true,
        cli_id,
        session_id: Some(session_id),
        command: Some(command_label),
        state: "running".to_string(),
        next_step: None,
    })
}

/// Sanitize streamed login output for the panel: strip ANSI, redact
/// secret-shaped tokens, keep URLs (the OAuth link must stay usable).
pub fn sanitize_login_output(raw: &str) -> String {
    let stripped = strip_ansi(raw);
    let mut out = String::with_capacity(stripped.len());
    let mut redact_next = false;
    for part in stripped.split_inclusive(|c: char| c.is_whitespace()) {
        let token = part.trim_end();
        let suffix = &part[token.len()..];
        if redact_next && !token.is_empty() {
            out.push_str("[redacted]");
            out.push_str(suffix);
            redact_next = false;
            continue;
        }
        if token.eq_ignore_ascii_case("bearer") {
            out.push_str(token);
            out.push_str(suffix);
            redact_next = true;
            continue;
        }
        out.push_str(&redact_secret_token(token));
        out.push_str(suffix);
    }
    out
}

fn redact_secret_token(token: &str) -> String {
    for prefix in ["sk-", "AIza"] {
        if let Some(idx) = token.find(prefix) {
            let after = &token[idx + prefix.len()..];
            let len = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .count();
            if len >= 8 {
                let end = idx
                    + prefix.len()
                    + after[..after
                        .char_indices()
                        .nth(len)
                        .map(|(i, _)| i)
                        .unwrap_or(after.len())]
                        .len();
                let mut result = token[..idx].to_string();
                result.push_str("[redacted]");
                result.push_str(&token[end..]);
                return result;
            }
        }
    }
    token.to_string()
}

/// Poll streamed output and state; attaches the live probe once exited.
pub fn cli_login_poll(params: &CliLoginPollParams) -> Result<CliLoginPollResult, EngineError> {
    let (cli_id, binary_path, needs_probe) = {
        let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
        prune(&mut map);
        let session = map.get_mut(&params.session_id).ok_or_else(|| {
            EngineError::InvalidParam("Sign-in session not found or expired".to_string())
        })?;
        refresh(session);
        let needs_probe = session.state == SessionState::Exited && session.probe.is_none();
        (
            session.cli_id.clone(),
            session.binary_path.clone(),
            needs_probe,
        )
    };
    if needs_probe {
        // Probe outside the lock; it spawns the CLI's own status command.
        let probe = run_probe(&cli_id, &binary_path);
        let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = map.get_mut(&params.session_id) {
            if session.probe.is_none() {
                session.probe = Some(probe);
            }
        }
    }
    let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = map.get_mut(&params.session_id).ok_or_else(|| {
        EngineError::InvalidParam("Sign-in session not found or expired".to_string())
    })?;
    refresh(session);
    let buffer = session.output.lock().map(|g| g.clone()).unwrap_or_default();
    let offset = params.offset.min(buffer.len());
    let output = sanitize_login_output(&String::from_utf8_lossy(&buffer[offset..]));
    Ok(CliLoginPollResult {
        session_id: params.session_id.clone(),
        cli_id: session.cli_id.clone(),
        state: session.state.as_str().to_string(),
        output,
        next_offset: buffer.len(),
        truncated: session.truncated.load(Ordering::Relaxed),
        exit_code: session.exit_code,
        probe: session.probe.clone(),
    })
}

/// Forward panel input to the login process. Never stored or echoed back.
pub fn cli_login_input(params: &CliLoginInputParams) -> Result<serde_json::Value, EngineError> {
    if params.text.len() > MAX_LOGIN_INPUT_BYTES {
        return Err(EngineError::InvalidParam(
            "Sign-in input is too long".to_string(),
        ));
    }
    let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = map.get_mut(&params.session_id).ok_or_else(|| {
        EngineError::InvalidParam("Sign-in session not found or expired".to_string())
    })?;
    refresh(session);
    if session.state != SessionState::Running {
        return Err(EngineError::SaveFailed(
            "Sign-in is no longer running".to_string(),
        ));
    }
    let writer = session
        .writer
        .as_mut()
        .ok_or_else(|| EngineError::SaveFailed("Sign-in is no longer running".to_string()))?;
    writer
        .write_all(params.text.as_bytes())
        .and_then(|_| {
            if params.submit {
                writer.write_all(b"\r")
            } else {
                Ok(())
            }
        })
        .and_then(|_| writer.flush())
        .map_err(|err| EngineError::SaveFailed(format!("Could not send sign-in input: {err}")))?;
    Ok(serde_json::json!({ "sent": true }))
}

/// Cancel a sign-in session (idempotent for known sessions).
pub fn cli_login_cancel(params: &CliLoginCancelParams) -> Result<serde_json::Value, EngineError> {
    let mut map = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = map.get_mut(&params.session_id).ok_or_else(|| {
        EngineError::InvalidParam("Sign-in session not found or expired".to_string())
    })?;
    refresh(session);
    if session.state == SessionState::Running {
        kill_child(session);
        session.state = SessionState::Cancelled;
        session.finished_at = Some(Instant::now());
    }
    Ok(serde_json::json!({
        "cancelled": true,
        "state": session.state.as_str(),
    }))
}

/// Live login-state probe via the CLI's own status command. Raw probe
/// output is never returned (it can carry account or key-suffix detail).
pub fn cli_login_probe(
    root: &Path,
    params: &CliLoginProbeParams,
) -> Result<CliLoginProbeResult, EngineError> {
    let cli_id = params.cli_id.trim().to_string();
    let entry = lookup_cli(&cli_id)
        .ok_or_else(|| EngineError::InvalidParam(format!("Unknown CLI: {cli_id}")))?;
    if login_spec(&cli_id).is_none() {
        return Ok(CliLoginProbeResult {
            cli_id: cli_id.clone(),
            supported: false,
            state: "unsupported".to_string(),
            detail: format!(
                "{} has no verified sign-in status check in Crevv yet.",
                entry.name
            ),
            next_step: Some(login_next_step(&cli_id, entry.name)),
        });
    }
    let (_, binary_path, _, _) =
        resolve_binary_for_cli(root, &cli_id, params.custom_path.as_deref())
            .map_err(|err| EngineError::SaveFailed(err.message))?;
    Ok(run_probe(&cli_id, &binary_path))
}

fn run_probe(cli_id: &str, binary_path: &Path) -> CliLoginProbeResult {
    let name = lookup_cli(cli_id).map(|e| e.name).unwrap_or(cli_id);
    let Some(spec) = login_spec(cli_id) else {
        return CliLoginProbeResult {
            cli_id: cli_id.to_string(),
            supported: false,
            state: "unsupported".to_string(),
            detail: format!("{name} has no verified sign-in status check in Crevv yet."),
            next_step: Some(login_next_step(cli_id, name)),
        };
    };
    let unknown = |detail: String| CliLoginProbeResult {
        cli_id: cli_id.to_string(),
        supported: true,
        state: "unknown".to_string(),
        detail,
        next_step: None,
    };
    let mut cmd = Command::new(binary_path);
    cmd.args(spec.probe_args)
        .env("PATH", child_path_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(home) = std::env::var_os("HOME") {
        cmd.env("HOME", home);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => return unknown(format!("Could not check {name} sign-in: {err}")),
    };
    let out_buf = Arc::new(Mutex::new(Vec::new()));
    let err_buf = Arc::new(Mutex::new(Vec::new()));
    let trunc = Arc::new(AtomicBool::new(false));
    if let Some(stdout) = child.stdout.take() {
        spawn_reader(stdout, Arc::clone(&out_buf), Arc::clone(&trunc));
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_reader(stderr, Arc::clone(&err_buf), Arc::clone(&trunc));
    }
    let deadline = Instant::now() + LOGIN_PROBE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return unknown(format!("Checking {name} sign-in timed out."));
            }
        }
    };
    // Give reader threads a brief moment to drain.
    std::thread::sleep(Duration::from_millis(30));
    let text = {
        let out = out_buf.lock().map(|g| g.clone()).unwrap_or_default();
        let err = err_buf.lock().map(|g| g.clone()).unwrap_or_default();
        format!(
            "{}\n{}",
            String::from_utf8_lossy(&out),
            String::from_utf8_lossy(&err)
        )
    };
    let state = match spec.probe_kind {
        ProbeKind::ExitCode => match status.code() {
            Some(0) => "signed_in",
            Some(1) => "signed_out",
            _ => "unknown",
        },
        ProbeKind::OpencodeList => {
            // v1: "N credentials"; v2: rows ending in stored/environment.
            let lower = text.to_lowercase();
            if lower.contains("0 credentials") || lower.contains("no credentials") {
                "signed_out"
            } else if lower.contains("credential")
                || lower.lines().any(|l| {
                    let l = l.trim_end();
                    l.ends_with("stored") || l.ends_with("environment")
                })
            {
                "signed_in"
            } else if lower.trim().is_empty() {
                "signed_out"
            } else {
                "unknown"
            }
        }
    };
    let detail = match state {
        "signed_in" => format!("{name} reports a signed-in account."),
        "signed_out" => format!("{name} reports no signed-in account."),
        _ => format!("{name} sign-in state could not be confirmed."),
    };
    CliLoginProbeResult {
        cli_id: cli_id.to_string(),
        supported: true,
        state: state.to_string(),
        detail,
        next_step: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mock_cli(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn wait_poll(session_id: &str, offset: usize) -> CliLoginPollResult {
        for _ in 0..200 {
            let res = cli_login_poll(&CliLoginPollParams {
                session_id: session_id.to_string(),
                offset,
            })
            .unwrap();
            if res.state != "running" {
                return res;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("session did not finish");
    }

    #[test]
    fn login_info_only_verified_commands() {
        let (ok, cmd, _) = login_info("antigravity", "Antigravity");
        assert!(ok);
        assert_eq!(cmd.as_deref(), Some("antigravity login"));
        let (ok, cmd, next) = login_info("pi", "Pi");
        assert!(!ok && cmd.is_none());
        assert!(next.unwrap().contains("/login"));
        let (ok, _, next) = login_info("aider", "Aider");
        assert!(!ok);
        assert!(next.unwrap().contains("no verified in-app sign-in"));
    }

    #[test]
    fn sanitize_keeps_oauth_url_redacts_secrets() {
        let out = sanitize_login_output(
            "\x1b[32mOpen https://example.com/oauth?code=abc\x1b[0m key sk-1234567890abcdef Bearer tok123456",
        );
        assert!(out.contains("https://example.com/oauth?code=abc"), "{out}");
        assert!(!out.contains("sk-1234567890abcdef"), "{out}");
        assert!(!out.contains("tok123456"), "{out}");
    }

    #[test]
    fn mock_login_streams_input_and_probes_signed_in() {
        let dir = tempfile::tempdir().unwrap();
        // Mock opencode: auth login prints URL, reads a code, succeeds;
        // auth list then reports one credential.
        let bin = mock_cli(
            dir.path(),
            "opencode",
            r#"
if [ "$1 $2" = "auth login" ]; then
  echo "Open https://example.com/oauth to sign in"
  printf "Paste code: "
  read code
  echo "got:$code"
  touch "$(dirname "$0")/.mock-signed-in"
  exit 0
fi
if [ "$1 $2" = "auth list" ]; then
  if [ -f "$(dirname "$0")/.mock-signed-in" ]; then echo "1 credentials"; else echo "0 credentials"; fi
  exit 0
fi
exit 2
"#,
        );
        let root = dir.path();
        let probe = cli_login_probe(
            root,
            &CliLoginProbeParams {
                cli_id: "opencode".into(),
                custom_path: Some(bin.display().to_string()),
            },
        )
        .unwrap();
        assert_eq!(probe.state, "signed_out", "{probe:?}");

        let start = cli_login_start(
            root,
            &CliLoginStartParams {
                cli_id: "opencode".into(),
                custom_path: Some(bin.display().to_string()),
            },
        )
        .unwrap();
        assert!(start.supported);
        let session_id = start.session_id.unwrap();
        // Wait for the prompt, then send the code like the panel would.
        let mut seen = String::new();
        let mut offset = 0;
        for _ in 0..200 {
            let res = cli_login_poll(&CliLoginPollParams {
                session_id: session_id.clone(),
                offset,
            })
            .unwrap();
            seen.push_str(&res.output);
            offset = res.next_offset;
            if seen.contains("Paste code") {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(seen.contains("https://example.com/oauth"), "{seen}");
        cli_login_input(&CliLoginInputParams {
            session_id: session_id.clone(),
            text: "CODE42".into(),
            submit: true,
        })
        .unwrap();
        let done = wait_poll(&session_id, 0);
        assert_eq!(done.state, "exited", "{done:?}");
        assert_eq!(done.exit_code, Some(0));
        assert!(done.output.contains("got:CODE42"), "{}", done.output);
        let probe = done.probe.expect("probe attached on exit");
        assert_eq!(probe.state, "signed_in", "{probe:?}");
    }

    #[test]
    fn mock_probe_exit_codes_and_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        let bin = mock_cli(
            dir.path(),
            "agy",
            r#"
if [ "$1 $2" = "login --status" ]; then echo "not signed in"; exit 1; fi
exit 2
"#,
        );
        let probe = cli_login_probe(
            dir.path(),
            &CliLoginProbeParams {
                cli_id: "antigravity".into(),
                custom_path: Some(bin.display().to_string()),
            },
        )
        .unwrap();
        assert_eq!(probe.state, "signed_out");

        let start = cli_login_start(
            dir.path(),
            &CliLoginStartParams {
                cli_id: "pi".into(),
                custom_path: None,
            },
        )
        .unwrap();
        assert!(!start.supported);
        assert!(start.session_id.is_none());
        assert!(start.next_step.unwrap().contains("/login"));
    }

    #[test]
    fn cancel_kills_running_login() {
        let dir = tempfile::tempdir().unwrap();
        let bin = mock_cli(
            dir.path(),
            "codex",
            r#"
echo "waiting for browser"
sleep 30
"#,
        );
        let start = cli_login_start(
            dir.path(),
            &CliLoginStartParams {
                cli_id: "codex".into(),
                custom_path: Some(bin.display().to_string()),
            },
        )
        .unwrap();
        let session_id = start.session_id.unwrap();
        // Dedupe: second start returns the same running session.
        let again = cli_login_start(
            dir.path(),
            &CliLoginStartParams {
                cli_id: "codex".into(),
                custom_path: Some(bin.display().to_string()),
            },
        )
        .unwrap();
        assert_eq!(again.session_id.as_deref(), Some(session_id.as_str()));
        let res = cli_login_cancel(&CliLoginCancelParams {
            session_id: session_id.clone(),
        })
        .unwrap();
        assert_eq!(res["state"], "cancelled");
        let done = cli_login_poll(&CliLoginPollParams {
            session_id,
            offset: 0,
        })
        .unwrap();
        assert_eq!(done.state, "cancelled");
    }
}
