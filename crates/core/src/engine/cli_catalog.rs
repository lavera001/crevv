//! Canonical CLI catalog and read-only machine scan (`engine.cli.scan`).
//!
//! Responsibilities:
//! - Single source of truth for all 29 supported CLI entries (26 agent + 3 platform).
//! - Read-only binary discovery in order: custom path -> process PATH -> standard dirs.
//! - Concurrent, shell-free `<binary> --version` probe with a 3-second per-CLI timeout.
//!
//! Never downloads, installs, logs in, writes files, or spawns a shell.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::adapter_config::rfc3339_now;
use crate::engine::{load_engine_config, EngineError, EngineKind};

/// Default per-CLI timeout for the read-only `--version` probe.
pub const DEFAULT_VERSION_TIMEOUT: Duration = Duration::from_secs(3);
/// Maximum length of a sanitized version string returned to the UI.
const MAX_VERSION_LEN: usize = 120;
/// Maximum bytes read from stdout/stderr of `--version` to bound memory.
const MAX_PROBE_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CliGroup {
    Agent,
    Platform,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CliCatalogEntry {
    pub cli_id: &'static str,
    pub name: &'static str,
    pub commands: &'static [&'static str],
    pub group: CliGroup,
    pub org: &'static str,
    pub install_hint: &'static str,
    pub destination: Option<&'static str>,
}

/// Canonical 29-entry catalog (26 agent CLIs + 3 platform CLIs).
pub const CLI_CATALOG: &[CliCatalogEntry] = &[
    // Agent CLIs (26)
    CliCatalogEntry {
        cli_id: "antigravity",
        name: "Antigravity",
        commands: &["antigravity", "agy"],
        group: CliGroup::Agent,
        org: "Google Antigravity",
        install_hint: "Install Antigravity CLI from your provider docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "crevv",
        name: "Crevv CLI",
        commands: &["crevv"],
        group: CliGroup::Agent,
        org: "Workbench runner",
        install_hint: "Install Crevv CLI from release binaries",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "claude",
        name: "Claude Code",
        commands: &["claude"],
        group: CliGroup::Agent,
        org: "Anthropic official CLI",
        install_hint: "npm install -g @anthropic-ai/claude-code",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "codex",
        name: "Codex CLI",
        commands: &["codex"],
        group: CliGroup::Agent,
        org: "OpenAI official CLI",
        install_hint: "npm install -g @openai/codex",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "devin",
        name: "Devin for Terminal",
        commands: &["devin"],
        group: CliGroup::Agent,
        org: "Cognition terminal CLI",
        install_hint: "Install Devin for Terminal from Cognition docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "opencode",
        name: "OpenCode",
        commands: &["opencode", "opencode-cli"],
        group: CliGroup::Agent,
        org: "Open-source agent CLI",
        install_hint: "npm install -g opencode-ai",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "hermes",
        name: "Hermes",
        commands: &["hermes"],
        group: CliGroup::Agent,
        org: "ACP agent CLI",
        install_hint: "Install Hermes CLI from its repository",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "trae",
        name: "Trae CLI",
        commands: &["traecli", "trae"],
        group: CliGroup::Agent,
        org: "Trae",
        install_hint: "Install Trae CLI from Trae docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "grok",
        name: "Grok Build",
        commands: &["grok"],
        group: CliGroup::Agent,
        org: "xAI coding CLI",
        install_hint: "Install Grok Build CLI from xAI docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "kimi",
        name: "Kimi CLI",
        commands: &["kimi"],
        group: CliGroup::Agent,
        org: "Moonshot Kimi CLI",
        install_hint: "Install Kimi CLI from Moonshot docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "cursor-agent",
        name: "Cursor Agent",
        commands: &["cursor-agent"],
        group: CliGroup::Agent,
        org: "Cursor command line",
        install_hint: "Install Cursor Agent CLI from Cursor docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "qwen",
        name: "Qwen Code",
        commands: &["qwen"],
        group: CliGroup::Agent,
        org: "Qwen coding CLI",
        install_hint: "npm install -g @qwen-code/qwen-code",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "qodercli",
        name: "Qoder CLI",
        commands: &["qodercli"],
        group: CliGroup::Agent,
        org: "Alibaba coding CLI",
        install_hint: "Install Qoder CLI from Qoder docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "copilot",
        name: "GitHub Copilot CLI",
        commands: &["copilot", "gh-copilot"],
        group: CliGroup::Agent,
        org: "GitHub coding CLI",
        install_hint: "gh extension install github/gh-copilot",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "pi",
        name: "Pi",
        commands: &["pi"],
        group: CliGroup::Agent,
        org: "Inflection chat CLI",
        install_hint: "Install Pi CLI from its release page",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "kiro-cli",
        name: "Kiro CLI",
        commands: &["kiro-cli"],
        group: CliGroup::Agent,
        org: "Kiro agent CLI",
        install_hint: "Install Kiro CLI from Kiro docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "kilo",
        name: "Kilo",
        commands: &["kilo"],
        group: CliGroup::Agent,
        org: "Kilo Code CLI",
        install_hint: "Install Kilo CLI from Kilo docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "vibe-acp",
        name: "Mistral Vibe CLI",
        commands: &["vibe-acp"],
        group: CliGroup::Agent,
        org: "Mistral open-source CLI",
        install_hint: "Install Mistral Vibe CLI from Mistral docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "deepseek",
        name: "DeepSeek TUI",
        commands: &["deepseek"],
        group: CliGroup::Agent,
        org: "DeepSeek terminal UI",
        install_hint: "Install DeepSeek TUI from its release page",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "aider",
        name: "Aider",
        commands: &["aider"],
        group: CliGroup::Agent,
        org: "Aider",
        install_hint: "pip install aider-chat",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "reasonix",
        name: "DeepSeek Reasonix",
        commands: &["reasonix"],
        group: CliGroup::Agent,
        org: "DeepSeek native coding CLI",
        install_hint: "Install DeepSeek Reasonix CLI from its release page",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "amp",
        name: "Amp",
        commands: &["amp"],
        group: CliGroup::Agent,
        org: "Amp",
        install_hint: "Install Amp CLI from its docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "dsh",
        name: "DeepSeek Harness",
        commands: &["dsh"],
        group: CliGroup::Agent,
        org: "DeepSeek harness",
        install_hint: "Install DeepSeek Harness from its release page",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "codebuddy",
        name: "Codebuddy Code",
        commands: &["codebuddy"],
        group: CliGroup::Agent,
        org: "Codebuddy",
        install_hint: "Install Codebuddy Code CLI from its docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "mimo",
        name: "MiMo Code",
        commands: &["mimo"],
        group: CliGroup::Agent,
        org: "Xiaomi MiMo",
        install_hint: "Install MiMo Code CLI from its docs",
        destination: None,
    },
    CliCatalogEntry {
        cli_id: "atomcode",
        name: "AtomCode CLI",
        commands: &["atomcode"],
        group: CliGroup::Agent,
        org: "AtomCode",
        install_hint: "Install AtomCode CLI from its docs",
        destination: None,
    },
    // Platform CLIs (3)
    CliCatalogEntry {
        cli_id: "douyin-open-cli",
        name: "douyin-open-cli",
        commands: &["douyin-open-cli"],
        group: CliGroup::Platform,
        org: "Douyin",
        install_hint: "Install douyin-open-cli with your own Douyin account",
        destination: Some("douyin"),
    },
    CliCatalogEntry {
        cli_id: "x-adapter-slot",
        name: "X adapter slot",
        commands: &[],
        group: CliGroup::Platform,
        org: "X",
        install_hint: "Point this slot at the X CLI you install",
        destination: Some("x"),
    },
    CliCatalogEntry {
        cli_id: "youtube-adapter-slot",
        name: "YouTube adapter slot",
        commands: &[],
        group: CliGroup::Platform,
        org: "YouTube",
        install_hint: "Point this slot at the YouTube CLI you install",
        destination: Some("youtube"),
    },
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliScanStatus {
    Installed,
    NotFound,
    FoundNotLaunchable,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliSource {
    Custom,
    Path,
    Standard,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CliScanParams {
    #[serde(default)]
    pub custom_paths: HashMap<String, String>,
    #[serde(default = "default_include_version")]
    pub include_version: bool,
}

fn default_include_version() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CliScanRow {
    pub cli_id: String,
    pub name: String,
    pub commands: Vec<String>,
    pub group: CliGroup,
    pub org: String,
    pub install_hint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    pub status: CliScanStatus,
    pub path: Option<String>,
    pub source: Option<CliSource>,
    pub saved: bool,
    pub engine_id: Option<String>,
    pub reason: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CliScanResult {
    pub scanned_at: String,
    pub clis: Vec<CliScanRow>,
}

/// Public entry point for `engine.cli.scan`.
pub fn scan_clis(root: &Path, params: &CliScanParams) -> Result<CliScanResult, EngineError> {
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let standard_dirs = default_standard_dirs();
    scan_clis_with(
        root,
        params,
        CLI_CATALOG,
        &path_dirs,
        &standard_dirs,
        DEFAULT_VERSION_TIMEOUT,
    )
}

/// Configurable scan helper for deterministic tests (no global env mutation).
pub(crate) fn scan_clis_with(
    root: &Path,
    params: &CliScanParams,
    catalog: &[CliCatalogEntry],
    path_dirs: &[PathBuf],
    standard_dirs: &[PathBuf],
    timeout: Duration,
) -> Result<CliScanResult, EngineError> {
    // Validate custom paths strictly: non-empty absolute paths only.
    for (cli_id, raw_path) in &params.custom_paths {
        if raw_path.trim().is_empty() {
            return Err(EngineError::InvalidParam(format!(
                "custom_paths[{cli_id}] must not be empty"
            )));
        }
        let p = Path::new(raw_path);
        if !p.is_absolute() {
            return Err(EngineError::InvalidParam(format!(
                "custom_paths[{cli_id}] must be an absolute path"
            )));
        }
    }

    let saved_config = load_engine_config(root)?;
    let mut saved_by_cli: HashMap<String, (String, Option<String>)> = HashMap::new();
    for entry in saved_config.engines {
        if entry.kind != EngineKind::Cli {
            continue;
        }
        saved_by_cli.insert(entry.engine_id.clone(), (entry.engine_id, entry.command));
    }

    struct Resolved {
        status: CliScanStatus,
        path: Option<String>,
        source: Option<CliSource>,
        saved: bool,
        engine_id: Option<String>,
        reason: Option<String>,
        probe_path: Option<PathBuf>,
    }

    let resolved: Vec<Resolved> = catalog
        .iter()
        .map(|entry| {
            let (saved, engine_id, saved_cmd) = match saved_by_cli.get(entry.cli_id) {
                Some((id, cmd)) => (true, Some(id.clone()), cmd.clone()),
                None => {
                    let prefixed = format!("cli-{}", entry.cli_id);
                    match saved_by_cli.get(&prefixed) {
                        Some((id, cmd)) => (true, Some(id.clone()), cmd.clone()),
                        None => (false, None, None),
                    }
                }
            };

            let custom_override = params
                .custom_paths
                .get(entry.cli_id)
                .map(|s| s.as_str())
                .or_else(|| saved_cmd.as_deref().filter(|c| Path::new(c).is_absolute()));

            if let Some(custom_str) = custom_override {
                let candidate = PathBuf::from(custom_str);
                return match inspect_candidate(&candidate) {
                    CandidateCheck::Executable => Resolved {
                        status: CliScanStatus::Installed,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: None,
                        probe_path: Some(candidate),
                    },
                    CandidateCheck::NotLaunchable(reason) => Resolved {
                        status: CliScanStatus::FoundNotLaunchable,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: Some(reason),
                        probe_path: None,
                    },
                    CandidateCheck::Missing => Resolved {
                        status: CliScanStatus::NotFound,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: Some("Custom path does not exist".to_string()),
                        probe_path: None,
                    },
                    CandidateCheck::Error(reason) => Resolved {
                        status: CliScanStatus::Error,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: Some(reason),
                        probe_path: None,
                    },
                };
            }

            if entry.commands.is_empty() {
                return Resolved {
                    status: CliScanStatus::NotFound,
                    path: None,
                    source: None,
                    saved,
                    engine_id,
                    reason: Some("No CLI command configured".to_string()),
                    probe_path: None,
                };
            }

            let mut first_problem: Option<(CliScanStatus, PathBuf, CliSource, String)> = None;

            for (source, dirs) in [
                (CliSource::Path, path_dirs),
                (CliSource::Standard, standard_dirs),
            ] {
                for dir in dirs {
                    // Check directory readability without failing the whole scan.
                    if let Err(err) = std::fs::read_dir(dir) {
                        if err.kind() == std::io::ErrorKind::PermissionDenied
                            && first_problem.is_none()
                        {
                            first_problem = Some((
                                CliScanStatus::Error,
                                dir.clone(),
                                source.clone(),
                                format!("Directory unreadable: {err}"),
                            ));
                        }
                        continue;
                    }
                    for cmd in entry.commands {
                        for candidate in candidate_paths(dir, cmd) {
                            match inspect_candidate(&candidate) {
                                CandidateCheck::Executable => {
                                    return Resolved {
                                        status: CliScanStatus::Installed,
                                        path: Some(candidate.display().to_string()),
                                        source: Some(source),
                                        saved,
                                        engine_id,
                                        reason: None,
                                        probe_path: Some(candidate),
                                    };
                                }
                                CandidateCheck::NotLaunchable(reason) => {
                                    if first_problem.is_none() {
                                        first_problem = Some((
                                            CliScanStatus::FoundNotLaunchable,
                                            candidate,
                                            source.clone(),
                                            reason,
                                        ));
                                    }
                                }
                                CandidateCheck::Error(reason) => {
                                    if first_problem.is_none() {
                                        first_problem = Some((
                                            CliScanStatus::Error,
                                            candidate,
                                            source.clone(),
                                            reason,
                                        ));
                                    }
                                }
                                CandidateCheck::Missing => {}
                            }
                        }
                    }
                }
            }

            if let Some((status, path, source, reason)) = first_problem {
                Resolved {
                    status,
                    path: Some(path.display().to_string()),
                    source: Some(source),
                    saved,
                    engine_id,
                    reason: Some(reason),
                    probe_path: None,
                }
            } else {
                Resolved {
                    status: CliScanStatus::NotFound,
                    path: None,
                    source: None,
                    saved,
                    engine_id,
                    reason: Some("Not found on PATH or standard install locations".to_string()),
                    probe_path: None,
                }
            }
        })
        .collect();

    // Run `--version` probes concurrently across all launchable CLIs.
    let probe_results: Vec<Option<ProbeResult>> = if params.include_version {
        std::thread::scope(|scope| {
            let handles: Vec<_> = resolved
                .iter()
                .map(|r| {
                    r.probe_path
                        .as_ref()
                        .map(|path| scope.spawn(move || probe_version(path, timeout)))
                })
                .collect();
            handles
                .into_iter()
                .map(|h| {
                    h.map(|handle| {
                        handle.join().unwrap_or(ProbeResult::Failed(
                            "Version probe thread panicked".to_string(),
                        ))
                    })
                })
                .collect()
        })
    } else {
        resolved.iter().map(|_| None).collect()
    };

    let clis = catalog
        .iter()
        .zip(resolved.into_iter())
        .zip(probe_results.into_iter())
        .map(|((entry, res), probe)| {
            let mut status = res.status;
            let mut reason = res.reason;
            let mut version = None;

            if let Some(p) = probe {
                match p {
                    ProbeResult::Ok(ver) => {
                        status = CliScanStatus::Installed;
                        version = ver;
                    }
                    ProbeResult::TimedOut => {
                        status = CliScanStatus::Installed;
                        version = None;
                        reason = Some("Version probe timed out (version unknown)".to_string());
                    }
                    ProbeResult::Failed(msg) => {
                        status = CliScanStatus::FoundNotLaunchable;
                        version = None;
                        reason = Some(msg);
                    }
                }
            }

            CliScanRow {
                cli_id: entry.cli_id.to_string(),
                name: entry.name.to_string(),
                commands: entry.commands.iter().map(|c| c.to_string()).collect(),
                group: entry.group,
                org: entry.org.to_string(),
                install_hint: entry.install_hint.to_string(),
                destination: entry.destination.map(|d| d.to_string()),
                status,
                path: res.path,
                source: res.source,
                saved: res.saved,
                engine_id: res.engine_id,
                reason,
                version,
            }
        })
        .collect();

    Ok(CliScanResult {
        scanned_at: rfc3339_now(),
        clis,
    })
}

enum CandidateCheck {
    Executable,
    NotLaunchable(String),
    Missing,
    Error(String),
}

fn inspect_candidate(path: &Path) -> CandidateCheck {
    let symlink_meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return CandidateCheck::Missing,
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return CandidateCheck::Error(format!("Permission denied: {err}"))
        }
        Err(err) => return CandidateCheck::Error(format!("Cannot inspect file: {err}")),
    };

    if symlink_meta.file_type().is_symlink() {
        match std::fs::metadata(path) {
            Ok(target) => {
                if !target.is_file() {
                    return CandidateCheck::NotLaunchable(
                        "Symlink target is not a regular file".to_string(),
                    );
                }
                return check_executable_meta(&target);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return CandidateCheck::NotLaunchable("Broken symlink target".to_string());
            }
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                return CandidateCheck::Error(format!("Permission denied reading symlink: {err}"));
            }
            Err(err) => {
                return CandidateCheck::NotLaunchable(format!("Unreachable symlink target: {err}"))
            }
        }
    }

    if !symlink_meta.is_file() {
        return CandidateCheck::NotLaunchable("Path is not a regular file".to_string());
    }

    check_executable_meta(&symlink_meta)
}

#[cfg(unix)]
fn check_executable_meta(meta: &std::fs::Metadata) -> CandidateCheck {
    use std::os::unix::fs::PermissionsExt;
    if meta.permissions().mode() & 0o111 == 0 {
        CandidateCheck::NotLaunchable("File is not executable".to_string())
    } else {
        CandidateCheck::Executable
    }
}

#[cfg(not(unix))]
fn check_executable_meta(_meta: &std::fs::Metadata) -> CandidateCheck {
    CandidateCheck::Executable
}

enum ProbeResult {
    Ok(Option<String>),
    TimedOut,
    Failed(String),
}

fn probe_version(path: &Path, timeout: Duration) -> ProbeResult {
    let mut child = match Command::new(path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(err) => return ProbeResult::Failed(format!("Failed to launch binary: {err}")),
    };

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return ProbeResult::TimedOut;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return ProbeResult::Failed(format!("Failed waiting for version probe: {err}"));
            }
        }
    };

    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = vec![0u8; MAX_PROBE_BYTES];
        if let Ok(n) = stdout.read(&mut buf) {
            out = String::from_utf8_lossy(&buf[..n]).into_owned();
        }
    }
    let mut err_out = String::new();
    if let Some(mut stderr) = child.stderr.take() {
        let mut buf = vec![0u8; MAX_PROBE_BYTES];
        if let Ok(n) = stderr.read(&mut buf) {
            err_out = String::from_utf8_lossy(&buf[..n]).into_owned();
        }
    }

    if !status.success() {
        let code = status
            .code()
            .map(|c| format!("exit code {c}"))
            .unwrap_or_else(|| "terminated by signal".to_string());
        return ProbeResult::Failed(format!("--version failed ({code})"));
    }

    let version = extract_version_line(&out).or_else(|| extract_version_line(&err_out));
    ProbeResult::Ok(version)
}

fn extract_version_line(raw: &str) -> Option<String> {
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    let sanitized: String = line
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_VERSION_LEN)
        .collect();
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn candidate_paths(dir: &Path, command: &str) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut out = vec![dir.join(command)];
        if let Some(pathext) = std::env::var_os("PATHEXT") {
            for ext in pathext.to_string_lossy().split(';') {
                let ext = ext.trim();
                if !ext.is_empty() {
                    out.push(dir.join(format!("{command}{ext}")));
                }
            }
        } else {
            for ext in [".EXE", ".CMD", ".BAT"] {
                out.push(dir.join(format!("{command}{ext}")));
            }
        }
        out
    }
    #[cfg(not(windows))]
    {
        vec![dir.join(command)]
    }
}

pub fn default_standard_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            dirs.push(home.join(".local/bin"));
            dirs.push(home.join(".bun/bin"));
            dirs.push(home.join(".npm-global/bin"));
            dirs.push(home.join(".cargo/bin"));
            dirs.push(home.join(".volta/bin"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            dirs.push(home.join(".local/bin"));
            dirs.push(home.join(".bun/bin"));
            dirs.push(home.join(".npm-global/bin"));
            dirs.push(home.join(".cargo/bin"));
            dirs.push(home.join(".volta/bin"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
            dirs.push(appdata.join("npm"));
        }
    }
    dirs
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    fn write_script(dir: &Path, name: &str, body: &str, executable: bool) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        let mode = if executable { 0o755 } else { 0o644 };
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        path
    }

    fn one_entry(cli_id: &'static str, commands: &'static [&'static str]) -> CliCatalogEntry {
        CliCatalogEntry {
            cli_id,
            name: cli_id,
            commands,
            group: CliGroup::Agent,
            org: "test",
            install_hint: "hint",
            destination: None,
        }
    }

    #[test]
    fn canonical_catalog_has_29_entries() {
        assert_eq!(CLI_CATALOG.len(), 29);
        let agents = CLI_CATALOG.iter().filter(|e| e.group == CliGroup::Agent).count();
        let platforms = CLI_CATALOG.iter().filter(|e| e.group == CliGroup::Platform).count();
        assert_eq!(agents, 26);
        assert_eq!(platforms, 3);
        let agy = CLI_CATALOG.iter().find(|e| e.cli_id == "antigravity").unwrap();
        assert!(agy.commands.contains(&"agy"));
        let x = CLI_CATALOG.iter().find(|e| e.cli_id == "x-adapter-slot").unwrap();
        assert!(x.commands.is_empty());
        let yt = CLI_CATALOG.iter().find(|e| e.cli_id == "youtube-adapter-slot").unwrap();
        assert!(yt.commands.is_empty());
    }

    #[test]
    fn scan_detects_version_timeout_nonzero_nonexec_and_broken_symlink() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("cfg");
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();

        write_script(&bin, "okcli", "#!/bin/sh\necho '  okcli 1.2.3  '\necho 'extra'\n", true);
        write_script(&bin, "slowcli", "#!/bin/sh\nsleep 10\necho '9.9.9'\n", true);
        write_script(&bin, "badcli", "#!/bin/sh\nexit 2\n", true);
        write_script(&bin, "noexec", "#!/bin/sh\necho '1.0'\n", false);
        std::os::unix::fs::symlink(bin.join("does-not-exist"), bin.join("broken")).unwrap();

        let catalog = [
            one_entry("ok", &["okcli"]),
            one_entry("slow", &["slowcli"]),
            one_entry("bad", &["badcli"]),
            one_entry("noexec", &["noexec"]),
            one_entry("broken", &["broken"]),
            one_entry("missing", &["nope"]),
            one_entry("empty", &[]),
        ];

        let params = CliScanParams {
            custom_paths: HashMap::new(),
            include_version: true,
        };
        let started = Instant::now();
        let res = scan_clis_with(
            &root,
            &params,
            &catalog,
            &[bin],
            &[],
            Duration::from_secs(3),
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_secs(7), "elapsed {:?}", started.elapsed());

        let by_id: HashMap<_, _> = res.clis.iter().map(|r| (r.cli_id.as_str(), r)).collect();

        assert_eq!(by_id["ok"].status, CliScanStatus::Installed, "ok row: {:?}", by_id["ok"]);
        assert_eq!(by_id["ok"].version.as_deref(), Some("okcli 1.2.3"), "ok row: {:?}", by_id["ok"]);
        assert_eq!(by_id["ok"].source, Some(CliSource::Path));

        assert_eq!(by_id["slow"].status, CliScanStatus::Installed);
        assert_eq!(by_id["slow"].version, None);
        assert!(by_id["slow"].reason.as_deref().unwrap_or("").contains("timed out"));

        assert_eq!(by_id["bad"].status, CliScanStatus::FoundNotLaunchable);
        assert!(by_id["bad"].reason.as_deref().unwrap_or("").contains("exit code 2"));

        assert_eq!(by_id["noexec"].status, CliScanStatus::FoundNotLaunchable);
        assert!(by_id["noexec"].reason.as_deref().unwrap_or("").contains("not executable"));

        assert_eq!(by_id["broken"].status, CliScanStatus::FoundNotLaunchable);
        assert!(by_id["broken"].reason.as_deref().unwrap_or("").contains("symlink"));

        assert_eq!(by_id["missing"].status, CliScanStatus::NotFound);
        assert_eq!(by_id["empty"].status, CliScanStatus::NotFound);
        assert_eq!(by_id["empty"].reason.as_deref(), Some("No CLI command configured"));
    }

    #[test]
    fn scan_respects_include_version_false_and_custom_paths_and_standard_fallback() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("cfg");
        let custom_dir = tmp.path().join("custom");
        let std_dir = tmp.path().join("std");
        std::fs::create_dir_all(&custom_dir).unwrap();
        std::fs::create_dir_all(&std_dir).unwrap();

        let custom_bin = write_script(&custom_dir, "mycli", "#!/bin/sh\necho 'custom 4.5'\n", true);
        write_script(&std_dir, "stdcli", "#!/bin/sh\necho 'std 2.0'\n", true);

        let catalog = [one_entry("c1", &["ignored"]), one_entry("s1", &["stdcli"])];
        let mut custom_paths = HashMap::new();
        custom_paths.insert("c1".to_string(), custom_bin.display().to_string());

        let res = scan_clis_with(
            &root,
            &CliScanParams {
                custom_paths: custom_paths.clone(),
                include_version: false,
            },
            &catalog,
            &[],
            &[std_dir.clone()],
            Duration::from_secs(1),
        )
        .unwrap();

        assert_eq!(res.clis[0].status, CliScanStatus::Installed);
        assert_eq!(res.clis[0].source, Some(CliSource::Custom));
        assert_eq!(res.clis[0].version, None);
        assert_eq!(res.clis[1].status, CliScanStatus::Installed);
        assert_eq!(res.clis[1].source, Some(CliSource::Standard));
        assert_eq!(res.clis[1].version, None);

        // Relative custom path is rejected (-32602 at dispatch layer).
        let mut bad_paths = HashMap::new();
        bad_paths.insert("c1".to_string(), "relative/bin".to_string());
        let err = scan_clis_with(
            &root,
            &CliScanParams {
                custom_paths: bad_paths,
                include_version: true,
            },
            &catalog,
            &[],
            &[],
            Duration::from_secs(1),
        )
        .unwrap_err();
        assert!(matches!(err, EngineError::InvalidParam(_)));
    }

    #[test]
    fn scan_runs_probes_concurrently() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("cfg");
        let bin = tmp.path().join("bin");
        let sync = tmp.path().join("sync");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&sync).unwrap();

        // Deterministic concurrency proof (no wall-clock flakiness):
        // Each script touches its ready marker and waits for all three markers
        // to exist before printing its version. Sequential execution would
        // deadlock until timeout; concurrent execution finishes immediately.
        let sync_dir = sync.display().to_string();
        for i in 0..3 {
            let script = format!(
                "#!/bin/sh\ntouch '{sync_dir}/ready_{i}'\nwhile [ ! -f '{sync_dir}/ready_0' ] || [ ! -f '{sync_dir}/ready_1' ] || [ ! -f '{sync_dir}/ready_2' ]; do sleep 0.05; done\necho 'v{i}'\n"
            );
            write_script(&bin, &format!("p{i}"), &script, true);
        }
        let catalog = [
            one_entry("p0", &["p0"]),
            one_entry("p1", &["p1"]),
            one_entry("p2", &["p2"]),
        ];
        let res = scan_clis_with(
            &root,
            &CliScanParams {
                custom_paths: HashMap::new(),
                include_version: true,
            },
            &catalog,
            &[bin],
            &[],
            Duration::from_secs(15),
        )
        .unwrap();
        assert_eq!(res.clis[0].version.as_deref(), Some("v0"), "rows: {:?}", res.clis);
        assert_eq!(res.clis[1].version.as_deref(), Some("v1"), "rows: {:?}", res.clis);
        assert_eq!(res.clis[2].version.as_deref(), Some("v2"), "rows: {:?}", res.clis);
        assert!(res.clis.iter().all(|c| c.status == CliScanStatus::Installed));
    }

    #[test]
    fn scan_marks_unreadable_directory_as_error_without_failing_scan() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("cfg");
        let bad_dir = tmp.path().join("locked");
        let good_dir = tmp.path().join("good");
        std::fs::create_dir_all(&bad_dir).unwrap();
        std::fs::create_dir_all(&good_dir).unwrap();
        write_script(&good_dir, "goodcli", "#!/bin/sh\necho 'ok 1.0'\n", true);
        std::fs::set_permissions(&bad_dir, std::fs::Permissions::from_mode(0o000)).unwrap();

        let catalog = [one_entry("missing", &["missing"]), one_entry("good", &["goodcli"])];
        let res = scan_clis_with(
            &root,
            &CliScanParams {
                custom_paths: HashMap::new(),
                include_version: true,
            },
            &catalog,
            &[bad_dir.clone(), good_dir],
            &[],
            Duration::from_secs(1),
        );
        // Restore permissions before asserting so tempdir cleanup succeeds.
        let _ = std::fs::set_permissions(&bad_dir, std::fs::Permissions::from_mode(0o755));

        let res = res.unwrap();
        // When running as root, chmod 000 may still be readable; guard cleanly.
        assert_eq!(res.clis[1].status, CliScanStatus::Installed);
        assert_eq!(res.clis[1].version.as_deref(), Some("ok 1.0"));
        assert!(
            matches!(res.clis[0].status, CliScanStatus::Error | CliScanStatus::NotFound),
            "unexpected status {:?}",
            res.clis[0].status
        );
    }
}
