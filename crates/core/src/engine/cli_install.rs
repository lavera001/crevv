//! CV-140 click-to-install: `engine.cli.install.start|poll|cancel|current`.
//!
//! Safety contract (spec sections 6-7):
//! - UI sends only `cli_id`; package/argv/source come from the core
//!   `InstallSpec` allowlist in `cli_catalog`. No UI-supplied command,
//!   package, URL or argv is accepted (deny_unknown_fields).
//! - argv-only spawn of the resolved absolute `npm`:
//!   `install -g --prefix <home>/.local --no-audit --no-fund <package>`.
//!   No shell, no sudo, no pipe-to-shell, no `--ignore-scripts`
//!   (lifecycle scripts run as the user; disclosed in the UI confirm).
//! - Child env is built from an allowlist; provider keys/tokens and
//!   inherited `npm_config_*` never reach the installer.
//! - One install at a time; repeat start for the same CLI is
//!   idempotent. Cancel/timeout kill the whole process group.
//! - npm exit 0 is not success: mandatory rescan + version probe,
//!   else `verify_failed`. No auto-activate after install.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::engine::cli_catalog::{
    discovery_path_dirs, invalidate_login_shell_cache, is_executable_file, lookup_cli,
    probe_binary_version, process_tree, resolve_in_dirs, CliCatalogEntry, InstallMethod,
};

pub const DEFAULT_INSTALL_TIMEOUT: Duration = Duration::from_secs(600);
const LOG_TAIL_LINES: usize = 50;
const LOG_TAIL_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstallStartParams {
    pub cli_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstallPollParams {
    pub install_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallStartResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_id: Option<String>,
    pub cli_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_cli_id: Option<String>,
    /// Broken-copy precedence warning for reinstalls (spec 7.6).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallPollResult {
    pub ok: bool,
    pub install_id: String,
    pub cli_id: String,
    pub phase: String,
    pub elapsed_ms: u64,
    pub log_tail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_binary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub searched_dirs: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallCurrentResult {
    pub install: Option<InstallPollResult>,
}

/// Injectable environment so fake-npm fixture tests run headless on
/// any platform; production fills it from unified discovery.
#[derive(Debug, Clone)]
pub struct InstallEnv {
    pub home: PathBuf,
    pub discovery_dirs: Vec<PathBuf>,
    pub platform_supported: bool,
    pub timeout: Duration,
    pub cancel_grace: Duration,
}

impl InstallEnv {
    pub fn production() -> Self {
        Self {
            home: std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_default(),
            discovery_dirs: discovery_path_dirs(None),
            platform_supported: cfg!(target_os = "macos"),
            timeout: DEFAULT_INSTALL_TIMEOUT,
            cancel_grace: Duration::from_secs(2),
        }
    }

    pub fn prefix(&self) -> PathBuf {
        self.home.join(".local")
    }
}

struct JobState {
    phase: String,
    log: Vec<String>,
    error_kind: Option<String>,
    message: Option<String>,
    version: Option<String>,
    path: Option<String>,
    expected_binary: Option<String>,
    searched_dirs: Option<String>,
}

impl JobState {
    fn is_terminal(&self) -> bool {
        matches!(self.phase.as_str(), "done" | "failed" | "cancelled")
    }
    fn push_log(&mut self, line: String) {
        self.log.push(redact_log_line(&line));
        if self.log.len() > 400 {
            let drop = self.log.len() - 400;
            self.log.drain(..drop);
        }
    }
    fn log_tail(&self) -> String {
        let start = self.log.len().saturating_sub(LOG_TAIL_LINES);
        let mut tail = self.log[start..].join("\n");
        if tail.len() > LOG_TAIL_BYTES {
            tail = tail[tail.len() - LOG_TAIL_BYTES..].to_string();
        }
        tail
    }
}

struct InstallJob {
    id: String,
    cli_id: String,
    started: Instant,
    cancel: AtomicBool,
    state: Mutex<JobState>,
}

impl InstallJob {
    fn poll(&self) -> InstallPollResult {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        InstallPollResult {
            ok: true,
            install_id: self.id.clone(),
            cli_id: self.cli_id.clone(),
            phase: state.phase.clone(),
            elapsed_ms: self.started.elapsed().as_millis() as u64,
            log_tail: state.log_tail(),
            error_kind: state.error_kind.clone(),
            message: state.message.clone(),
            version: state.version.clone(),
            path: state.path.clone(),
            expected_binary: state.expected_binary.clone(),
            searched_dirs: state.searched_dirs.clone(),
        }
    }
    fn set_phase(&self, phase: &str) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .phase = phase.to_string();
    }
    fn fail(&self, error_kind: &str, message: String) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.phase = "failed".to_string();
        state.error_kind = Some(error_kind.to_string());
        state.message = Some(message);
    }
    fn log(&self, line: String) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push_log(line);
    }
}

static CURRENT_JOB: Mutex<Option<Arc<InstallJob>>> = Mutex::new(None);
static INSTALL_SEQ: AtomicU64 = AtomicU64::new(0);

fn current_job() -> Option<Arc<InstallJob>> {
    CURRENT_JOB
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

/// Exact npm argv (spec 7.4). No sudo, no shell, no --ignore-scripts.
pub fn npm_install_argv(prefix: &Path, package: &str) -> Vec<String> {
    vec![
        "install".to_string(),
        "-g".to_string(),
        "--prefix".to_string(),
        prefix.display().to_string(),
        "--no-audit".to_string(),
        "--no-fund".to_string(),
        package.to_string(),
    ]
}

/// Build the installer child env from an allowlist (spec 7.4):
/// inherited keys/tokens and `npm_config_*` never pass through;
/// core sets prefix/audit/fund explicitly, agreeing with argv.
pub fn scrub_install_env(cmd: &mut Command, home: &Path, dirs: &[PathBuf]) {
    cmd.env_clear();
    cmd.env("HOME", home);
    if let Ok(joined) = std::env::join_paths(dirs) {
        cmd.env("PATH", joined);
    }
    for key in ["USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TMPDIR", "SHELL"] {
        if let Ok(value) = std::env::var(key) {
            cmd.env(key, value);
        }
    }
    let prefix = home.join(".local");
    cmd.env("npm_config_prefix", &prefix);
    cmd.env("npm_config_audit", "false");
    cmd.env("npm_config_fund", "false");
    cmd.env("NO_COLOR", "1");
    // CI deliberately unset.
}

/// Redact anything key/token-shaped before log reaches UI/logs.
pub fn redact_log_line(line: &str) -> String {
    let upper = line.to_ascii_uppercase();
    for marker in [
        "API_KEY", "APIKEY", "_TOKEN", "SECRET", "PASSWORD", "BEARER ",
        "AUTHORIZATION",
    ] {
        if let Some(idx) = upper.find(marker) {
            // Keep the label, drop the value after = or : or space.
            let after = &line[idx + marker.len()..];
            let sep = after.find(['=', ':', ' ']).map(|i| idx + marker.len() + i + 1);
            if let Some(cut) = sep {
                return format!("{}[redacted]", &line[..cut]);
            }
            return format!("{}[redacted]", &line[..idx + marker.len()]);
        }
    }
    if line.contains("sk-") {
        if let Some(idx) = line.find("sk-") {
            return format!("{}[redacted]", &line[..idx]);
        }
    }
    line.to_string()
}

/// Map npm failure output to the spec 7.7 taxonomy.
pub fn classify_npm_failure(log: &str, exit_code: Option<i32>) -> &'static str {
    let text = log.to_ascii_uppercase();
    if text.contains("EACCES") || text.contains("EPERM") {
        "permission_denied"
    } else if text.contains("E404") || text.contains("404 NOT FOUND") {
        "package_not_found"
    } else if text.contains("ENOTFOUND")
        || text.contains("EAI_AGAIN")
        || text.contains("ECONNRESET")
        || text.contains("ECONNREFUSED")
        || text.contains("ETIMEDOUT")
        || text.contains("NETWORK")
    {
        "network"
    } else {
        let _ = exit_code;
        "npm_failed"
    }
}

fn start_error(
    cli_id: &str,
    error_kind: &str,
    message: String,
    source_url: Option<String>,
) -> InstallStartResult {
    InstallStartResult {
        ok: false,
        install_id: None,
        cli_id: cli_id.to_string(),
        phase: None,
        error_kind: Some(error_kind.to_string()),
        message: Some(message),
        source_url,
        running_cli_id: None,
        warning: None,
    }
}

pub fn install_start(params: &InstallStartParams) -> InstallStartResult {
    install_start_with(params, InstallEnv::production())
}

pub fn install_start_with(
    params: &InstallStartParams,
    env: InstallEnv,
) -> InstallStartResult {
    let cli_id = params.cli_id.trim();
    let Some(entry) = lookup_cli(cli_id) else {
        return start_error(
            cli_id,
            "unknown_cli",
            format!("Unknown CLI: {cli_id}"),
            None,
        );
    };
    if entry.install.method == InstallMethod::ManualOnly {
        return start_error(
            cli_id,
            "manual_only",
            format!(
                "Crevv can't auto-install {} yet. Use the official install source.",
                entry.name
            ),
            (!entry.install.source_url.is_empty())
                .then(|| entry.install.source_url.to_string()),
        );
    }
    if !env.platform_supported {
        return start_error(
            cli_id,
            "unsupported_platform",
            "Click-to-install is available on macOS first; this platform is not supported yet."
                .to_string(),
            Some(entry.install.source_url.to_string()),
        );
    }

    // One at a time; same-cli repeat is idempotent (double-click).
    {
        let guard = CURRENT_JOB.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(job) = guard.as_ref() {
            let running = !job
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_terminal();
            if running {
                if job.cli_id == cli_id {
                    return InstallStartResult {
                        ok: true,
                        install_id: Some(job.id.clone()),
                        cli_id: cli_id.to_string(),
                        phase: Some(job.poll().phase),
                        error_kind: None,
                        message: None,
                        source_url: None,
                        running_cli_id: None,
                        warning: None,
                    };
                }
                let mut result = start_error(
                    cli_id,
                    "install_in_progress",
                    format!("Another install is already running: {}", job.cli_id),
                    None,
                );
                result.running_cli_id = Some(job.cli_id.clone());
                result.install_id = Some(job.id.clone());
                return result;
            }
        }
    }

    // Probe first (retry also lands here, so retry rescans first):
    // already installed -> no reinstall; broken -> reinstall allowed
    // with a precedence warning when the broken copy would still win.
    let mut warning: Option<String> = None;
    if let Some(existing) = resolve_in_dirs(&env.discovery_dirs, entry.install.binary_name) {
        if is_executable_file(&existing)
            && probe_binary_version(&existing, Duration::from_secs(5)).is_ok()
        {
            return start_error(
                cli_id,
                "already_installed",
                format!(
                    "{} is already installed at {}.",
                    entry.name,
                    existing.display()
                ),
                None,
            );
        }
        let prefix_bin = env.prefix().join("bin");
        let existing_dir = existing.parent().map(|p| p.to_path_buf());
        if existing_dir.as_deref() != Some(prefix_bin.as_path()) {
            let existing_rank = env
                .discovery_dirs
                .iter()
                .position(|d| Some(d) == existing_dir.as_ref());
            let prefix_rank = env.discovery_dirs.iter().position(|d| *d == prefix_bin);
            if existing_rank.is_some()
                && (prefix_rank.is_none() || existing_rank < prefix_rank)
            {
                warning = Some(format!(
                    "A broken copy at {} comes earlier in discovery order than {}; reinstalling into {} may not take effect until the broken copy is removed or fixed. Crevv will not delete it.",
                    existing.display(),
                    prefix_bin.display(),
                    env.prefix().display()
                ));
            }
        }
    }

    let seq = INSTALL_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let job = Arc::new(InstallJob {
        id: format!("install-{seq}"),
        cli_id: cli_id.to_string(),
        started: Instant::now(),
        cancel: AtomicBool::new(false),
        state: Mutex::new(JobState {
            phase: "checking_prereq".to_string(),
            log: Vec::new(),
            error_kind: None,
            message: None,
            version: None,
            path: None,
            expected_binary: Some(entry.install.binary_name.to_string()),
            searched_dirs: None,
        }),
    });
    {
        let mut guard = CURRENT_JOB.lock().unwrap_or_else(|p| p.into_inner());
        // Re-check under the write lock: a concurrent start may have
        // won while we probed.
        if let Some(existing) = guard.as_ref() {
            let running = !existing
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_terminal();
            if running {
                if existing.cli_id == cli_id {
                    return InstallStartResult {
                        ok: true,
                        install_id: Some(existing.id.clone()),
                        cli_id: cli_id.to_string(),
                        phase: Some(existing.poll().phase),
                        error_kind: None,
                        message: None,
                        source_url: None,
                        running_cli_id: None,
                        warning,
                    };
                }
                let mut result = start_error(
                    cli_id,
                    "install_in_progress",
                    format!("Another install is already running: {}", existing.cli_id),
                    None,
                );
                result.running_cli_id = Some(existing.cli_id.clone());
                result.install_id = Some(existing.id.clone());
                return result;
            }
        }
        *guard = Some(job.clone());
    }
    if let Some(w) = &warning {
        job.log(w.clone());
    }
    let entry_static: &'static CliCatalogEntry = entry;
    let job_thread = job.clone();
    std::thread::spawn(move || run_install(job_thread, entry_static, &env));
    InstallStartResult {
        ok: true,
        install_id: Some(job.id.clone()),
        cli_id: cli_id.to_string(),
        phase: Some("checking_prereq".to_string()),
        error_kind: None,
        message: None,
        source_url: None,
        running_cli_id: None,
        warning,
    }
}

pub fn install_poll(params: &InstallPollParams) -> InstallPollResult {
    match current_job() {
        Some(job) if job.id == params.install_id => job.poll(),
        _ => InstallPollResult {
            ok: false,
            install_id: params.install_id.clone(),
            cli_id: String::new(),
            phase: "failed".to_string(),
            elapsed_ms: 0,
            log_tail: String::new(),
            error_kind: Some("unknown_install".to_string()),
            message: Some("No such install. Rescan to see the current state.".to_string()),
            version: None,
            path: None,
            expected_binary: None,
            searched_dirs: None,
        },
    }
}

pub fn install_cancel(params: &InstallPollParams) -> InstallPollResult {
    match current_job() {
        Some(job) if job.id == params.install_id => {
            job.cancel.store(true, Ordering::SeqCst);
            job.poll()
        }
        _ => install_poll(params),
    }
}

pub fn install_current() -> InstallCurrentResult {
    InstallCurrentResult {
        install: current_job().map(|job| job.poll()),
    }
}

/// App quit: cancel any running install; the worker kills the group.
/// Next launch rescans and shows truth (spec 7.1).
pub fn cancel_current_install() {
    if let Some(job) = current_job() {
        job.cancel.store(true, Ordering::SeqCst);
    }
}

fn parse_node_major(version: &str) -> Option<u64> {
    let trimmed = version.trim().trim_start_matches('v');
    trimmed.split('.').next()?.parse::<u64>().ok()
}

fn probe_tool_version(dirs: &[PathBuf], name: &str) -> Option<(PathBuf, String)> {
    let path = resolve_in_dirs(dirs, name)?;
    if !is_executable_file(&path) {
        return None;
    }
    match probe_binary_version(&path, Duration::from_secs(3)) {
        Ok(Some(version)) => Some((path, version)),
        Ok(None) => Some((path, String::new())),
        Err(_) => None,
    }
}

/// Prefix must be user-writable and not a symlink into a system dir.
fn check_prefix(env: &InstallEnv) -> Result<PathBuf, String> {
    let prefix = env.prefix();
    if let Ok(meta) = std::fs::symlink_metadata(&prefix) {
        if meta.file_type().is_symlink() {
            let target = std::fs::canonicalize(&prefix)
                .map_err(|e| format!("Install prefix {} is a broken symlink: {e}", prefix.display()))?;
            let home_canon = std::fs::canonicalize(&env.home)
                .unwrap_or_else(|_| env.home.clone());
            if !target.starts_with(&home_canon) {
                return Err(format!(
                    "Install prefix {} links outside your home folder ({}); Crevv will not install through it.",
                    prefix.display(),
                    target.display()
                ));
            }
        } else if !meta.is_dir() {
            return Err(format!(
                "Install prefix {} exists and is not a folder.",
                prefix.display()
            ));
        }
    }
    std::fs::create_dir_all(prefix.join("bin")).map_err(|e| {
        format!(
            "Install prefix {} is not writable: {e}",
            prefix.display()
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&prefix)
            .map(|m| m.permissions().mode())
            .unwrap_or(0);
        if mode & 0o200 == 0 {
            return Err(format!(
                "Install prefix {} is not user-writable.",
                prefix.display()
            ));
        }
    }
    Ok(prefix)
}

fn run_install(job_arc: Arc<InstallJob>, entry: &'static CliCatalogEntry, env: &InstallEnv) {
    let job = &*job_arc;
    let package = entry.install.npm_package.unwrap_or_default();
    // --- checking_prereq ---
    job.set_phase("checking_prereq");
    let prefix = match check_prefix(env) {
        Ok(p) => p,
        Err(message) => {
            job.fail("prefix_not_writable", message);
            invalidate_login_shell_cache();
            return;
        }
    };
    let node = probe_tool_version(&env.discovery_dirs, "node");
    let npm = probe_tool_version(&env.discovery_dirs, "npm");
    let min_node: u64 = entry
        .install
        .min_node
        .and_then(|m| m.parse().ok())
        .unwrap_or(18);
    let prereq_problem = match (&node, &npm) {
        (None, _) => Some("Node.js was not found.".to_string()),
        (_, None) => Some("npm was not found.".to_string()),
        (Some((_, version)), Some(_)) => match parse_node_major(version) {
            Some(major) if major >= min_node => None,
            _ => Some(format!(
                "Node.js {version} is too old; {} needs Node {min_node} or newer.",
                entry.name
            )),
        },
    };
    if let Some(problem) = prereq_problem {
        let found = format!(
            "Found node: {}, npm: {}. Install Node.js from https://nodejs.org, then Rescan. Crevv does not install Node and never uses sudo.",
            node.as_ref().map(|(_, v)| v.as_str()).unwrap_or("not found"),
            npm.as_ref().map(|(_, v)| v.as_str()).unwrap_or("not found"),
        );
        job.fail("prereq_missing", format!("{problem} {found}"));
        invalidate_login_shell_cache();
        return;
    }
    let (npm_path, npm_version) = npm.unwrap();
    let node_version = node.map(|(_, v)| v).unwrap_or_default();
    job.log(format!(
        "Using node {node_version}, npm {npm_version} ({})",
        npm_path.display()
    ));
    if job.cancel.load(Ordering::SeqCst) {
        finish_cancelled(job);
        return;
    }

    // --- installing ---
    job.set_phase("installing");
    let argv = npm_install_argv(&prefix, package);
    job.log(format!("Running: npm {}", argv.join(" ")));
    let mut cmd = Command::new(&npm_path);
    cmd.args(&argv)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    scrub_install_env(&mut cmd, &env.home, &env.discovery_dirs);
    process_tree::configure_command(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            job.fail(
                "npm_failed",
                format!("Could not start npm at {}: {err}", npm_path.display()),
            );
            invalidate_login_shell_cache();
            return;
        }
    };
    let mut tree = process_tree::ProcessTreeGuard::new(&child);
    let job_out = Some(job_arc.clone());
    let stdout_thread = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                if let Ok(line) = line {
                    if let Some(j) = &job_out {
                        j.log(line);
                    }
                }
            }
        })
    });
    let job_err = Some(job_arc.clone());
    let stderr_thread = child.stderr.take().map(|out| {
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                if let Ok(line) = line {
                    if let Some(j) = &job_err {
                        j.log(line);
                    }
                }
            }
        })
    });

    let deadline = Instant::now() + env.timeout;
    let mut cancel_sent_at: Option<Instant> = None;
    let exit_status = loop {
        if job.cancel.load(Ordering::SeqCst) && cancel_sent_at.is_none() {
            tree.terminate_tree();
            cancel_sent_at = Some(Instant::now());
        }
        if let Some(sent) = cancel_sent_at {
            if sent.elapsed() >= env.cancel_grace {
                tree.kill_tree();
                let _ = child.kill();
            }
        }
        if Instant::now() >= deadline && cancel_sent_at.is_none() {
            tree.kill_tree();
            let _ = child.kill();
            let _ = tree.reap(&mut child);
            join_readers(stdout_thread, stderr_thread);
            job.fail(
                "install_timeout",
                format!(
                    "Install timed out after {} minutes and was stopped. Rescan to see whether anything landed, then Retry.",
                    env.timeout.as_secs() / 60
                ),
            );
            invalidate_login_shell_cache();
            return;
        }
        match tree.poll_exit(&mut child) {
            Ok(process_tree::ExitState::Running) => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Ok(_) => match tree.reap(&mut child) {
                Ok(status) => break status,
                Err(err) => {
                    join_readers(stdout_thread, stderr_thread);
                    job.fail("npm_failed", format!("Failed waiting for npm: {err}"));
                    invalidate_login_shell_cache();
                    return;
                }
            },
            Err(err) => {
                tree.kill_tree();
                let _ = child.kill();
                let _ = tree.reap(&mut child);
                join_readers(stdout_thread, stderr_thread);
                job.fail("npm_failed", format!("Failed waiting for npm: {err}"));
                invalidate_login_shell_cache();
                return;
            }
        }
    };
    join_readers(stdout_thread, stderr_thread);

    if job.cancel.load(Ordering::SeqCst) {
        finish_cancelled(job);
        return;
    }

    if !exit_status.success() {
        let log = job.poll().log_tail;
        let kind = classify_npm_failure(&log, exit_status.code());
        let message = match kind {
            "permission_denied" => format!(
                "npm was denied permission writing under {}. Crevv never retries with sudo. Check that folder's ownership, then Retry.",
                prefix.display()
            ),
            "package_not_found" => format!(
                "npm could not find package {package} (E404). This looks like a Crevv catalog error; please report it."
            ),
            "network" => {
                "npm could not reach the registry (network error). Check your connection, then Retry."
                    .to_string()
            }
            _ => format!(
                "npm install failed (exit {}). See the log tail, then Retry.",
                exit_status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".to_string())
            ),
        };
        job.fail(kind, message);
        invalidate_login_shell_cache();
        return;
    }

    // --- verifying: exit 0 is not success (spec 7.5) ---
    job.set_phase("verifying");
    invalidate_login_shell_cache();
    // Fresh discovery: prefix/bin may be new; keep injected dirs for
    // fixture tests and merge production discovery when they differ.
    let mut verify_dirs = env.discovery_dirs.clone();
    let prefix_bin = prefix.join("bin");
    if !verify_dirs.contains(&prefix_bin) {
        verify_dirs.insert(0, prefix_bin);
    }
    let searched = verify_dirs
        .iter()
        .map(|d| d.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let found = resolve_in_dirs(&verify_dirs, entry.install.binary_name);
    match found {
        Some(path) if is_executable_file(&path) => {
            match probe_binary_version(&path, Duration::from_secs(5)) {
                Ok(version) => {
                    let mut state =
                        job.state.lock().unwrap_or_else(|p| p.into_inner());
                    state.phase = "done".to_string();
                    state.version = version;
                    state.path = Some(path.display().to_string());
                    state.message = Some(format!(
                        "{} installed and verified. Choose Use this CLI or Sign in — Crevv did not switch your engine automatically.",
                        entry.name
                    ));
                }
                Err(reason) => {
                    let mut state =
                        job.state.lock().unwrap_or_else(|p| p.into_inner());
                    state.phase = "failed".to_string();
                    state.error_kind = Some("verify_failed".to_string());
                    state.message = Some(format!(
                        "Install ran but Crevv cannot run {} at {}: {reason}. It is not marked Installed.",
                        entry.install.binary_name,
                        path.display()
                    ));
                    state.path = Some(path.display().to_string());
                    state.searched_dirs = Some(searched);
                }
            }
        }
        other => {
            let mut state = job.state.lock().unwrap_or_else(|p| p.into_inner());
            state.phase = "failed".to_string();
            state.error_kind = Some("verify_failed".to_string());
            state.message = Some(format!(
                "Install ran but Crevv cannot find {} afterwards. It is not marked Installed. Rescan or Retry.",
                entry.install.binary_name
            ));
            state.path = other.map(|p| p.display().to_string());
            state.searched_dirs = Some(searched);
        }
    }
}

fn join_readers(
    a: Option<std::thread::JoinHandle<()>>,
    b: Option<std::thread::JoinHandle<()>>,
) {
    if let Some(h) = a {
        let _ = h.join();
    }
    if let Some(h) = b {
        let _ = h.join();
    }
}

fn finish_cancelled(job: &InstallJob) {
    let mut state = job.state.lock().unwrap_or_else(|p| p.into_inner());
    state.phase = "cancelled".to_string();
    state.error_kind = Some("cancelled".to_string());
    state.message = Some(
        "Install cancelled. Rescan shows whatever actually landed on this machine."
            .to_string(),
    );
    drop(state);
    invalidate_login_shell_cache();
}

/// Install registry is process-global. Tests that start installs and
/// tests whose shutdown dispatch cancels the current install must
/// serialize on this lock, or they cancel/join each other in parallel.
#[cfg(test)]
pub(crate) static INSTALL_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    use super::INSTALL_TEST_LOCK as TEST_LOCK;

    fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
        {
            let mut f = std::fs::File::create(&tmp).unwrap();
            f.write_all(body.as_bytes()).unwrap();
            f.set_permissions(std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        std::fs::rename(&tmp, &path).unwrap();
        path
    }

    struct Fixture {
        _tmp: tempfile::TempDir,
        home: PathBuf,
        bin: PathBuf,
        env: InstallEnv,
    }

    fn fixture(npm_body: &str, node_version: Option<&str>) -> Fixture {
        // Global one-at-a-time registry: drain any worker a previous
        // test left running, or this test start would join that
        // install (same cli) / be refused instead of running its own.
        if let Some(cur) = install_current().install {
            if !matches!(cur.phase.as_str(), "done" | "failed" | "cancelled") {
                let _ = wait_terminal(&cur.install_id);
            }
        }
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("home");
        let bin = tmp.path().join("fakebin");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        if let Some(v) = node_version {
            write_script(&bin, "node", &format!("#!/bin/sh\necho 'v{v}'\n"));
        }
        write_script(&bin, "npm", npm_body);
        let env = InstallEnv {
            home: home.clone(),
            discovery_dirs: vec![bin.clone(), home.join(".local/bin"), PathBuf::from("/usr/bin"), PathBuf::from("/bin")],
            platform_supported: true,
            timeout: Duration::from_secs(30),
            cancel_grace: Duration::from_millis(300),
        };
        Fixture {
            _tmp: tmp,
            home,
            bin,
            env,
        }
    }

    fn wait_terminal(install_id: &str) -> InstallPollResult {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let poll = install_poll(&InstallPollParams {
                install_id: install_id.to_string(),
            });
            if matches!(poll.phase.as_str(), "done" | "failed" | "cancelled") {
                return poll;
            }
            assert!(Instant::now() < deadline, "install stuck: {poll:?}");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn start(fx: &Fixture, cli_id: &str) -> InstallStartResult {
        install_start_with(
            &InstallStartParams {
                cli_id: cli_id.to_string(),
            },
            fx.env.clone(),
        )
    }

    #[test]
    fn argv_exact_no_sudo_no_ignore_scripts() {
        let argv = npm_install_argv(
            Path::new("/home/u/.local"),
            "@anthropic-ai/claude-code",
        );
        assert_eq!(
            argv,
            vec![
                "install",
                "-g",
                "--prefix",
                "/home/u/.local",
                "--no-audit",
                "--no-fund",
                "@anthropic-ai/claude-code"
            ]
        );
        assert!(!argv.iter().any(|a| a == "sudo" || a == "--ignore-scripts"));
    }

    #[test]
    fn params_reject_ui_supplied_command_package_argv() {
        for bad in [
            r#"{"cli_id":"claude","command":"rm -rf /"}"#,
            r#"{"cli_id":"claude","package":"evil"}"#,
            r#"{"cli_id":"claude","argv":["install"]}"#,
            r#"{"cli_id":"claude","url":"https://example.invalid"}"#,
        ] {
            assert!(
                serde_json::from_str::<InstallStartParams>(bad).is_err(),
                "must reject {bad}"
            );
        }
        assert!(serde_json::from_str::<InstallStartParams>(r#"{"cli_id":"claude"}"#).is_ok());
    }

    #[test]
    fn unknown_manual_unsupported_are_honest() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let fx = fixture("#!/bin/sh\necho 10.0.0\n", Some("22.0.0"));
        let unknown = start(&fx, "nope");
        assert_eq!(unknown.error_kind.as_deref(), Some("unknown_cli"));
        for manual in ["copilot", "pi", "kimi", "grok", "cursor-agent", "antigravity"] {
            let res = start(&fx, manual);
            assert_eq!(
                res.error_kind.as_deref(),
                Some("manual_only"),
                "{manual}: {res:?}"
            );
            assert!(!res.ok);
        }
        let mut env = fx.env.clone();
        env.platform_supported = false;
        let res = install_start_with(
            &InstallStartParams {
                cli_id: "claude".into(),
            },
            env,
        );
        assert_eq!(res.error_kind.as_deref(), Some("unsupported_platform"));
    }

    #[test]
    fn fake_npm_done_only_after_probe_with_scrubbed_env() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let tmp = tempdir().unwrap();
        let dump = tmp.path().join("dump.txt");
        let npm_body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.9.9'; exit 0; fi\nprintf '%s\\n' \"$@\" > '{dump}'\nenv >> '{dump}'\nprefix=''\nprev=''\nfor a in \"$@\"; do if [ \"$prev\" = \"--prefix\" ]; then prefix=\"$a\"; fi; prev=\"$a\"; done\nmkdir -p \"$prefix/bin\"\nprintf '#!/bin/sh\\necho \"claude 9.9.9\"\\n' > \"$prefix/bin/claude\"\nchmod +x \"$prefix/bin/claude\"\necho 'added 1 package'\n",
            dump = dump.display()
        );
        let fx = fixture(&npm_body, Some("22.0.0"));
        std::env::set_var("CREVV_TEST_API_KEY", "planted-secret-value");
        std::env::set_var("CREVV_TEST_TOKEN", "planted-token-value");
        std::env::set_var("npm_config_registry", "https://example.invalid/");
        let res = start(&fx, "claude");
        assert!(res.ok, "{res:?}");
        let poll = wait_terminal(&res.install_id.unwrap());
        std::env::remove_var("CREVV_TEST_API_KEY");
        std::env::remove_var("CREVV_TEST_TOKEN");
        std::env::remove_var("npm_config_registry");
        assert_eq!(poll.phase, "done", "{poll:?}");
        assert_eq!(poll.version.as_deref(), Some("claude 9.9.9"));
        assert!(poll.path.as_deref().unwrap().ends_with(".local/bin/claude"));
        let dump_text = std::fs::read_to_string(&dump).unwrap();
        let prefix = fx.home.join(".local");
        assert!(
            dump_text.contains(&format!(
                "install\n-g\n--prefix\n{}\n--no-audit\n--no-fund\n@anthropic-ai/claude-code",
                prefix.display()
            )),
            "argv dump: {dump_text}"
        );
        assert!(!dump_text.contains("sudo"), "{dump_text}");
        assert!(!dump_text.contains("--ignore-scripts"), "{dump_text}");
        assert!(!dump_text.contains("planted-secret-value"), "env scrub failed");
        assert!(!dump_text.contains("planted-token-value"), "env scrub failed");
        assert!(!dump_text.contains("example.invalid"), "npm_config scrub failed");
        assert!(
            dump_text.contains(&format!("npm_config_prefix={}", prefix.display())),
            "core npm_config_prefix must agree with argv: {dump_text}"
        );
        assert!(dump_text.contains("npm_config_audit=false"));
        assert!(dump_text.contains("npm_config_fund=false"));
    }

    #[test]
    fn verify_failed_when_npm_installs_nothing_or_bad_binary() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let fx = fixture(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\necho 'added 1 package'\nexit 0\n",
            Some("22.0.0"),
        );
        let res = start(&fx, "codex");
        let poll = wait_terminal(&res.install_id.unwrap());
        assert_eq!(poll.phase, "failed");
        assert_eq!(poll.error_kind.as_deref(), Some("verify_failed"));
        assert_eq!(poll.expected_binary.as_deref(), Some("codex"));
        assert!(poll.searched_dirs.is_some());

        let fx2 = fixture(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\nprefix=''; prev=''\nfor a in \"$@\"; do if [ \"$prev\" = \"--prefix\" ]; then prefix=\"$a\"; fi; prev=\"$a\"; done\nmkdir -p \"$prefix/bin\"\nprintf '#!/bin/sh\\nexit 3\\n' > \"$prefix/bin/qwen\"\nchmod +x \"$prefix/bin/qwen\"\nexit 0\n",
            Some("22.0.0"),
        );
        let res = start(&fx2, "qwen");
        let poll = wait_terminal(&res.install_id.unwrap());
        assert_eq!(poll.phase, "failed", "{poll:?}");
        assert_eq!(poll.error_kind.as_deref(), Some("verify_failed"));
    }

    #[test]
    fn prereq_missing_and_too_old_never_spawn() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let fx = fixture("#!/bin/sh\necho spawned >> /tmp/never\n", None);
        let res = start(&fx, "claude");
        let poll = wait_terminal(&res.install_id.unwrap());
        assert_eq!(poll.error_kind.as_deref(), Some("prereq_missing"));
        assert!(poll.message.as_deref().unwrap().contains("nodejs.org"));

        // Qwen needs node >= 22.
        let fx2 = fixture(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\nexit 0\n",
            Some("20.0.0"),
        );
        let res = start(&fx2, "qwen");
        let poll = wait_terminal(&res.install_id.unwrap());
        assert_eq!(poll.error_kind.as_deref(), Some("prereq_missing"));
        assert!(poll.message.as_deref().unwrap().contains("too old"));
    }

    #[test]
    fn prefix_symlink_to_system_is_refused() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let fx = fixture(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\nexit 0\n",
            Some("22.0.0"),
        );
        std::os::unix::fs::symlink("/usr", fx.home.join(".local")).unwrap();
        let res = start(&fx, "claude");
        let poll = wait_terminal(&res.install_id.unwrap());
        assert_eq!(poll.error_kind.as_deref(), Some("prefix_not_writable"));
    }

    #[test]
    fn taxonomy_eacces_network_e404() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        for (code, kind) in [
            ("EACCES", "permission_denied"),
            ("ENOTFOUND", "network"),
            ("E404", "package_not_found"),
            ("EOTHER", "npm_failed"),
        ] {
            let body = format!(
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\necho 'npm error code {code}' >&2\nexit 1\n"
            );
            let fx = fixture(&body, Some("22.0.0"));
            let res = start(&fx, "claude");
            let poll = wait_terminal(&res.install_id.unwrap());
            assert_eq!(poll.phase, "failed");
            assert_eq!(poll.error_kind.as_deref(), Some(kind), "{code}: {poll:?}");
            assert!(
                !poll.message.as_deref().unwrap_or("").contains("sudo retry"),
                "never suggest sudo retry"
            );
        }
        assert_eq!(classify_npm_failure("EACCES", Some(1)), "permission_denied");
    }

    #[test]
    fn cancel_kills_process_group() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let tmp = tempdir().unwrap();
        let pid_file = tmp.path().join("child.pid");
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\nsleep 31419 &\necho $! > '{}'\nwait\n",
            pid_file.display()
        );
        let fx = fixture(&body, Some("22.0.0"));
        let res = start(&fx, "claude");
        let id = res.install_id.clone().unwrap();
        // Wait for the child to exist, then cancel.
        let deadline = Instant::now() + Duration::from_secs(30);
        while !pid_file.exists() {
            if Instant::now() >= deadline {
                let poll = install_poll(&InstallPollParams {
                    install_id: id.clone(),
                });
                panic!("fake npm never spawned child; poll={poll:?}");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let child_pid: i32 = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        install_cancel(&InstallPollParams {
            install_id: id.clone(),
        });
        let poll = wait_terminal(&id);
        assert_eq!(poll.phase, "cancelled", "{poll:?}");
        // Child must be gone (group kill), not just the npm parent.
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let ret = unsafe { kill(child_pid, 0) };
            let gone = ret == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(3);
            if gone {
                break;
            }
            assert!(Instant::now() < deadline, "child {child_pid} survived cancel");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn double_click_idempotent_and_one_at_a_time() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let tmp = tempdir().unwrap();
        let count = tmp.path().join("spawns.txt");
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\necho spawn >> '{}'\nsleep 2\nexit 0\n",
            count.display()
        );
        let fx = fixture(&body, Some("22.0.0"));
        let first = start(&fx, "claude");
        assert!(first.ok);
        let second = start(&fx, "claude");
        assert!(second.ok);
        assert_eq!(first.install_id, second.install_id, "double-click must join");
        let other = start(&fx, "codex");
        assert_eq!(other.error_kind.as_deref(), Some("install_in_progress"));
        assert_eq!(other.running_cli_id.as_deref(), Some("claude"));
        let poll = wait_terminal(&first.install_id.unwrap());
        // Fake npm installed nothing -> verify_failed, but exactly one spawn.
        assert_eq!(poll.error_kind.as_deref(), Some("verify_failed"));
        let spawns = std::fs::read_to_string(&count).unwrap();
        assert_eq!(spawns.lines().count(), 1, "only one npm process: {spawns}");
    }

    #[test]
    fn already_installed_never_spawns() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let fx = fixture(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '10.0.0'; exit 0; fi\nexit 99\n",
            Some("22.0.0"),
        );
        write_script(&fx.bin, "claude", "#!/bin/sh\necho 'claude 1.0.0'\n");
        let res = start(&fx, "claude");
        if res.ok {
            if let Some(id) = &res.install_id {
                let _ = wait_terminal(id);
            }
        }
        assert_eq!(res.error_kind.as_deref(), Some("already_installed"), "{res:?}");
    }

    #[test]
    fn log_redaction() {
        assert!(!redact_log_line("ANTHROPIC_API_KEY=sk-secret").contains("sk-secret"));
        assert!(!redact_log_line("Authorization: Bearer abc").contains("abc"));
        assert_eq!(redact_log_line("added 1 package"), "added 1 package");
    }
}
