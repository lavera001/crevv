//! Non-interactive CLI execution, model listing, connection testing, and error
//! classification for supported local agent CLIs.
//!
//! Supported CLIs: `antigravity` (`agy`), `opencode`, `pi`, `claude`, `codex`,
//! `cursor-agent`, `copilot`, `qwen`, `kimi`, and `grok` — each via its
//! vendor-documented headless mode. Other catalog entries fail explicitly
//! with `<Name> is not supported for generation yet.` without guessing flags.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::engine::cli_catalog::{
    builtin_models, is_cli_supported, lookup_cli, process_tree, resolve_cli_for_entry,
    scrub_provider_key_env, CliGroup, CliScanParams, CliScanStatus, scan_clis,
};
use crate::engine::{load_engine_config, EngineError, EngineKind};

/// Timeout for draft generation via a local CLI subprocess.
pub const CLI_GEN_TIMEOUT: Duration = Duration::from_secs(120);
/// Timeout for `engine.test_cli`. Kept strictly below the bridge UDS 60s read
/// timeout so structured timeout errors surface cleanly to the UI.
pub const CLI_TEST_TIMEOUT: Duration = Duration::from_secs(45);
/// Timeout for refreshing a CLI's model list command in the background.
pub const CLI_MODELS_TIMEOUT: Duration = Duration::from_secs(10);
/// TTL for cached live CLI model lists before a background refresh is triggered.
pub const CLI_MODELS_CACHE_TTL: Duration = Duration::from_secs(300);
/// Shorter TTL after a failed or empty model refresh so broken CLIs do not thrash.
const CLI_MODELS_FAILURE_TTL: Duration = Duration::from_secs(30);
/// Short prompt sent by `engine.test_cli`.
pub const CLI_TEST_PROMPT: &str = "Reply with exactly ok";

/// Maximum stdout retained from a single CLI invocation (2 MiB).
pub const MAX_STDOUT_BYTES: usize = 2 * 1024 * 1024;
/// Maximum stderr retained from a single CLI invocation (64 KiB).
pub const MAX_STDERR_BYTES: usize = 64 * 1024;
/// Maximum length of a sanitized stderr summary shown to the user.
pub const MAX_STDERR_SUMMARY_CHARS: usize = 300;
/// Maximum length of a single-line reply preview returned by `engine.test_cli`.
pub const MAX_REPLY_PREVIEW_CHARS: usize = 80;
/// Grace period to finish draining stdout/stderr after the direct child exits.
const POST_EXIT_DRAIN_TIMEOUT: Duration = Duration::from_millis(200);
/// Poll interval while waiting for a CLI child process.
const POLL_INTERVAL: Duration = Duration::from_millis(15);

/// Machine-readable error classification for CLI execution and connection tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliExecErrorKind {
    NotInstalled,
    LaunchFailed,
    MissingNode,
    AuthRequired,
    Timeout,
    NonzeroExit,
    EmptyOutput,
    OutputTooLarge,
    Unsupported,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliExecError {
    pub kind: CliExecErrorKind,
    pub message: String,
}

impl CliExecError {
    pub fn new(kind: CliExecErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for CliExecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliExecError {}

#[derive(Clone, PartialEq, Eq)]
pub struct CliExecRequest {
    pub cli_id: String,
    pub display_name: String,
    pub binary_path: PathBuf,
    pub prompt: String,
    pub model: Option<String>,
    pub extra_args: Vec<String>,
    pub workdir: PathBuf,
    pub timeout: Duration,
    /// CV-129 explicit per-CLI key env (name, value) set on the child only,
    /// after scrubbing every provider-key var. Empty = own-login mode.
    pub env: Vec<(String, String)>,
}

impl std::fmt::Debug for CliExecRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CliExecRequest")
            .field("cli_id", &self.cli_id)
            .field("display_name", &self.display_name)
            .field("binary_path", &self.binary_path)
            .field("model", &self.model)
            .field("extra_args", &self.extra_args)
            .field("workdir", &self.workdir)
            .field("timeout", &self.timeout)
            // Env values may be keys: names only, never values.
            .field(
                "env_names",
                &self.env.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            )
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliExecOutput {
    pub text: String,
    pub latency_ms: u64,
}

/// Request params for `engine.test_cli`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct CliTestParams {
    #[serde(alias = "cliId")]
    pub cli_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, alias = "customPath")]
    pub custom_path: Option<String>,
}

/// Response payload for `engine.test_cli`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CliTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub reply_preview: Option<String>,
    pub error: Option<String>,
    pub error_kind: Option<CliExecErrorKind>,
}

/// Request params for `engine.cli.models`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct CliModelsParams {
    #[serde(alias = "cliId")]
    pub cli_id: String,
    #[serde(default, alias = "customPath")]
    pub custom_path: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

/// Response payload for `engine.cli.models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CliModelsResult {
    pub cli_id: String,
    pub models: Vec<String>,
    pub source: &'static str,
    pub cached: bool,
    pub refreshing: bool,
}

/// Build an isolated empty working directory under the app data root so local
/// CLIs never read or modify user project files.
pub fn isolated_workdir(root: &Path) -> std::io::Result<PathBuf> {
    let dir = root.join("cli-workdir");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Build an augmented `PATH` preserving the current environment first, then
/// adding the binary's directory, `~/.local/bin`, Node toolchain dirs, and
/// common macOS/Linux package-manager bins so GUI launches can locate Node.js.
pub fn augmented_path(binary_path: Option<&Path>) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut push = |p: PathBuf, require_exists: bool| {
        if p.as_os_str().is_empty() {
            return;
        }
        if require_exists && !p.is_dir() {
            return;
        }
        if seen.insert(p.clone()) {
            dirs.push(p);
        }
    };

    if let Some(current) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&current) {
            push(dir, false);
        }
    }

    if let Some(parent) = binary_path.and_then(|p| p.parent()) {
        push(parent.to_path_buf(), true);
    }

    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        push(home.join(".local/bin"), true);
        push(home.join(".local/share/crevv-toolchain/pi-node/bin"), true);

        let toolchain_dir = home.join(".local/share/crevv-toolchain");
        if let Ok(entries) = std::fs::read_dir(&toolchain_dir) {
            let mut node_bins: Vec<PathBuf> = entries
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name();
                    let name_str = name.to_string_lossy();
                    if name_str.starts_with("node-") {
                        let bin = e.path().join("bin");
                        bin.is_dir().then_some(bin)
                    } else {
                        None
                    }
                })
                .collect();
            node_bins.sort_by(|a, b| b.cmp(a));
            for bin in node_bins {
                push(bin, false);
            }
        }

        push(home.join(".volta/bin"), true);
        push(home.join(".fnm/aliases/default/bin"), true);
        push(home.join(".asdf/shims"), true);
        push(home.join(".nodenv/shims"), true);
        push(home.join(".bun/bin"), true);
        push(home.join(".npm-global/bin"), true);

        let nvm_dir = home.join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
            let mut nvm_bins: Vec<PathBuf> = entries
                .filter_map(|e| e.ok())
                .map(|e| e.path().join("bin"))
                .filter(|p| p.is_dir())
                .collect();
            nvm_bins.sort_by(|a, b| b.cmp(a));
            for bin in nvm_bins {
                push(bin, false);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        push(PathBuf::from("/opt/homebrew/bin"), true);
        push(PathBuf::from("/usr/local/bin"), true);
    }
    #[cfg(target_os = "linux")]
    {
        push(PathBuf::from("/usr/local/bin"), true);
    }

    std::env::join_paths(dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn push_model_and_extra(args: &mut Vec<String>, model: Option<&str>, extra_args: &[String]) {
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m.to_string());
    }
    for a in extra_args {
        let t = a.trim();
        if !t.is_empty() {
            args.push(t.to_string());
        }
    }
}

/// Build safe non-interactive command-line arguments for supported CLIs.
///
/// - Omitting `model` (or passing empty/whitespace/`CLI default`) omits `--model`.
/// - Prompts starting with `-` are passed via `--print=<prompt>` or after `--`
///   so they are never parsed as flags.
/// - Tool permissions are kept disabled/restricted (`--no-tools` on `pi`, no
///   auto-approve flags on `agy` or `opencode`).
pub fn build_cli_args(
    cli_id: &str,
    display_name: &str,
    prompt: &str,
    model: Option<&str>,
    extra_args: &[String],
) -> Result<Vec<String>, CliExecError> {
    let clean_model = model
        .map(str::trim)
        .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("cli default"));

    let mut args = Vec::new();
    match cli_id {
        "antigravity" => {
            args.push("--disable-slash-commands".to_string());
            args.push("--output-format".to_string());
            args.push("text".to_string());
            if let Some(m) = clean_model {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            for a in extra_args {
                let t = a.trim();
                if !t.is_empty() {
                    args.push(t.to_string());
                }
            }
            args.push(format!("--print={prompt}"));
        }
        "opencode" => {
            args.push("run".to_string());
            args.push("--archived".to_string());
            args.push("--format".to_string());
            args.push("default".to_string());
            if let Some(m) = clean_model {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            for a in extra_args {
                let t = a.trim();
                if !t.is_empty() {
                    args.push(t.to_string());
                }
            }
            args.push("--".to_string());
            args.push(prompt.to_string());
        }
        "pi" => {
            args.push("--print".to_string());
            args.push("--no-session".to_string());
            args.push("--no-tools".to_string());
            args.push("--mode".to_string());
            args.push("text".to_string());
            if let Some(m) = clean_model {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            for a in extra_args {
                let t = a.trim();
                if !t.is_empty() {
                    args.push(t.to_string());
                }
            }
            args.push("--".to_string());
            args.push(prompt.to_string());
        }
        "claude" => {
            args.extend(["-p", "--output-format", "text", "--no-session-persistence", "--permission-mode", "dontAsk", "--tools", ""].map(String::from));
            push_model_and_extra(&mut args, clean_model, extra_args);
            args.push("--".to_string());
            args.push(prompt.to_string());
        }
        "codex" => {
            args.extend(["--ask-for-approval", "never", "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check"].map(String::from));
            push_model_and_extra(&mut args, clean_model, extra_args);
            args.push("--".to_string());
            args.push(prompt.to_string());
        }
        "cursor-agent" => {
            args.extend(["-p", "--output-format", "text", "--mode", "ask", "--trust"].map(String::from));
            push_model_and_extra(&mut args, clean_model, extra_args);
            args.push("--".to_string());
            args.push(prompt.to_string());
        }
        "copilot" => {
            args.extend(["-s", "--no-ask-user"].map(String::from));
            if let Some(m) = clean_model {
                args.push(format!("--model={m}"));
            }
            for a in extra_args {
                let t = a.trim();
                if !t.is_empty() { args.push(t.to_string()); }
            }
            args.push("-p".to_string());
            args.push(prompt.to_string());
        }
        "qwen" => {
            args.extend(["-p", "--output-format", "text"].map(String::from));
            push_model_and_extra(&mut args, clean_model, extra_args);
            args.push("--".to_string());
            args.push(prompt.to_string());
        }
        "kimi" => {
            args.extend(["--output-format", "text"].map(String::from));
            push_model_and_extra(&mut args, clean_model, extra_args);
            args.push("-p".to_string());
            args.push(prompt.to_string());
        }
        "grok" => {
            args.extend(["--no-auto-update", "--output-format", "plain"].map(String::from));
            push_model_and_extra(&mut args, clean_model, extra_args);
            args.push("-p".to_string());
            args.push(prompt.to_string());
        }
        _ => {
            return Err(CliExecError::new(
                CliExecErrorKind::Unsupported,
                format!("{display_name} is not supported for generation yet."),
            ));
        }
    }
    Ok(args)
}

/// Remove ANSI CSI/OSC escape sequences and carriage returns.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    // CSI sequence ends at a byte in 0x40..=0x7E.
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // OSC sequence ends at BEL (\x07) or ST (\x1b\\).
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        if c == '\r' {
            continue;
        }
        out.push(c);
    }
    out
}

/// Clean raw CLI stdout into final displayable text.
pub fn clean_cli_output(cli_id: &str, raw: &str) -> String {
    let stripped = strip_ansi(raw);
    if cli_id == "kimi" {
        let cleaned: Vec<&str> = stripped.lines().map(|line| line.strip_prefix("• ").unwrap_or(line)).collect();
        return cleaned.join("\n").trim().to_string();
    }
    stripped.trim().to_string()
}

/// Strip URLs and redact common API key / bearer token shapes from text.
pub fn redact_secrets(input: &str) -> String {
    let mut out = Vec::new();
    let mut redact_next = false;
    for token in input.split_whitespace() {
        if token.starts_with("http://") || token.starts_with("https://") {
            redact_next = false;
            continue;
        }
        if redact_next {
            out.push("[redacted]");
            redact_next = false;
            continue;
        }
        if token.eq_ignore_ascii_case("bearer") {
            out.push("Bearer");
            redact_next = true;
            continue;
        }
        if is_secret_token(token) {
            out.push("[redacted]");
            continue;
        }
        out.push(token);
    }
    let joined = out.join(" ");
    scrub_key_prefixes(&joined)
}

fn is_secret_token(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_');
    if let Some(rest) = trimmed.strip_prefix("sk-") {
        return rest.len() >= 8;
    }
    if let Some(rest) = trimmed.strip_prefix("AIza") {
        return rest.len() >= 8;
    }
    false
}

fn scrub_key_prefixes(text: &str) -> String {
    let mut result = text.to_string();
    for prefix in ["sk-", "AIza"] {
        while let Some(idx) = result.find(prefix) {
            let after = &result[idx + prefix.len()..];
            let len = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .count();
            if len >= 8 {
                let end = idx + prefix.len() + len;
                result.replace_range(idx..end, "[redacted]");
            } else {
                break;
            }
        }
    }
    result
}

/// Produce a safe, single-line summary of stderr capped at 300 characters.
pub fn summarize_stderr(raw: &str) -> String {
    let stripped = strip_ansi(raw);
    let redacted = redact_secrets(&stripped);
    let single = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&single, MAX_STDERR_SUMMARY_CHARS)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Classify a non-zero exit status + stderr into a user-facing English error.
pub fn classify_nonzero_exit(
    display_name: &str,
    code: Option<i32>,
    stderr: &str,
    stdout: &str,
) -> CliExecError {
    let combined = format!("{stderr}\n{stdout}").to_lowercase();
    let missing_node = (code == Some(127) && combined.contains("node"))
        || combined.contains("node: not found")
        || combined.contains("node: no such file")
        || combined.contains("/usr/bin/env: node")
        || combined.contains("env: node:");
    if missing_node {
        return CliExecError::new(
            CliExecErrorKind::MissingNode,
            format!("{display_name} is installed but could not start because Node.js was not found."),
        );
    }

    let auth_issue = combined.contains("not signed in")
        || combined.contains("not logged in")
        || combined.contains("login required")
        || combined.contains("please log in")
        || combined.contains("please login")
        || combined.contains("please sign in")
        || combined.contains("unauthenticated")
        || combined.contains("unauthorized")
        || combined.contains("authentication required")
        || combined.contains("no credentials");
    if auth_issue {
        return CliExecError::new(
            CliExecErrorKind::AuthRequired,
            format!(
                "{display_name} is not signed in. Sign in from Settings > Models > Local CLI, then retry."
            ),
        );
    }

    let summary = summarize_stderr(if !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    });
    let code_label = code
        .map(|c| format!("code {c}"))
        .unwrap_or_else(|| "terminated by signal".to_string());
    if summary.is_empty() {
        CliExecError::new(
            CliExecErrorKind::NonzeroExit,
            format!("{display_name} exited with an error ({code_label})."),
        )
    } else {
        CliExecError::new(
            CliExecErrorKind::NonzeroExit,
            format!("{display_name} exited with an error ({code_label}): {summary}"),
        )
    }
}

struct BoundedPipeReader {
    buf: Arc<Mutex<Vec<u8>>>,
    overflowed: Arc<Mutex<bool>>,
    done: std::sync::mpsc::Receiver<()>,
}

impl BoundedPipeReader {
    fn spawn<R: Read + Send + 'static>(mut reader: R, max_bytes: usize) -> Self {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let overflowed = Arc::new(Mutex::new(false));
        let buf_clone = Arc::clone(&buf);
        let ovf_clone = Arc::clone(&overflowed);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = buf_clone.lock() {
                            if guard.len() < max_bytes {
                                let take = n.min(max_bytes - guard.len());
                                guard.extend_from_slice(&chunk[..take]);
                                if take < n {
                                    if let Ok(mut ovf) = ovf_clone.lock() {
                                        *ovf = true;
                                    }
                                }
                            } else if let Ok(mut ovf) = ovf_clone.lock() {
                                *ovf = true;
                            }
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = tx.send(());
        });
        Self {
            buf,
            overflowed,
            done: rx,
        }
    }

    fn is_done(&mut self) -> bool {
        matches!(
            self.done.try_recv(),
            Ok(()) | Err(std::sync::mpsc::TryRecvError::Disconnected)
        )
    }

    fn text(&self) -> String {
        match self.buf.lock() {
            Ok(guard) => String::from_utf8_lossy(&guard).into_owned(),
            Err(poisoned) => String::from_utf8_lossy(&poisoned.into_inner()).into_owned(),
        }
    }

    fn overflowed(&self) -> bool {
        self.overflowed.lock().map(|v| *v).unwrap_or(false)
    }
}

fn wait_for_pipes(
    stdout: &mut Option<BoundedPipeReader>,
    stderr: &mut Option<BoundedPipeReader>,
    deadline: Instant,
) -> bool {
    let mut stdout_done = stdout.is_none();
    let mut stderr_done = stderr.is_none();
    loop {
        if !stdout_done {
            stdout_done = stdout.as_mut().map(BoundedPipeReader::is_done).unwrap_or(true);
        }
        if !stderr_done {
            stderr_done = stderr.as_mut().map(BoundedPipeReader::is_done).unwrap_or(true);
        }
        if stdout_done && stderr_done {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn run_raw_command(
    display_name: &str,
    binary_path: &Path,
    args: &[String],
    workdir: Option<&Path>,
    timeout: Duration,
    env: &[(String, String)],
    cancel_check: &dyn Fn() -> bool,
) -> Result<(ExitStatus, String, String, bool, u64), CliExecError> {
    let started = Instant::now();
    let mut cmd = Command::new(binary_path);
    // CV-129 scrub-then-set on every CLI spawn: no inherited provider key,
    // only the explicitly configured per-CLI key (if any) is visible.
    scrub_provider_key_env(&mut cmd);
    for (name, value) in env {
        cmd.env(name, value);
    }
    cmd.args(args)
        .env("PATH", augmented_path(Some(binary_path)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = workdir {
        cmd.current_dir(dir);
    }
    process_tree::configure_command(&mut cmd);

    let mut child: Child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(CliExecError::new(
                CliExecErrorKind::NotInstalled,
                format!("{display_name} was not found on this machine. Check Local CLI in Settings."),
            ));
        }
        Err(err) => {
            return Err(CliExecError::new(
                CliExecErrorKind::LaunchFailed,
                format!("{display_name} could not start: {err}"),
            ));
        }
    };

    let mut tree = process_tree::ProcessTreeGuard::new(&child);
    let mut stdout_reader = child
        .stdout
        .take()
        .map(|r| BoundedPipeReader::spawn(r, MAX_STDOUT_BYTES));
    let mut stderr_reader = child
        .stderr
        .take()
        .map(|r| BoundedPipeReader::spawn(r, MAX_STDERR_BYTES));

    let deadline = started + timeout;
    let status = loop {
        if cancel_check() {
            tree.kill_tree();
            let _ = child.kill();
            let _ = tree.reap(&mut child);
            return Err(CliExecError::new(
                CliExecErrorKind::Cancelled,
                "Generation cancelled",
            ));
        }
        match tree.poll_exit(&mut child) {
            Ok(process_tree::ExitState::ExitedUnreaped) => {
                let drain_deadline = Instant::now() + POST_EXIT_DRAIN_TIMEOUT;
                if !wait_for_pipes(&mut stdout_reader, &mut stderr_reader, drain_deadline) {
                    tree.kill_tree();
                    let _ = wait_for_pipes(
                        &mut stdout_reader,
                        &mut stderr_reader,
                        Instant::now() + Duration::from_millis(50),
                    );
                }
                match tree.reap(&mut child) {
                    Ok(st) => break st,
                    Err(err) => {
                        let _ = child.kill();
                        return Err(CliExecError::new(
                            CliExecErrorKind::LaunchFailed,
                            format!("{display_name} failed while exiting: {err}"),
                        ));
                    }
                }
            }
            Ok(process_tree::ExitState::Reaped(st)) => {
                let drain_deadline = Instant::now() + POST_EXIT_DRAIN_TIMEOUT;
                if !wait_for_pipes(&mut stdout_reader, &mut stderr_reader, drain_deadline) {
                    tree.kill_tree();
                    let _ = wait_for_pipes(
                        &mut stdout_reader,
                        &mut stderr_reader,
                        Instant::now() + Duration::from_millis(50),
                    );
                }
                break st;
            }
            Ok(process_tree::ExitState::Running) => {
                if Instant::now() >= deadline {
                    tree.kill_tree();
                    let _ = child.kill();
                    let _ = tree.reap(&mut child);
                    let secs = timeout.as_secs().max(1);
                    return Err(CliExecError::new(
                        CliExecErrorKind::Timeout,
                        format!("{display_name} could not answer within {secs} seconds."),
                    ));
                }
                std::thread::sleep(POLL_INTERVAL);
            }
            Err(err) => {
                tree.kill_tree();
                let _ = child.kill();
                let _ = tree.reap(&mut child);
                return Err(CliExecError::new(
                    CliExecErrorKind::LaunchFailed,
                    format!("{display_name} failed while waiting: {err}"),
                ));
            }
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    let stdout_ovf = stdout_reader
        .as_ref()
        .map(BoundedPipeReader::overflowed)
        .unwrap_or(false);
    let out = stdout_reader.map(|r| r.text()).unwrap_or_default();
    let err = stderr_reader.map(|r| r.text()).unwrap_or_default();
    Ok((status, out, err, stdout_ovf, latency_ms))
}

/// Run a single non-interactive CLI prompt in an isolated directory.
pub fn run_cli_oneshot(
    req: &CliExecRequest,
    cancel_check: &dyn Fn() -> bool,
) -> Result<CliExecOutput, CliExecError> {
    if cancel_check() {
        return Err(CliExecError::new(
            CliExecErrorKind::Cancelled,
            "Generation cancelled",
        ));
    }
    let args = build_cli_args(
        &req.cli_id,
        &req.display_name,
        &req.prompt,
        req.model.as_deref(),
        &req.extra_args,
    )?;

    let (status, stdout, stderr, stdout_ovf, latency_ms) = run_raw_command(
        &req.display_name,
        &req.binary_path,
        &args,
        Some(&req.workdir),
        req.timeout,
        &req.env,
        cancel_check,
    )?;

    if !status.success() {
        return Err(classify_nonzero_exit(
            &req.display_name,
            status.code(),
            &stderr,
            &stdout,
        ));
    }

    if stdout_ovf {
        return Err(CliExecError::new(
            CliExecErrorKind::OutputTooLarge,
            format!("{} produced more than 2 MiB of output.", req.display_name),
        ));
    }

    let cleaned = clean_cli_output(&req.cli_id, &stdout);
    if cleaned.is_empty() {
        return Err(CliExecError::new(
            CliExecErrorKind::EmptyOutput,
            format!("{} returned empty output.", req.display_name),
        ));
    }

    Ok(CliExecOutput {
        text: cleaned,
        latency_ms,
    })
}

/// Resolve the launchable binary path for a `cli_id` without modifying config.
pub(crate) fn resolve_binary_for_cli(
    root: &Path,
    cli_id: &str,
    custom_path: Option<&str>,
) -> Result<(String, PathBuf, Option<String>, Vec<String>), CliExecError> {
    let entry = lookup_cli(cli_id);
    let display_name = entry
        .map(|e| e.name.to_string())
        .unwrap_or_else(|| cli_id.to_string());

    if let Some(raw) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        if !p.is_absolute() {
            return Err(CliExecError::new(
                CliExecErrorKind::LaunchFailed,
                format!("{display_name} custom path must be absolute."),
            ));
        }
        return Ok((display_name, p, None, Vec::new()));
    }

    // Look up saved model/args for this CLI if present.
    let mut saved_model = None;
    let mut saved_args = Vec::new();
    let mut saved_cmd = None;
    if let Ok(cfg) = load_engine_config(root) {
        if let Some(saved) = cfg.engines.into_iter().find(|e| {
            e.kind == EngineKind::Cli
                && resolve_cli_for_entry(&e.engine_id, e.cli_id.as_deref(), e.command.as_deref())
                    .map(|c| c.cli_id == cli_id)
                    .unwrap_or(false)
        }) {
            saved_model = saved.model;
            saved_args = saved.args;
            saved_cmd = saved.command;
        }
    }

    if let Some(cmd) = saved_cmd.as_deref().filter(|c| !c.trim().is_empty()) {
        let p = PathBuf::from(cmd);
        if p.is_absolute() && p.exists() {
            return Ok((display_name, p, saved_model, saved_args));
        }
    }

    let scan = scan_clis(
        root,
        &crate::engine::secret::KeyRoot::under(root.join("keys")),
        &CliScanParams {
            custom_paths: Default::default(),
            include_version: false,
        },
    )
    .map_err(|err| CliExecError::new(CliExecErrorKind::LaunchFailed, err.to_string()))?;

    let row = scan
        .clis
        .into_iter()
        .find(|r| r.cli_id == cli_id && r.group == CliGroup::Agent);
    match row {
        Some(r) if r.status == CliScanStatus::Installed => {
            if let Some(path) = r.path {
                Ok((r.name, PathBuf::from(path), saved_model, saved_args))
            } else {
                Err(CliExecError::new(
                    CliExecErrorKind::NotInstalled,
                    format!("{display_name} was not found on this machine."),
                ))
            }
        }
        Some(r) if r.status == CliScanStatus::FoundNotLaunchable => Err(CliExecError::new(
            CliExecErrorKind::LaunchFailed,
            r.reason
                .unwrap_or_else(|| format!("{display_name} is found but not launchable.")),
        )),
        _ => Err(CliExecError::new(
            CliExecErrorKind::NotInstalled,
            format!("{display_name} was not found on this machine."),
        )),
    }
}

/// Real connection test for `engine.test_cli`. Does not modify `engines.json`.
pub fn test_cli(
    root: &Path,
    params: &CliTestParams,
    env: Vec<(String, String)>,
) -> Result<CliTestResult, EngineError> {
    let cli_id = params.cli_id.trim();
    if cli_id.is_empty() {
        return Err(EngineError::InvalidParam("cli_id cannot be empty".into()));
    }

    let display_name = lookup_cli(cli_id)
        .map(|e| e.name.to_string())
        .unwrap_or_else(|| cli_id.to_string());

    // Fail fast for unverified CLIs before resolving binaries.
    if !is_cli_supported(cli_id) {
        return Ok(CliTestResult {
            ok: false,
            latency_ms: 0,
            reply_preview: None,
            error: Some(format!("{display_name} is not supported for generation yet.")),
            error_kind: Some(CliExecErrorKind::Unsupported),
        });
    }

    let (name, binary_path, saved_model, saved_args) =
        match resolve_binary_for_cli(root, cli_id, params.custom_path.as_deref()) {
            Ok(v) => v,
            Err(err) => {
                return Ok(CliTestResult {
                    ok: false,
                    latency_ms: 0,
                    reply_preview: None,
                    error: Some(err.message),
                    error_kind: Some(err.kind),
                });
            }
        };

    let workdir = match isolated_workdir(root) {
        Ok(dir) => dir,
        Err(err) => {
            return Ok(CliTestResult {
                ok: false,
                latency_ms: 0,
                reply_preview: None,
                error: Some(format!("Failed to prepare isolated working directory: {err}")),
                error_kind: Some(CliExecErrorKind::LaunchFailed),
            });
        }
    };

    // Explicit `model` overrides saved model; empty string means CLI default.
    let model = match params.model.as_deref() {
        Some(m) => {
            let t = m.trim();
            if t.is_empty() || t.eq_ignore_ascii_case("cli default") {
                None
            } else {
                Some(t.to_string())
            }
        }
        None => saved_model,
    };

    let req = CliExecRequest {
        cli_id: cli_id.to_string(),
        display_name: name,
        binary_path,
        prompt: CLI_TEST_PROMPT.to_string(),
        model,
        extra_args: saved_args,
        workdir,
        timeout: CLI_TEST_TIMEOUT,
        env,
    };

    match run_cli_oneshot(&req, &|| false) {
        Ok(out) => {
            let single_line = out
                .text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let preview = truncate_chars(&single_line, MAX_REPLY_PREVIEW_CHARS);
            Ok(CliTestResult {
                ok: true,
                latency_ms: out.latency_ms,
                reply_preview: Some(preview),
                error: None,
                error_kind: None,
            })
        }
        Err(err) => Ok(CliTestResult {
            ok: false,
            latency_ms: 0,
            reply_preview: None,
            error: Some(err.message),
            error_kind: Some(err.kind),
        }),
    }
}

/// Arguments for verified CLIs that support live model listing.
pub fn model_list_args(cli_id: &str) -> Option<Vec<String>> {
    match cli_id {
        "antigravity" => Some(vec!["models".to_string()]),
        "opencode" => Some(vec!["models".to_string()]),
        "pi" => Some(vec!["--list-models".to_string()]),
        "cursor-agent" => Some(vec!["models".to_string()]),
        "grok" => Some(vec!["models".to_string()]),
        "qwen" => Some(vec!["--list-models".to_string()]),
        _ => None,
    }
}

/// Parse model IDs printed by `agy models`, `opencode models`, or `pi --list-models`.
pub fn parse_models_output(cli_id: &str, raw: &str) -> Vec<String> {
    let clean = strip_ansi(raw);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if lower.starts_with("fetching ")
            || lower.starts_with("loading ")
            || lower.starts_with("available ")
            || lower.starts_with("no models")
            || lower.starts_with("provider ")
            || lower.starts_with("---")
            || lower.starts_with("model ")
            || lower.starts_with("models")
        {
            continue;
        }
        let id = match cli_id {
            // `pi --list-models` emits a table: `provider  model  context ...`.
            "pi" => {
                let mut cols = trimmed.split_whitespace();
                match (cols.next(), cols.next()) {
                    (Some(provider), Some(model)) => {
                        if model.contains('/') {
                            model.to_string()
                        } else {
                            format!("{provider}/{model}")
                        }
                    }
                    (Some(only), None) => only.to_string(),
                    _ => String::new(),
                }
            }
            _ => trimmed.trim_start_matches(['-', '*', '•', '>', ' ']).split_whitespace().next().unwrap_or("").trim_matches(|c| c == '(' || c == ')').to_string(),
        };
        if id.is_empty() || id.contains(' ') {
            continue;
        }
        if matches!(cli_id, "cursor-agent" | "grok" | "qwen")
            && !(id.contains('-') || id.contains('/') || id.contains('.') || id.contains(':'))
        {
            continue;
        }
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
    out
}

type CliModelsCacheKey = (String, Option<String>);

#[derive(Debug, Clone)]
struct CliModelsCacheEntry {
    models: Vec<String>,
    source: &'static str,
    fetched_at: Option<Instant>,
    refreshing: bool,
    failed: bool,
}

#[derive(Default)]
struct CliModelsCache {
    entries: Mutex<HashMap<CliModelsCacheKey, CliModelsCacheEntry>>,
}

fn global_models_cache() -> &'static Arc<CliModelsCache> {
    static CACHE: OnceLock<Arc<CliModelsCache>> = OnceLock::new();
    CACHE.get_or_init(|| Arc::new(CliModelsCache::default()))
}

/// Non-blocking, TTL-cached model listing for `engine.cli.models`.
/// Returns immediately with cached live models (or built-in fallback) and
/// refreshes in a background thread when missing, expired, or requested.
pub fn list_cli_models(
    root: &Path,
    params: &CliModelsParams,
    env: Vec<(String, String)>,
) -> Result<CliModelsResult, EngineError> {
    list_cli_models_with_cache(
        root,
        params,
        global_models_cache(),
        CLI_MODELS_CACHE_TTL,
        CLI_MODELS_TIMEOUT,
        env,
    )
}

fn list_cli_models_with_cache(
    root: &Path,
    params: &CliModelsParams,
    cache: &Arc<CliModelsCache>,
    ttl: Duration,
    timeout: Duration,
    env: Vec<(String, String)>,
) -> Result<CliModelsResult, EngineError> {
    let cli_id = params.cli_id.trim();
    if cli_id.is_empty() {
        return Err(EngineError::InvalidParam("cli_id cannot be empty".into()));
    }

    let fallback: Vec<String> = builtin_models(cli_id).iter().map(|s| (*s).to_string()).collect();
    let Some(model_args) = model_list_args(cli_id) else {
        return Ok(CliModelsResult {
            cli_id: cli_id.to_string(),
            models: fallback,
            source: "builtin",
            cached: false,
            refreshing: false,
        });
    };

    let clean_custom_path = params
        .custom_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let key: CliModelsCacheKey = (cli_id.to_string(), clean_custom_path.clone());

    let (snapshot_models, snapshot_source, had_live_cache, should_spawn) = {
        let mut map = cache.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(key.clone()).or_insert_with(|| CliModelsCacheEntry {
            models: fallback.clone(),
            source: "builtin",
            fetched_at: None,
            refreshing: false,
            failed: false,
        });

        let fresh_limit = if entry.failed {
            CLI_MODELS_FAILURE_TTL.min(ttl)
        } else {
            ttl
        };
        let is_fresh = entry
            .fetched_at
            .is_some_and(|t| t.elapsed() < fresh_limit);
        let had_live = entry.source == "cli" && !entry.models.is_empty();

        if !params.refresh && is_fresh && !entry.refreshing {
            return Ok(CliModelsResult {
                cli_id: cli_id.to_string(),
                models: entry.models.clone(),
                source: entry.source,
                cached: true,
                refreshing: false,
            });
        }

        if entry.refreshing {
            return Ok(CliModelsResult {
                cli_id: cli_id.to_string(),
                models: entry.models.clone(),
                source: entry.source,
                cached: had_live,
                refreshing: true,
            });
        }

        entry.refreshing = true;
        (entry.models.clone(), entry.source, had_live, true)
    };

    if should_spawn {
        let cache_bg = Arc::clone(cache);
        let root_bg = root.to_path_buf();
        let cli_id_bg = cli_id.to_string();
        let custom_path_bg = clean_custom_path;
        let fallback_bg = fallback;

        std::thread::spawn(move || {
            let parsed = resolve_binary_for_cli(&root_bg, &cli_id_bg, custom_path_bg.as_deref())
                .ok()
                .and_then(|(name, binary_path, _, _)| {
                    let workdir = isolated_workdir(&root_bg).ok();
                    match run_raw_command(
                        &name,
                        &binary_path,
                        &model_args,
                        workdir.as_deref(),
                        timeout,
                        &env,
                        &|| false,
                    ) {
                        Ok((status, stdout, _stderr, false, _)) if status.success() => {
                            let models = parse_models_output(&cli_id_bg, &stdout);
                            (!models.is_empty()).then_some(models)
                        }
                        _ => None,
                    }
                });

            let mut map = cache_bg.entries.lock().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(key).or_insert_with(|| CliModelsCacheEntry {
                models: fallback_bg.clone(),
                source: "builtin",
                fetched_at: None,
                refreshing: false,
                failed: false,
            });
            match parsed {
                Some(models) => {
                    entry.models = models;
                    entry.source = "cli";
                    entry.failed = false;
                }
                None => {
                    // Preserve stale live models on transient failure so users do not lose the list.
                    if entry.source != "cli" || entry.models.is_empty() {
                        entry.models = fallback_bg;
                        entry.source = "builtin";
                    }
                    entry.failed = true;
                }
            }
            entry.fetched_at = Some(Instant::now());
            entry.refreshing = false;
        });
    }

    Ok(CliModelsResult {
        cli_id: cli_id.to_string(),
        models: snapshot_models,
        source: snapshot_source,
        cached: had_live_cache,
        refreshing: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    fn write_exec(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn build_cli_args_handles_model_dash_prompt_and_unsupported() {
        // agy without model omits --model, disables slash commands, omits dangerous flags.
        let agy_default =
            build_cli_args("antigravity", "Antigravity", "-hello world", None, &[]).unwrap();
        assert!(agy_default.contains(&"--disable-slash-commands".to_string()));
        assert!(!agy_default.contains(&"--model".to_string()));
        assert!(!agy_default.contains(&"--dangerously-skip-permissions".to_string()));
        assert_eq!(agy_default.last().map(String::as_str), Some("--print=-hello world"));

        // agy with explicit model passes --model.
        let agy_model = build_cli_args(
            "antigravity",
            "Antigravity",
            "test",
            Some("gemini-helium-high"),
            &[],
        )
        .unwrap();
        assert!(agy_model.windows(2).any(|w| w == ["--model", "gemini-helium-high"]));

        // agy with "CLI default" omits --model.
        let agy_cli_def =
            build_cli_args("antigravity", "Antigravity", "test", Some("CLI default"), &[]).unwrap();
        assert!(!agy_cli_def.contains(&"--model".to_string()));

        // opencode omits --auto and separates prompt with --.
        let oc = build_cli_args("opencode", "OpenCode", "-dashed prompt", Some("m/1"), &[]).unwrap();
        assert_eq!(oc[0], "run");
        assert!(oc.contains(&"--archived".to_string()));
        assert!(!oc.contains(&"--auto".to_string()));
        assert!(oc.windows(2).any(|w| w == ["--model", "m/1"]));
        assert_eq!(&oc[oc.len() - 2..], &["--", "-dashed prompt"]);

        // pi disables tools, uses --no-session, and separates prompt with --.
        let pi = build_cli_args("pi", "Pi", "-leading dash", None, &["--thinking".into(), "low".into()]).unwrap();
        assert!(pi.contains(&"--print".to_string()));
        assert!(pi.contains(&"--no-session".to_string()));
        assert!(pi.contains(&"--no-tools".to_string()));
        assert!(!pi.contains(&"--model".to_string()));
        assert!(pi.windows(2).any(|w| w == ["--thinking", "low"]));
        assert_eq!(&pi[pi.len() - 2..], &["--", "-leading dash"]);

        // Unsupported CLI fails explicitly.
        let err = build_cli_args("devin", "Devin for Terminal", "hi", None, &[]).unwrap_err();
        assert_eq!(err.kind, CliExecErrorKind::Unsupported);
        assert_eq!(err.message, "Devin for Terminal is not supported for generation yet.");
    }

    #[test]
    fn cv132_adapters_headless_no_dangerous_flags_and_fake_cli_runs() {
        // correct: listed-but-cannot-generate must not recur for these 7;
        // each adapter argv is exact, least-privilege, dash-prompt safe.
        let cases: &[(&str, &str, &[&str])] = &[
            ("claude", "Claude Code", &["-p", "--output-format", "text", "--no-session-persistence", "--permission-mode", "dontAsk", "--tools", "", "--", "-hi"]),
            ("cursor-agent", "Cursor Agent", &["-p", "--output-format", "text", "--mode", "ask", "--trust", "--", "-hi"]),
            ("copilot", "GitHub Copilot CLI", &["-s", "--no-ask-user", "-p", "-hi"]),
            ("qwen", "Qwen Code", &["-p", "--output-format", "text", "--", "-hi"]),
            ("kimi", "Kimi CLI", &["--output-format", "text", "-p", "-hi"]),
            ("grok", "Grok Build", &["--no-auto-update", "--output-format", "plain", "-p", "-hi"]),
            ("codex", "Codex CLI", &["--ask-for-approval", "never", "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "--", "-hi"]),
        ];
        let dangerous = ["--dangerously-skip-permissions", "--force", "--yolo", "--allow-all-tools", "--always-approve", "--auto", "danger-full-access"];
        let tmp = tempdir().unwrap();
        for (id, name, expected) in cases {
            let args = build_cli_args(id, name, "-hi", None, &[]).unwrap();
            assert_eq!(args, *expected, "{id}");
            for d in dangerous { assert!(!args.iter().any(|a| a == d), "{id} {d}"); }
            // Prove it works: fake CLI binary really runs through oneshot.
            let bin = write_exec(tmp.path(), id, "#!/bin/sh\nprintf 'ARGS=%s\\n' \"$*\"\n");
            let out = run_cli_oneshot(&CliExecRequest {
                cli_id: (*id).into(), display_name: (*name).into(), binary_path: bin,
                prompt: "-hi".into(), model: None, extra_args: vec![],
                workdir: tmp.path().to_path_buf(), timeout: Duration::from_secs(20), env: vec![],
            }, &|| false).unwrap();
            assert!(out.text.contains("-hi"), "{id}: {}", out.text);
        }
        // Model passthrough.
        let m = build_cli_args("claude", "Claude Code", "hi", Some("claude-sonnet-4-5"), &[]).unwrap();
        assert!(m.windows(2).any(|w| w == ["--model", "claude-sonnet-4-5"]));
        let c = build_cli_args("codex", "Codex CLI", "hi", Some("gpt-5"), &[]).unwrap();
        assert!(c.windows(2).any(|w| w == ["--model", "gpt-5"]));
    }

    #[test]
    fn strip_ansi_and_clean_output_work() {
        let raw = "\x1b[32mHello\x1b[0m \x1b]0;title\x07world!\r\n  \n";
        assert_eq!(clean_cli_output("pi", raw), "Hello world!");
    }

    #[test]
    fn classify_errors_distinguishes_missing_node_auth_and_redacts_secrets() {
        let node_err = classify_nonzero_exit("Pi", Some(127), "env: node: No such file or directory", "");
        assert_eq!(node_err.kind, CliExecErrorKind::MissingNode);
        assert_eq!(
            node_err.message,
            "Pi is installed but could not start because Node.js was not found."
        );

        let auth_err = classify_nonzero_exit(
            "Antigravity",
            Some(1),
            "Not signed in. Visit https://example.com/login",
            "",
        );
        assert_eq!(auth_err.kind, CliExecErrorKind::AuthRequired);
        assert!(auth_err.message.contains("not signed in"));

        let secret_err = classify_nonzero_exit(
            "OpenCode",
            Some(1),
            "failed with sk-1234567890abcdef and AIzaSyD1234567890 and https://secret.example/path",
            "",
        );
        assert_eq!(secret_err.kind, CliExecErrorKind::NonzeroExit);
        assert!(!secret_err.message.contains("sk-1234567890abcdef"));
        assert!(!secret_err.message.contains("AIzaSyD1234567890"));
        assert!(!secret_err.message.contains("https://secret.example"));
        assert!(secret_err.message.contains("[redacted]"));
    }

    #[test]
    fn oneshot_runs_in_isolated_workdir_and_classifies_empty_and_timeout() {
        let tmp = tempdir().unwrap();
        let bin = tmp.path().join("bin");
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&work).unwrap();

        let ok_cli = write_exec(
            &bin,
            "pi",
            "#!/bin/sh\nprintf '\\033[32mPWD=%s ARGS=%s\\033[0m\\n' \"$PWD\" \"$*\"\n",
        );
        let out = run_cli_oneshot(
            &CliExecRequest {
                cli_id: "pi".into(),
                display_name: "Pi".into(),
                binary_path: ok_cli,
                prompt: "-hi".into(),
                model: Some("test-model".into()),
                extra_args: vec![],
                workdir: work.clone(),
                timeout: Duration::from_secs(20), env: vec![],
            },
            &|| false,
        )
        .unwrap();
        let canonical_work = work.canonicalize().unwrap_or_else(|_| work.clone());
        assert!(
            out.text.contains(&format!("PWD={}", canonical_work.display()))
                || out.text.contains(&format!("PWD={}", work.display())),
            "unexpected output: {}",
            out.text
        );
        assert!(out.text.contains("--no-tools"));
        assert!(out.text.contains("--model test-model"));
        assert!(out.text.contains("-- -hi"));

        let empty_cli = write_exec(&bin, "empty-pi", "#!/bin/sh\nprintf '\\033[0m  \\n'\n");
        let err = run_cli_oneshot(
            &CliExecRequest {
                cli_id: "pi".into(),
                display_name: "Pi".into(),
                binary_path: empty_cli,
                prompt: "hi".into(),
                model: None,
                extra_args: vec![],
                workdir: work.clone(),
                timeout: Duration::from_secs(20), env: vec![],
            },
            &|| false,
        )
        .unwrap_err();
        assert_eq!(err.kind, CliExecErrorKind::EmptyOutput);

        let slow_cli = write_exec(&bin, "slow-pi", "#!/bin/sh\nsleep 5\necho late\n");
        let err = run_cli_oneshot(
            &CliExecRequest {
                cli_id: "pi".into(),
                display_name: "Pi".into(),
                binary_path: slow_cli,
                prompt: "hi".into(),
                model: None,
                extra_args: vec![],
                workdir: work,
                timeout: Duration::from_millis(150), env: vec![],
            },
            &|| false,
        )
        .unwrap_err();
        assert_eq!(err.kind, CliExecErrorKind::Timeout);
        assert!(err.message.contains("could not answer within"));
    }

    #[test]
    fn cv129_env_injected_only_when_explicit_and_provider_keys_scrubbed() {
        let tmp = tempdir().unwrap();
        let bin = write_exec(
            tmp.path(),
            "pi",
            "#!/bin/sh\nif [ -n \"$ANTHROPIC_API_KEY\" ]; then a=set; else a=unset; fi\nif [ -n \"$OPENAI_API_KEY\" ]; then o=set; else o=unset; fi\nprintf 'ANTHROPIC=%s OPENAI=%s\\n' \"$a\" \"$o\"\n",
        );
        // A provider key in Crevv's own environment must never leak into a
        // CLI child (own-login mode), and only the explicit per-CLI key is set.
        std::env::set_var("OPENAI_API_KEY", "parent-env-canary");
        let run = |env: Vec<(String, String)>| {
            run_cli_oneshot(
                &CliExecRequest {
                    cli_id: "pi".into(),
                    display_name: "Pi".into(),
                    binary_path: bin.clone(),
                    prompt: "hi".into(),
                    model: None,
                    extra_args: vec![],
                    workdir: tmp.path().to_path_buf(),
                    timeout: Duration::from_secs(20),
                    env,
                },
                &|| false,
            )
            .unwrap()
            .text
        };
        let own_login = run(vec![]);
        let with_key = run(vec![(
            "ANTHROPIC_API_KEY".into(),
            "per-cli-canary-value".into(),
        )]);
        std::env::remove_var("OPENAI_API_KEY");
        assert!(own_login.contains("ANTHROPIC=unset OPENAI=unset"), "{own_login}");
        assert!(with_key.contains("ANTHROPIC=set OPENAI=unset"), "{with_key}");
        assert!(!with_key.contains("per-cli-canary-value"));
        assert!(!own_login.contains("parent-env-canary"));
        // Debug never prints env values.
        let req = CliExecRequest {
            cli_id: "pi".into(),
            display_name: "Pi".into(),
            binary_path: bin,
            prompt: "hi".into(),
            model: None,
            extra_args: vec![],
            workdir: tmp.path().to_path_buf(),
            timeout: Duration::from_secs(20),
            env: vec![("ANTHROPIC_API_KEY".into(), "per-cli-canary-value".into())],
        };
        assert!(!format!("{req:?}").contains("per-cli-canary-value"));
    }

    #[test]
    fn test_cli_returns_structured_ok_unsupported_and_error() {
        let tmp = tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let fake_pi = write_exec(&bin, "pi", "#!/bin/sh\necho 'ok'\n");

        let ok_res = test_cli(
            tmp.path(),
            &CliTestParams {
                cli_id: "pi".into(),
                model: None,
                custom_path: Some(fake_pi.display().to_string()),
            },
            vec![],
        )
        .unwrap();
        assert!(ok_res.ok);
        assert_eq!(ok_res.reply_preview.as_deref(), Some("ok"));
        assert_eq!(ok_res.error_kind, None);

        let unsup = test_cli(
            tmp.path(),
            &CliTestParams {
                cli_id: "devin".into(),
                model: None,
                custom_path: None,
            },
            vec![],
        )
        .unwrap();
        assert!(!unsup.ok);
        assert_eq!(unsup.error_kind, Some(CliExecErrorKind::Unsupported));
        assert_eq!(
            unsup.error.as_deref(),
            Some("Devin for Terminal is not supported for generation yet.")
        );
    }

    #[test]
    fn parse_models_output_extracts_ids_and_skips_headers() {
        let agy_raw = "Fetching available models...\ngemini-helium-high\tGemini Helium (High)\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\n";
        assert_eq!(
            parse_models_output("antigravity", agy_raw),
            vec!["gemini-helium-high", "gemini-4-hydrogen-low"]
        );

        let opencode_raw = "\x1b[32mopencode/big-pickle\x1b[0m\nollama/qwen3:8b\nnvidia/qwen/qwen4-35b-a3b\nopencode/big-pickle\n";
        assert_eq!(
            parse_models_output("opencode", opencode_raw),
            vec!["opencode/big-pickle", "ollama/qwen3:8b", "nvidia/qwen/qwen4-35b-a3b"]
        );

        let pi_raw = "provider  model     context  max-out  thinking  images\nollama    qwen3:8b  41.0K    16.4K    yes       no\nopenai    openai/gpt-5  128K  16K  yes  no\n";
        assert_eq!(
            parse_models_output("pi", pi_raw),
            vec!["ollama/qwen3:8b", "openai/gpt-5"]
        );
    }

    #[test]
    fn list_cli_models_is_nonblocking_caches_with_ttl_and_refreshes_in_background() {
        let tmp = tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let counter = tmp.path().join("calls.txt");
        let fake_oc = write_exec(
            &bin,
            "opencode",
            &format!(
                "#!/bin/sh\necho x >> {}\nsleep 0.25\nprintf 'opencode/m1\\nopencode/m2\\nopencode/m3\\nopencode/m4\\n'\n",
                counter.display()
            ),
        );
        let cache = Arc::new(CliModelsCache::default());
        let params = CliModelsParams {
            cli_id: "opencode".into(),
            custom_path: Some(fake_oc.display().to_string()),
            refresh: false,
        };

        // First call returns immediately (<200ms) with built-in fallback and refreshing=true.
        let started = Instant::now();
        let first = list_cli_models_with_cache(
            tmp.path(),
            &params,
            &cache,
            Duration::from_secs(60),
            Duration::from_secs(5),
            vec![],
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_millis(200), "must not block");
        assert!(first.refreshing);
        assert!(!first.cached);
        assert_eq!(first.source, "builtin");

        // Poll until background refresh completes. Generous bound: under a
        // full parallel suite (scrypt-heavy secret tests) the background
        // spawn can be starved well past the fake CLI sleep.
        let mut live = first;
        for _ in 0..200 {
            std::thread::sleep(Duration::from_millis(30));
            live = list_cli_models_with_cache(
                tmp.path(),
                &params,
                &cache,
                Duration::from_secs(60),
                Duration::from_secs(5),
            vec![],
            )
            .unwrap();
            if !live.refreshing {
                break;
            }
        }
        assert!(!live.refreshing);
        assert!(live.cached);
        assert_eq!(live.source, "cli");
        assert_eq!(
            live.models,
            vec!["opencode/m1", "opencode/m2", "opencode/m3", "opencode/m4"]
        );

        // Second call within TTL hits cache without re-spawning.
        let hit = list_cli_models_with_cache(
            tmp.path(),
            &params,
            &cache,
            Duration::from_secs(60),
            Duration::from_secs(5),
            vec![],
        )
        .unwrap();
        assert!(hit.cached && !hit.refreshing && hit.source == "cli");
        assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1);

        // Explicit refresh keeps stale live models immediately and triggers a background run.
        let refreshed = list_cli_models_with_cache(
            tmp.path(),
            &CliModelsParams {
                refresh: true,
                ..params.clone()
            },
            &cache,
            Duration::from_secs(60),
            Duration::from_secs(5),
            vec![],
        )
        .unwrap();
        assert!(refreshed.refreshing);
        assert!(refreshed.cached);
        assert_eq!(refreshed.source, "cli");
        assert_eq!(refreshed.models.len(), 4);

        // Unsupported CLI does not spawn and reports builtin immediately.
        let unsup = list_cli_models_with_cache(
            tmp.path(),
            &CliModelsParams {
                cli_id: "claude".into(),
                custom_path: None,
                refresh: false,
            },
            &cache,
            Duration::from_secs(60),
            Duration::from_secs(5),
            vec![],
        )
        .unwrap();
        assert!(!unsup.refreshing && !unsup.cached && unsup.source == "builtin");
    }

    #[test]
    fn build_cli_args_cv132_adapters_are_headless_safe_and_dash_prompt() {
        let cases: &[(&str, &str, &[&str])] = &[
            ("claude", "Claude Code", &["-p", "--output-format", "text", "--no-session-persistence", "--permission-mode", "dontAsk", "--tools"]),
            ("codex", "Codex CLI", &["--ask-for-approval", "never", "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check"]),
            ("cursor-agent", "Cursor Agent", &["-p", "--output-format", "text", "--mode", "ask", "--trust"]),
            ("copilot", "GitHub Copilot CLI", &["-s", "--no-ask-user", "-p"]),
            ("qwen", "Qwen Code", &["-p", "--output-format", "text"]),
            ("kimi", "Kimi CLI", &["--output-format", "text", "-p"]),
            ("grok", "Grok Build", &["--no-auto-update", "--output-format", "plain", "-p"]),
        ];
        for (cli_id, name, required) in cases {
            assert!(is_cli_supported(cli_id), "{cli_id} must be supported");
            let args = build_cli_args(cli_id, name, "-dashed prompt", Some("model-x"), &[]).unwrap();
            for frag in *required {
                assert!(args.iter().any(|a| a == frag), "{cli_id} missing {frag}: {args:?}");
            }
            assert!(args.windows(2).any(|w| w == ["--model", "model-x"]) || args.iter().any(|a| a == "--model=model-x"), "{cli_id} model: {args:?}");
            assert_eq!(args.last().map(String::as_str), Some("-dashed prompt"), "{cli_id}");
            let before_last = &args[args.len() - 2];
            assert!(before_last == "--" || before_last == "-p", "{cli_id} separator: {args:?}");
            for bad in ["--yolo", "--force", "--allow-all", "--dangerously-skip-permissions", "--auto", "danger-full-access", "workspace-write", "bypassPermissions"] {
                assert!(!args.iter().any(|a| a == bad), "{cli_id} has {bad}");
            }
            let def = build_cli_args(cli_id, name, "hi", Some("CLI default"), &[]).unwrap();
            assert!(!def.iter().any(|a| a.starts_with("--model")), "{cli_id} default: {def:?}");
        }
        let codex = build_cli_args("codex", "Codex CLI", "hi", None, &[]).unwrap();
        assert!(codex.iter().position(|a| a == "--ask-for-approval") < codex.iter().position(|a| a == "exec"));
    }

    #[test]
    fn cv132_fake_binaries_generate_and_test_cli_ok() {
        let tmp = tempdir().unwrap();
        let bin = tmp.path().join("bin");
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        for (cli_id, name) in [("claude", "Claude Code"), ("codex", "Codex CLI"), ("cursor-agent", "Cursor Agent"), ("copilot", "GitHub Copilot CLI"), ("qwen", "Qwen Code"), ("kimi", "Kimi CLI"), ("grok", "Grok Build")] {
            let body = if cli_id == "kimi" {
                "#!/bin/sh\nprintf '• ok %s\\n' \"$*\"\n".to_string()
            } else {
                "#!/bin/sh\nprintf 'ok %s\\n' \"$*\"\n".to_string()
            };
            let fake = write_exec(&bin, cli_id, &body);
            let out = run_cli_oneshot(&CliExecRequest {
                cli_id: cli_id.into(), display_name: name.into(), binary_path: fake.clone(),
                prompt: "Reply with exactly ok".into(), model: Some("model-x".into()),
                extra_args: vec![], workdir: work.clone(), timeout: Duration::from_secs(20), env: vec![],
            }, &|| false).unwrap_or_else(|e| panic!("{cli_id} oneshot: {}", e.message));
            assert!(out.text.starts_with("ok "), "{cli_id}: {}", out.text);
            assert!(out.text.contains("model-x"), "{cli_id}: {}", out.text);
            assert!(out.text.contains("Reply with exactly ok"), "{cli_id}: {}", out.text);
            let res = test_cli(tmp.path(), &CliTestParams {
                cli_id: cli_id.into(), model: None,
                custom_path: Some(fake.display().to_string()),
            }, vec![]).unwrap();
            assert!(res.ok, "{cli_id} test_cli: {:?}", res.error);
            assert_eq!(res.error_kind, None);
        }
    }

    #[test]
    fn cv132_model_list_args_and_parsing() {
        assert_eq!(model_list_args("cursor-agent"), Some(vec!["models".to_string()]));
        assert_eq!(model_list_args("grok"), Some(vec!["models".to_string()]));
        assert_eq!(model_list_args("qwen"), Some(vec!["--list-models".to_string()]));
        assert_eq!(model_list_args("claude"), None);
        assert_eq!(model_list_args("codex"), None);
        assert_eq!(model_list_args("copilot"), None);
        assert_eq!(model_list_args("kimi"), None);
        assert_eq!(parse_models_output("cursor-agent", "Available models:\ngpt-5.2 - GPT-5.2\nclaude-opus-4-8 - Claude Opus\ngpt-5.2 - dup\n"), vec!["gpt-5.2", "claude-opus-4-8"]);
        assert_eq!(parse_models_output("grok", "Models:\n- grok-4.5 (default)\n* grok-composer-2.5-fast\n"), vec!["grok-4.5", "grok-composer-2.5-fast"]);
        assert_eq!(parse_models_output("qwen", "qwen3-coder-plus\nqwen3-max\n"), vec!["qwen3-coder-plus", "qwen3-max"]);
        assert_eq!(clean_cli_output("kimi", "• hello\n• world\n"), "hello\nworld");
    }

    #[test]
    fn timeout_constant_is_below_bridge_read_timeout() {
        assert!(CLI_TEST_TIMEOUT < Duration::from_secs(60));
        assert_eq!(CLI_GEN_TIMEOUT, Duration::from_secs(120));
    }
}
