//! Canonical CLI catalog and read-only machine scan (`engine.cli.scan`).
//!
//! Responsibilities:
//! - Single source of truth for all 28 supported CLI entries (25 agent + 3 platform).
//! - Read-only binary discovery in order: custom path -> process PATH -> standard dirs.
//! - Concurrent, shell-free `<binary> --version` probe with a 3-second per-CLI timeout.
//!
//! Never downloads, installs, logs in, writes files, or spawns a shell.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::adapter_config::rfc3339_now;
use crate::engine::secret::KeyRoot;
use crate::engine::{
    has_cli_key, load_engine_config, resolve_active_engine_id, EngineError, EngineKind,
};

/// Default per-CLI timeout for the read-only `--version` probe.
pub const DEFAULT_VERSION_TIMEOUT: Duration = Duration::from_secs(3);
/// Maximum length of a sanitized version string returned to the UI.
const MAX_VERSION_LEN: usize = 120;
/// Maximum bytes read from stdout/stderr of `--version` to bound memory.
const MAX_PROBE_BYTES: usize = 4096;
/// Grace period to finish draining stdout/stderr after the direct child exits,
/// before terminating any descendant still holding a pipe open.
const POST_EXIT_DRAIN_TIMEOUT: Duration = Duration::from_millis(150);
/// Poll interval while waiting for a probed child process to exit.
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// CV-129: provider API-key env vars scrubbed from every CLI child process
/// before the explicitly configured per-CLI key (if any) is set. A CLI in
/// own-login mode therefore never silently inherits a provider key from
/// Crevv's environment, and a per-CLI key is the only key it can see.
pub const PROVIDER_KEY_ENV_VARS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "XAI_API_KEY",
    "DASHSCOPE_API_KEY",
    "MOONSHOT_API_KEY",
    "KIMI_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "COHERE_API_KEY",
    "TOGETHER_API_KEY",
    "FIREWORKS_API_KEY",
    "PERPLEXITY_API_KEY",
    "CURSOR_API_KEY",
    "COPILOT_GITHUB_TOKEN",
    "AMP_API_KEY",
    "CREVV_CLI_API_KEY",
];

/// Remove every provider-key env var from a command about to spawn a CLI.
pub fn scrub_provider_key_env(cmd: &mut Command) {
    for name in PROVIDER_KEY_ENV_VARS {
        cmd.env_remove(name);
    }
}

/// CV-129: default env var a per-CLI key is passed through for `cli_id`.
/// The user may override it explicitly when setting the key.
pub fn suggested_key_env(cli_id: &str) -> &'static str {
    match cli_id.trim().to_ascii_lowercase().as_str() {
        "claude" => "ANTHROPIC_API_KEY",
        "codex" | "opencode" => "OPENAI_API_KEY",
        "gemini" | "antigravity" | "agy" => "GEMINI_API_KEY",
        "grok" => "XAI_API_KEY",
        "kimi" => "KIMI_API_KEY",
        "qwen" => "DASHSCOPE_API_KEY",
        "cursor-agent" | "cursor" => "CURSOR_API_KEY",
        "copilot" => "COPILOT_GITHUB_TOKEN",
        "amp" => "AMP_API_KEY",
        _ => "CREVV_CLI_API_KEY",
    }
}

/// CV-129: an explicit per-CLI key env name must be a plain env identifier.
/// Process-control env vars a per-CLI key must never overwrite (CV-129 INV-5).
pub const KEY_ENV_DENYLIST: &[&str] = &[
    "PATH", "HOME", "SHELL", "USER", "LOGNAME", "LANG", "TERM", "TMPDIR",
    "NODE_OPTIONS", "PYTHONPATH", "PYTHONHOME", "RUBYOPT", "PERL5OPT",
    "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH",
];

pub fn validate_key_env_name(name: &str) -> Result<(), String> {
    if KEY_ENV_DENYLIST.contains(&name)
        || name.starts_with("LC_")
        || name.starts_with("LD_")
        || name.starts_with("DYLD_")
    {
        return Err(format!(
            "Invalid key env name `{name}`: process-control variables cannot carry a key"
        ));
    }
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() || c == '_' => {}
        _ => return Err(format!("Invalid key env name `{name}`: must match [A-Z_][A-Z0-9_]*")),
    }
    if name.len() > 64 || !chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') {
        return Err(format!("Invalid key env name `{name}`: must match [A-Z_][A-Z0-9_]*"));
    }
    Ok(())
}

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

/// Canonical 28-entry catalog (25 agent CLIs + 3 platform CLIs).
pub const CLI_CATALOG: &[CliCatalogEntry] = &[
    // Agent CLIs (25)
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
        commands: &["copilot"],
        group: CliGroup::Agent,
        org: "GitHub coding CLI",
        install_hint: "npm install -g @github/copilot",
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

/// Built-in fallback model lists for verified local CLIs.
pub fn builtin_models(cli_id: &str) -> &'static [&'static str] {
    match cli_id {
        "antigravity" => &[
            "gemini-helium-high",
            "gemini-helium-xhigh",
            "gemini-helium-medium",
            "gemini-helium-low",
            "gemini-4-hydrogen-high",
            "gemini-4-hydrogen-xhigh",
            "gemini-4-hydrogen-medium",
            "gemini-4-hydrogen-low",
        ],
        "opencode" => &[
            "anthropic/claude-sonnet-4-5",
            "openai/gpt-5",
            "google/gemini-2.5-pro",
        ],
        "pi" => &["claude-sonnet-4-5", "gpt-5", "gemini-2.5-pro"],
        "claude" => &["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"],
        "codex" => &["gpt-5", "gpt-5-codex"],
        "cursor-agent" => &["auto"],
        "copilot" => &["gpt-5", "claude-sonnet-4-5"],
        "qwen" => &["qwen3-coder-plus"],
        "kimi" => &["kimi-k2"],
        "grok" => &["grok-4"],
        _ => &[],
    }
}

/// Whether non-interactive execution is verified for a catalog CLI.
pub fn is_cli_supported(cli_id: &str) -> bool {
    matches!(cli_id, "antigravity" | "opencode" | "pi" | "claude" | "codex" | "cursor-agent" | "copilot" | "qwen" | "kimi" | "grok")
}

/// Verified login command for a CLI, if it has one. Crevv never captures
/// credentials; the CLI owns its auth. `None` = no login flow (API key only
/// or unknown), UI must say so honestly instead of guessing `<id> login`.
pub fn cli_login_command(cli_id: &str) -> Option<&'static [&'static str]> {
    match cli_id {
        "claude" => Some(&["claude", "auth", "login"]),
        "codex" => Some(&["codex", "login", "--device-auth"]),
        "cursor-agent" => Some(&["cursor-agent", "login"]),
        "copilot" => Some(&["copilot", "login"]),
        "kimi" => Some(&["kimi", "login"]),
        "grok" => Some(&["grok", "login", "--device-code"]),
        "opencode" => Some(&["opencode", "auth", "login"]),
        "antigravity" => Some(&["agy", "auth", "login"]),
        "pi" => Some(&["pi", "auth", "login"]),
        _ => None,
    }
}

/// Look up a catalog entry by `cli_id`.
pub fn lookup_cli(cli_id: &str) -> Option<&'static CliCatalogEntry> {
    CLI_CATALOG.iter().find(|e| e.cli_id == cli_id)
}

/// Extract the filename component of a command string or absolute path.
pub fn command_basename(command: &str) -> &str {
    command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(command)
        .trim()
}

/// Match a persisted engine entry to its canonical catalog entry in order:
/// explicit `cli_id`, `engine_id` (with or without `cli-` prefix), then
/// command basename.
pub fn resolve_cli_for_entry(
    engine_id: &str,
    cli_id: Option<&str>,
    command: Option<&str>,
) -> Option<&'static CliCatalogEntry> {
    if let Some(cid) = cli_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(entry) = lookup_cli(cid) {
            return Some(entry);
        }
    }
    if let Some(entry) = lookup_cli(engine_id) {
        return Some(entry);
    }
    if let Some(stripped) = engine_id.strip_prefix("cli-") {
        if let Some(entry) = lookup_cli(stripped) {
            return Some(entry);
        }
    }
    if let Some(cmd) = command.map(command_basename).filter(|s| !s.is_empty()) {
        if let Some(entry) = CLI_CATALOG
            .iter()
            .find(|e| e.commands.iter().any(|c| *c == cmd))
        {
            return Some(entry);
        }
    }
    None
}

/// Return a human-friendly display name for a CLI engine, never exposing a
/// directory path.
pub fn friendly_cli_name(engine_id: &str, cli_id: Option<&str>, command: Option<&str>) -> String {
    if let Some(entry) = resolve_cli_for_entry(engine_id, cli_id, command) {
        return entry.name.to_string();
    }
    if let Some(cmd) = command.map(command_basename).filter(|s| !s.is_empty()) {
        return cmd.to_string();
    }
    engine_id.to_string()
}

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
    pub supported: bool,
    pub builtin_models: Vec<String>,
    pub active: bool,
    pub model: Option<String>,
    pub custom_args: Vec<String>,
    /// CV-129: per-CLI explicit key configured (mask/env only, never the key).
    #[serde(default)]
    pub key_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_key_env: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_key_mask: Option<String>,
    /// Env var a newly set per-CLI key would use by default for this CLI.
    pub suggested_key_env: String,
    /// CV-129: "cli_api_key" when a per-CLI key is configured, else "cli_login".
    pub auth_mode: &'static str,
    /// Verified in-app sign-in exists (core single source; UI must not guess).
    pub login_supported: bool,
    pub login_command: Option<String>,
    pub login_next_step: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CliScanResult {
    pub scanned_at: String,
    pub clis: Vec<CliScanRow>,
}

/// Public entry point for `engine.cli.scan`.
pub fn scan_clis(
    root: &Path,
    key_root: &KeyRoot,
    params: &CliScanParams,
) -> Result<CliScanResult, EngineError> {
    let mut path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    // GUI apps inherit a minimal PATH; the user's login shell knows where
    // their CLIs really live. Merge it (deduped, order preserved).
    for dir in login_shell_path_dirs() {
        if !path_dirs.contains(&dir) { path_dirs.push(dir); }
    }
    let standard_dirs = default_standard_dirs();
    scan_clis_with(
        root,
        params,
        CLI_CATALOG,
        &path_dirs,
        &standard_dirs,
        DEFAULT_VERSION_TIMEOUT,
        Some(key_root),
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
    key_root: Option<&KeyRoot>,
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
    let active_engine_id = resolve_active_engine_id(&saved_config, None);
    let saved_clis: Vec<_> = saved_config
        .engines
        .into_iter()
        .filter(|e| e.kind == EngineKind::Cli)
        .collect();

    struct Resolved {
        status: CliScanStatus,
        path: Option<String>,
        source: Option<CliSource>,
        saved: bool,
        engine_id: Option<String>,
        reason: Option<String>,
        probe_path: Option<PathBuf>,
        active: bool,
        model: Option<String>,
        custom_args: Vec<String>,
        cli_key_env: Option<String>,
        cli_key_mask: Option<String>,
    }

    let resolved: Vec<Resolved> = catalog
        .iter()
        .map(|entry| {
            // Match saved CLI records in order: explicit cli_id, engine_id / cli-{cli_id},
            // then command basename.
            let matched = saved_clis
                .iter()
                .find(|e| e.cli_id.as_deref() == Some(entry.cli_id))
                .or_else(|| {
                    let prefixed = format!("cli-{}", entry.cli_id);
                    saved_clis
                        .iter()
                        .find(|e| e.engine_id == entry.cli_id || e.engine_id == prefixed)
                })
                .or_else(|| {
                    saved_clis.iter().find(|e| {
                        e.command
                            .as_deref()
                            .map(command_basename)
                            .is_some_and(|base| entry.commands.contains(&base))
                    })
                });
            let (saved, engine_id, saved_cmd, active, model, custom_args, cli_key_env, cli_key_mask) = match matched {
                Some(e) => (
                    true,
                    Some(e.engine_id.clone()),
                    e.command.clone(),
                    active_engine_id.as_deref() == Some(e.engine_id.as_str()),
                    e.model.clone(),
                    e.args.clone(),
                    e.cli_key_env.clone(),
                    e.cli_key_mask.clone(),
                ),
                None => (false, None, None, false, None, Vec::new(), None, None),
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
                        active,
                        model,
                        custom_args,
                        cli_key_env,
                        cli_key_mask,
                    },
                    CandidateCheck::NotLaunchable(reason) => Resolved {
                        status: CliScanStatus::FoundNotLaunchable,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: Some(reason),
                        probe_path: None,
                        active,
                        model,
                        custom_args,
                        cli_key_env,
                        cli_key_mask,
                    },
                    CandidateCheck::Missing => Resolved {
                        status: CliScanStatus::NotFound,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: Some("Custom path does not exist".to_string()),
                        probe_path: None,
                        active,
                        model,
                        custom_args,
                        cli_key_env,
                        cli_key_mask,
                    },
                    CandidateCheck::Error(reason) => Resolved {
                        status: CliScanStatus::Error,
                        path: Some(candidate.display().to_string()),
                        source: Some(CliSource::Custom),
                        saved,
                        engine_id,
                        reason: Some(reason),
                        probe_path: None,
                        active,
                        model,
                        custom_args,
                        cli_key_env,
                        cli_key_mask,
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
                    active,
                    model,
                    custom_args,
                    cli_key_env,
                    cli_key_mask,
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
                                        active,
                                        model,
                                        custom_args,
                                        cli_key_env,
                                        cli_key_mask,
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
                    active,
                    model,
                    custom_args,
                    cli_key_env,
                    cli_key_mask,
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
                    active,
                    model,
                    custom_args,
                    cli_key_env,
                    cli_key_mask,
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

            let key_configured = match (key_root, res.engine_id.as_deref()) {
                // Authoritative: the encrypted secret file exists.
                (Some(kr), Some(id)) => has_cli_key(kr, id),
                _ => res.cli_key_env.is_some() && res.cli_key_mask.is_some(),
            };
            let (login_supported, login_command, login_next_step) =
                crate::engine::cli_login::login_info(entry.cli_id, entry.name);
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
                supported: is_cli_supported(entry.cli_id),
                builtin_models: builtin_models(entry.cli_id)
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
                active: res.active,
                model: res.model,
                custom_args: res.custom_args,
                key_configured,
                cli_key_env: res.cli_key_env,
                cli_key_mask: res.cli_key_mask,
                suggested_key_env: suggested_key_env(entry.cli_id).to_string(),
                auth_mode: if key_configured { "cli_api_key" } else { "cli_login" },
                login_supported,
                login_command,
                login_next_step,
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

struct PipeReader {
    buf: Arc<Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Receiver<()>,
}

impl PipeReader {
    fn spawn<R: Read + Send + 'static>(mut reader: R) -> Self {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let buf_clone = Arc::clone(&buf);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 1024];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = buf_clone.lock() {
                            if guard.len() < MAX_PROBE_BYTES {
                                let take = n.min(MAX_PROBE_BYTES - guard.len());
                                guard.extend_from_slice(&chunk[..take]);
                            }
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = tx.send(());
        });
        Self { buf, done: rx }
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
}

fn wait_for_pipes(
    stdout: &mut Option<PipeReader>,
    stderr: &mut Option<PipeReader>,
    deadline: Instant,
) -> bool {
    let mut stdout_done = stdout.is_none();
    let mut stderr_done = stderr.is_none();
    loop {
        if !stdout_done {
            stdout_done = stdout.as_mut().map(PipeReader::is_done).unwrap_or(true);
        }
        if !stderr_done {
            stderr_done = stderr.as_mut().map(PipeReader::is_done).unwrap_or(true);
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

#[cfg(unix)]
pub(crate) mod process_tree {
    use std::process::{Child, Command, ExitStatus};

    const SIGKILL: i32 = 9;
    const EINTR: i32 = 4;
    pub(crate) const ETXTBSY: i32 = 26;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    const P_PID: i32 = 1;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    const WNOHANG: i32 = 1;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    const WEXITED: i32 = 4;
    #[cfg(target_os = "macos")]
    const WNOWAIT: i32 = 0x0000_0020;
    #[cfg(target_os = "linux")]
    const WNOWAIT: i32 = 0x0100_0000;

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        fn waitid(idtype: i32, id: u32, infop: *mut u64, options: i32) -> i32;
    }

    pub(crate) enum ExitState {
        Running,
        #[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
        ExitedUnreaped,
        #[cfg_attr(any(target_os = "macos", target_os = "linux"), allow(dead_code))]
        Reaped(ExitStatus),
    }

    pub(crate) fn configure_command(cmd: &mut Command) {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    pub(crate) struct ProcessTreeGuard {
        pid: u32,
        reaped: bool,
    }

    impl ProcessTreeGuard {
        pub(crate) fn new(child: &Child) -> Self {
            Self {
                pid: child.id(),
                reaped: false,
            }
        }

        pub(crate) fn kill_tree(&mut self) {
            if self.reaped {
                return;
            }
            if let Ok(pid) = i32::try_from(self.pid) {
                if pid > 1 {
                    unsafe {
                        let _ = kill(-pid, SIGKILL);
                    }
                }
            }
        }

        pub(crate) fn poll_exit(&mut self, child: &mut Child) -> std::io::Result<ExitState> {
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            {
                let _ = child;
                // Zeroed buffer larger than siginfo_t on macOS (104B) and Linux (128B),
                // aligned to 8 bytes. Per POSIX, waitid leaves si_signo (first c_int)
                // at 0 when WNOHANG finds no waitable status, and sets it non-zero
                // when the child has terminated.
                let mut siginfo = [0u64; 32];
                loop {
                    let ret = unsafe {
                        waitid(
                            P_PID,
                            self.pid,
                            siginfo.as_mut_ptr(),
                            WEXITED | WNOHANG | WNOWAIT,
                        )
                    };
                    if ret == 0 {
                        let si_signo = unsafe { *(siginfo.as_ptr() as *const i32) };
                        return Ok(if si_signo == 0 {
                            ExitState::Running
                        } else {
                            ExitState::ExitedUnreaped
                        });
                    }
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error() == Some(EINTR) {
                        continue;
                    }
                    return Err(err);
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            {
                match child.try_wait()? {
                    Some(status) => {
                        self.reaped = true;
                        Ok(ExitState::Reaped(status))
                    }
                    None => Ok(ExitState::Running),
                }
            }
        }

        pub(crate) fn reap(&mut self, child: &mut Child) -> std::io::Result<ExitStatus> {
            self.reaped = true;
            child.wait()
        }
    }

    impl Drop for ProcessTreeGuard {
        fn drop(&mut self) {
            if !self.reaped {
                self.kill_tree();
            }
        }
    }
}

#[cfg(windows)]
pub(crate) mod process_tree {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::{Child, Command, ExitStatus};
    use std::ptr;

    type Handle = *mut c_void;
    type Bool = i32;
    type Dword = u32;
    type SizeT = usize;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: Dword,
        minimum_working_set_size: SizeT,
        maximum_working_set_size: SizeT,
        active_process_limit: Dword,
        affinity: SizeT,
        priority_class: Dword,
        scheduling_class: Dword,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: SizeT,
        job_memory_limit: SizeT,
        peak_process_memory_used: SizeT,
        peak_job_memory_used: SizeT,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(job_attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            job_object_information_class: i32,
            job_object_information: *const c_void,
            job_object_information_length: Dword,
        ) -> Bool;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> Bool;
        fn TerminateJobObject(job: Handle, exit_code: u32) -> Bool;
        fn CloseHandle(object: Handle) -> Bool;
    }

    pub(crate) enum ExitState {
        Running,
        #[allow(dead_code)]
        ExitedUnreaped,
        Reaped(ExitStatus),
    }

    pub(crate) fn configure_command(_cmd: &mut Command) {}

    pub(crate) struct ProcessTreeGuard {
        handle: Handle,
        terminated: bool,
    }

    impl ProcessTreeGuard {
        pub(crate) fn new(child: &Child) -> Self {
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                return Self {
                    handle: ptr::null_mut(),
                    terminated: false,
                };
            }

            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = unsafe {
                SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as Dword,
                )
            };
            if configured == 0 {
                unsafe {
                    let _ = CloseHandle(handle);
                }
                return Self {
                    handle: ptr::null_mut(),
                    terminated: false,
                };
            }

            let assigned =
                unsafe { AssignProcessToJobObject(handle, child.as_raw_handle() as Handle) };
            if assigned == 0 {
                unsafe {
                    let _ = CloseHandle(handle);
                }
                return Self {
                    handle: ptr::null_mut(),
                    terminated: false,
                };
            }

            Self {
                handle,
                terminated: false,
            }
        }

        pub(crate) fn kill_tree(&mut self) {
            if !self.handle.is_null() && !self.terminated {
                self.terminated = true;
                unsafe {
                    let _ = TerminateJobObject(self.handle, 1);
                }
            }
        }

        pub(crate) fn poll_exit(&mut self, child: &mut Child) -> std::io::Result<ExitState> {
            match child.try_wait()? {
                Some(status) => Ok(ExitState::Reaped(status)),
                None => Ok(ExitState::Running),
            }
        }

        pub(crate) fn reap(&mut self, child: &mut Child) -> std::io::Result<ExitStatus> {
            self.kill_tree();
            child.wait()
        }
    }

    impl Drop for ProcessTreeGuard {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    if !self.terminated {
                        let _ = TerminateJobObject(self.handle, 1);
                    }
                    let _ = CloseHandle(self.handle);
                }
                self.handle = ptr::null_mut();
            }
        }
    }
}

fn spawn_probe_command(path: &Path) -> std::io::Result<Child> {
    let mut attempt = 0;
    loop {
        let mut cmd = Command::new(path);
        scrub_provider_key_env(&mut cmd);
        cmd.arg("--version")
            .env("PATH", crate::engine::cli_exec::augmented_path(Some(path)))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        process_tree::configure_command(&mut cmd);
        match cmd.spawn() {
            Ok(child) => return Ok(child),
            Err(err) => {
                #[cfg(unix)]
                let retryable = err.raw_os_error() == Some(process_tree::ETXTBSY);
                #[cfg(not(unix))]
                let retryable = false;
                if retryable && attempt < 2 {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                }
                return Err(err);
            }
        }
    }
}

fn probe_version(path: &Path, timeout: Duration) -> ProbeResult {
    let mut child = match spawn_probe_command(path) {
        Ok(c) => c,
        Err(err) => return ProbeResult::Failed(format!("Failed to launch binary: {err}")),
    };
    let mut tree = process_tree::ProcessTreeGuard::new(&child);
    let mut stdout_reader = child.stdout.take().map(PipeReader::spawn);
    let mut stderr_reader = child.stderr.take().map(PipeReader::spawn);

    let deadline = Instant::now() + timeout;
    let status: ExitStatus = loop {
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
                        return ProbeResult::Failed(format!(
                            "Failed waiting for version probe: {err}"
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
                    return ProbeResult::TimedOut;
                }
                std::thread::sleep(PROBE_POLL_INTERVAL);
            }
            Err(err) => {
                tree.kill_tree();
                let _ = child.kill();
                let _ = tree.reap(&mut child);
                return ProbeResult::Failed(format!("Failed waiting for version probe: {err}"));
            }
        }
    };

    let out = stdout_reader.map(|r| r.text()).unwrap_or_default();
    let err_out = stderr_reader.map(|r| r.text()).unwrap_or_default();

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

/// Login-shell PATH dirs (unix): `$SHELL -lc 'printf %s "$PATH"'`, bounded.
/// GUI launches inherit /usr/bin:/bin only, missing user installs.
pub fn login_shell_path_dirs() -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut shell_cmd = Command::new(&shell);
        scrub_provider_key_env(&mut shell_cmd);
        let mut child = match shell_cmd
            .args(["-lc", "printf \"__CREVV_PATH__%s__END__\" \"$PATH\""])
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() {
            Ok(c) => c, Err(_) => return Vec::new(),
        };
        let mut stdout = child.stdout.take();
        let reader = std::thread::spawn(move || {
            let mut buf = String::new();
            if let Some(so) = stdout.as_mut() {
                let _ = so.take(64 * 1024).read_to_string(&mut buf);
            }
            buf
        });
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                _ => { let _ = child.kill(); return Vec::new(); }
            }
        }
        let out = reader.join().unwrap_or_default();
        let inner = out.split("__CREVV_PATH__").nth(1).and_then(|t| t.split("__END__").next()).unwrap_or("");
        return std::env::split_paths(inner).collect();
    }
    #[cfg(not(unix))]
    Vec::new()
}

pub fn home_tool_dirs(home: &Path) -> Vec<PathBuf> {
    crevv_ipc::well_known_toolchain_bins(home)
}

pub fn default_standard_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            dirs.extend(home_tool_dirs(&home));
        }
    }
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            dirs.extend(home_tool_dirs(&home));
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
        use std::io::Write;
        let path = dir.join(name);
        let tmp_path = dir.join(format!(".{name}.{}.tmp", std::process::id()));
        {
            let mut file = std::fs::File::create(&tmp_path).unwrap();
            file.write_all(body.as_bytes()).unwrap();
            file.flush().unwrap();
            let mode = if executable { 0o755 } else { 0o644 };
            file.set_permissions(std::fs::Permissions::from_mode(mode))
                .unwrap();
        }
        std::fs::rename(&tmp_path, &path).unwrap();
        path
    }

    #[cfg(unix)]
    fn process_is_gone(pid: i32) -> bool {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const ESRCH: i32 = 3;
        let ret = unsafe { kill(pid, 0) };
        ret == -1 && std::io::Error::last_os_error().raw_os_error() == Some(ESRCH)
    }

    #[cfg(unix)]
    fn assert_pid_gone_within(pid: i32, limit: Duration) {
        let deadline = Instant::now() + limit;
        loop {
            if process_is_gone(pid) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "descendant pid {pid} still alive after {limit:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    fn read_pid_file(path: &Path) -> Option<i32> {
        let raw = std::fs::read_to_string(path).ok()?;
        raw.trim().parse::<i32>().ok()
    }

    /// True when any live process command line contains the unique sleep token.
    fn sleep_token_alive(token: &str) -> bool {
        let out = std::process::Command::new("ps")
            .args(["-ax", "-o", "command"])
            .output()
            .expect("ps");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .any(|line| line.contains(token) && !line.contains("ps -ax"))
    }

    fn assert_token_gone_within(token: &str, limit: Duration) {
        let deadline = Instant::now() + limit;
        loop {
            if !sleep_token_alive(token) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "descendant matching {token} still alive after {limit:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// If the probe recorded the descendant pid, that pid must be gone.
    /// If the pid file was never written, the script may have been killed
    /// before it recorded the pid, or it may never have started. In that
    /// case assert the unique sleep token is not still running.
    fn assert_descendant_gone(pid_file: &Path, token: &str, limit: Duration) {
        if let Some(pid) = read_pid_file(pid_file) {
            assert_pid_gone_within(pid, limit);
        }
        assert_token_gone_within(token, limit);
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
    fn canonical_catalog_has_28_entries() {
        assert_eq!(CLI_CATALOG.len(), 28);
        let agents = CLI_CATALOG.iter().filter(|e| e.group == CliGroup::Agent).count();
        let platforms = CLI_CATALOG.iter().filter(|e| e.group == CliGroup::Platform).count();
        assert_eq!(agents, 25);
        assert_eq!(platforms, 3);
        assert!(CLI_CATALOG.iter().all(|e| e.cli_id != "crevv"));
        let agy = CLI_CATALOG.iter().find(|e| e.cli_id == "antigravity").unwrap();
        assert!(agy.commands.contains(&"agy"));
        assert!(CLI_CATALOG.iter().any(|e| e.cli_id == "claude"));
        assert!(CLI_CATALOG.iter().any(|e| e.cli_id == "douyin-open-cli"));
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
        let slow_pid_file = tmp.path().join("slow.pid");
        let slow_pid_tmp = tmp.path().join("slow.pid.tmp");

        write_script(
            &bin,
            "okcli",
            "#!/bin/sh\necho '  okcli 1.2.3  '\necho 'extra'\n",
            true,
        );
        write_script(
            &bin,
            "slowcli",
            &format!(
                "#!/bin/sh\nsleep 31415 &\npid=$!\necho \"$pid\" > '{}'\nmv '{}' '{}'\nwait\necho '9.9.9'\n",
                slow_pid_tmp.display(),
                slow_pid_tmp.display(),
                slow_pid_file.display()
            ),
            true,
        );
        write_script(&bin, "badcli", "#!/bin/sh\nexit 2\n", true);
        write_script(&bin, "noexec", "#!/bin/sh\necho '1.0'\n", false);
        std::os::unix::fs::symlink(bin.join("does-not-exist"), bin.join("broken")).unwrap();

        let params = CliScanParams {
            custom_paths: HashMap::new(),
            include_version: true,
        };

        // Generous timeout for fast scripts so parallel test load never misclassifies them.
        let fast_catalog = [
            one_entry("ok", &["okcli"]),
            one_entry("bad", &["badcli"]),
            one_entry("noexec", &["noexec"]),
            one_entry("broken", &["broken"]),
            one_entry("missing", &["nope"]),
            one_entry("empty", &[]),
        ];
        let res = scan_clis_with(
            &root,
            &params,
            &fast_catalog,
            std::slice::from_ref(&bin),
            &[],
            Duration::from_secs(15),
            None,
        )
        .unwrap();
        let by_id: HashMap<_, _> = res.clis.iter().map(|r| (r.cli_id.as_str(), r)).collect();

        assert_eq!(
            by_id["ok"].status,
            CliScanStatus::Installed,
            "ok row: {:?}",
            by_id["ok"]
        );
        assert_eq!(
            by_id["ok"].version.as_deref(),
            Some("okcli 1.2.3"),
            "ok row: {:?}",
            by_id["ok"]
        );
        assert_eq!(by_id["ok"].source, Some(CliSource::Path));

        assert_eq!(
            by_id["bad"].status,
            CliScanStatus::FoundNotLaunchable,
            "bad row: {:?}",
            by_id["bad"]
        );
        assert!(by_id["bad"]
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("exit code 2"));

        assert_eq!(by_id["noexec"].status, CliScanStatus::FoundNotLaunchable);
        assert!(by_id["noexec"]
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("not executable"));

        assert_eq!(by_id["broken"].status, CliScanStatus::FoundNotLaunchable);
        assert!(by_id["broken"]
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("symlink"));

        assert_eq!(by_id["missing"].status, CliScanStatus::NotFound);
        assert_eq!(by_id["empty"].status, CliScanStatus::NotFound);
        assert_eq!(
            by_id["empty"].reason.as_deref(),
            Some("No CLI command configured")
        );

        // Separate short timeout scan for slowcli, verifying no sleep descendant leaks.
        let slow_catalog = [one_entry("slow", &["slowcli"])];
        let slow_res = scan_clis_with(
            &root,
            &params,
            &slow_catalog,
            &[bin],
            &[],
            Duration::from_secs(8),
            None,
        )
        .unwrap();
        let slow_row = &slow_res.clis[0];
        assert_eq!(slow_row.status, CliScanStatus::Installed);
        assert_eq!(slow_row.version, None);
        assert!(slow_row
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("timed out"));

        #[cfg(unix)]
        {
            assert_descendant_gone(&slow_pid_file, "sleep 31415", Duration::from_millis(500));
        }

        assert_eq!(DEFAULT_VERSION_TIMEOUT, Duration::from_secs(3));
    }

    #[cfg(unix)]
    #[test]
    fn probe_timeout_kills_descendant_process_group() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("cfg");
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let pid_file = tmp.path().join("desc.pid");
        let pid_tmp = tmp.path().join("desc.pid.tmp");

        write_script(
            &bin,
            "treecli",
            &format!(
                "#!/bin/sh\nsleep 31416 &\npid=$!\necho \"$pid\" > '{}'\nmv '{}' '{}'\nwait\n",
                pid_tmp.display(),
                pid_tmp.display(),
                pid_file.display()
            ),
            true,
        );

        let catalog = [one_entry("tree", &["treecli"])];
        let res = scan_clis_with(
            &root,
            &CliScanParams {
                custom_paths: HashMap::new(),
                include_version: true,
            },
            &catalog,
            &[bin],
            &[],
            Duration::from_secs(8),
            None,
        )
        .unwrap();

        let row = &res.clis[0];
        assert_eq!(row.status, CliScanStatus::Installed, "row: {row:?}");
        assert_eq!(row.version, None, "row: {row:?}");
        assert!(
            row.reason.as_deref().unwrap_or("").contains("timed out"),
            "row: {row:?}"
        );

        assert_descendant_gone(&pid_file, "sleep 31416", Duration::from_millis(500));
    }

    #[cfg(unix)]
    #[test]
    fn probe_normal_exit_kills_pipe_holding_descendant() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("cfg");
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let pid_file = tmp.path().join("holder.pid");
        let pid_tmp = tmp.path().join("holder.pid.tmp");

        write_script(
            &bin,
            "holdercli",
            &format!(
                "#!/bin/sh\necho 'holder 2.0'\nsleep 31417 &\npid=$!\necho \"$pid\" > '{}'\nmv '{}' '{}'\nexit 0\n",
                pid_tmp.display(),
                pid_tmp.display(),
                pid_file.display()
            ),
            true,
        );

        let catalog = [one_entry("holder", &["holdercli"])];
        let res = scan_clis_with(
            &root,
            &CliScanParams {
                custom_paths: HashMap::new(),
                include_version: true,
            },
            &catalog,
            &[bin],
            &[],
            Duration::from_secs(5),
            None,
        )
        .unwrap();

        let row = &res.clis[0];
        assert_eq!(row.status, CliScanStatus::Installed, "row: {row:?}");
        assert_eq!(row.version.as_deref(), Some("holder 2.0"), "row: {row:?}");

        assert_descendant_gone(&pid_file, "sleep 31417", Duration::from_millis(500));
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
            None,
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
            None,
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
            None,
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
            Duration::from_secs(15),
            None,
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
    #[test]
    fn home_tool_dirs_finds_version_manager_and_bundled_node_bins() {
        let tmp = tempdir().unwrap(); let home = tmp.path();
        for d in [".nvm/versions/node/v22.0.0/bin", ".workbuddy/binaries/node/versions/22.1/bin", ".opencode/bin", ".local/share/fnm/node-versions/v20/installation/bin"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let dirs = home_tool_dirs(home);
        for d in [".nvm/versions/node/v22.0.0/bin", ".workbuddy/binaries/node/versions/22.1/bin", ".opencode/bin", ".local/share/fnm/node-versions/v20/installation/bin"] {
            assert!(dirs.contains(&home.join(d)), "missing {d}: {dirs:?}");
        }
    }
}
