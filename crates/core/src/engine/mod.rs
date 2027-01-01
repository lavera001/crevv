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
pub mod cli_exec;
pub mod cli_login;
pub mod cli_install;
pub mod ollama_local;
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
    pub cli_id: Option<String>,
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
    /// CV-129 per-CLI explicit key: env var name the key is passed through
    /// at spawn. CLI engines only; set only via `engine.secret.set`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_key_env: Option<String>,
    /// CV-129 masked display of the per-CLI key (never the key itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_key_mask: Option<String>,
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
            cli_id: None,
            command: None,
            args: Vec::new(),
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            cli_key_env: None,
            cli_key_mask: None,
            allow_private: false,
            created_at: None,
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineConfig {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_engine_id: Option<String>,
    #[serde(default)]
    pub engines: Vec<EngineEntry>,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            version: ENGINE_CONFIG_VERSION,
            active_engine_id: None,
            engines: Vec::new(),
        }
    }
}

/// Resolve the active CLI engine id without mutating disk:
/// 1. Persisted `active_engine_id` if it points to an existing CLI entry.
/// 2. Optional `preferred_engine_id` (e.g. workbench `homeEngineId`) if it points to an existing CLI entry.
/// 3. Otherwise `None` (never silently fall back to the first saved CLI).
pub fn resolve_active_engine_id(
    config: &EngineConfig,
    preferred_engine_id: Option<&str>,
) -> Option<String> {
    let is_saved_cli = |id: &str| {
        config
            .engines
            .iter()
            .any(|e| e.kind == EngineKind::Cli && e.engine_id == id)
    };
    if let Some(active) = config.active_engine_id.as_deref() {
        if is_saved_cli(active) {
            return Some(active.to_string());
        }
    }
    if let Some(pref) = preferred_engine_id {
        if is_saved_cli(pref) {
            return Some(pref.to_string());
        }
    }
    None
}

/// Set `active_engine_id` without modifying `command`, `args`, or `model`.
pub fn set_active_engine(root: &Path, engine_id: &str) -> Result<String, EngineError> {
    let id = engine_id.trim();
    if id.is_empty() {
        return Err(EngineError::InvalidParam("engine_id cannot be empty".into()));
    }
    let mut config = load_engine_config(root)?;
    let entry = config
        .engines
        .iter()
        .find(|e| e.engine_id == id)
        .ok_or_else(|| EngineError::NotConfigured(id.to_string()))?;
    if entry.kind != EngineKind::Cli {
        return Err(EngineError::InvalidParam(format!(
            "Engine `{id}` is not a CLI engine and cannot be set as active CLI"
        )));
    }
    config.active_engine_id = Some(id.to_string());
    save_engine_config(root, &config).map_err(EngineError::from)?;
    Ok(id.to_string())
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

/// CV-129: masked key display, e.g. `••••wxyz`. Short keys reveal nothing.
pub fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return "••••".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("••••{tail}")
}

fn valid_key_mask(mask: &str) -> bool {
    mask == "••••"
        || (mask.starts_with("••••")
            && mask.chars().count() == 8
            && !mask.chars().any(|c| c.is_whitespace() || c.is_control()))
}

/// CV-129: per-CLI secrets live in a `cli/` namespace under the key root so
/// they can never be confused with (or silently reuse) a BYOK api secret
/// for an engine that happens to share an id.
pub fn cli_key_root(key_root: &secret::KeyRoot) -> secret::KeyRoot {
    secret::KeyRoot::under(key_root.dir().join("cli"))
}

/// Whether an explicit per-CLI key is configured for this engine.
pub fn has_cli_key(key_root: &secret::KeyRoot, engine_id: &str) -> bool {
    secret::has_key(&cli_key_root(key_root), engine_id)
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
                match (&engine.cli_key_env, &engine.cli_key_mask) {
                    (Some(env), Some(mask)) => {
                        cli_catalog::validate_key_env_name(env)
                            .map_err(EngineConfigError::new)?;
                        if !valid_key_mask(mask) {
                            return Err(EngineConfigError::new(format!(
                                "Invalid engine config: CLI engine `{}` has a malformed cli key mask",
                                engine.engine_id
                            )));
                        }
                    }
                    (None, None) => {}
                    _ => {
                        return Err(EngineConfigError::new(format!(
                            "Invalid engine config: CLI engine `{}` cli key env and mask must be set together",
                            engine.engine_id
                        )));
                    }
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
                if engine.cli_key_env.is_some() || engine.cli_key_mask.is_some() {
                    return Err(EngineConfigError::new(format!(
                        "Invalid engine config: API engine `{}` cannot set a per-CLI key",
                        engine.engine_id
                    )));
                }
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
///
/// On update of an existing entry, omitted `command`, `args`, `model`,
/// `base_url`, and `price_per_call_usd` preserve their existing values.
/// Passing an explicit `null` (or `""` for `model`) clears the optional field.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EngineConfigSaveParams {
    pub kind: EngineKind,
    #[serde(alias = "engineId")]
    pub engine_id: String,
    #[serde(default, alias = "cliId")]
    pub cli_id: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub args: Option<Option<Vec<String>>>,
    #[serde(default, alias = "baseURL", alias = "baseUrl")]
    pub base_url: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub model: Option<Option<String>>,
    #[serde(default, alias = "pricePerCallUsd")]
    pub price_per_call_usd: Option<f64>,
    #[serde(default, alias = "keyRef")]
    pub key_ref: Option<String>,
    /// CV-129: rejected on save; per-CLI key fields are written only by
    /// `engine.secret.set` / `engine.secret.delete`.
    #[serde(default, alias = "cliKeyEnv")]
    pub cli_key_env: Option<String>,
    #[serde(default, alias = "cliKeyMask")]
    pub cli_key_mask: Option<String>,
    /// api engines: opt-in for private-network targets. Defaults to refuse.
    #[serde(default, alias = "allowPrivate")]
    pub allow_private: bool,
    /// When true on a CLI save, also make this CLI the active engine.
    #[serde(default, alias = "setActive")]
    pub set_active: Option<bool>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

fn normalize_model_value(raw: Option<String>) -> Option<String> {
    raw.and_then(|s| {
        let t = s.trim();
        if t.is_empty() || t.eq_ignore_ascii_case("cli default") {
            None
        } else {
            Some(t.to_string())
        }
    })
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
    if params.cli_key_env.is_some() || params.cli_key_mask.is_some() {
        return Err(EngineError::InvalidParam(
            "Per-CLI key fields are set only via engine.secret.set".into(),
        ));
    }
    if params.kind == EngineKind::Cli {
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
        if params.kind == EngineKind::Cli {
            if let Some(cmd) = params.command.as_ref() {
                if cmd.trim().is_empty() {
                    return Err(EngineError::InvalidParam(format!(
                        "CLI engine `{}` command cannot be empty",
                        params.engine_id
                    )));
                }
                existing.command = Some(cmd.clone());
            } else if existing.command.as_deref().unwrap_or("").trim().is_empty() {
                return Err(EngineError::InvalidParam(format!(
                    "CLI engine `{}` command cannot be empty",
                    params.engine_id
                )));
            }
            if let Some(cid) = params.cli_id.as_ref().filter(|s| !s.trim().is_empty()) {
                existing.cli_id = Some(cid.trim().to_string());
            } else if existing.cli_id.is_none() {
                existing.cli_id = cli_catalog::resolve_cli_for_entry(
                    &existing.engine_id,
                    None,
                    existing.command.as_deref(),
                )
                .map(|c| c.cli_id.to_string());
            }
            if let Some(args_patch) = &params.args {
                existing.args = args_patch.clone().unwrap_or_default();
            }
            if let Some(model_patch) = &params.model {
                existing.model = normalize_model_value(model_patch.clone());
            }
        } else {
            existing.command = params.command.clone();
            if let Some(args_patch) = &params.args {
                existing.args = args_patch.clone().unwrap_or_default();
            }
            existing.base_url = params.base_url.clone();
            if let Some(model_patch) = &params.model {
                existing.model = model_patch.clone();
            }
            existing.price_per_call_usd = params.price_per_call_usd;
            // keyRef set here only via engine.secret.set output; an explicit
            // key_ref param would carry key material into the config face, so it
            // is ignored — see `wire_key_ref` for the blessed path.
            existing.allow_private = params.allow_private;
        }
        existing.updated_at = Some(now);
        let saved = existing.clone();
        if params.kind == EngineKind::Cli && params.set_active == Some(true) {
            config.active_engine_id = Some(params.engine_id.clone());
        }
        save_engine_config(root, &config).map_err(EngineError::from)?;
        Ok(saved)
    } else {
        if params.kind == EngineKind::Cli && params.command.as_deref().unwrap_or("").trim().is_empty() {
            return Err(EngineError::InvalidParam(format!(
                "CLI engine `{}` command cannot be empty",
                params.engine_id
            )));
        }
        let mut entry = EngineEntry::new(params.kind, params.engine_id.clone());
        entry.command = params.command.clone();
        entry.args = params.args.clone().flatten().unwrap_or_default();
        entry.base_url = params.base_url.clone();
        entry.model = if params.kind == EngineKind::Cli {
            normalize_model_value(params.model.clone().flatten())
        } else {
            params.model.clone().flatten()
        };
        entry.cli_id = if params.kind == EngineKind::Cli {
            params
                .cli_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    cli_catalog::resolve_cli_for_entry(
                        &entry.engine_id,
                        None,
                        entry.command.as_deref(),
                    )
                    .map(|c| c.cli_id.to_string())
                })
        } else {
            None
        };
        entry.price_per_call_usd = params.price_per_call_usd;
        entry.allow_private = params.allow_private;
        entry.created_at = Some(now.clone());
        entry.updated_at = Some(now);
        if params.kind == EngineKind::Cli
            && (params.set_active == Some(true) || config.active_engine_id.is_none())
        {
            config.active_engine_id = Some(entry.engine_id.clone());
        }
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
    /// api only: whether a configured secret is currently locked in core memory.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_locked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// CLI only: canonical catalog id when resolved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_id: Option<String>,
    /// CLI only: whether this CLI is the currently active local CLI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    /// CLI only: whether non-interactive generation is verified.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supported: Option<bool>,
    /// CLI only: built-in fallback models for this CLI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builtin_models: Option<Vec<String>>,
    /// CV-129 CLI only: env var the explicit per-CLI key passes through.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_key_env: Option<String>,
    /// CV-129 CLI only: masked per-CLI key display (never the key).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_key_mask: Option<String>,
    /// CV-129 CLI only: default env var for a newly set per-CLI key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_key_env: Option<String>,
    /// CV-129: explicit credential mode the core will use for this engine:
    /// "cli_login" | "cli_api_key" | "byok_api" | "local_keyless" (CV-141).
    pub auth_mode: &'static str,
    /// CV-141 api only: true when the endpoint is loopback and generation
    /// runs with no API key (local Ollama route).
    pub keyless: bool,
    /// CV-141 api only: the configured base URL, echoed so the UI can
    /// label local endpoints honestly. Never carries key material
    /// (userinfo/key-query bases are refused at save/validate time).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

/// Probe whether a CLI command exists on this machine via the unified
/// CV-140 discovery dirs (`discovery_path_dirs`) + executable check.
/// No process spawn — "installed" here means locatable; scan's version
/// probe is the stronger check. A stale absolute command falls back to
/// discovery by basename instead of pinning engine.list to a dead path.
pub fn probe_cli_installed(command: &str) -> (bool, Option<String>) {
    if command.trim().is_empty() {
        return (false, None);
    }
    if command.contains('/') {
        let path = PathBuf::from(command);
        if is_executable(&path) {
            return (true, Some(path.display().to_string()));
        }
        // Stale custom/saved path: fall through to discovery.
        let base = cli_catalog::command_basename(command);
        if base.is_empty() {
            return (false, None);
        }
        return probe_cli_installed(base);
    }
    let dirs = cli_catalog::discovery_path_dirs(None);
    match cli_catalog::resolve_in_dirs(&dirs, command) {
        Some(candidate) if is_executable(&candidate) => {
            (true, Some(candidate.display().to_string()))
        }
        _ => (false, None),
    }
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
    let active_cli_id = resolve_active_engine_id(&config, None);
    let mut rows = Vec::with_capacity(config.engines.len());
    for engine in &config.engines {
        match engine.kind {
            EngineKind::Cli => {
                let (installed, path) =
                    probe_cli_installed(engine.command.as_deref().unwrap_or(""));
                let resolved = cli_catalog::resolve_cli_for_entry(
                    &engine.engine_id,
                    engine.cli_id.as_deref(),
                    engine.command.as_deref(),
                );
                let name = cli_catalog::friendly_cli_name(
                    &engine.engine_id,
                    engine.cli_id.as_deref(),
                    engine.command.as_deref(),
                );
                let cid = engine
                    .cli_id
                    .clone()
                    .or_else(|| resolved.map(|e| e.cli_id.to_string()));
                let supported = cid
                    .as_deref()
                    .map(cli_catalog::is_cli_supported)
                    .unwrap_or(false);
                let models: Vec<String> = cid
                    .as_deref()
                    .map(cli_catalog::builtin_models)
                    .unwrap_or(&[])
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect();
                rows.push(EngineListEntry {
                    kind: "cli",
                    engine_id: engine.engine_id.clone(),
                    name,
                    price_per_call_usd: None,
                    installed: Some(installed),
                    path,
                    key_configured: Some(has_cli_key(key_root, &engine.engine_id)),
                    auth_mode: if has_cli_key(key_root, &engine.engine_id) {
                        "cli_api_key"
                    } else {
                        "cli_login"
                    },
                    key_locked: None,
                    model: engine.model.clone(),
                    cli_id: cid.clone(),
                    active: Some(active_cli_id.as_deref() == Some(engine.engine_id.as_str())),
                    supported: Some(supported),
                    builtin_models: Some(models),
                    cli_key_env: engine.cli_key_env.clone(),
                    cli_key_mask: engine.cli_key_mask.clone(),
                    suggested_key_env: Some(
                        cli_catalog::suggested_key_env(
                            cid.as_deref().unwrap_or(&engine.engine_id),
                        )
                        .to_string(),
                    ),
                    keyless: false,
                    base_url: None,
                });
            }
            EngineKind::Api => {
                // CV-141: a loopback api endpoint is the keyless local
                // route. Labelling follows the endpoint, never the id
                // alone; saved is not running (only a live probe says so).
                let keyless = engine
                    .base_url
                    .as_deref()
                    .is_some_and(ollama_local::is_keyless_loopback_endpoint);
                let name = if ollama_local::is_ollama_local_row(
                    &engine.engine_id,
                    engine.base_url.as_deref(),
                ) {
                    ollama_local::OLLAMA_LOCAL_LABEL.to_string()
                } else {
                    engine
                        .base_url
                        .clone()
                        .unwrap_or_else(|| engine.engine_id.clone())
                };
                rows.push(EngineListEntry {
                    kind: "api",
                    engine_id: engine.engine_id.clone(),
                    name,
                    price_per_call_usd: engine.price_per_call_usd,
                    installed: None,
                    path: None,
                    key_configured: Some(secret::has_key(key_root, &engine.engine_id)),
                    key_locked: None,
                    model: engine.model.clone(),
                    cli_id: None,
                    active: None,
                    supported: None,
                    builtin_models: None,
                    cli_key_env: None,
                    cli_key_mask: None,
                    suggested_key_env: None,
                    auth_mode: if keyless { "local_keyless" } else { "byok_api" },
                    keyless,
                    base_url: engine.base_url.clone(),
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
        if config.active_engine_id.as_deref() == Some(engine_id) {
            config.active_engine_id = None;
        }
        save_engine_config(root, &config).map_err(EngineError::from)?;
    }
    let api_deleted = if removed_api || secret::has_key(key_root, engine_id) {
        secret::delete_key(key_root, engine_id)?
    } else {
        false
    };
    // CV-129: a removed CLI engine's explicit key goes with it.
    let cli_deleted = if has_cli_key(key_root, engine_id) {
        secret::delete_key(&cli_key_root(key_root), engine_id)?
    } else {
        false
    };
    Ok(DeleteEngineResult {
        deleted,
        secret_deleted: api_deleted || cli_deleted,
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
    /// CV-129 CLI engines only: explicit env var the key passes through at
    /// spawn. Omitted = the catalog default for that CLI.
    #[serde(default, alias = "envName", alias = "cliKeyEnv")]
    pub env_name: Option<String>,
}

/// Apply `engine.secret.set`: encrypt and store the key with the user
/// passphrase. Api engines wire the `keyRef` into the config (unchanged).
/// CV-129 CLI engines store into the `cli/` secret namespace and record
/// only the env name + mask in config — the three key modes stay explicit:
/// own CLI login (no key), BYOK api engine, per-CLI key. A BYOK key is
/// never reused for a CLI. Zero key or passphrase echo in the response.
/// The engine must be configured first (`-32001`).
pub fn engine_secret_set(
    root: &Path,
    key_root: &secret::KeyRoot,
    params: &EngineSecretSetParams,
) -> Result<serde_json::Value, EngineError> {
    if params.passphrase.is_empty() {
        return Err(EngineError::InvalidParam("Passphrase cannot be empty".into()));
    }
    if params.key.trim().is_empty() {
        return Err(EngineError::InvalidParam("Key cannot be empty".into()));
    }
    let engine = find_engine(root, &params.engine_id)?
        .ok_or_else(|| EngineError::NotConfigured(params.engine_id.clone()))?;
    match engine.kind {
        EngineKind::Api => {
            if params.env_name.is_some() {
                return Err(EngineError::InvalidParam(
                    "env_name applies only to a per-CLI key".into(),
                ));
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
        EngineKind::Cli => {
            let cli_id = engine
                .cli_id
                .clone()
                .or_else(|| {
                    cli_catalog::resolve_cli_for_entry(
                        &engine.engine_id,
                        None,
                        engine.command.as_deref(),
                    )
                    .map(|c| c.cli_id.to_string())
                })
                .unwrap_or_else(|| engine.engine_id.clone());
            let env_name = params
                .env_name
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| cli_catalog::suggested_key_env(&cli_id).to_string());
            cli_catalog::validate_key_env_name(&env_name)
                .map_err(EngineError::InvalidParam)?;
            secret::store_key(
                &cli_key_root(key_root),
                &params.engine_id,
                &params.passphrase,
                params.key.as_bytes(),
            )?;
            let mask = mask_key(&params.key);
            let mut config = load_engine_config(root)?;
            if let Some(entry) = config
                .engines
                .iter_mut()
                .find(|e| e.engine_id == params.engine_id)
            {
                entry.cli_key_env = Some(env_name.clone());
                entry.cli_key_mask = Some(mask.clone());
                entry.updated_at = Some(rfc3339_now());
            }
            save_engine_config(root, &config).map_err(EngineError::from)?;
            Ok(serde_json::json!({
                "stored": true,
                "key_configured": true,
                "cli_key_env": env_name,
                "cli_key_mask": mask,
            }))
        }
    }
}

/// CV-129 `engine.secret.delete`: remove the stored key for one engine.
/// CLI: deletes the `cli/` namespace secret and clears env/mask, returning
/// the CLI to own-login mode. Api: deletes the secret and clears `keyRef`.
/// Idempotent; response carries no key material.
pub fn engine_secret_delete(
    root: &Path,
    key_root: &secret::KeyRoot,
    engine_id: &str,
) -> Result<serde_json::Value, EngineError> {
    if engine_id.trim().is_empty() {
        return Err(EngineError::InvalidParam("engine_id cannot be empty".into()));
    }
    let engine = find_engine(root, engine_id)?;
    let mut deleted = false;
    if has_cli_key(key_root, engine_id) {
        deleted |= secret::delete_key(&cli_key_root(key_root), engine_id)?;
    }
    if secret::has_key(key_root, engine_id) {
        deleted |= secret::delete_key(key_root, engine_id)?;
    }
    if let Some(engine) = engine {
        let mut config = load_engine_config(root)?;
        if let Some(entry) = config.engines.iter_mut().find(|e| e.engine_id == engine_id) {
            match engine.kind {
                EngineKind::Cli => {
                    entry.cli_key_env = None;
                    entry.cli_key_mask = None;
                }
                EngineKind::Api => {
                    entry.key_ref = None;
                }
            }
            entry.updated_at = Some(rfc3339_now());
        }
        save_engine_config(root, &config).map_err(EngineError::from)?;
    }
    Ok(serde_json::json!({ "deleted": deleted, "key_configured": false }))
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
            cli_id: None,
            command: None,
            args: None,
            base_url: Some("https://api.openai.com/v1".into()),
            model: Some(Some("gpt-test".into())),
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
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
            cli_id: None,
            command: None,
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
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
            cli_id: None,
            command: Some("sh".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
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
                env_name: None,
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
                env_name: None,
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
                env_name: None,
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
                env_name: None,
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
                env_name: None,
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
    fn cv129_per_cli_key_set_list_delete_and_no_byok_reuse() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let cli = EngineConfigSaveParams {
            kind: EngineKind::Cli,
            engine_id: "cli-claude".into(),
            cli_id: Some("claude".into()),
            command: Some("sh".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
        };
        save_engine_entry(tmp.path(), &cli).unwrap();
        // Own-login mode first: no key configured.
        let rows = engine_list(tmp.path(), &keys).unwrap();
        assert_eq!(rows[0].key_configured, Some(false));
        assert_eq!(rows[0].auth_mode, "cli_login");
        assert_eq!(rows[0].suggested_key_env.as_deref(), Some("ANTHROPIC_API_KEY"));

        let resp = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "cli-claude".into(),
                key: CANARY.into(),
                passphrase: PASSPHRASE.into(),
                env_name: None,
            },
        )
        .unwrap();
        assert_eq!(resp["cli_key_env"], "ANTHROPIC_API_KEY");
        assert!(!resp.to_string().contains(CANARY));
        // Stored only in the cli namespace, never the BYOK api namespace.
        assert!(has_cli_key(&keys, "cli-claude"));
        assert!(!secret::has_key(&keys, "cli-claude"));
        let loaded = secret::load_key(&cli_key_root(&keys), "cli-claude", PASSPHRASE).unwrap();
        assert_eq!(loaded, CANARY.as_bytes());

        let rows = engine_list(tmp.path(), &keys).unwrap();
        assert_eq!(rows[0].key_configured, Some(true));
        assert_eq!(rows[0].auth_mode, "cli_api_key");
        assert_eq!(rows[0].cli_key_env.as_deref(), Some("ANTHROPIC_API_KEY"));
        assert!(rows[0].cli_key_mask.as_deref().unwrap().starts_with("••••"));
        let listed = serde_json::to_string(&rows).unwrap();
        assert!(!listed.contains(CANARY), "list must never echo the key");
        let config_text =
            std::fs::read_to_string(engine_config_path(tmp.path())).unwrap();
        assert!(!config_text.contains(CANARY), "config holds mask/env only");

        // A later config save (model change) preserves the per-CLI key fields.
        let mut update = cli.clone();
        update.model = Some(Some("claude-test".into()));
        save_engine_entry(tmp.path(), &update).unwrap();
        let entry = find_engine(tmp.path(), "cli-claude").unwrap().unwrap();
        assert_eq!(entry.cli_key_env.as_deref(), Some("ANTHROPIC_API_KEY"));

        // Save params may not forge key fields.
        let mut forged = cli.clone();
        forged.cli_key_env = Some("OPENAI_API_KEY".into());
        assert!(matches!(
            save_engine_entry(tmp.path(), &forged),
            Err(EngineError::InvalidParam(_))
        ));

        // Invalid explicit env name is rejected without echoing the key.
        let err = engine_secret_set(
            tmp.path(),
            &keys,
            &EngineSecretSetParams {
                engine_id: "cli-claude".into(),
                key: CANARY.into(),
                passphrase: PASSPHRASE.into(),
                env_name: Some("PATH".into()),
            },
        )
        .unwrap_err();
        assert!(matches!(err, EngineError::InvalidParam(_)));
        assert!(!err.to_string().contains(CANARY));

        // Delete returns to own-login mode.
        let resp = engine_secret_delete(tmp.path(), &keys, "cli-claude").unwrap();
        assert_eq!(resp["deleted"], true);
        assert!(!has_cli_key(&keys, "cli-claude"));
        let entry = find_engine(tmp.path(), "cli-claude").unwrap().unwrap();
        assert!(entry.cli_key_env.is_none() && entry.cli_key_mask.is_none());
        let rows = engine_list(tmp.path(), &keys).unwrap();
        assert_eq!(rows[0].key_configured, Some(false));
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
            cli_id: None,
            command: Some("sh".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: Some(1.0),
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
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
            cli_id: None,
            command: Some("/usr/local/bin/claude".into()),
            args: None,
            base_url: None,
            model: None,
            price_per_call_usd: None,
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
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
                env_name: None,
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

    #[test]
    fn legacy_engines_json_migrates_active_display_name_and_model() {
        let tmp = tempdir().unwrap();
        let keys = KeyRoot::under(tmp.path().join("keys"));
        let legacy = serde_json::json!({
            "version": 1,
            "engines": [
                {
                    "kind": "cli",
                    "engine_id": "cli-pi",
                    "command": "/opt/tools/bin/pi"
                },
                {
                    "kind": "cli",
                    "engine_id": "cli-antigravity",
                    "command": "/opt/tools/bin/agy",
                    "model": "gemini-helium-high",
                    "args": ["--effort", "high"]
                }
            ]
        });
        std::fs::write(
            engine_config_path(tmp.path()),
            serde_json::to_vec_pretty(&legacy).unwrap(),
        )
        .unwrap();

        let cfg = load_engine_config(tmp.path()).unwrap();
        assert_eq!(cfg.active_engine_id, None);
        assert_eq!(
            resolve_active_engine_id(&cfg, Some("cli-antigravity")).as_deref(),
            Some("cli-antigravity")
        );
        assert_eq!(
            resolve_active_engine_id(&cfg, Some("cli-crevv")).as_deref(),
            None
        );

        let rows = engine_list(tmp.path(), &keys).unwrap();
        let pi = rows.iter().find(|r| r.engine_id == "cli-pi").unwrap();
        assert_eq!(pi.name, "Pi");
        assert!(!pi.name.contains('/'));
        assert_eq!(pi.active, Some(false));
        assert_eq!(pi.model, None);
        assert_eq!(pi.supported, Some(true));

        let agy = rows.iter().find(|r| r.engine_id == "cli-antigravity").unwrap();
        assert_eq!(agy.name, "Antigravity");
        assert!(!agy.name.contains('/'));
        assert_eq!(agy.active, Some(false));
        assert_eq!(agy.model.as_deref(), Some("gemini-helium-high"));
        assert_eq!(agy.supported, Some(true));

        // set_active does not wipe command, args, or model.
        set_active_engine(tmp.path(), "cli-antigravity").unwrap();
        let updated = load_engine_config(tmp.path()).unwrap();
        assert_eq!(updated.active_engine_id.as_deref(), Some("cli-antigravity"));
        let agy_entry = updated
            .engines
            .iter()
            .find(|e| e.engine_id == "cli-antigravity")
            .unwrap();
        assert_eq!(agy_entry.model.as_deref(), Some("gemini-helium-high"));
        assert_eq!(agy_entry.args, vec!["--effort", "high"]);

        // Partial update via JSON omitting args/model preserves them; empty model clears.
        let keep_params: EngineConfigSaveParams = serde_json::from_value(serde_json::json!({
            "kind": "cli",
            "engine_id": "cli-antigravity"
        }))
        .unwrap();
        save_engine_entry(tmp.path(), &keep_params).unwrap();
        let after_keep = find_engine(tmp.path(), "cli-antigravity").unwrap().unwrap();
        assert_eq!(after_keep.model.as_deref(), Some("gemini-helium-high"));
        assert_eq!(after_keep.args, vec!["--effort", "high"]);

        let clear_model: EngineConfigSaveParams = serde_json::from_value(serde_json::json!({
            "kind": "cli",
            "engine_id": "cli-antigravity",
            "model": ""
        }))
        .unwrap();
        save_engine_entry(tmp.path(), &clear_model).unwrap();
        let after_clear = find_engine(tmp.path(), "cli-antigravity").unwrap().unwrap();
        assert_eq!(after_clear.model, None);
        assert_eq!(after_clear.args, vec!["--effort", "high"]);

        // Deleting the active CLI clears active_engine_id without falling back to another CLI.
        delete_engine_entry(tmp.path(), &keys, "cli-antigravity").unwrap();
        let after_del = load_engine_config(tmp.path()).unwrap();
        assert_eq!(after_del.active_engine_id, None);
        assert_eq!(
            resolve_active_engine_id(&after_del, None).as_deref(),
            None
        );
    }
}
