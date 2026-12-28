//! Draft media execution, provider config, artifact registry, and SSRF-safe
//! streaming downloader.
//!
//! Keeps writing engines (`engines.json`) completely separate from media
//! providers (`media_providers.json` and `<keys>/media/<provider_id>.key`).
//! Enforces strict pre-deserialization forbidden-field and key-shape checks,
//! bounded streaming downloads with redirect credential stripping, canonical
//! artifact path containment, and post-write file + MIME verification.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crevv_plugins::video_gen::{
    estimate_cost_micro, validate_model_id, COST_CAP_HARD_LIMIT,
};
use crevv_store::{write_atomic, DraftArtifact, DraftForm};
use serde::{Deserialize, Serialize};
use ureq::config::Config;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::unversioned::transport::DefaultConnector;
use ureq::Agent;

use super::secure_transport::{validate_draft_endpoint, DnsLookup, DraftEndpoint, PinnedDnsResolver, SystemDnsLookup, DRAFT_CONNECT_TIMEOUT};
use super::{DraftError, DraftFrame, FrameKind};
use crate::adapter_config::rfc3339_now;
use crate::engine::secret::{self, KeyRoot, SecretError};

/// Streaming byte caps and timeouts per media form (plan §1.4).
pub const IMAGE_MAX_BYTES: u64 = 64 * 1024 * 1024;
pub const VIDEO_MAX_BYTES: u64 = 1024 * 1024 * 1024;
pub const AUDIO_MAX_BYTES: u64 = 256 * 1024 * 1024;

pub const IMAGE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
pub const IMAGE_GEN_TIMEOUT: Duration = Duration::from_secs(300);

pub const VIDEO_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
pub const VIDEO_POLL_TIMEOUT: Duration = Duration::from_secs(1800);

pub const AUDIO_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
pub const AUDIO_GEN_TIMEOUT: Duration = Duration::from_secs(600);

/// Maximum cumulative text characters allowed across `upstream_refs`.
pub const MAX_UPSTREAM_TEXT_CHARS: usize = 16_384;
/// Maximum number of HTTP redirects followed when downloading media from a CDN.
pub const MAX_MEDIA_REDIRECTS: usize = 5;

const MEDIA_PROVIDERS_FILE: &str = "media_providers.json";
const ARTIFACTS_DIR: &str = "artifacts";
const ARTIFACTS_INDEX_FILE: &str = "artifacts.json";

/// Raw JSON field names forbidden anywhere on the `draft.generate` call face.
pub const FORBIDDEN_DRAFT_KEYS: &[&str] = &[
    "api_key",
    "apiKey",
    "key",
    "token",
    "authorization",
    "secret",
    "base_url",
    "baseUrl",
    "model",
    "model_id",
    "modelId",
    "passphrase",
];

/// Additional forbidden field names inside `upstream_refs` items.
pub const FORBIDDEN_UPSTREAM_KEYS: &[&str] = &[
    "path",
    "file_path",
    "filePath",
    "url",
    "href",
    "uri",
    "data_url",
    "dataUrl",
];

/// Allowed keys on each `upstream_refs` entry.
const ALLOWED_UPSTREAM_KEYS: &[&str] = &[
    "source_type",
    "sourceType",
    "source_node_id",
    "sourceNodeId",
    "text",
    "artifact_id",
    "artifactId",
    "form",
    "mime",
];

/// Per-form streaming byte ceiling.
pub fn max_bytes_for_form(form: DraftForm) -> u64 {
    match form {
        DraftForm::Image => IMAGE_MAX_BYTES,
        DraftForm::Video => VIDEO_MAX_BYTES,
        DraftForm::Audio | DraftForm::Music => AUDIO_MAX_BYTES,
        DraftForm::Text => 8 * 1024 * 1024,
    }
}

/// Per-form download timeout.
pub fn download_timeout_for_form(form: DraftForm) -> Duration {
    match form {
        DraftForm::Image => IMAGE_DOWNLOAD_TIMEOUT,
        DraftForm::Video => VIDEO_DOWNLOAD_TIMEOUT,
        DraftForm::Audio | DraftForm::Music => AUDIO_DOWNLOAD_TIMEOUT,
        DraftForm::Text => Duration::from_secs(120),
    }
}

/// Per-form generation / poll timeout.
pub fn gen_timeout_for_form(form: DraftForm) -> Duration {
    match form {
        DraftForm::Image => IMAGE_GEN_TIMEOUT,
        DraftForm::Video => VIDEO_POLL_TIMEOUT,
        DraftForm::Audio | DraftForm::Music => AUDIO_GEN_TIMEOUT,
        DraftForm::Text => Duration::from_secs(125),
    }
}

/// Hint when no provider or key is configured for a media form.
pub fn unconfigured_media_hint(form: DraftForm) -> String {
    format!("Configure a {} provider in Settings", form.label())
}

/// Whether a string looks like a leaked credential / API key.
pub fn is_key_shaped_string(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.starts_with("sk-")
        || trimmed.starts_with("AIza")
        || trimmed.starts_with("Bearer ")
        || trimmed.starts_with("bearer ")
        || trimmed.starts_with("xi-")
        || trimmed.starts_with("pk_live_")
        || trimmed.starts_with("rk_live_")
    {
        return true;
    }
    let lowered = trimmed.to_ascii_lowercase();
    lowered.contains("sk-proj-") || lowered.contains("sk-ant-") || lowered.contains("bearer sk-")
}

/// Reject forbidden field names and key-shaped values in raw `draft.generate`
/// JSON *before* serde deserialization (so unknown keys are never silently dropped).
pub fn validate_draft_generate_raw_json(value: &serde_json::Value) -> Result<(), DraftError> {
    let Some(obj) = value.as_object() else {
        return Err(DraftError::InvalidParam("Request params must be a JSON object".into()));
    };
    fn walk_key_and_val(v: &serde_json::Value, is_upstream: bool) -> Result<(), DraftError> {
        match v {
            serde_json::Value::String(s) => {
                if is_key_shaped_string(s) {
                    return Err(DraftError::InvalidParam(
                        "Key-shaped values are not allowed in generation calls".into(),
                    ));
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    walk_key_and_val(item, is_upstream)?;
                }
            }
            serde_json::Value::Object(map) => {
                for (k, child) in map {
                    if FORBIDDEN_DRAFT_KEYS.contains(&k.as_str()) {
                        return Err(DraftError::InvalidParam(format!(
                            "Forbidden field `{k}` is not allowed in draft generation params"
                        )));
                    }
                    if is_upstream && FORBIDDEN_UPSTREAM_KEYS.contains(&k.as_str()) {
                        return Err(DraftError::InvalidParam(format!(
                            "Forbidden field `{k}` in upstream_refs"
                        )));
                    }
                    walk_key_and_val(child, is_upstream)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    for (k, v) in obj {
        if FORBIDDEN_DRAFT_KEYS.contains(&k.as_str()) {
            return Err(DraftError::InvalidParam(format!(
                "Forbidden field `{k}` is not allowed in draft generation params"
            )));
        }
        let is_upstream = k == "upstream_refs" || k == "upstreamRefs";
        if is_upstream {
            if let Some(arr) = v.as_array() {
                for item in arr {
                    let Some(item_obj) = item.as_object() else {
                        return Err(DraftError::InvalidParam(
                            "Each item in upstream_refs must be an object".into(),
                        ));
                    };
                    for ik in item_obj.keys() {
                        if FORBIDDEN_DRAFT_KEYS.contains(&ik.as_str())
                            || FORBIDDEN_UPSTREAM_KEYS.contains(&ik.as_str())
                        {
                            return Err(DraftError::InvalidParam(format!(
                                "Forbidden field `{ik}` in upstream_refs"
                            )));
                        }
                        if !ALLOWED_UPSTREAM_KEYS.contains(&ik.as_str()) {
                            return Err(DraftError::InvalidParam(format!(
                                "Unsupported field `{ik}` in upstream_refs"
                            )));
                        }
                    }
                }
            } else if !v.is_null() {
                return Err(DraftError::InvalidParam(
                    "upstream_refs must be an array".into(),
                ));
            }
        }
        walk_key_and_val(v, is_upstream)?;
    }
    Ok(())
}

/// Structured upstream reference passed from connected nodes or @ references.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpstreamRef {
    #[serde(alias = "sourceType")]
    pub source_type: String,
    #[serde(default, alias = "sourceNodeId", skip_serializing_if = "Option::is_none")]
    pub source_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, alias = "artifactId", skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<DraftForm>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
}

/// Validate `upstream_refs`:
/// - `artifact` refs must be registered, exist on disk, and stay inside the artifacts root.
/// - `text` refs have a cumulative length ceiling and are redacted for secret patterns.
/// - Unknown `source_type` or path-traversal ids are rejected.
pub fn validate_upstream_refs(
    data_root: &Path,
    refs: &[UpstreamRef],
    secret: &str,
) -> Result<Vec<UpstreamRef>, DraftError> {
    let mut total_text_chars = 0usize;
    let mut validated = Vec::with_capacity(refs.len());

    for item in refs {
        match item.source_type.as_str() {
            "text" => {
                let raw = item.text.as_deref().unwrap_or("");
                if is_key_shaped_string(raw) {
                    return Err(DraftError::InvalidParam(
                        "upstream_refs text must not contain key-shaped values".into(),
                    ));
                }
                let redacted = redact_string(raw, secret);
                total_text_chars += redacted.chars().count();
                if total_text_chars > MAX_UPSTREAM_TEXT_CHARS {
                    return Err(DraftError::InvalidParam(format!(
                        "upstream_refs text exceeds limit of {MAX_UPSTREAM_TEXT_CHARS} characters"
                    )));
                }
                validated.push(UpstreamRef {
                    source_type: "text".into(),
                    source_node_id: item.source_node_id.clone(),
                    text: Some(redacted),
                    artifact_id: None,
                    form: item.form,
                    mime: None,
                });
            }
            "artifact" => {
                let artifact_id = item
                    .artifact_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        DraftError::InvalidParam("upstream_refs artifact item is missing artifact_id".into())
                    })?;
                if !is_safe_identifier(artifact_id) {
                    return Err(DraftError::InvalidParam(format!(
                        "upstream_refs artifact_id contains invalid characters or path traversal: {artifact_id}"
                    )));
                }
                let (entry, path) = resolve_artifact_path(data_root, artifact_id)
                    .map_err(|err| DraftError::InvalidParam(format!("Upstream artifact unavailable: {err}")))?;
                if !path.is_file() {
                    return Err(DraftError::InvalidParam(format!(
                        "Upstream artifact file not found: {artifact_id}"
                    )));
                }
                let form = item.form.unwrap_or(entry.form);
                if let Some(mime) = &item.mime {
                    if !mime_matches_form(mime, form) {
                        return Err(DraftError::InvalidParam(format!(
                            "Upstream artifact MIME type does not match form: {mime}"
                        )));
                    }
                }
                validated.push(UpstreamRef {
                    source_type: "artifact".into(),
                    source_node_id: item.source_node_id.clone(),
                    text: item.text.as_deref().map(|t| redact_string(t, secret)),
                    artifact_id: Some(artifact_id.to_string()),
                    form: Some(entry.form),
                    mime: Some(entry.mime),
                });
            }
            other => {
                return Err(DraftError::InvalidParam(format!(
                    "Unsupported source_type in upstream_refs: {other}"
                )));
            }
        }
    }
    Ok(validated)
}

/// Redact a known secret value plus any common bearer/key tokens.
pub fn redact_string(input: &str, secret: &str) -> String {
    let mut out = if secret.is_empty() {
        input.to_string()
    } else {
        input.replace(secret, "[redacted]")
    };
    if out.contains("sk-") || out.contains("AIza") || out.to_ascii_lowercase().contains("bearer ") {
        let mut sanitized = Vec::new();
        for tok in out.split_whitespace() {
            let clean = tok.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | ')' | '('));
            if clean.starts_with("sk-") || clean.starts_with("AIza") {
                sanitized.push("[redacted]");
            } else {
                sanitized.push(tok);
            }
        }
        out = sanitized.join(" ");
    }
    out
}

/// Check that an identifier (artifact_id, provider_id) cannot traverse paths.
pub fn is_safe_identifier(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('\0')
        || trimmed.contains(':')
    {
        return false;
    }
    let path = Path::new(trimmed);
    let mut comps = path.components();
    matches!(comps.next(), Some(Component::Normal(_))) && comps.next().is_none()
}

/// Check MIME compatibility with the requested `DraftForm`.
pub fn mime_matches_form(mime: &str, form: DraftForm) -> bool {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match form.expected_mime_prefix() {
        Some(prefix) => base.starts_with(prefix),
        None => true,
    }
}

/// Infer a file extension from a MIME type.
pub fn extension_for_mime(mime: &str, form: DraftForm) -> &'static str {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/wav" | "audio/x-wav" => "wav",
        "audio/ogg" => "ogg",
        "audio/flac" => "flac",
        "audio/mp4" | "audio/m4a" | "audio/aac" => "m4a",
        _ => match form {
            DraftForm::Image => "png",
            DraftForm::Video => "mp4",
            DraftForm::Audio | DraftForm::Music => "mp3",
            DraftForm::Text => "txt",
        },
    }
}

// ---------------------------------------------------------------------------
// Media provider non-sensitive config & encrypted secret store (separate from
// writing `engines.json`).
// ---------------------------------------------------------------------------

/// Non-sensitive per-provider media config persisted in `media_providers.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MediaProviderConfig {
    pub provider_id: String,
    pub form: DraftForm,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub key_mask: String,
    #[serde(default)]
    pub allow_private: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_per_call_usd: Option<f64>,
}

/// Public view returned by `media.provider.list` (never includes plaintext key).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MediaProviderView {
    pub provider_id: String,
    pub form: DraftForm,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub key_mask: String,
    pub key_configured: bool,
    pub allow_private: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_per_call_usd: Option<f64>,
}

pub fn media_providers_path(config_root: &Path) -> PathBuf {
    config_root.join(MEDIA_PROVIDERS_FILE)
}

pub fn media_key_root(key_root: &KeyRoot) -> KeyRoot {
    KeyRoot::under(key_root.dir().join("media"))
}

pub fn load_media_providers(config_root: &Path) -> Result<Vec<MediaProviderConfig>, DraftError> {
    let path = media_providers_path(config_root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(DraftError::EngineCold(format!("Failed to read media provider config: {err}"))),
    };
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text)
        .map_err(|err| DraftError::EngineCold(format!("Media provider config is corrupted: {err}")))
}

pub fn save_media_providers(
    config_root: &Path,
    providers: &[MediaProviderConfig],
) -> Result<(), DraftError> {
    let json = serde_json::to_vec_pretty(providers)
        .map_err(|err| DraftError::EngineCold(format!("Failed to serialize media provider config: {err}")))?;
    write_atomic(&media_providers_path(config_root), &json)
        .map_err(|err| DraftError::EngineCold(format!("Failed to save media provider config: {err}")))
}

pub fn list_media_providers(
    config_root: &Path,
    key_root: &KeyRoot,
) -> Result<Vec<MediaProviderView>, DraftError> {
    let mkr = media_key_root(key_root);
    let list = load_media_providers(config_root)?;
    Ok(list
        .into_iter()
        .map(|p| {
            let key_configured = secret::has_key(&mkr, &p.provider_id);
            MediaProviderView {
                provider_id: p.provider_id,
                form: p.form,
                name: p.name,
                base_url: p.base_url,
                model: p.model,
                key_mask: if key_configured {
                    p.key_mask
                } else {
                    String::new()
                },
                key_configured,
                allow_private: p.allow_private,
                price_per_call_usd: p.price_per_call_usd,
            }
        })
        .collect())
}

pub fn upsert_media_provider(
    config_root: &Path,
    key_root: &KeyRoot,
    cfg: MediaProviderConfig,
) -> Result<MediaProviderView, DraftError> {
    if !is_safe_identifier(&cfg.provider_id) {
        return Err(DraftError::InvalidParam("Invalid provider_id".into()));
    }
    if !cfg.form.is_media() {
        return Err(DraftError::InvalidParam("Media provider form cannot be text".into()));
    }
    if !cfg.base_url.trim().is_empty() {
        validate_draft_endpoint(&cfg.base_url, cfg.allow_private)
            .map_err(DraftError::InvalidParam)?;
    }
    if cfg.key_mask != "" && !cfg.key_mask.starts_with("••••") {
        return Err(DraftError::InvalidParam(
            "key_mask must be empty or start with ••••; plaintext keys are not allowed".into(),
        ));
    }
    if let Some(price) = cfg.price_per_call_usd {
        if !price.is_finite() || price < 0.0 {
            return Err(DraftError::InvalidParam(
                "price_per_call_usd must be a non-negative finite number".into(),
            ));
        }
    }
    let mut providers = load_media_providers(config_root)?;
    if let Some(existing) = providers.iter_mut().find(|p| p.provider_id == cfg.provider_id) {
        *existing = cfg.clone();
    } else {
        providers.push(cfg.clone());
    }
    save_media_providers(config_root, &providers)?;
    let key_configured = secret::has_key(&media_key_root(key_root), &cfg.provider_id);
    Ok(MediaProviderView {
        provider_id: cfg.provider_id,
        form: cfg.form,
        name: cfg.name,
        base_url: cfg.base_url,
        model: cfg.model,
        key_mask: if key_configured { cfg.key_mask } else { String::new() },
        key_configured,
        allow_private: cfg.allow_private,
        price_per_call_usd: cfg.price_per_call_usd,
    })
}

pub fn delete_media_provider(
    config_root: &Path,
    key_root: &KeyRoot,
    provider_id: &str,
) -> Result<(bool, bool), DraftError> {
    if !is_safe_identifier(provider_id) {
        return Err(DraftError::InvalidParam("Invalid provider_id".into()));
    }
    let mut providers = load_media_providers(config_root)?;
    let before = providers.len();
    providers.retain(|p| p.provider_id != provider_id);
    let deleted = providers.len() != before;
    if deleted {
        save_media_providers(config_root, &providers)?;
    }
    let secret_deleted = secret::delete_key(&media_key_root(key_root), provider_id)
        .map_err(|err| DraftError::EngineCold(err.to_string()))?;
    Ok((deleted, secret_deleted))
}

pub fn store_media_secret(
    config_root: &Path,
    key_root: &KeyRoot,
    provider_id: &str,
    passphrase: &str,
    key: &[u8],
) -> Result<String, DraftError> {
    if !is_safe_identifier(provider_id) {
        return Err(DraftError::InvalidParam("Invalid provider_id".into()));
    }
    if key.is_empty() || passphrase.is_empty() {
        return Err(DraftError::InvalidParam("key and passphrase cannot be empty".into()));
    }
    let providers = load_media_providers(config_root)?;
    if !providers.iter().any(|p| p.provider_id == provider_id) {
        return Err(DraftError::InvalidParam(format!(
            "Media provider is not configured: {provider_id}"
        )));
    }
    secret::store_key(&media_key_root(key_root), provider_id, passphrase, key)
        .map_err(|err| DraftError::EngineCold(err.to_string()))?;
    let key_str = String::from_utf8_lossy(key);
    let tail: String = key_str
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let mask = format!("••••{tail}");
    let mut updated = providers;
    if let Some(p) = updated.iter_mut().find(|p| p.provider_id == provider_id) {
        p.key_mask = mask.clone();
    }
    save_media_providers(config_root, &updated)?;
    Ok(mask)
}

pub fn unlock_media_secret(
    key_root: &KeyRoot,
    provider_id: &str,
    passphrase: &str,
) -> Result<Vec<u8>, SecretError> {
    secret::load_key(&media_key_root(key_root), provider_id, passphrase)
}

pub fn find_media_provider_for_form(
    config_root: &Path,
    key_root: &KeyRoot,
    form: DraftForm,
    preferred_id: Option<&str>,
) -> Result<Option<(MediaProviderConfig, bool)>, DraftError> {
    let providers = load_media_providers(config_root)?;
    let mkr = media_key_root(key_root);
    if let Some(id) = preferred_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(p) = providers.iter().find(|p| p.provider_id == id && p.form == form) {
            let has_key = secret::has_key(&mkr, &p.provider_id);
            return Ok(Some((p.clone(), has_key)));
        }
    }
    // Fall back to first provider matching this form that has a key configured.
    if let Some(p) = providers
        .iter()
        .find(|p| p.form == form && secret::has_key(&mkr, &p.provider_id))
    {
        return Ok(Some((p.clone(), true)));
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Artifact registry & strict path containment (used by custom protocol too).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactRegistryEntry {
    pub artifact_id: String,
    /// Relative filename inside `<data_root>/artifacts/`.
    pub rel_path: String,
    pub form: DraftForm,
    pub mime: String,
    pub bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub provider: String,
    pub model: String,
    pub created_at: String,
}

pub fn artifacts_dir(data_root: &Path) -> PathBuf {
    data_root.join(ARTIFACTS_DIR)
}

fn artifacts_index_path(data_root: &Path) -> PathBuf {
    artifacts_dir(data_root).join(ARTIFACTS_INDEX_FILE)
}

pub fn load_artifact_registry(data_root: &Path) -> Result<Vec<ArtifactRegistryEntry>, String> {
    let path = artifacts_index_path(data_root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("Failed to read artifact index: {err}")),
    };
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text).map_err(|err| format!("Artifact index is corrupted: {err}"))
}

pub fn register_artifact(
    data_root: &Path,
    entry: ArtifactRegistryEntry,
) -> Result<(), String> {
    if !is_safe_identifier(&entry.artifact_id) {
        return Err("Invalid artifact_id".into());
    }
    if !is_safe_rel_path(&entry.rel_path) {
        return Err("Invalid artifact relative path".into());
    }
    let mut entries = load_artifact_registry(data_root)?;
    if let Some(existing) = entries.iter_mut().find(|e| e.artifact_id == entry.artifact_id) {
        *existing = entry;
    } else {
        entries.push(entry);
    }
    let json = serde_json::to_vec_pretty(&entries).map_err(|e| format!("Failed to serialize artifact index: {e}"))?;
    write_atomic(&artifacts_index_path(data_root), &json)
        .map_err(|e| format!("Failed to write artifact index: {e}"))
}

fn is_safe_rel_path(rel: &str) -> bool {
    if rel.trim().is_empty() || rel.contains('\0') {
        return false;
    }
    let p = Path::new(rel);
    if p.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for comp in p.components() {
        match comp {
            Component::Normal(_) => has_normal = true,
            _ => return false,
        }
    }
    has_normal
}

/// Error category returned by [`resolve_artifact_path`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtifactPathErrorKind {
    Invalid,
    OutOfBounds,
    NotFound,
}

/// Structured error returned by [`resolve_artifact_path`] so HTTP/protocol
/// handlers map status codes by category rather than matching display text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactPathError {
    pub kind: ArtifactPathErrorKind,
    pub message: String,
}

impl ArtifactPathError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            kind: ArtifactPathErrorKind::Invalid,
            message: message.into(),
        }
    }

    pub fn out_of_bounds(message: impl Into<String>) -> Self {
        Self {
            kind: ArtifactPathErrorKind::OutOfBounds,
            message: message.into(),
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            kind: ArtifactPathErrorKind::NotFound,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ArtifactPathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ArtifactPathError {}

/// Resolve a registered `artifact_id` to its canonical file path inside
/// `<data_root>/artifacts/`. Rejects traversal, unknown ids, and symlinks
/// pointing outside the artifacts root.
pub fn resolve_artifact_path(
    data_root: &Path,
    artifact_id: &str,
) -> Result<(ArtifactRegistryEntry, PathBuf), ArtifactPathError> {
    if !is_safe_identifier(artifact_id) {
        return Err(ArtifactPathError::invalid("Invalid artifact ID"));
    }
    let entries = load_artifact_registry(data_root).map_err(ArtifactPathError::not_found)?;
    let entry = entries
        .into_iter()
        .find(|e| e.artifact_id == artifact_id)
        .ok_or_else(|| ArtifactPathError::not_found("Artifact is not registered"))?;
    if !is_safe_rel_path(&entry.rel_path) {
        return Err(ArtifactPathError::invalid("Invalid artifact path"));
    }
    let root = artifacts_dir(data_root);
    let canonical_root = fs::canonicalize(&root)
        .map_err(|_| ArtifactPathError::not_found("Artifact directory not found"))?;
    let joined = root.join(&entry.rel_path);
    let canonical_target = fs::canonicalize(&joined)
        .map_err(|_| ArtifactPathError::not_found("Artifact file not found"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(ArtifactPathError::out_of_bounds("Artifact path is out of bounds"));
    }
    Ok((entry, canonical_target))
}

/// Verify that a written file exists, is non-empty, stays within byte cap, and
/// matches the expected MIME prefix for `form`.
pub fn verify_artifact_file(path: &Path, form: DraftForm, mime: &str) -> Result<u64, DraftError> {
    let meta = fs::metadata(path)
        .map_err(|_| DraftError::Peer("Artifact file not found".into()))?;
    if !meta.is_file() {
        return Err(DraftError::Peer("Artifact path is not a regular file".into()));
    }
    let len = meta.len();
    if len == 0 {
        return Err(DraftError::Peer("Artifact file is empty".into()));
    }
    let cap = max_bytes_for_form(form);
    if len > cap {
        return Err(DraftError::Peer(format!(
            "Artifact file exceeds size limit ({len} > {cap} bytes)"
        )));
    }
    if !mime_matches_form(mime, form) {
        return Err(DraftError::Peer(format!(
            "Artifact MIME type does not match form: {mime} (expected {})",
            form.expected_mime_prefix().unwrap_or("*")
        )));
    }
    Ok(len)
}

/// Write raw artifact bytes atomically inside `<data_root>/artifacts/`, verify,
/// and register the artifact entry.
pub fn store_verified_artifact(
    data_root: &Path,
    artifact_id: &str,
    form: DraftForm,
    mime: &str,
    bytes: &[u8],
    provider: &str,
    model: &str,
    width: Option<u32>,
    height: Option<u32>,
    duration_ms: Option<u64>,
) -> Result<DraftArtifact, DraftError> {
    if !is_safe_identifier(artifact_id) {
        return Err(DraftError::InvalidParam("Invalid artifact_id".into()));
    }
    if bytes.is_empty() {
        return Err(DraftError::Peer("Artifact data is empty".into()));
    }
    let cap = max_bytes_for_form(form);
    if bytes.len() as u64 > cap {
        return Err(DraftError::Peer(format!(
            "Artifact exceeds size limit ({} > {cap} bytes)",
            bytes.len()
        )));
    }
    if !mime_matches_form(mime, form) {
        return Err(DraftError::Peer(format!(
            "Artifact MIME type does not match form: {mime} (expected {})",
            form.expected_mime_prefix().unwrap_or("*")
        )));
    }
    let ext = extension_for_mime(mime, form);
    let rel_path = format!("{artifact_id}.{ext}");
    let dir = artifacts_dir(data_root);
    fs::create_dir_all(&dir).map_err(|_| DraftError::Peer("Failed to create artifact directory".into()))?;
    let target = dir.join(&rel_path);
    write_atomic(&target, bytes).map_err(|_| DraftError::Peer("Failed to write artifact file".into()))?;
    let verified_len = verify_artifact_file(&target, form, mime)?;
    let created_at = rfc3339_now();
    let entry = ArtifactRegistryEntry {
        artifact_id: artifact_id.to_string(),
        rel_path,
        form,
        mime: mime.to_string(),
        bytes: verified_len,
        width,
        height,
        duration_ms,
        provider: provider.to_string(),
        model: model.to_string(),
        created_at: created_at.clone(),
    };
    register_artifact(data_root, entry)
        .map_err(DraftError::Peer)?;
    Ok(DraftArtifact {
        artifact_id: artifact_id.to_string(),
        form,
        mime: mime.to_string(),
        file_ref: format!("crevv-artifact://localhost/{artifact_id}"),
        bytes: verified_len,
        width,
        height,
        duration_ms,
        provider: provider.to_string(),
        model: model.to_string(),
        created_at,
    })
}

/// Finalize a streamed temp file into `<data_root>/artifacts/`, verify, and register.
pub fn register_downloaded_artifact(
    data_root: &Path,
    temp_path: &Path,
    artifact_id: &str,
    form: DraftForm,
    mime: &str,
    provider: &str,
    model: &str,
    width: Option<u32>,
    height: Option<u32>,
    duration_ms: Option<u64>,
) -> Result<DraftArtifact, DraftError> {
    if !is_safe_identifier(artifact_id) {
        let _ = fs::remove_file(temp_path);
        return Err(DraftError::InvalidParam("Invalid artifact_id".into()));
    }
    let verified_len = match verify_artifact_file(temp_path, form, mime) {
        Ok(len) => len,
        Err(err) => {
            let _ = fs::remove_file(temp_path);
            return Err(err);
        }
    };
    let ext = extension_for_mime(mime, form);
    let rel_path = format!("{artifact_id}.{ext}");
    let dir = artifacts_dir(data_root);
    fs::create_dir_all(&dir).map_err(|_| {
        let _ = fs::remove_file(temp_path);
        DraftError::Peer("Failed to create artifact directory".into())
    })?;
    let target = dir.join(&rel_path);
    fs::rename(temp_path, &target).map_err(|_| {
        let _ = fs::remove_file(temp_path);
        DraftError::Peer("Failed to finalize artifact file".into())
    })?;
    let created_at = rfc3339_now();
    let entry = ArtifactRegistryEntry {
        artifact_id: artifact_id.to_string(),
        rel_path,
        form,
        mime: mime.to_string(),
        bytes: verified_len,
        width,
        height,
        duration_ms,
        provider: provider.to_string(),
        model: model.to_string(),
        created_at: created_at.clone(),
    };
    register_artifact(data_root, entry).map_err(DraftError::Peer)?;
    Ok(DraftArtifact {
        artifact_id: artifact_id.to_string(),
        form,
        mime: mime.to_string(),
        file_ref: format!("crevv-artifact://localhost/{artifact_id}"),
        bytes: verified_len,
        width,
        height,
        duration_ms,
        provider: provider.to_string(),
        model: model.to_string(),
        created_at,
    })
}

// ---------------------------------------------------------------------------
// SSRF-safe streaming HTTP client with redirect credential stripping.
// ---------------------------------------------------------------------------

pub(crate) fn build_pinned_agent(endpoint: &DraftEndpoint, lookup: Arc<dyn DnsLookup>) -> Agent {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_config = TlsConfig::builder()
        .root_certs(RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let agent_config = Config::builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .https_only(!endpoint.is_loopback_literal)
        .timeout_connect(Some(DRAFT_CONNECT_TIMEOUT))
        .tls_config(tls_config)
        .build();
    let resolver = PinnedDnsResolver {
        allow_private: endpoint.allow_private,
        is_loopback_literal: endpoint.is_loopback_literal,
        literal_ip: endpoint.literal_ip,
        lookup,
    };
    Agent::with_parts(agent_config, DefaultConnector::default(), resolver)
}

/// Stream a GET response (e.g. CDN media download) to `dest_temp_path`.
/// - Follows up to `MAX_MEDIA_REDIRECTS` redirects manually.
/// - Re-validates every redirect target against SSRF policy.
/// - **Never** sends `Authorization` or API key headers after a redirect.
/// - Enforces `max_bytes` strictly while streaming; deletes temp file on error/cancel.
pub fn download_media_to_temp(
    url: &str,
    auth_header: Option<&str>,
    allow_private: bool,
    max_bytes: u64,
    timeout: Duration,
    dest_temp_path: &Path,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<(String, u64), DraftError> {
    download_media_to_temp_with_lookup(
        url,
        auth_header,
        allow_private,
        max_bytes,
        timeout,
        dest_temp_path,
        is_cancelled,
        Arc::new(SystemDnsLookup),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn download_media_to_temp_with_lookup(
    initial_url: &str,
    initial_auth: Option<&str>,
    allow_private: bool,
    max_bytes: u64,
    timeout: Duration,
    dest_temp_path: &Path,
    is_cancelled: &dyn Fn() -> bool,
    lookup: Arc<dyn DnsLookup>,
) -> Result<(String, u64), DraftError> {
    let deadline = Instant::now() + timeout;
    let mut current_url = initial_url.to_string();
    let mut send_auth = initial_auth.map(str::to_string);

    for _hop in 0..=MAX_MEDIA_REDIRECTS {
        if is_cancelled() {
            let _ = fs::remove_file(dest_temp_path);
            return Err(DraftError::Cancelled);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let _ = fs::remove_file(dest_temp_path);
            return Err(DraftError::Peer("Media download timed out".into()));
        }

        let endpoint =
            validate_draft_endpoint(&current_url, allow_private).map_err(DraftError::InvalidParam)?;
        let agent = build_pinned_agent(&endpoint, Arc::clone(&lookup));
        let mut req = agent
            .get(&endpoint.url)
            .config()
            .timeout_global(Some(remaining))
            .build();
        if let Some(auth) = &send_auth {
            req = req.header("Authorization", auth.as_str());
        }
        let mut resp = req.call().map_err(|_| DraftError::Network)?;
        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            let Some(location) = resp.headers().get("location").and_then(|v| v.to_str().ok()) else {
                return Err(DraftError::Peer("Media download redirect is missing Location header".into()));
            };
            let next_url = url::Url::parse(&current_url)
                .and_then(|base| base.join(location))
                .map_err(|_| DraftError::Peer("Invalid media download redirect URL".into()))?;
            current_url = next_url.to_string();
            // Strip credentials unconditionally on every redirect hop.
            send_auth = None;
            continue;
        }
        if status == 401 || status == 403 {
            return Err(DraftError::AuthFailed);
        }
        if status == 429 {
            return Err(DraftError::Peer("Provider rate limited (429)".into()));
        }
        if !(200..300).contains(&status) {
            return Err(DraftError::Peer(format!("Media download returned status {status}")));
        }

        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|ct| ct.split(';').next())
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase();

        if let Some(parent) = dest_temp_path.parent() {
            fs::create_dir_all(parent).map_err(|_| DraftError::Peer("Failed to create download directory".into()))?;
        }
        let file = File::create(dest_temp_path)
            .map_err(|_| DraftError::Peer("Failed to create temporary artifact file".into()))?;
        let mut writer = BufWriter::new(file);
        let mut reader = resp.body_mut().as_reader();
        let mut buf = [0u8; 64 * 1024];
        let mut written = 0u64;

        loop {
            if is_cancelled() {
                drop(writer);
                let _ = fs::remove_file(dest_temp_path);
                return Err(DraftError::Cancelled);
            }
            if Instant::now() >= deadline {
                drop(writer);
                let _ = fs::remove_file(dest_temp_path);
                return Err(DraftError::Peer("Media download timed out".into()));
            }
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => {
                    drop(writer);
                    let _ = fs::remove_file(dest_temp_path);
                    return Err(DraftError::Network);
                }
            };
            written = written.saturating_add(n as u64);
            if written > max_bytes {
                drop(writer);
                let _ = fs::remove_file(dest_temp_path);
                return Err(DraftError::Peer(format!(
                    "Media download exceeded size limit (>{max_bytes} bytes)"
                )));
            }
            if writer.write_all(&buf[..n]).is_err() {
                drop(writer);
                let _ = fs::remove_file(dest_temp_path);
                return Err(DraftError::Peer("Failed to write temporary artifact file".into()));
            }
        }
        if let Err(_) = writer.flush() {
            let _ = fs::remove_file(dest_temp_path);
            return Err(DraftError::Peer("Failed to flush temporary artifact file".into()));
        }
        if let Ok(inner) = writer.into_inner() {
            let _ = inner.sync_all();
        }
        if written == 0 {
            let _ = fs::remove_file(dest_temp_path);
            return Err(DraftError::Peer("Downloaded media file is empty".into()));
        }
        return Ok((content_type, written));
    }
    Err(DraftError::Peer("Too many media download redirects".into()))
}

// ---------------------------------------------------------------------------
// Media execution layer (image / video / audio / music).
// ---------------------------------------------------------------------------

/// Input passed to a media generation call (never carries persona prefix).
#[derive(Debug, Clone)]
pub struct MediaJobSpec {
    pub data_root: PathBuf,
    pub artifact_id: String,
    pub form: DraftForm,
    pub prompt: String,
    pub provider: MediaProviderConfig,
    pub api_key: Vec<u8>,
    pub media_params: serde_json::Value,
    pub upstream_refs: Vec<UpstreamRef>,
}

/// Optional HTTP POST helper for JSON endpoints (no redirect credential replay).
fn post_json(
    endpoint: &DraftEndpoint,
    auth_header_name: &str,
    auth_header_value: &str,
    body: &serde_json::Value,
    timeout: Duration,
) -> Result<(u16, String, Vec<u8>), DraftError> {
    let agent = build_pinned_agent(endpoint, Arc::new(SystemDnsLookup));
    let payload = serde_json::to_vec(body)
        .map_err(|_| DraftError::Peer("Failed to serialize media request".into()))?;
    let mut resp = agent
        .post(&endpoint.url)
        .config()
        .timeout_global(Some(timeout))
        .build()
        .header("Content-Type", "application/json")
        .header(auth_header_name, auth_header_value)
        .send(payload.as_slice())
        .map_err(|_| DraftError::Network)?;
    let status = resp.status().as_u16();
    if (300..400).contains(&status) {
        return Err(DraftError::Peer("Media provider returned a redirect".into()));
    }
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|ct| ct.split(';').next())
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    let max = match status {
        200..=299 => AUDIO_MAX_BYTES,
        _ => 128 * 1024,
    };
    let mut out = Vec::new();
    let mut reader = resp.body_mut().as_reader().take(max + 1);
    reader.read_to_end(&mut out).map_err(|_| DraftError::Network)?;
    if out.len() as u64 > max {
        return Err(DraftError::Peer("Media response exceeded size limit".into()));
    }
    Ok((status, content_type, out))
}

fn check_http_status(status: u16) -> Result<(), DraftError> {
    if status == 401 || status == 403 {
        return Err(DraftError::AuthFailed);
    }
    if status == 429 {
        return Err(DraftError::Peer("Provider rate limited (429)".into()));
    }
    if !(200..300).contains(&status) {
        return Err(DraftError::Peer(format!("Provider returned status {status}")));
    }
    Ok(())
}

/// Build an effective prompt combining the step/node prompt and any upstream
/// text/artifact context references (never includes raw media bytes or persona).
pub fn compose_media_prompt(prompt: &str, upstream_refs: &[UpstreamRef]) -> String {
    let mut sections: Vec<String> = Vec::new();
    for item in upstream_refs {
        if item.source_type == "text" {
            if let Some(t) = item.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                sections.push(format!("[Upstream text]: {t}"));
            }
        } else if item.source_type == "artifact" {
            let form_label = item.form.map(|f| f.as_str()).unwrap_or("media");
            let id = item.artifact_id.as_deref().unwrap_or("");
            let mime = item.mime.as_deref().unwrap_or("");
            sections.push(format!("[Upstream {form_label} artifact {id} ({mime})]"));
        }
    }
    let clean = prompt.trim();
    if sections.is_empty() {
        clean.to_string()
    } else if clean.is_empty() {
        sections.join("\n")
    } else {
        format!("{}\n\n{clean}", sections.join("\n"))
    }
}

/// Strip optional secondary form suffix (e.g. `openai-audio` -> `openai`).
fn base_provider_id(provider_id: &str) -> &str {
    for suffix in ["-image", "-video", "-audio", "-music"] {
        if let Some(stem) = provider_id.strip_suffix(suffix) {
            if !stem.is_empty() {
                return stem;
            }
        }
    }
    provider_id
}

fn is_elevenlabs_provider(provider_id: &str, url: &str) -> bool {
    if base_provider_id(provider_id).eq_ignore_ascii_case("elevenlabs") {
        return true;
    }
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("api.elevenlabs.io")))
        .unwrap_or(false)
}

fn is_fishaudio_provider(provider_id: &str, url: &str) -> bool {
    if base_provider_id(provider_id).eq_ignore_ascii_case("fishaudio") {
        return true;
    }
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("api.fish.audio")))
        .unwrap_or(false)
}

fn is_api_root_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    matches!(
        trimmed,
        "" | "/v1" | "/v1beta" | "/api/v1" | "/api/v2" | "/api/v3" | "/api/rest/v1"
    )
}

/// Resolve an API root `base_url` (e.g. `https://api.openai.com/v1`) to the
/// concrete generation endpoint for `form` and provider protocol. Already
/// specific endpoint URLs are returned unchanged.
pub fn resolve_media_endpoint_url(
    base_url: &str,
    form: DraftForm,
    provider_id: &str,
    voice: Option<&str>,
) -> Result<String, DraftError> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| DraftError::InvalidParam("Invalid media provider base URL".into()))?;
    let path = parsed.path().trim_end_matches('/');
    match form {
        DraftForm::Image => {
            if is_api_root_path(path) {
                Ok(format!("{trimmed}/images/generations"))
            } else {
                Ok(trimmed.to_string())
            }
        }
        DraftForm::Audio => {
            if is_elevenlabs_provider(provider_id, trimmed) {
                if path.contains("/text-to-speech/") {
                    Ok(trimmed.to_string())
                } else {
                    let chosen = voice
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("21m00Tcm4TlvDq8ikWAM");
                    if !is_safe_identifier(chosen) {
                        return Err(DraftError::InvalidParam("Invalid ElevenLabs voice parameter".into()));
                    }
                    Ok(format!("{trimmed}/text-to-speech/{chosen}"))
                }
            } else if is_fishaudio_provider(provider_id, trimmed) {
                if is_api_root_path(path) {
                    Ok(format!("{trimmed}/tts"))
                } else {
                    Ok(trimmed.to_string())
                }
            } else if is_api_root_path(path) {
                Ok(format!("{trimmed}/audio/speech"))
            } else {
                Ok(trimmed.to_string())
            }
        }
        DraftForm::Video => {
            if is_api_root_path(path) {
                Ok(format!("{trimmed}/videos/generations"))
            } else {
                Ok(trimmed.to_string())
            }
        }
        DraftForm::Music => {
            if is_api_root_path(path) {
                Ok(format!("{trimmed}/music/generations"))
            } else {
                Ok(trimmed.to_string())
            }
        }
        DraftForm::Text => Ok(trimmed.to_string()),
    }
}

/// Choose the provider authentication header name and value.
pub fn auth_header_for_media_provider(
    provider_id: &str,
    url: &str,
    key: &str,
) -> (&'static str, String) {
    if is_elevenlabs_provider(provider_id, url) {
        ("xi-api-key", key.to_string())
    } else {
        ("Authorization", format!("Bearer {key}"))
    }
}

/// Execute a media generation job and emit progress frames into `emit_frame`.
/// Re-checks `is_cancelled()` before writing to disk and before returning.
pub fn execute_media_job(
    spec: &MediaJobSpec,
    emit_frame: &mut dyn FnMut(DraftFrame),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<DraftArtifact, DraftError> {
    if is_cancelled() {
        return Err(DraftError::Cancelled);
    }
    if spec.api_key.is_empty() {
        return Err(DraftError::EngineCold(unconfigured_media_hint(spec.form)));
    }
    if spec.provider.base_url.trim().is_empty() {
        return Err(DraftError::EngineCold(unconfigured_media_hint(spec.form)));
    }
    if spec.provider.model.trim().is_empty() {
        return Err(DraftError::InvalidParam(format!(
            "Configure a model for the {} provider in Settings",
            spec.form.label()
        )));
    }

    let voice = spec.media_params.get("voice").and_then(|v| v.as_str());
    let resolved_url = resolve_media_endpoint_url(
        &spec.provider.base_url,
        spec.form,
        &spec.provider.provider_id,
        voice,
    )?;
    let endpoint = validate_draft_endpoint(&resolved_url, spec.provider.allow_private)
        .map_err(DraftError::InvalidParam)?;
    let key_str = String::from_utf8_lossy(&spec.api_key).to_string();
    let (auth_name, auth_value) =
        auth_header_for_media_provider(&spec.provider.provider_id, &endpoint.url, &key_str);
    let full_prompt = compose_media_prompt(&spec.prompt, &spec.upstream_refs);

    emit_frame(DraftFrame {
        kind: FrameKind::Progress,
        text: Some("Queued".into()),
        finish: None,
    });

    match spec.form {
        DraftForm::Image => execute_image_job(
            spec,
            &endpoint,
            auth_name,
            &auth_value,
            &full_prompt,
            emit_frame,
            is_cancelled,
        ),
        DraftForm::Video => execute_video_job(
            spec,
            &endpoint,
            auth_name,
            &auth_value,
            &full_prompt,
            emit_frame,
            is_cancelled,
        ),
        DraftForm::Audio => execute_audio_job(
            spec,
            &endpoint,
            auth_name,
            &auth_value,
            &full_prompt,
            emit_frame,
            is_cancelled,
        ),
        DraftForm::Music => execute_music_job(
            spec,
            &endpoint,
            auth_name,
            &auth_value,
            &full_prompt,
            emit_frame,
            is_cancelled,
        ),
        DraftForm::Text => Err(DraftError::InvalidParam("Text does not use the media executor".into())),
    }
}

fn temp_download_path(data_root: &Path, artifact_id: &str) -> PathBuf {
    artifacts_dir(data_root).join(format!(".tmp-{artifact_id}"))
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut lut = [255u8; 256];
    for (i, &b) in TABLE.iter().enumerate() {
        lut[b as usize] = i as u8;
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.is_empty() || clean.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks_exact(4) {
        let a = lut[chunk[0] as usize];
        let b = lut[chunk[1] as usize];
        if a == 255 || b == 255 {
            return None;
        }
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = lut[chunk[2] as usize];
            if c == 255 {
                return None;
            }
            out.push(((b & 0x0f) << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = lut[chunk[3] as usize];
                if d == 255 {
                    return None;
                }
                out.push(((c & 0x03) << 6) | d);
            }
        }
    }
    Some(out)
}

fn execute_image_job(
    spec: &MediaJobSpec,
    endpoint: &DraftEndpoint,
    auth_name: &str,
    auth_value: &str,
    prompt: &str,
    emit_frame: &mut dyn FnMut(DraftFrame),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<DraftArtifact, DraftError> {
    emit_frame(DraftFrame {
        kind: FrameKind::Progress,
        text: Some("Generating image".into()),
        finish: None,
    });
    let size = spec
        .media_params
        .get("size")
        .and_then(|v| v.as_str())
        .unwrap_or("1024x1024");
    let body = serde_json::json!({
        "model": spec.provider.model,
        "prompt": prompt,
        "n": 1,
        "size": size,
    });
    let (status, content_type, raw) =
        post_json(endpoint, auth_name, auth_value, &body, IMAGE_GEN_TIMEOUT)?;
    if is_cancelled() {
        return Err(DraftError::Cancelled);
    }
    check_http_status(status)?;

    if content_type.starts_with("image/") {
        if is_cancelled() {
            return Err(DraftError::Cancelled);
        }
        return store_verified_artifact(
            &spec.data_root,
            &spec.artifact_id,
            DraftForm::Image,
            &content_type,
            &raw,
            &spec.provider.provider_id,
            &spec.provider.model,
            None,
            None,
            None,
        );
    }

    let parsed: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|_| DraftError::Peer("Failed to parse image provider response".into()))?;
    let first = parsed
        .get("data")
        .and_then(|d| d.as_array())
        .and_then(|a| a.first());

    if let Some(b64) = first.and_then(|x| x.get("b64_json")).and_then(|v| v.as_str()) {
        let bytes = decode_base64(b64)
            .ok_or_else(|| DraftError::Peer("Failed to decode image base64 data".into()))?;
        if is_cancelled() {
            return Err(DraftError::Cancelled);
        }
        return store_verified_artifact(
            &spec.data_root,
            &spec.artifact_id,
            DraftForm::Image,
            "image/png",
            &bytes,
            &spec.provider.provider_id,
            &spec.provider.model,
            None,
            None,
            None,
        );
    }

    if let Some(url) = first
        .and_then(|x| x.get("url"))
        .and_then(|v| v.as_str())
        .or_else(|| parsed.get("url").and_then(|v| v.as_str()))
    {
        emit_frame(DraftFrame {
            kind: FrameKind::Progress,
            text: Some("Downloading artifact".into()),
            finish: None,
        });
        let tmp = temp_download_path(&spec.data_root, &spec.artifact_id);
        let (dl_mime, _bytes) = download_media_to_temp(
            url,
            None,
            spec.provider.allow_private,
            IMAGE_MAX_BYTES,
            IMAGE_DOWNLOAD_TIMEOUT,
            &tmp,
            is_cancelled,
        )?;
        if is_cancelled() {
            let _ = fs::remove_file(&tmp);
            return Err(DraftError::Cancelled);
        }
        emit_frame(DraftFrame {
            kind: FrameKind::Progress,
            text: Some("Verifying artifact".into()),
            finish: None,
        });
        return register_downloaded_artifact(
            &spec.data_root,
            &tmp,
            &spec.artifact_id,
            DraftForm::Image,
            &dl_mime,
            &spec.provider.provider_id,
            &spec.provider.model,
            None,
            None,
            None,
        );
    }

    Err(DraftError::Peer("Image provider did not return image data or a download URL".into()))
}

fn execute_video_job(
    spec: &MediaJobSpec,
    endpoint: &DraftEndpoint,
    auth_name: &str,
    auth_value: &str,
    prompt: &str,
    emit_frame: &mut dyn FnMut(DraftFrame),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<DraftArtifact, DraftError> {
    validate_model_id(&spec.provider.model)
        .map_err(|err| DraftError::InvalidParam(err.message))?;
    let cost_cap = spec
        .media_params
        .get("cost_cap_usd")
        .and_then(|v| v.as_f64())
        .unwrap_or(COST_CAP_HARD_LIMIT);
    let confirm_unknown_price = spec
        .media_params
        .get("confirm_unknown_price")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    estimate_cost_micro(
        spec.provider.price_per_call_usd,
        cost_cap,
        confirm_unknown_price,
    )
    .map_err(|err| DraftError::InvalidParam(err.to_string()))?;

    let aspect = spec
        .media_params
        .get("aspect")
        .and_then(|v| v.as_str())
        .unwrap_or("16:9");
    let duration_s = spec
        .media_params
        .get("duration_s")
        .and_then(|v| v.as_u64())
        .unwrap_or(5);

    emit_frame(DraftFrame {
        kind: FrameKind::Progress,
        text: Some("Submitting video job".into()),
        finish: None,
    });

    let body = serde_json::json!({
        "model": spec.provider.model,
        "prompt": prompt,
        "aspect": aspect,
        "duration_s": duration_s,
    });
    let (status, content_type, raw) =
        post_json(endpoint, auth_name, auth_value, &body, Duration::from_secs(60))?;
    if is_cancelled() {
        return Err(DraftError::Cancelled);
    }
    check_http_status(status)?;

    if content_type.starts_with("video/") {
        return store_verified_artifact(
            &spec.data_root,
            &spec.artifact_id,
            DraftForm::Video,
            &content_type,
            &raw,
            &spec.provider.provider_id,
            &spec.provider.model,
            None,
            None,
            Some(duration_s * 1000),
        );
    }

    let mut payload: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|_| DraftError::Peer("Failed to parse video provider response".into()))?;

    let deadline = Instant::now() + VIDEO_POLL_TIMEOUT;
    let poll_url = payload
        .get("status_url")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| {
            payload
                .get("id")
                .or_else(|| payload.get("task_id"))
                .and_then(|v| v.as_str())
                .map(|id| format!("{}/{}", endpoint.url.trim_end_matches('/'), id))
        });

    let cancel_url = payload
        .get("cancel_url")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    loop {
        if is_cancelled() {
            if let Some(cu) = &cancel_url {
                if let Ok(cep) = validate_draft_endpoint(cu, spec.provider.allow_private) {
                    let _ = post_json(
                        &cep,
                        auth_name,
                        auth_value,
                        &serde_json::json!({}),
                        Duration::from_secs(10),
                    );
                }
            }
            return Err(DraftError::Cancelled);
        }

        let job_status = payload
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if let Some(video_url) = payload
            .get("video_url")
            .or_else(|| payload.get("output_url"))
            .or_else(|| payload.get("url"))
            .and_then(|v| v.as_str())
            .filter(|_| job_status.is_empty() || matches!(job_status.as_str(), "succeeded" | "completed" | "done"))
        {
            emit_frame(DraftFrame {
                kind: FrameKind::Progress,
                text: Some("Downloading video".into()),
                finish: None,
            });
            let tmp = temp_download_path(&spec.data_root, &spec.artifact_id);
            let (dl_mime, _bytes) = download_media_to_temp(
                video_url,
                None,
                spec.provider.allow_private,
                VIDEO_MAX_BYTES,
                VIDEO_DOWNLOAD_TIMEOUT,
                &tmp,
                is_cancelled,
            )?;
            if is_cancelled() {
                let _ = fs::remove_file(&tmp);
                return Err(DraftError::Cancelled);
            }
            emit_frame(DraftFrame {
                kind: FrameKind::Progress,
                text: Some("Verifying video artifact".into()),
                finish: None,
            });
            return register_downloaded_artifact(
                &spec.data_root,
                &tmp,
                &spec.artifact_id,
                DraftForm::Video,
                &dl_mime,
                &spec.provider.provider_id,
                &spec.provider.model,
                None,
                None,
                Some(duration_s * 1000),
            );
        }
        if matches!(job_status.as_str(), "failed" | "error" | "cancelled") {
            let reason = payload
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Video generation failed");
            return Err(DraftError::Peer(redact_string(reason, &String::from_utf8_lossy(&spec.api_key))));
        }

        let Some(ref purl) = poll_url else {
            return Err(DraftError::Peer("Video job accepted without a status URL or artifact".into()));
        };
        if Instant::now() >= deadline {
            return Err(DraftError::Peer("Video generation timed out".into()));
        }
        emit_frame(DraftFrame {
            kind: FrameKind::Progress,
            text: Some("Generating video".into()),
            finish: None,
        });
        std::thread::sleep(Duration::from_millis(250));
        if is_cancelled() {
            if let Some(cu) = &cancel_url {
                if let Ok(cep) = validate_draft_endpoint(cu, spec.provider.allow_private) {
                    let _ = post_json(
                        &cep,
                        auth_name,
                        auth_value,
                        &serde_json::json!({}),
                        Duration::from_secs(10),
                    );
                }
            }
            return Err(DraftError::Cancelled);
        }
        let pep = validate_draft_endpoint(purl, spec.provider.allow_private)
            .map_err(DraftError::InvalidParam)?;
        let agent = build_pinned_agent(&pep, Arc::new(SystemDnsLookup));
        let mut resp = agent
            .get(&pep.url)
            .config()
            .timeout_global(Some(Duration::from_secs(30)))
            .build()
            .header(auth_name, auth_value)
            .call()
            .map_err(|_| DraftError::Network)?;
        let pstatus = resp.status().as_u16();
        check_http_status(pstatus)?;
        let mut buf = Vec::new();
        resp.body_mut()
            .as_reader()
            .take(128 * 1024)
            .read_to_end(&mut buf)
            .map_err(|_| DraftError::Network)?;
        payload = serde_json::from_slice(&buf)
            .map_err(|_| DraftError::Peer("Failed to parse video status response".into()))?;
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_audio_or_music_job(
    spec: &MediaJobSpec,
    endpoint: &DraftEndpoint,
    auth_name: &str,
    auth_value: &str,
    prompt: &str,
    emit_frame: &mut dyn FnMut(DraftFrame),
    is_cancelled: &dyn Fn() -> bool,
    stage_label: &str,
    body: &serde_json::Value,
) -> Result<DraftArtifact, DraftError> {
    let _ = prompt;
    emit_frame(DraftFrame {
        kind: FrameKind::Progress,
        text: Some(stage_label.to_string()),
        finish: None,
    });
    let (status, content_type, raw) =
        post_json(endpoint, auth_name, auth_value, body, AUDIO_GEN_TIMEOUT)?;
    if is_cancelled() {
        return Err(DraftError::Cancelled);
    }
    check_http_status(status)?;

    if content_type.starts_with("audio/") {
        emit_frame(DraftFrame {
            kind: FrameKind::Progress,
            text: Some("Verifying artifact".into()),
            finish: None,
        });
        return store_verified_artifact(
            &spec.data_root,
            &spec.artifact_id,
            spec.form,
            &content_type,
            &raw,
            &spec.provider.provider_id,
            &spec.provider.model,
            None,
            None,
            None,
        );
    }

    let parsed: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|_| DraftError::Peer(format!("Failed to parse {} provider response", spec.form.label())))?;
    if let Some(url) = parsed
        .get("audio_url")
        .or_else(|| parsed.get("url"))
        .and_then(|v| v.as_str())
    {
        emit_frame(DraftFrame {
            kind: FrameKind::Progress,
            text: Some("Downloading artifact".into()),
            finish: None,
        });
        let tmp = temp_download_path(&spec.data_root, &spec.artifact_id);
        let (dl_mime, _bytes) = download_media_to_temp(
            url,
            None,
            spec.provider.allow_private,
            AUDIO_MAX_BYTES,
            AUDIO_DOWNLOAD_TIMEOUT,
            &tmp,
            is_cancelled,
        )?;
        if is_cancelled() {
            let _ = fs::remove_file(&tmp);
            return Err(DraftError::Cancelled);
        }
        return register_downloaded_artifact(
            &spec.data_root,
            &tmp,
            &spec.artifact_id,
            spec.form,
            &dl_mime,
            &spec.provider.provider_id,
            &spec.provider.model,
            None,
            None,
            None,
        );
    }
    Err(DraftError::Peer(format!(
        "{} provider did not return audio data or a download URL",
        spec.form.label()
    )))
}

fn execute_audio_job(
    spec: &MediaJobSpec,
    endpoint: &DraftEndpoint,
    auth_name: &str,
    auth_value: &str,
    prompt: &str,
    emit_frame: &mut dyn FnMut(DraftFrame),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<DraftArtifact, DraftError> {
    let voice = spec
        .media_params
        .get("voice")
        .and_then(|v| v.as_str())
        .unwrap_or("alloy");
    let body = if is_elevenlabs_provider(&spec.provider.provider_id, &endpoint.url) {
        serde_json::json!({
            "text": prompt,
            "model_id": spec.provider.model,
        })
    } else if is_fishaudio_provider(&spec.provider.provider_id, &endpoint.url) {
        serde_json::json!({
            "text": prompt,
            "model": spec.provider.model,
        })
    } else {
        serde_json::json!({
            "model": spec.provider.model,
            "input": prompt,
            "voice": voice,
        })
    };
    execute_audio_or_music_job(
        spec,
        endpoint,
        auth_name,
        auth_value,
        prompt,
        emit_frame,
        is_cancelled,
        "Synthesizing voice",
        &body,
    )
}

fn execute_music_job(
    spec: &MediaJobSpec,
    endpoint: &DraftEndpoint,
    auth_name: &str,
    auth_value: &str,
    prompt: &str,
    emit_frame: &mut dyn FnMut(DraftFrame),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<DraftArtifact, DraftError> {
    let mut body = serde_json::json!({
        "model": spec.provider.model,
        "prompt": prompt,
    });
    if let Some(mood) = spec.media_params.get("mood") {
        body["mood"] = mood.clone();
    }
    if let Some(bpm) = spec.media_params.get("bpm") {
        body["bpm"] = bpm.clone();
    }
    execute_audio_or_music_job(
        spec,
        endpoint,
        auth_name,
        auth_value,
        prompt,
        emit_frame,
        is_cancelled,
        "Generating music",
        &body,
    )
}

/// Optional map helper for redacting strings inside `DraftArtifact` metadata.
pub fn redact_artifact(art: &DraftArtifact, secret: &str) -> DraftArtifact {
    DraftArtifact {
        artifact_id: redact_string(&art.artifact_id, secret),
        form: art.form,
        mime: redact_string(&art.mime, secret),
        file_ref: redact_string(&art.file_ref, secret),
        bytes: art.bytes,
        width: art.width,
        height: art.height,
        duration_ms: art.duration_ms,
        provider: redact_string(&art.provider, secret),
        model: redact_string(&art.model, secret),
        created_at: redact_string(&art.created_at, secret),
    }
}

/// Keep a lightweight check of the installed media provider map keyed by form.
pub fn summarize_media_providers(
    views: &[MediaProviderView],
) -> HashMap<DraftForm, Vec<&MediaProviderView>> {
    let mut map: HashMap<DraftForm, Vec<&MediaProviderView>> = HashMap::new();
    for v in views {
        map.entry(v.form).or_default().push(v);
    }
    map
}
