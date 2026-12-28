//! Persisted adapter configuration: the CLI engines and MCP servers a user has
//! configured, read back on restart so `Your tools` shows real entries.
//!
//! Responsible for the on-disk JSON shape, for validating a loaded file, and
//! for returning a readable Chinese error when the file is damaged. It does
//! not start sessions, probe peers, or decide what "logged in" means — those
//! stay in the adapter/session layer so this module can be tested headless.
//!
//! Exists so a cold start can render configured state without warming a
//! single session, keeping the first screen off the ensure critical path.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// Config file name inside the build's selected data directory.
pub const CONFIG_FILE: &str = "adapters.json";

/// Current on-disk schema version. A mismatch is a readable error, never a
/// silent reset (the user's configured list must not vanish on upgrade).
pub const CONFIG_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CliEngineEntry {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerEntry {
    pub id: String,
    pub name: String,
    /// stdio program (mutually exclusive with `url`).
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    /// Streamable HTTP endpoint (mutually exclusive with `command`).
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdapterConfig {
    pub version: u32,
    #[serde(default)]
    pub cli_engines: Vec<CliEngineEntry>,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerEntry>,
}

impl Default for AdapterConfig {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            cli_engines: Vec::new(),
            mcp_servers: Vec::new(),
        }
    }
}

/// Why a config operation failed. Every variant carries a Chinese message
/// suitable for showing in the UI via the bridge `errorHint` path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    pub message: String,
}

impl ConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Config file path under a data directory root.
pub fn config_path(root: &Path) -> PathBuf {
    root.join(CONFIG_FILE)
}

/// Load config from `root`. An absent file is an empty config (a fresh user),
/// not an error. A present-but-damaged file is a readable error so the UI can
/// show an error state instead of silently dropping the user's entries.
pub fn load(root: &Path) -> Result<AdapterConfig, ConfigError> {
    let path = config_path(root);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AdapterConfig::default())
        }
        Err(err) => return Err(ConfigError::new(format!("Failed to read tool config: {err}"))),
    };
    let config: AdapterConfig = serde_json::from_str(&text)
        .map_err(|err| ConfigError::new(format!("Tool config is corrupted. Check {CONFIG_FILE}: {err}")))?;
    validate(&config)?;
    Ok(config)
}

/// Validate a config that was loaded or is about to be saved. Rejects
/// duplicate ids, empty required fields, and an MCP entry that configures
/// both stdio `command` and HTTP `url` (the session layer rejects the same
/// ambiguity; catching it here keeps the persisted file unambiguous).
pub fn validate(config: &AdapterConfig) -> Result<(), ConfigError> {
    if config.version != CONFIG_VERSION {
        return Err(ConfigError::new(format!(
            "Unsupported tool config version: got {}, expected {CONFIG_VERSION}",
            config.version
        )));
    }
    let mut ids = std::collections::BTreeSet::new();
    for engine in &config.cli_engines {
        if engine.id.trim().is_empty()
            || engine.name.trim().is_empty()
            || engine.command.trim().is_empty()
        {
            return Err(ConfigError::new(
                "Invalid tool config: CLI engine id, name, and command cannot be empty",
            ));
        }
        if !ids.insert(engine.id.clone()) {
            return Err(ConfigError::new(format!(
                "Invalid tool config: duplicate tool id `{}`",
                engine.id
            )));
        }
    }
    for server in &config.mcp_servers {
        if server.id.trim().is_empty() || server.name.trim().is_empty() {
            return Err(ConfigError::new(
                "Invalid tool config: MCP server id and name cannot be empty",
            ));
        }
        if !ids.insert(server.id.clone()) {
            return Err(ConfigError::new(format!(
                "Invalid tool config: duplicate tool id `{}`",
                server.id
            )));
        }
        let has_command = server
            .command
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_url = server.url.as_deref().is_some_and(|s| !s.trim().is_empty());
        if has_command && has_url {
            return Err(ConfigError::new(format!(
                "Invalid tool config: MCP server `{}` cannot set both stdio command and HTTP URL",
                server.id
            )));
        }
        if !has_command && !has_url {
            return Err(ConfigError::new(format!(
                "Invalid tool config: MCP server `{}` must set either a stdio command or an HTTP URL",
                server.id
            )));
        }
    }
    Ok(())
}

/// Save config to `root` as pretty JSON. Creates `root` if absent and writes
/// atomically (temp file + rename) so a crash cannot leave a half-written file
/// that would fail to parse on the next cold start.
pub fn save(root: &Path, config: &AdapterConfig) -> Result<(), ConfigError> {
    validate(config)?;
    std::fs::create_dir_all(root)
        .map_err(|err| ConfigError::new(format!("Failed to create tool config directory: {err}")))?;
    let text = serde_json::to_string_pretty(config)
        .map_err(|err| ConfigError::new(format!("Failed to serialize tool config: {err}")))?;
    let path = config_path(root);
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text)
        .map_err(|err| ConfigError::new(format!("Failed to write tool config: {err}")))?;
    std::fs::rename(&temp, &path)
        .map_err(|err| ConfigError::new(format!("Failed to finalize tool config: {err}")))?;
    Ok(())
}

/// RFC3339 UTC timestamp without pulling in a date crate. Used for the probe
/// `checked_at` field; exact leap-second handling is irrelevant here, only a
/// stable, sortable, human-readable instant.
pub fn rfc3339_now() -> String {
    rfc3339_from(SystemTime::now())
}

fn rfc3339_from(time: SystemTime) -> String {
    let secs = time
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let (year, month, day, hour, minute, second) = civil_from_days(secs);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Howard Hinnant's civil-from-days algorithm, adapted for a unix-seconds
/// count. Returns `(year, month, day, hour, minute, second)` in UTC.
fn civil_from_days(secs: u64) -> (i64, i64, i64, i64, i64, i64) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = (rem / 3_600) as i64;
    let minute = ((rem % 3_600) / 60) as i64;
    let second = (rem % 60) as i64;
    // Days since 1970-01-01 -> civil date.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    year += if month <= 2 { 1 } else { 0 };
    (year, month, day, hour, minute, second)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample() -> AdapterConfig {
        AdapterConfig {
            version: 1,
            cli_engines: vec![CliEngineEntry {
                id: "cli".into(),
                name: "本地 CLI".into(),
                command: "claude".into(),
                args: vec!["--yolo".into()],
            }],
            mcp_servers: vec![McpServerEntry {
                id: "mcp:filesystem".into(),
                name: "Filesystem".into(),
                command: Some("npx".into()),
                args: vec![
                    "-y".into(),
                    "@modelcontextprotocol/server-filesystem".into(),
                ],
                url: None,
            }],
        }
    }

    #[test]
    fn absent_file_is_empty_config_not_error() {
        let dir = tempdir().unwrap();
        let loaded = load(dir.path()).unwrap();
        assert_eq!(loaded, AdapterConfig::default());
    }

    #[test]
    fn save_then_load_survives_restart() {
        let dir = tempdir().unwrap();
        let cfg = sample();
        save(dir.path(), &cfg).unwrap();
        assert!(config_path(dir.path()).is_file());
        let loaded = load(dir.path()).unwrap();
        assert_eq!(loaded, cfg);
    }

    #[test]
    fn damaged_file_returns_readable_chinese_error() {
        let dir = tempdir().unwrap();
        std::fs::write(config_path(dir.path()), "{not-json").unwrap();
        let err = load(dir.path()).unwrap_err();
        assert!(err.message.contains("corrupted"), "{}", err.message);
    }

    #[test]
    fn unsupported_version_is_readable_error() {
        let dir = tempdir().unwrap();
        let mut cfg = sample();
        cfg.version = 99;
        std::fs::write(
            config_path(dir.path()),
            serde_json::to_string(&cfg).unwrap(),
        )
        .unwrap();
        let err = load(dir.path()).unwrap_err();
        assert!(err.message.contains("Unsupported"), "{}", err.message);
    }

    #[test]
    fn duplicate_ids_are_rejected() {
        let mut cfg = sample();
        cfg.mcp_servers[0].id = "cli".into();
        cfg.mcp_servers[0].url = None;
        cfg.mcp_servers[0].command = Some("npx".into());
        let err = validate(&cfg).unwrap_err();
        assert!(err.message.contains("duplicate"), "{}", err.message);
    }

    #[test]
    fn mcp_with_both_command_and_url_is_rejected() {
        let mut cfg = sample();
        cfg.mcp_servers[0].url = Some("http://127.0.0.1:8080/mcp".into());
        let err = validate(&cfg).unwrap_err();
        assert!(err.message.contains("cannot set both"), "{}", err.message);
    }

    #[test]
    fn rfc3339_timestamp_is_well_shaped() {
        let ts = rfc3339_from(UNIX_EPOCH + std::time::Duration::from_secs(1_735_689_600));
        // 2025-01-01T00:00:00Z
        assert_eq!(ts, "2025-01-01T00:00:00Z");
        assert!(rfc3339_now().ends_with('Z'));
    }

    #[test]
    fn save_is_atomic_no_temp_leftover() {
        let dir = tempdir().unwrap();
        save(dir.path(), &sample()).unwrap();
        assert!(!dir.path().join("adapters.json.tmp").exists());
    }
}
