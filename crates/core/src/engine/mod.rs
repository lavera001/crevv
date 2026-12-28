//! Draft-generation engine configuration and secrets (SPEC-CREATE-DRAFT-001
//! §3.3 rows 9-11, §3.7).
//!
//! Responsible for:
//! - `engine.list` shapes: CLI engines probed for real presence
//!   ("installed/path/configured", no key involvement) and api engines that
//!   never echo key material.
//! - `engine.config.save` validation: kind, engineId, baseURL shape, and
//!   persisting only the `keyRef` reference.
//! - `engine.secret.set` entry: the single write-only path for a plaintext
//!   api key, delegating to [`secret`].
//!
//! Not responsible for running generations (the `draft` module owns the
//! worker), for route registration (T2b owns `dispatch.rs`), or for OS
//! keyring storage (L1 card; the `keyRef` abstraction keeps that swap-out
//! zero-change at the interface level).

pub mod cli_catalog;
pub mod secret;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::adapter_config::{rfc3339_now, AdapterConfig, ConfigError};

/// Where the engine config file lives, mirroring `adapters.json`.
pub const ENGINE_CONFIG_FILE: &str = "engines.json";
/// Current on-disk schema version for the engine config file.
pub const ENGINE_CONFIG_VERSION: u32 = 1;

/// Kinds of generation engines (SPEC §3.3 row 1: `"cli" | "api"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineKind {
    Cli,
    Api,
}

impl EngineKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EngineKind::Cli => "cli",
            EngineKind::Api => "api",
        }
    }
}

/// Persisted engine entry. `base_url`, `model`, and `key_ref` apply to api
/// engines only; a CLI engine carries a `command` + `args` instead.
// `Eq` removed: `f64` (price_per_call_usd) is only `PartialEq`. Four derives
// in this file must drop `Eq` together (ADR-1 / O-6); no `HashSet`/`BTreeSet`
// of these types exists in the workspace.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineEntry {
    pub kind: EngineKind,
    pub engine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Optional USD-per-call price used as the sole source for video cost
    /// estimation (ADR-1 / O-6). `None` = unknown price; old `engines.json`
    /// files without the field deserialize to `None` with no migration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_per_call_usd: Option<f64>,
    /// `file://~/.crevv/keys/<engineId>.key` — a reference; the key itself
    /// lives only in the encrypted secret file (SPEC §3.7).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_ref: Option<String>,
    #[serde(default)]
    /// api engines: connections to private-network addresses are refused
    /// unless the user opted in (SPEC §3.7 SSRF row).
    pub allow_private: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

impl EngineEntry {
    fn new(kind: EngineKind, engine_id: impl Into<String>) -> Self {
        Self {
            kind,
            engine_id: engine_id.into(),
            command: None,
            args: Vec::new(),
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
            created_at: None,
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineConfig {
    pub version: u32,
    #[serde(default)]
    pub engines: Vec<EngineEntry>,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            version: ENGINE_CONFIG_VERSION,
            engines: Vec::new(),
        }
    }
}

/// Why an engine-config operation failed. Same shape and role as
/// `adapter_config::ConfigError`: a readable Chinese message for the bridge.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct EngineConfigError {
    pub message: String,
}

impl EngineConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl From<ConfigError> for EngineConfigError {
    fn from(err: ConfigError) -> Self {
        Self::new(err.message)
    }
}

/// Errors surfaced by the three engine RPCs (T2b maps these onto the frozen
/// `-32602`/`-32000`/`-32001` codes; the codes themselves live in dispatch).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EngineError {
    /// Malformed parameters (`-32602`).
    #[error("Invalid parameter: {0}")]
    InvalidParam(String),
    /// Config write or secret-write failure (`-32000`).
    #[error("{0}")]
    SaveFailed(String),
    /// Engine not configured (`-32001`).
    #[error("Configure the engine first: {0}")]
    NotConfigured(String),
}

impl From<secret::SecretError> for EngineError {
    fn from(err: secret::SecretError) -> Self {
        match err {
            secret::SecretError::BadEngineId => EngineError::InvalidParam(err.to_string()),
            secret::SecretError::BadPermission { .. } => {
                EngineError::SaveFailed(format!("Invalid directory permissions: {err}"))
            }
            other => EngineError::SaveFailed(other.to_string()),
        }
    }
}

impl From<EngineConfigError> for EngineError {
    fn from(err: EngineConfigError) -> Self {
        // A damaged engine config surfaces as a save failure (`-32000`
        // face); T2b's dispatch owns the final code mapping.
        EngineError::SaveFailed(err.message)
    }
}

/// Config file path under a data root.
pub fn engine_config_path(root: &Path) -> PathBuf {
    root.join(ENGINE_CONFIG_FILE)
}

/// Load the engine config. Absent file = empty config (fresh user), never an
/// error; damaged file = readable error.
pub fn load_engine_config(root: &Path) -> Result<EngineConfig, EngineConfigError> {
    let text = match std::fs::read_to_string(engine_config_path(root)) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(EngineConfig::default())
        }
        Err(err) => return Err(EngineConfigError::new(format!("Failed to read engine config: {err}"))),
    };
    let config: EngineConfig = serde_json::from_str(&text).map_err(|err| {
        EngineConfigError::new(format!("Engine config is corrupted. Check {ENGINE_CONFIG_FILE}: {err}"))
    })?;
    if config.version != ENGINE_CONFIG_VERSION {
        return Err(EngineConfigError::new(format!(
            "Unsupported engine config version: got {}, expected {ENGINE_CONFIG_VERSION}",
            config.version
        )));
    }
    Ok(config)
}

/// Persist the engine config atomically (temp + fsync + rename via the
/// store's `write_atomic`).
pub fn save_engine_config(root: &Path, config: &EngineConfig) -> Result<(), EngineConfigError> {
    validate_config(config)?;
    let json = serde_json::to_vec_pretty(config)
        .map_err(|err| EngineConfigError::new(format!("Failed to serialize engine config: {err}")))?;
    std::fs::create_dir_all(root)
        .map_err(|err| EngineConfigError::new(format!("Failed to create engine config directory: {err}")))?;
    crevv_store::write_atomic(&engine_config_path(root), &json)
        .map_err(|err| EngineConfigError::new(format!("Failed to write engine config: {err}")))
}

/// ADR-1 / O-6: validate the optional USD-per-call price. `None` (unknown)
/// is always allowed; a present value must be finite and within `0..=10000`.
/// Kept shared so the RPC face (`-32602` via `EngineError::InvalidParam`)
/// and the on-disk config face cannot drift apart.
pub(crate) fn validate_price_per_call(price: Option<f64>) -> Result<(), String> {
    if let Some(v) = price {
        if !v.is_finite() || v < 0.0 || v > 10_000.0 {
            return Err(format!(
                "pricePerCallUsd must be finite and satisfy 0 <= n <= 10000 (got {v:?})"
            ));
        }
    }
    Ok(())
}

/// Validate the full config: unique ids, non-empty required fields, and
/// kind-appropriate fields.
pub(crate) fn validate_config(config: &EngineConfig) -> Result<(), EngineConfigError> {
    if config.version != ENGINE_CONFIG_VERSION {
        return Err(EngineConfigError::new(format!(
            "Unsupported engine config version: got {}, expected {ENGINE_CONFIG_VERSION}",
            config.version
        )));
    }
    let mut ids = std::collections::BTreeSet::new();
    for engine in &config.engines {
        if engine.engine_id.trim().is_empty() {
            return Err(EngineConfigError::new("Invalid engine config: engine id cannot be empty"));
        }
        if !ids.insert(engine.engine_id.clone()) {
            return Err(EngineConfigError::new(format!(
                "Invalid engine config: duplicate engine id `{}`",
                engine.engine_id
            )));
        }
        validate_price_per_call(engine.price_per_call_usd)
            .map_err(EngineConfigError::new)?;
        match engine.kind {
            EngineKind::Cli => {
                if engine.command.as_deref().unwrap_or("").trim().is_empty() {
                    return Err(EngineConfigError::new(format!(
                        "Invalid engine config: CLI engine `{}` command cannot be empty",
                        engine.engine_id
                    )));
                }
                if engine.price_per_call_usd.is_some() {
                    return Err(EngineConfigError::new(format!(
                        "Invalid engine config: CLI engine `{}` is a local command and cannot set pricePerCallUsd",
                        engine.engine_id
                    )));
                }
                if engine.base_url.is_some() {
                    return Err(EngineConfigError::new(format!(
                        "Invalid engine config: CLI engine `{}` cannot set baseURL",
                        engine.engine_id
                    )));
                }
                if engine.key_ref.is_some() {
                    return Err(EngineConfigError::new(format!(
                        "Invalid engine config: CLI engine `{}` does not use an API key and cannot set keyRef",
                        engine.engine_id
                    )));
                }
            }
            EngineKind::Api => {
                let base = engine.base_url.as_deref().unwrap_or("").trim();
                if base.is_empty() {
                    return Err(EngineConfigError::new(format!(
                        "Invalid engine config: API engine `{}` baseURL cannot be empty",
                        engine.engine_id
                    )));
                }
                validate_base_url(base).map_err(EngineConfigError::new)?;
            }
        }
    }
    Ok(())
}

/// Minimum URL checks for a persisted api `baseURL`. The full SSRF gate
/// (scheme/userinfo/fragment/IP deny-list, loopback-only plain HTTP) runs at
/// request time in the draft worker; this keeps malformed or obviously
/// unsafe URLs out of the config file.
pub(crate) fn validate_base_url(raw: &str) -> Result<(), String> {
    if raw.is_empty() {
        return Err("baseURL cannot be empty".into());
    }
    let parsed = url::Url::parse(raw).map_err(|err| format!("Failed to parse baseURL: {err}"))?;
    match parsed.scheme() {
        "https" => {}
        "http" => {}
        other => return Err(format!("Unsupported baseURL scheme: {other}")),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("baseURL cannot include username or password".into());
    }
    if let Some(fragment) = parsed.fragment() {
        if !fragment.is_empty() {
            return Err("baseURL cannot include a fragment".into());
        }
    }
    if parsed.host_str().unwrap_or("").trim().is_empty() {
        return Err("baseURL is missing a hostname".into());
    }
    Ok(())
}

/// Param shape of `engine.config.save` (SPEC §3.3 row 10).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EngineConfigSaveParams {
    pub kind: EngineKind,
    #[serde(alias = "engineId")]
    pub engine_id: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default, alias = "baseURL", alias = "baseUrl")]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, alias = "pricePerCallUsd")]
    pub price_per_call_usd: Option<f64>,
    #[serde(default, alias = "keyRef")]
    pub key_ref: Option<String>,
    /// api engines: opt-in for private-network targets. Defaults to refuse.
    #[serde(default, alias = "allowPrivate")]
    pub allow_private: bool,
}

/// Apply `engine.config.save`: upsert one engine entry, persisting only the
/// `keyRef` reference. Response carries zero key material.
pub fn save_engine_entry(
    root: &Path,
    params: &EngineConfigSaveParams,
) -> Result<EngineEntry, EngineError> {
    if params.engine_id.trim().is_empty() {
        return Err(EngineError::InvalidParam("engineId cannot be empty".into()));
    }
    validate_price_per_call(params.price_per_call_usd)
        .map_err(EngineError::InvalidParam)?;
    if params.kind == EngineKind::Cli {
        if params.command.as_deref().unwrap_or("").trim().is_empty() {
            return Err(EngineError::InvalidParam(format!(
                "CLI engine `{}` command cannot be empty",
                params.engine_id
            )));
        }
        if params.price_per_call_usd.is_some() {
            return Err(EngineError::InvalidParam(format!(
                "CLI engine `{}` is a local command and cannot set pricePerCallUsd",
                params.engine_id
            )));
        }
        if params.base_url.is_some() {
            return Err(EngineError::InvalidParam(format!(
                "CLI engine `{}` cannot set baseURL",
                params.engine_id
            )));
        }
        if params.key_ref.is_some() {
            return Err(EngineError::InvalidParam(format!(
                "CLI engine `{}` does not use an API key and cannot set keyRef",
                params.engine_id
            )));
        }
    }
    if params.kind == EngineKind::Api {
        let base = params.base_url.as_deref().unwrap_or("").trim();
        if base.is_empty() {
            return Err(EngineError::InvalidParam(format!(
                "API engine `{}` baseURL cannot be empty",
                params.engine_id
            )));
        }
        validate_base_url(base).map_err(EngineError::InvalidParam)?;
    }
    let mut config = load_engine_config(root)?;
    let now = rfc3339_now();
    if let Some(existing) = config
        .engines
        .iter_mut()
        .find(|e| e.engine_id == params.engine_id)
    {
        if existing.kind != params.kind {
            return Err(EngineError::InvalidParam(format!(
                "Engine `{}` already exists with a different kind ({}); choose another engineId",
                params.engine_id,
                existing.kind.as_str()
            )));
        }
        existing.command = params.command.clone();
        existing.args = params.args.clone().unwrap_or_default();
        existing.base_url = params.base_url.clone();
        existing.model = params.model.clone();
        existing.price_per_call_usd = params.price_per_call_usd;
        // keyRef set here only via engine.secret.set output; an explicit
        // key_ref param would carry key material into the config face, so it
        // is ignored — see `wire_key_ref` for the blessed path.
        existing.allow_private = params.allow_private;
        existing.updated_at = Some(now);
        let saved = existing.clone();
        save_engine_config(root, &config).map_err(EngineError::from)?;
        Ok(saved)
    } else {
        let mut entry = EngineEntry::new(params.kind, params.engine_id.clone());
        entry.command = params.command.clone();
        entry.args = params.args.clone().unwrap_or_default();
        entry.base_url = params.base_url.clone();
        entry.model = params.model.clone();
        entry.price_per_call_usd = params.price_per_call_usd;
        entry.allow_private = params.allow_private;
        entry.created_at = Some(now.clone());
        entry.updated_at = Some(now);
        config.engines.push(entry.clone());
        save_engine_config(root, &config).map_err(EngineError::from)?;
        Ok(entry)
    }
}

/// Attach the `keyRef` produced by `engine.secret.set` to an existing api
/// engine. The only path a `keyRef` enters the config face.
pub fn wire_key_ref(root: &Path, engine_id: &str, key_ref: &str) -> Result<(), EngineError> {
    let mut config = load_engine_config(root)?;
    let entry = config
        .engines
        .iter_mut()
        .find(|e| e.engine_id == engine_id)
        .ok_or_else(|| EngineError::NotConfigured(engine_id.to_string()))?;
    entry.key_ref = Some(key_ref.to_string());
    entry.updated_at = Some(rfc3339_now());
    save_engine_config(root, &config).map_err(EngineError::from)
}

/// One row of `engine.list`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineListEntry {
    pub kind: &'static str,
    pub engine_id: String,
    pub name: String,
    /// Optional USD-per-call price, echoed on api rows (ADR-1 / O-6).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_per_call_usd: Option<f64>,
    /// CLI only: whether the command resolved on this machine.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    /// CLI only: resolved absolute path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// api only: whether a secret file exists (never the key itself).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_configured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Probe whether a CLI command exists on this machine via `PATH` search +
/// executable-bit check. No process spawn — "installed" here means the
/// binary is locatable, matching the spec's 装什么列什么 without guessing.
pub fn probe_cli_installed(command: &str) -> (bool, Option<String>) {
    if command.trim().is_empty() {
        return (false, None);
    }
    if command.contains('/') {
        let path = PathBuf::from(command);
        let ok = is_executable(&path);
        return (ok, ok.then(|| path.display().to_string()));
    }
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(command);
        if is_executable(&candidate) {
            return (true, Some(candidate.display().to_string()));
        }
    }
    (false, None)
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && meta.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    // Windows has no POSIX executable bit; a regular file is treated as
    // executable so PATH probing does not guess wrong on existing binaries.
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file(),
        Err(_) => false,
    }
}

/// Build the `engine.list` response from the config + real probes. CLI rows
/// are probed per command; api rows report `key_configured` from secret-file
/// presence. Key material never appears anywhere in the output.
pub fn engine_list(
    root: &Path,
    key_root: &secret::KeyRoot,
) -> Result<Vec<EngineListEntry>, EngineError> {
    let config = load_engine_config(root)?;
    let mut rows = Vec::with_capacity(config.engines.len());
    for engine in &config.engines {
        match engine.kind {
            EngineKind::Cli => {
                let (installed, path) =
                    probe_cli_installed(engine.command.as_deref().unwrap_or(""));
                rows.push(EngineListEntry {
                    kind: "cli",
                    engine_id: engine.engine_id.clone(),
                    name: engine.command.clone().unwrap_or_default(),
                    price_per_call_usd: None,
                    installed: Some(installed),
                    path,
                    key_configured: None,
                    model: None,
                });
            }
            EngineKind::Api => {
                rows.push(EngineListEntry {
                    kind: "api",
                    engine_id: engine.engine_id.clone(),
                    name: engine
                        .base_url
                        .clone()
                        .unwrap_or_else(|| engine.engine_id.clone()),
                    price_per_call_usd: engine.price_per_call_usd,
                    installed: None,
                    path: None,
                    key_configured: Some(secret::has_key(key_root, &engine.engine_id)),
                    model: engine.model.clone(),
                });
            }
        }
    }
    Ok(rows)
}

/// Look up one configured engine by id.
pub fn find_engine(root: &Path, engine_id: &str) -> Result<Option<EngineEntry>, EngineError> {
    let config = load_engine_config(root)?;
    Ok(config
        .engines
        .into_iter()
        .find(|e| e.engine_id == engine_id))
}

/// Result shape of `engine.config.delete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeleteEngineResult {
    pub deleted: bool,
    pub secret_deleted: bool,
}

/// Remove an engine entry from `engines.json` and delete its secret key file
/// (if present). Idempotent: a missing `engine_id` returns
/// `{ deleted: false, secret_deleted: false }` without error.
pub fn delete_engine_entry(
    root: &Path,
    key_root: &secret::KeyRoot,
    engine_id: &str,
) -> Result<DeleteEngineResult, EngineError> {
    if engine_id.trim().is_empty() {
        return Err(EngineError::InvalidParam("engine_id cannot be empty".into()));
    }
    let mut config = load_engine_config(root)?;
    let before = config.engines.len();
    let removed_api = config
        .engines
        .iter()
        .find(|e| e.engine_id == engine_id)
        .is_some_and(|e| e.kind == EngineKind::Api);
    config.engines.retain(|e| e.engine_id != engine_id);
    let deleted = config.engines.len() != before;
    if deleted {
        save_engine_config(root, &config).map_err(EngineError::from)?;
    }
    let secret_deleted = if removed_api || secret::has_key(key_root, engine_id) {
        secret::delete_key(key_root, engine_id)?
    } else {
        false
    };
    Ok(DeleteEngineResult {
        deleted,
        secret_deleted,
    })
}

/// Param shape of `engine.secret.set` (SPEC §3.3 row 11 and §3.7 item 2).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct EngineSecretSetParams {
    #[serde(alias = "engineId")]
    pub engine_id: String,
    pub key: String,
    /// User passphrase that derives the master key (SPEC §3.7 item 2).
    pub passphrase: String,
}

/// Apply `engine.secret.set`: encrypt and store the key with the user
/// passphrase, then wire the `keyRef` into the config. Response is
/// `{"stored": true}` plus nothing else — zero key or passphrase echo. The
/// engine must be configured first (`-32001` method-aware: 「请先配置引擎」).
pub fn engine_secret_set(
    root: &Path,
    key_root: &secret::KeyRoot,
    params: &EngineSecretSetParams,
) -> Result<serde_json::Value, EngineError> {
    if params.passphrase.is_empty() {
        return Err(EngineError::InvalidParam("Passphrase cannot be empty".into()));
    }
    let engine = find_engine(root, &params.engine_id)?
        .ok_or_else(|| EngineError::NotConfigured(params.engine_id.clone()))?;
    if engine.kind != EngineKind::Api {
        return Err(EngineError::InvalidParam(format!(
            "Engine `{}` is a CLI engine and does not use an API key",
            params.engine_id
        )));
    }
    let key_ref = secret::store_key(
        key_root,
        &params.engine_id,
        &params.passphrase,
        params.key.as_bytes(),
    )?;
    wire_key_ref(root, &params.engine_id, &key_ref)?;
    Ok(serde_json::json!({ "stored": true }))
}

/// Ensure the loaded adapter config round-trips alongside the engine config.
/// Kept as a helper so T2b's dispatch wiring has one call for both faces.
pub fn adapter_and_engine_config(
    root: &Path,
) -> Result<(AdapterConfig, EngineConfig), EngineConfigError> {
    let adapter = crate::adapter_config::load(root)?;
    let engine = load_engine_config(root)?;
    Ok((adapter, engine))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::secret::{KeyRoot, SecretError};
    use tempfile::tempdir;

    const CANARY: &str = "sk-canary-canary-canary-0123456789";
    const PASSPHRASE: &str = "correct horse battery staple";

    fn api_params(engine_id: &str) -> EngineConfigSaveParams {
        EngineConfigSaveParams {
            kind: EngineKind::Api,
            engine_id: engine_id.into(),
            command: None,
            args: None,
            base_url: Some("https://api.openai.com/v1".into()),
            model: Some("gpt-test".into()),
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
        }
    }

    #[test]
    fn engine_config_round_trips_and_rejects_duplicates() {
        let tmp = tempdir().unwrap();
        save_engine_entry(tmp.path(), &api_params("e1")).unwrap();
        let loaded = load_engine_config(tmp.path()).unwrap();
        assert_eq!(loaded.engines.len(), 1);
        assert_eq!(loaded.engines[0].engine_id, "e1");
        assert_eq!(loaded.engines[0].kind, EngineKind::Api);

        // A second entry with the same id must be refused at validation time.
        let mut dup = loaded.clone();
        dup.engines.push(EngineEntry::new(EngineKind::Api, "e1"));
        assert!(save_engine_config(tmp.path(), &dup).is_err());

        // A kind flip on an existing id is refused.
        let mut cli = api_params("e1");
        cli.kind = EngineKind::Cli;
        cli.command = Some("claude".into());
        cli.base_url = None;
        assert!(matches!(
            save_engine_entry(tmp.path(), &cli),
            Err(EngineError::InvalidParam(_))
        ));
    }

    #[test]
    fn engine_config_rejects_bad_base_urls() {
        let tmp = tempdir().unwrap();
        for bad in [
            "not a url",
            "ftp://api.example.com",
            "https://user:pass@api.example.com/v1",
            "https://api.example.com/v1#frag",
        ] {
            let mut p = api_params("e-bad");
            p.base_url = Some(bad.into());
            assert!(
                matches!(
                    save_engine_entry(tmp.path(), &p),
                    Err(EngineError::InvalidParam(_))
                ),
                "baseURL {bad:?} must be refused"
            );
        }
    }

    #[test]
    fn cli_engine_requires_command_and_refuses_base_url() {
        let tmp = tempdir().unwrap();
        let mut p = EngineConfigSaveParams {
            kind: EngineKind::Cli,
            engine_id: "c1".into(),
            command: None,
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
        };
        assert!(matches!(
            save_engine_entry(tmp.path(), &p),
            Err(EngineError::InvalidParam(_))
        ));
        p.command = Some("claude".into());
        p.base_url = Some("https://api.example.com".into());
        assert!(matches!(
            save_engine_entry(tmp.path(), &p),
            Err(EngineError::InvalidParam(_))
        ));
    }

    #[test]
    fn engine_list_probes_cli_and_reports_key_presence_without_key() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let mut cli = EngineConfigSaveParams {
            kind: EngineKind::Cli,
            engine_id: "cli".into(),
            command: Some("sh".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
        };
        cli.command = Some("sh".into());
        save_engine_entry(tmp.path(), &cli).unwrap();
        save_engine_entry(tmp.path(), &api_params("e1")).unwrap();

        // Before secret.set: key_configured = false.
        let rows = engine_list(tmp.path(), &keys).unwrap();
        assert_eq!(rows.len(), 2);
        let cli_row = rows.iter().find(|r| r.engine_id == "cli").unwrap();
        assert_eq!(cli_row.installed, Some(true));
        assert!(cli_row.path.as_deref().is_some_and(|p| p.ends_with("sh")));
        let api_row = rows.iter().find(|r| r.engine_id == "e1").unwrap();
        assert_eq!(api_row.key_configured, Some(false));

        // After secret.set: key_configured = true, still zero key material.
        engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "e1".into(),
                key: CANARY.into(),
                passphrase: PASSPHRASE.into(),
            },
        )
        .unwrap();
        let rows = engine_list(tmp.path(), &keys).unwrap();
        let api_row = rows.iter().find(|r| r.engine_id == "e1").unwrap();
        assert_eq!(api_row.key_configured, Some(true));
        let serialized = serde_json::to_string(&rows).unwrap();
        assert!(
            !serialized.contains(CANARY),
            "engine.list echoed the canary key"
        );
    }

    #[test]
    fn secret_set_on_unconfigured_engine_is_not_configured() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let err = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "ghost".into(),
                key: "k".into(),
                passphrase: PASSPHRASE.into(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, EngineError::NotConfigured(_)));
    }

    #[test]
    fn secret_set_stores_and_wires_key_ref_without_echo() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        save_engine_entry(tmp.path(), &api_params("e1")).unwrap();
        let resp = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "e1".into(),
                key: CANARY.into(),
                passphrase: PASSPHRASE.into(),
            },
        )
        .unwrap();
        assert_eq!(resp, serde_json::json!({ "stored": true }));
        assert!(!resp.to_string().contains(CANARY));
        assert!(!resp.to_string().contains(PASSPHRASE));

        // keyRef landed in the config; neither the key nor the passphrase did.
        let config = load_engine_config(tmp.path()).unwrap();
        assert_eq!(
            config.engines[0].key_ref.as_deref(),
            Some("file://~/.crevv/keys/e1.key")
        );
        let config_text = std::fs::read_to_string(engine_config_path(tmp.path())).unwrap();
        assert!(!config_text.contains(CANARY), "config file leaked the key");
        assert!(
            !config_text.contains(PASSPHRASE),
            "config file leaked the passphrase"
        );

        // The key decrypts with the independent user passphrase.
        let loaded = secret::load_key(&keys, "e1", PASSPHRASE).unwrap();
        assert_eq!(loaded, CANARY.as_bytes());
        // Using the key itself as the passphrase must not decrypt.
        assert_eq!(
            secret::load_key(&keys, "e1", CANARY).unwrap_err(),
            SecretError::CorruptedOrWrongPassphrase
        );

        // Rotation with a new passphrase keeps keyRef stable and drops the
        // old passphrase.
        let resp2 = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "e1".into(),
                key: "rotated".into(),
                passphrase: "new passphrase!".into(),
            },
        )
        .unwrap();
        assert_eq!(resp2, serde_json::json!({ "stored": true }));
        let config = load_engine_config(tmp.path()).unwrap();
        assert_eq!(
            config.engines[0].key_ref.as_deref(),
            Some("file://~/.crevv/keys/e1.key")
        );
        assert_eq!(
            secret::load_key(&keys, "e1", "new passphrase!").unwrap(),
            b"rotated"
        );
        assert_eq!(
            secret::load_key(&keys, "e1", PASSPHRASE).unwrap_err(),
            SecretError::CorruptedOrWrongPassphrase
        );
    }

    #[test]
    fn secret_set_rejects_empty_passphrase_without_echo() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        save_engine_entry(tmp.path(), &api_params("e1")).unwrap();
        let err = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "e1".into(),
                key: CANARY.into(),
                passphrase: String::new(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, EngineError::InvalidParam(_)));
        let text = err.to_string();
        assert!(!text.contains(CANARY));
        assert!(!text.contains("passphrase"));
        assert!(!secret::has_key(&keys, "e1"));
    }

    #[test]
    fn secret_set_on_cli_engine_is_invalid_param() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let cli = EngineConfigSaveParams {
            kind: EngineKind::Cli,
            engine_id: "c1".into(),
            command: Some("sh".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
        };
        save_engine_entry(tmp.path(), &cli).unwrap();
        let err = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "c1".into(),
                key: "k".into(),
                passphrase: PASSPHRASE.into(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, EngineError::InvalidParam(_)));
    }

    #[test]
    fn probe_cli_reports_missing_commands_without_guessing() {
        let (installed, path) = probe_cli_installed("definitely-not-a-real-binary-xyz");
        assert!(!installed);
        assert!(path.is_none());
        let (installed_empty, _) = probe_cli_installed("   ");
        assert!(!installed_empty);
    }

    #[test]
    fn validate_base_url_edge_cases() {
        assert!(validate_base_url("https://api.example.com/v1").is_ok());
        assert!(validate_base_url("http://127.0.0.1:8080/v1").is_ok());
        assert!(validate_base_url("").is_err());
        assert!(validate_base_url("https://").is_err());
        assert!(validate_base_url("file:///etc/passwd").is_err());
        assert!(validate_base_url("https://a@b.example.com").is_err());
    }

    #[test]
    fn adapter_and_engine_config_both_load() {
        let tmp = tempdir().unwrap();
        let (adapter, engine) = adapter_and_engine_config(tmp.path()).unwrap();
        assert_eq!(adapter.version, crate::adapter_config::CONFIG_VERSION);
        assert_eq!(engine.version, ENGINE_CONFIG_VERSION);
        assert!(engine.engines.is_empty());
    }

    #[test]
    fn secret_error_maps_to_engine_error_without_key() {
        let mapped: EngineError = SecretError::BadEngineId.into();
        assert!(matches!(mapped, EngineError::InvalidParam(_)));
        let mapped: EngineError = SecretError::EncryptFailed.into();
        assert!(matches!(mapped, EngineError::SaveFailed(_)));
        assert!(!mapped.to_string().contains(CANARY));
    }

    // ---- CV-70 / T1 (ADR-1 · O-6) price_per_call_usd contract ----

    #[test]
    fn price_per_call_usd_round_trips_and_echoes_in_engine_list() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let mut p = api_params("priced");
        p.price_per_call_usd = Some(0.42);
        let saved = save_engine_entry(tmp.path(), &p).unwrap();
        assert_eq!(saved.price_per_call_usd, Some(0.42));

        let loaded = load_engine_config(tmp.path()).unwrap();
        assert_eq!(loaded.engines[0].price_per_call_usd, Some(0.42));
        assert_eq!(loaded.version, ENGINE_CONFIG_VERSION);

        let rows = engine_list(tmp.path(), &keys).unwrap();
        let api_row = rows.iter().find(|r| r.engine_id == "priced").unwrap();
        assert_eq!(api_row.price_per_call_usd, Some(0.42));
        let json = serde_json::to_value(&api_row).unwrap();
        assert_eq!(json["price_per_call_usd"], serde_json::json!(0.42));
        // The price is a config field, never a key material echo.
        assert!(!json.to_string().contains(CANARY));
    }

    #[test]
    fn price_per_call_usd_rejects_out_of_range_and_non_finite() {
        let tmp = tempdir().unwrap();
        for bad in [
            -0.01_f64,
            10_000.01_f64,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ] {
            let mut p = api_params("bad-price");
            p.price_per_call_usd = Some(bad);
            assert!(
                matches!(
                    save_engine_entry(tmp.path(), &p),
                    Err(EngineError::InvalidParam(_))
                ),
                "price {bad:?} must be refused"
            );
        }
        // Boundary values are accepted.
        for good in [0.0_f64, 10_000.0_f64, 5.0_f64] {
            let mut p = api_params(&format!("good-{good}"));
            p.price_per_call_usd = Some(good);
            assert!(save_engine_entry(tmp.path(), &p).is_ok());
        }
    }

    #[test]
    fn cli_engine_rejects_price_per_call_usd() {
        let tmp = tempdir().unwrap();
        let mut p = EngineConfigSaveParams {
            kind: EngineKind::Cli,
            engine_id: "c-price".into(),
            command: Some("sh".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: Some(1.0),
            key_ref: None,
            allow_private: false,
        };
        assert!(matches!(
            save_engine_entry(tmp.path(), &p),
            Err(EngineError::InvalidParam(_))
        ));
        p.price_per_call_usd = None;
        assert!(save_engine_entry(tmp.path(), &p).is_ok());
    }

    #[test]
    fn old_engines_json_without_price_deserializes_to_none() {
        let tmp = tempdir().unwrap();
        let legacy = serde_json::json!({
            "version": 1,
            "engines": [{
                "kind": "api",
                "engine_id": "legacy",
                "base_url": "https://api.openai.com/v1",
                "model": "legacy-model"
            }]
        });
        std::fs::write(
            engine_config_path(tmp.path()),
            serde_json::to_vec_pretty(&legacy).unwrap(),
        )
        .unwrap();
        let loaded = load_engine_config(tmp.path()).unwrap();
        assert_eq!(loaded.version, ENGINE_CONFIG_VERSION);
        assert_eq!(loaded.engines.len(), 1);
        assert_eq!(loaded.engines[0].price_per_call_usd, None);
        // Round-trip keeps the field omitted (default null / omitted).
        save_engine_config(tmp.path(), &loaded).unwrap();
        let text = std::fs::read_to_string(engine_config_path(tmp.path())).unwrap();
        assert!(!text.contains("price_per_call_usd"));
    }

    #[test]
    fn delete_engine_entry_handles_cli_api_with_key_and_missing() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let cli = EngineConfigSaveParams {
            kind: EngineKind::Cli,
            engine_id: "cli-claude".into(),
            command: Some("/usr/local/bin/claude".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
        };
        save_engine_entry(tmp.path(), &cli).unwrap();
        let del_cli = delete_engine_entry(tmp.path(), &keys, "cli-claude").unwrap();
        assert_eq!(
            del_cli,
            DeleteEngineResult {
                deleted: true,
                secret_deleted: false
            }
        );
        assert!(find_engine(tmp.path(), "cli-claude").unwrap().is_none());

        // API engine with encrypted secret file: both config and key file removed.
        save_engine_entry(tmp.path(), &api_params("byok-openai")).unwrap();
        engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "byok-openai".into(),
                key: CANARY.into(),
                passphrase: PASSPHRASE.into(),
            },
        )
        .unwrap();
        assert!(secret::has_key(&keys, "byok-openai"));
        let del_api = delete_engine_entry(tmp.path(), &keys, "byok-openai").unwrap();
        assert_eq!(
            del_api,
            DeleteEngineResult {
                deleted: true,
                secret_deleted: true
            }
        );
        assert!(find_engine(tmp.path(), "byok-openai").unwrap().is_none());
        assert!(!secret::has_key(&keys, "byok-openai"));

        // Missing engine id is idempotent (no error).
        let del_missing = delete_engine_entry(tmp.path(), &keys, "ghost").unwrap();
        assert_eq!(
            del_missing,
            DeleteEngineResult {
                deleted: false,
                secret_deleted: false
            }
        );
    }
}
