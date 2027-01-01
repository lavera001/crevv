//! Local workspace backup export, import, and reset.
//!
//! All operations run against a single build data root and never touch
//! `$HOME/.crevv/keys/`, OS keychain social sessions, or the sibling data profile.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::adapter_config::{self, AdapterConfig};
use crate::engine::{self, EngineConfig};
use crevv_store::workbench as workbench_store;
use crevv_store::{
    write_atomic, DraftRecord, DraftStatus, DraftStore, PublishHistoryRecord, PublishHistoryStore,
    PublishRecordStatus,
};

pub const BACKUP_FORMAT: &str = "crevv-backup";
pub const BACKUP_VERSION: u32 = 1;
pub const WORKBENCH_SCHEMA_VERSION: i64 = 1;
pub const MAX_BACKUP_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_WORKBENCH_BYTES: usize = 5 * 1024 * 1024;
pub const BACKUP_DIR: &str = "backup";
pub const PRE_IMPORT_PREFIX: &str = "pre-import-";
pub const PRE_RESET_PREFIX: &str = ".pre-reset-";
pub const CONTENT_SECRET_WARNING: &str = "Some backup content looks like an API key or credential; please review it";

const REQUIRED_WORKBENCH_KEYS: &[&str] = &[
    "activeNav",
    "activeProjectId",
    "activePersonaId",
    "projects",
    "personas",
    "studio",
    "canvas",
    "library",
    "calendar",
    "workflows",
    "settings",
];

const PROVIDER_DRAFT_SECRET_KEYS: &[&str] =
    &["secret", "apikey", "passphrase", "token", "credential"];

const BASE_SECRET_KEYS: &[&str] = &[
    "secret",
    "mask",
    "token",
    "credential",
    "apikey",
    "api_key",
    "passphrase",
    "password",
    "authorization",
    "privatekey",
    "nsec",
    "bunker_url",
    "bunker",
    "webhook_url",
    "webhookurl",
    "bot_token",
    "bottoken",
    "admin_api_key",
    "adminapikey",
    "signer_uuid",
    "signeruuid",
    "neynar_api_key",
    "neynarapikey",
    "pat",
    "integration_token",
    "integrationtoken",
    "totp",
    "totp_2fa_token",
];

const HISTORY_EXTRA_SECRET_KEYS: &[&str] = &[
    "access_jwt",
    "refresh_jwt",
    "accessjwt",
    "refreshjwt",
    "app_password",
    "auth",
    "credentials",
    "session",
    "api_key",
    "api_secret",
    "api_key_secret",
    "consumer_key",
    "consumer_secret",
    "access_token",
    "access_token_secret",
    "client_secret",
    "refresh_token",
    "code_verifier",
    "bearer",
    "oauth_token",
    "oauth_token_secret",
    "nsec",
    "bunker_url",
    "webhook_url",
    "bot_token",
    "admin_api_key",
    "signer_uuid",
    "neynar_api_key",
    "pat",
    "integration_token",
    "totp",
    "totp_2fa_token",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupError {
    pub message: String,
}

impl BackupError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for BackupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub backup: Value,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub drafts: usize,
    pub data_profile: String,
    pub current_profile: String,
    pub engines_requiring_unlock: Vec<String>,
    pub has_publish_history: bool,
    pub publish_history: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDryRunResult {
    pub valid: bool,
    pub summary: ImportSummary,
}

#[derive(Debug, Clone)]
pub struct ImportWriteOutcome {
    pub engines_replaced: bool,
}

struct ParsedBackup {
    workbench_bytes: Vec<u8>,
    workbench_value: Value,
    drafts: Vec<DraftRecord>,
    drafts_value: Value,
    max_imported_counter: u64,
    engines: Option<EngineConfig>,
    adapters: Option<AdapterConfig>,
    data_profile: String,
    has_publish_history: bool,
    publish_history: Vec<PublishHistoryRecord>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SnapshotManifest {
    entries: BTreeMap<String, bool>,
}

fn is_secret_key_name(key: &str, include_history_keys: bool) -> bool {
    let lower = key.to_ascii_lowercase();
    if BASE_SECRET_KEYS.contains(&lower.as_str()) {
        return true;
    }
    if include_history_keys && HISTORY_EXTRA_SECRET_KEYS.contains(&lower.as_str()) {
        return true;
    }
    false
}

fn is_token_char(b: u8, mode: TokenPrefixMode) -> bool {
    match mode {
        TokenPrefixMode::Base64Url => b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
        TokenPrefixMode::AlphaNum => b.is_ascii_alphanumeric(),
        TokenPrefixMode::AlphaNumHyphen => b.is_ascii_alphanumeric() || b == b'-',
        TokenPrefixMode::Bearer => {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
        }
    }
}

#[derive(Clone, Copy)]
enum TokenPrefixMode {
    Base64Url,
    AlphaNum,
    AlphaNumHyphen,
    Bearer,
}

fn contains_token_prefix(text: &str) -> bool {
    const RULES: &[(&str, usize, TokenPrefixMode)] = &[
        ("sk-", 8, TokenPrefixMode::Base64Url),
        ("AIza", 8, TokenPrefixMode::Base64Url),
        ("ghp_", 20, TokenPrefixMode::AlphaNum),
        ("xoxb-", 16, TokenPrefixMode::AlphaNumHyphen),
        ("Bearer ", 16, TokenPrefixMode::Bearer),
        ("nsec1", 20, TokenPrefixMode::AlphaNum),
        ("bunker://", 16, TokenPrefixMode::Bearer),
    ];

    let lower = text.to_ascii_lowercase();
    if lower.contains("hooks.slack.com/services/")
        || lower.contains("discord.com/api/webhooks/")
        || lower.contains("ptb.discord.com/api/webhooks/")
        || lower.contains("canary.discord.com/api/webhooks/")
        || contains_telegram_bot_token(text)
    {
        return true;
    }

    for (prefix, min_len, mode) in RULES {
        let mut search_from = 0;
        while let Some(rel) = text[search_from..].find(prefix) {
            let idx = search_from + rel;
            let boundary_ok = text[..idx]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_alphanumeric());
            if boundary_ok {
                let tail = &text[idx + prefix.len()..];
                let count = tail
                    .bytes()
                    .take_while(|&b| is_token_char(b, *mode))
                    .count();
                if count >= *min_len {
                    return true;
                }
            }
            search_from = idx + prefix.len();
        }
    }
    false
}

/// Detect Telegram Bot API token shape `\d{8,10}:[A-Za-z0-9_-]{35}`.
fn contains_telegram_bot_token(text: &str) -> bool {
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b != b':' {
            continue;
        }
        let mut d_start = i;
        while d_start > 0 && bytes[d_start - 1].is_ascii_digit() {
            d_start -= 1;
        }
        let digit_len = i - d_start;
        if !(8..=10).contains(&digit_len) {
            continue;
        }
        if d_start > 0 && bytes[d_start - 1].is_ascii_alphanumeric() {
            continue;
        }
        let mut t_end = i + 1;
        while t_end < bytes.len()
            && (bytes[t_end].is_ascii_alphanumeric() || bytes[t_end] == b'_' || bytes[t_end] == b'-')
        {
            t_end += 1;
        }
        if t_end - (i + 1) >= 35 {
            return true;
        }
    }
    false
}

fn url_contains_secret(candidate: &str, include_history_keys: bool) -> bool {
    let trimmed = candidate.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']' | ',' | ';')
    });
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return true;
    }
    for (k, v) in parsed.query_pairs() {
        if v.is_empty() {
            continue;
        }
        if is_secret_key_name(&k, include_history_keys) || k.eq_ignore_ascii_case("key") {
            return true;
        }
        if contains_token_prefix(&v) {
            return true;
        }
    }
    false
}

fn string_contains_secret(text: &str, include_history_keys: bool) -> bool {
    if contains_token_prefix(text) {
        return true;
    }
    if text.contains("://") {
        if url_contains_secret(text, include_history_keys) {
            return true;
        }
        for tok in text.split_whitespace() {
            if tok.contains("://") && url_contains_secret(tok, include_history_keys) {
                return true;
            }
        }
    }
    false
}

/// Strictly scan a JSON value for secret-shaped field names, token prefixes,
/// and URL credentials/query secrets. Returns field paths only, never values.
pub(crate) fn scan_key_shapes(
    value: &Value,
    root_path: &str,
    include_history_keys: bool,
) -> Vec<String> {
    let mut hits = BTreeSet::new();
    fn walk(
        node: &Value,
        path: &str,
        include_history_keys: bool,
        hits: &mut BTreeSet<String>,
    ) {
        match node {
            Value::String(s) => {
                if string_contains_secret(s, include_history_keys) {
                    hits.insert(path.to_string());
                }
            }
            Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    walk(item, &format!("{path}[{idx}]"), include_history_keys, hits);
                }
            }
            Value::Object(map) => {
                for (key, child) in map {
                    let child_path = format!("{path}.{key}");
                    if is_secret_key_name(key, include_history_keys) {
                        hits.insert(child_path.clone());
                    }
                    walk(child, &child_path, include_history_keys, hits);
                }
            }
            _ => {}
        }
    }
    walk(value, root_path, include_history_keys, &mut hits);
    hits.into_iter().collect()
}

/// Strip `settings.apiKeys` and sensitive `settings.providerDrafts.*` fields
/// from a workbench envelope (matching `localSave.ts::normalizeForCompare`).
pub(crate) fn strip_workbench_secrets(envelope: &mut Value) {
    let Some(data) = envelope.get_mut("data").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(settings) = data.get_mut("settings").and_then(Value::as_object_mut) else {
        return;
    };
    settings.remove("apiKeys");
    if let Some(drafts) = settings
        .get_mut("providerDrafts")
        .and_then(Value::as_object_mut)
    {
        for entry in drafts.values_mut() {
            if let Some(entry_map) = entry.as_object_mut() {
                entry_map.retain(|k, _| {
                    !PROVIDER_DRAFT_SECRET_KEYS.contains(&k.to_ascii_lowercase().as_str())
                });
            }
        }
    }
}

fn validate_workbench_envelope(envelope: &Value) -> Result<(), BackupError> {
    let Some(obj) = envelope.as_object() else {
        return Err(BackupError::new("Invalid backup format: workbench must be an object"));
    };
    let Some(version) = obj.get("schemaVersion").and_then(Value::as_i64) else {
        return Err(BackupError::new(
            "Invalid backup format: workbench.schemaVersion must be a number",
        ));
    };
    if version > WORKBENCH_SCHEMA_VERSION {
        return Err(BackupError::new(format!(
            "Incompatible backup version: workbench.schemaVersion {version} is newer than supported version {WORKBENCH_SCHEMA_VERSION}"
        )));
    }
    let Some(data) = obj.get("data").and_then(Value::as_object) else {
        return Err(BackupError::new(
            "Invalid backup format: workbench.data must be an object",
        ));
    };
    for key in REQUIRED_WORKBENCH_KEYS {
        if !data.contains_key(*key) || data.get(*key).is_some_and(Value::is_null) {
            return Err(BackupError::new(format!(
                "Corrupted backup content: workbench.data is missing required field {key}"
            )));
        }
    }
    Ok(())
}

fn parse_hydrateable_workbench_slot(raw: &str) -> Result<Value, BackupError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|err| BackupError::new(format!("Failed to parse workbench archive JSON: {err}")))?;
    validate_workbench_envelope(&value)?;
    Ok(value)
}

/// Read all drafts without creating the `drafts/` directory (export is read-only).
fn read_drafts_readonly(root: &Path) -> Result<Vec<DraftRecord>, BackupError> {
    let path = root.join("drafts").join("drafts.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(BackupError::new(format!("Failed to read drafts: {err}"))),
    };
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text)
        .map_err(|err| BackupError::new(format!("Draft file is corrupted. Check drafts.json: {err}")))
}

/// Read raw publish history JSON without creating directories or modifying disk.
/// Missing file returns `Ok(Value::Array(vec![]))`.
fn read_publish_history_raw_readonly(root: &Path) -> Result<(bool, Value), BackupError> {
    let path = PublishHistoryStore::open(root).path().to_path_buf();
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok((false, Value::Array(Vec::new())));
        }
        Err(err) => return Err(BackupError::new(format!("Failed to read publish history: {err}"))),
    };
    let value: Value = serde_json::from_str(&text).map_err(|err| {
        BackupError::new(format!(
            "Publish history file is corrupted. Check publish/history.json: {err}"
        ))
    })?;
    Ok((true, value))
}

fn validate_publish_history_raw(
    value: &Value,
    include_history_keys_err_prefix: &str,
) -> Result<Vec<PublishHistoryRecord>, BackupError> {
    if !value.is_array() {
        return Err(BackupError::new(
            "Invalid publish history format: publishHistory must be an array",
        ));
    }
    let hits = scan_key_shapes(value, "$.publishHistory", true);
    if !hits.is_empty() {
        return Err(BackupError::new(format!(
            "{include_history_keys_err_prefix} (field paths: {})",
            hits.join(", ")
        )));
    }
    let records: Vec<PublishHistoryRecord> = serde_json::from_value(value.clone())
        .map_err(|err| BackupError::new(format!("Invalid publish history record format: {err}")))?;
    let mut record_ids = BTreeSet::new();
    let mut idemp_keys = BTreeSet::new();
    for (idx, rec) in records.iter().enumerate() {
        if rec.record_id.trim().is_empty() {
            return Err(BackupError::new(format!(
                "Invalid publish history record: $.publishHistory[{idx}].record_id cannot be empty"
            )));
        }
        if !record_ids.insert(rec.record_id.as_str()) {
            return Err(BackupError::new(format!(
                "Publish history validation failed: duplicate record_id ({})",
                rec.record_id
            )));
        }
        if rec.idempotency_key.trim().is_empty() {
            return Err(BackupError::new(format!(
                "Invalid publish history record: $.publishHistory[{idx}].idempotency_key cannot be empty"
            )));
        }
        if !idemp_keys.insert(rec.idempotency_key.as_str()) {
            return Err(BackupError::new(format!(
                "Publish history validation failed: duplicate idempotency_key ({})",
                rec.idempotency_key
            )));
        }
    }
    Ok(records)
}

/// Export backup without modifying any file on disk.
pub fn export_backup(
    root: &Path,
    data_profile: &str,
    include_publish_history: bool,
    draft_store_lock: &Arc<Mutex<()>>,
    publish_lock: &Arc<Mutex<()>>,
) -> Result<ExportResult, BackupError> {
    let slots = workbench_store::read_archive(root);
    let mut workbench = slots
        .main
        .as_deref()
        .and_then(|s| parse_hydrateable_workbench_slot(s).ok())
        .or_else(|| {
            slots
                .backup
                .as_deref()
                .and_then(|s| parse_hydrateable_workbench_slot(s).ok())
        })
        .ok_or_else(|| {
            BackupError::new("Both main workbench archive and backup are unreadable or corrupted; export aborted")
        })?;
    strip_workbench_secrets(&mut workbench);

    let (drafts, engines, adapters, publish_history_opt) = {
        let _draft_guard = draft_store_lock.lock().expect("draft store lock poisoned");
        let drafts = read_drafts_readonly(root)?;
        let engines = engine::load_engine_config(root)
            .map_err(|err| BackupError::new(err.message))?;
        engine::validate_config(&engines).map_err(|err| BackupError::new(err.message))?;
        let adapters =
            adapter_config::load(root).map_err(|err| BackupError::new(err.message))?;

        let history_opt = if include_publish_history {
            let _pub_guard = publish_lock.lock().expect("publish lock poisoned");
            // Scan raw JSON before deserializing so unknown credential fields cannot be dropped.
            let (file_exists, raw_history) = read_publish_history_raw_readonly(root)?;
            let _ = validate_publish_history_raw(
                &raw_history,
                "An entry in publish history appears to contain a key or credential; export aborted",
            )?;
            let loaded = if file_exists {
                PublishHistoryStore::open(root)
                    .load_all()
                    .map_err(|err| BackupError::new(err.to_string()))?
            } else {
                Vec::new()
            };
            Some(
                serde_json::to_value(&loaded)
                    .map_err(|err| BackupError::new(format!("Failed to serialize publish history: {err}")))?,
            )
        } else {
            None
        };
        (drafts, engines, adapters, history_opt)
    };

    let engines_val = serde_json::to_value(&engines)
        .map_err(|err| BackupError::new(format!("Failed to serialize engine config: {err}")))?;
    let adapters_val = serde_json::to_value(&adapters)
        .map_err(|err| BackupError::new(format!("Failed to serialize tool config: {err}")))?;

    let engine_hits = scan_key_shapes(&engines_val, "$.config.engines", false);
    if !engine_hits.is_empty() {
        return Err(BackupError::new(format!(
            "An entry in engine config appears to contain a key; export aborted (field paths: {})",
            engine_hits.join(", ")
        )));
    }
    let adapter_hits = scan_key_shapes(&adapters_val, "$.config.adapters", false);
    if !adapter_hits.is_empty() {
        return Err(BackupError::new(format!(
            "An entry in tool config appears to contain a key; export aborted (field paths: {})",
            adapter_hits.join(", ")
        )));
    }

    let drafts_val = serde_json::to_value(&drafts)
        .map_err(|err| BackupError::new(format!("Failed to serialize drafts: {err}")))?;

    let mut warnings = Vec::new();
    if !scan_key_shapes(&workbench, "$.workbench", false).is_empty()
        || !scan_key_shapes(&drafts_val, "$.drafts", false).is_empty()
    {
        warnings.push(CONTENT_SECRET_WARNING.to_string());
    }

    let mut backup = Map::new();
    backup.insert("format".into(), Value::String(BACKUP_FORMAT.into()));
    backup.insert("backupVersion".into(), Value::from(BACKUP_VERSION));
    backup.insert("exportedAt".into(), Value::String(adapter_config::rfc3339_now()));
    backup.insert("dataProfile".into(), Value::String(data_profile.into()));
    backup.insert("workbench".into(), workbench);
    backup.insert("drafts".into(), drafts_val);
    backup.insert(
        "config".into(),
        serde_json::json!({
            "engines": engines_val,
            "adapters": adapters_val,
        }),
    );
    if let Some(history_val) = publish_history_opt {
        backup.insert("publishHistory".into(), history_val);
    }

    Ok(ExportResult {
        backup: Value::Object(backup),
        warnings,
    })
}

pub fn parse_draft_id_counter(id: &str) -> Option<u64> {
    let rest = id.strip_prefix('d')?;
    let mut parts = rest.split('_');
    let p1 = parts.next()?;
    let p2 = parts.next()?;
    let p3 = parts.next()?;
    if parts.next().is_some() || p1.is_empty() || p2.is_empty() || p3.is_empty() {
        return None;
    }
    if !p1.bytes().all(|b| b.is_ascii_digit())
        || !p2.bytes().all(|b| b.is_ascii_digit())
        || !p3.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    p3.parse::<u64>().ok()
}

fn parse_and_validate_backup(payload: &str) -> Result<ParsedBackup, BackupError> {
    if payload.len() > MAX_BACKUP_BYTES {
        return Err(BackupError::new(format!(
            "Backup file is too large ({} bytes); limit is 20 MB",
            payload.len()
        )));
    }
    let root_val: Value = serde_json::from_str(payload)
        .map_err(|err| BackupError::new(format!("Backup file is not valid JSON: {err}")))?;
    let Some(obj) = root_val.as_object() else {
        return Err(BackupError::new("Invalid backup format: top level must be a JSON object"));
    };
    match obj.get("format").and_then(Value::as_str) {
        Some(BACKUP_FORMAT) => {}
        _ => {
            return Err(BackupError::new(
                "Invalid backup format: missing or unsupported format field (expected crevv-backup)",
            ));
        }
    }
    let Some(version) = obj.get("backupVersion").and_then(Value::as_u64) else {
        return Err(BackupError::new(
            "Invalid backup format: backupVersion must be a positive integer",
        ));
    };
    if version > u64::from(BACKUP_VERSION) {
        return Err(BackupError::new(format!(
            "Incompatible backup version: backupVersion {version} is newer than supported version {BACKUP_VERSION}"
        )));
    }
    if version == 0 {
        return Err(BackupError::new("Invalid backup format: invalid backupVersion"));
    }

    let data_profile = obj
        .get("dataProfile")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let Some(workbench_raw) = obj.get("workbench") else {
        return Err(BackupError::new("Invalid backup format: missing workbench field"));
    };
    let raw_wb_bytes = serde_json::to_vec(workbench_raw)
        .map_err(|err| BackupError::new(format!("Failed to serialize workbench: {err}")))?;
    if raw_wb_bytes.len() > MAX_WORKBENCH_BYTES {
        return Err(BackupError::new(format!(
            "Workbench data in backup exceeds 5 MB limit ({} bytes)",
            raw_wb_bytes.len()
        )));
    }
    validate_workbench_envelope(workbench_raw)?;
    let mut workbench_value = workbench_raw.clone();
    strip_workbench_secrets(&mut workbench_value);
    let workbench_bytes = serde_json::to_vec(&workbench_value)
        .map_err(|err| BackupError::new(format!("Failed to serialize workbench: {err}")))?;

    let Some(drafts_val) = obj.get("drafts") else {
        return Err(BackupError::new("Invalid backup format: missing drafts field"));
    };
    if !drafts_val.is_array() {
        return Err(BackupError::new("Invalid backup format: drafts must be an array"));
    }
    let drafts: Vec<DraftRecord> = serde_json::from_value(drafts_val.clone())
        .map_err(|err| BackupError::new(format!("Corrupted backup content: invalid drafts record: {err}")))?;
    let mut seen_draft_ids = BTreeSet::new();
    let mut max_imported_counter = 0u64;
    for (idx, draft) in drafts.iter().enumerate() {
        if draft.draft_id.trim().is_empty() {
            return Err(BackupError::new(format!(
                "Corrupted backup content: $.drafts[{idx}].draft_id cannot be empty"
            )));
        }
        if !seen_draft_ids.insert(draft.draft_id.as_str()) {
            return Err(BackupError::new(format!(
                "Corrupted backup content: duplicate draft_id ({})",
                draft.draft_id
            )));
        }
        if let Some(c) = parse_draft_id_counter(&draft.draft_id) {
            max_imported_counter = max_imported_counter.max(c);
        }
    }

    let (engines, adapters) = match obj.get("config") {
        None | Some(Value::Null) => (None, None),
        Some(Value::Object(cfg)) => {
            let eng = match cfg.get("engines") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let parsed: EngineConfig = serde_json::from_value(v.clone()).map_err(|err| {
                        BackupError::new(format!("Corrupted backup content: invalid engines config: {err}"))
                    })?;
                    engine::validate_config(&parsed)
                        .map_err(|err| BackupError::new(err.message))?;
                    Some(parsed)
                }
            };
            let adp = match cfg.get("adapters") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let parsed: AdapterConfig = serde_json::from_value(v.clone()).map_err(|err| {
                        BackupError::new(format!("Corrupted backup content: invalid adapters config: {err}"))
                    })?;
                    adapter_config::validate(&parsed)
                        .map_err(|err| BackupError::new(err.message))?;
                    Some(parsed)
                }
            };
            (eng, adp)
        }
        Some(_) => {
            return Err(BackupError::new("Invalid backup format: config must be an object"));
        }
    };

    let (has_publish_history, publish_history) = if let Some(history_val) = obj.get("publishHistory")
    {
        let records = validate_publish_history_raw(
            history_val,
            "Publish history in backup contains key or credential fields; import aborted",
        )?;
        (true, records)
    } else {
        (false, Vec::new())
    };

    let mut warnings = Vec::new();
    if !scan_key_shapes(&workbench_value, "$.workbench", false).is_empty()
        || !scan_key_shapes(drafts_val, "$.drafts", false).is_empty()
    {
        warnings.push(CONTENT_SECRET_WARNING.to_string());
    }

    Ok(ParsedBackup {
        workbench_bytes,
        workbench_value,
        drafts,
        drafts_value: drafts_val.clone(),
        max_imported_counter,
        engines,
        adapters,
        data_profile,
        has_publish_history,
        publish_history,
        warnings,
    })
}

fn compute_engines_requiring_unlock(root: &Path, imported: Option<&EngineConfig>) -> Vec<String> {
    let Some(next) = imported else {
        return Vec::new();
    };
    let Ok(current) = engine::load_engine_config(root) else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for new_eng in &next.engines {
        if let Some(old_eng) = current
            .engines
            .iter()
            .find(|e| e.engine_id == new_eng.engine_id)
        {
            if old_eng.base_url != new_eng.base_url
                || old_eng.allow_private != new_eng.allow_private
            {
                ids.push(new_eng.engine_id.clone());
            }
        }
    }
    ids.sort();
    ids.dedup();
    ids
}

/// Validate a backup payload without touching local publish history or writing any file.
pub fn dry_run_import(
    root: &Path,
    current_profile: &str,
    payload: &str,
) -> Result<ImportDryRunResult, BackupError> {
    let parsed = parse_and_validate_backup(payload)?;
    let _ = (&parsed.workbench_value, &parsed.drafts_value);
    let engines_requiring_unlock = compute_engines_requiring_unlock(root, parsed.engines.as_ref());
    Ok(ImportDryRunResult {
        valid: true,
        summary: ImportSummary {
            drafts: parsed.drafts.len(),
            data_profile: parsed.data_profile,
            current_profile: current_profile.to_string(),
            engines_requiring_unlock,
            has_publish_history: parsed.has_publish_history,
            publish_history: parsed.publish_history.len(),
            warnings: parsed.warnings,
        },
    })
}

fn status_priority(status: PublishRecordStatus) -> u8 {
    match status {
        PublishRecordStatus::Published => 4,
        PublishRecordStatus::ExportedToStudio => 3,
        PublishRecordStatus::Unknown => 2,
        PublishRecordStatus::Failed => 1,
        PublishRecordStatus::Sending => 0,
    }
}

fn normalize_imported_history_record(mut rec: PublishHistoryRecord) -> PublishHistoryRecord {
    if rec.status == PublishRecordStatus::Sending {
        rec.status = PublishRecordStatus::Unknown;
        rec.failure_kind = Some("unknown_outcome".to_string());
    }
    rec
}

/// Merge imported publish history records into local history.
///
/// - Same `record_id` & same `idempotency_key`: keep local.
/// - Same `record_id` & different `idempotency_key`: error (zero writes).
/// - Different `record_id` & same `idempotency_key`: require matching
///   `draft_id`, `did`, `text_sha256` (else error); keep higher-priority
///   status (`published > unknown > failed > sending`, tie keeps local).
/// - Imported `sending` records are normalized to `unknown` with
///   `failure_kind = "unknown_outcome"` before comparison/append.
/// - Result is stably sorted ascending by `created_at`.
pub(crate) fn merge_publish_history(
    local: Vec<PublishHistoryRecord>,
    imported: Vec<PublishHistoryRecord>,
) -> Result<Vec<PublishHistoryRecord>, BackupError> {
    let mut merged = local;
    for imp_raw in imported {
        if let Some(existing) = merged.iter().find(|r| r.record_id == imp_raw.record_id) {
            if existing.idempotency_key == imp_raw.idempotency_key {
                continue;
            }
            return Err(BackupError::new(format!(
                "Publish history merge conflict: record_id `{}` maps to a different idempotency_key",
                imp_raw.record_id
            )));
        }
        let imp = normalize_imported_history_record(imp_raw);
        if let Some(existing) = merged
            .iter_mut()
            .find(|r| r.idempotency_key == imp.idempotency_key)
        {
            if existing.draft_id != imp.draft_id
                || existing.did != imp.did
                || existing.text_sha256 != imp.text_sha256
            {
                return Err(BackupError::new(format!(
                    "Publish history merge conflict: idempotency_key `{}` has mismatched draft, account, or content digest",
                    imp.idempotency_key
                )));
            }
            if status_priority(imp.status) > status_priority(existing.status) {
                *existing = imp;
            }
            continue;
        }
        merged.push(imp);
    }
    merged.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    Ok(merged)
}

fn snapshot_stamp() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let base = adapter_config::rfc3339_now()
        .replace('-', "")
        .replace(':', "");
    format!("{base}-{}", millis % 1_000_000)
}

fn snapshot_files(
    root: &Path,
    snap_dir: &Path,
    rel_paths: &[&str],
) -> Result<SnapshotManifest, BackupError> {
    std::fs::create_dir_all(snap_dir)
        .map_err(|err| BackupError::new(format!("Failed to create snapshot directory: {err}")))?;
    let mut entries = BTreeMap::new();
    for rel in rel_paths {
        let src = root.join(rel);
        match std::fs::read(&src) {
            Ok(bytes) => {
                let dst = snap_dir.join(rel);
                write_atomic(&dst, &bytes)
                    .map_err(|err| BackupError::new(format!("Failed to write snapshot file {rel}: {err}")))?;
                entries.insert((*rel).to_string(), true);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                entries.insert((*rel).to_string(), false);
            }
            Err(err) => {
                return Err(BackupError::new(format!("Failed to read file to back up {rel}: {err}")));
            }
        }
    }
    let manifest = SnapshotManifest { entries };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|err| BackupError::new(format!("Failed to serialize snapshot manifest: {err}")))?;
    write_atomic(&snap_dir.join("manifest.json"), &manifest_bytes)
        .map_err(|err| BackupError::new(format!("Failed to write snapshot manifest: {err}")))?;
    Ok(manifest)
}

fn rollback_from_snapshot(root: &Path, snap_dir: &Path, manifest: &SnapshotManifest) {
    for (rel, existed) in &manifest.entries {
        let target = root.join(rel);
        if *existed {
            if let Ok(bytes) = std::fs::read(snap_dir.join(rel)) {
                let _ = write_atomic(&target, &bytes);
            }
        } else {
            let _ = std::fs::remove_file(&target);
        }
    }
}

fn prune_backup_dirs(backup_root: &Path, prefix: &str, keep: Option<&Path>) {
    let Ok(entries) = std::fs::read_dir(backup_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if keep.is_some_and(|k| k == path) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(prefix) {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

fn unique_snapshot_dir(backup_root: &Path, prefix: &str) -> PathBuf {
    let stamp = snapshot_stamp();
    let candidate = backup_root.join(format!("{prefix}{stamp}"));
    if !candidate.exists() {
        return candidate;
    }
    for n in 1..1000 {
        let alt = backup_root.join(format!("{prefix}{stamp}-{n}"));
        if !alt.exists() {
            return alt;
        }
    }
    candidate
}

fn normalize_imported_drafts(mut drafts: Vec<DraftRecord>) -> Vec<DraftRecord> {
    for row in &mut drafts {
        if matches!(row.status, DraftStatus::Running | DraftStatus::Queued) {
            row.status = DraftStatus::Failed;
            row.interrupted = Some(true);
            row.error = Some("Original draft was generating during import and has been marked interrupted".into());
        }
    }
    drafts
}

/// Execute full backup import with pre-import snapshot and rollback on any failure.
pub fn execute_import(
    root: &Path,
    payload: &str,
    import_publish_history: bool,
    draft_store_lock: &Arc<Mutex<()>>,
    publish_lock: &Arc<Mutex<()>>,
) -> Result<ImportWriteOutcome, BackupError> {
    execute_import_inner(
        root,
        payload,
        import_publish_history,
        draft_store_lock,
        publish_lock,
        None,
    )
}

pub(crate) fn execute_import_inner(
    root: &Path,
    payload: &str,
    import_publish_history: bool,
    draft_store_lock: &Arc<Mutex<()>>,
    publish_lock: &Arc<Mutex<()>>,
    fail_at_step: Option<usize>,
) -> Result<ImportWriteOutcome, BackupError> {
    let parsed = parse_and_validate_backup(payload)?;
    let will_import_history = import_publish_history && parsed.has_publish_history;
    let engines_replaced = parsed.engines.is_some();

    let _draft_guard = draft_store_lock.lock().expect("draft store lock poisoned");
    let _pub_guard = if will_import_history {
        Some(publish_lock.lock().expect("publish lock poisoned"))
    } else {
        None
    };

    let merged_history_bytes = if will_import_history {
        let local_history = PublishHistoryStore::open(root)
            .load_all()
            .map_err(|err| BackupError::new(format!("Failed to read local publish history or file is corrupted: {err}")))?;
        let merged = merge_publish_history(local_history, parsed.publish_history)?;
        Some(
            serde_json::to_vec_pretty(&merged)
                .map_err(|err| BackupError::new(format!("Failed to serialize publish history: {err}")))?,
        )
    } else {
        None
    };

    let draft_store = DraftStore::open(root).map_err(|err| BackupError::new(err.to_string()))?;
    let current_counter = draft_store.read_id_counter();
    let new_counter = current_counter.max(parsed.max_imported_counter);
    let normalized_drafts = normalize_imported_drafts(parsed.drafts);
    let drafts_bytes = serde_json::to_vec_pretty(&normalized_drafts)
        .map_err(|err| BackupError::new(format!("Failed to serialize drafts: {err}")))?;

    let engines_bytes = match &parsed.engines {
        Some(cfg) => Some(
            serde_json::to_vec_pretty(cfg)
                .map_err(|err| BackupError::new(format!("Failed to serialize engine config: {err}")))?,
        ),
        None => None,
    };
    let adapters_bytes = match &parsed.adapters {
        Some(cfg) => Some(
            serde_json::to_vec_pretty(cfg)
                .map_err(|err| BackupError::new(format!("Failed to serialize tool config: {err}")))?,
        ),
        None => None,
    };

    let mut rel_paths = vec![
        workbench_store::ARCHIVE_FILE,
        workbench_store::BACKUP_FILE,
        workbench_store::CORRUPT_FILE,
        "drafts/drafts.json",
        "drafts/draft_id.counter",
    ];
    if engines_bytes.is_some() {
        rel_paths.push(engine::ENGINE_CONFIG_FILE);
    }
    if adapters_bytes.is_some() {
        rel_paths.push(adapter_config::CONFIG_FILE);
    }
    if merged_history_bytes.is_some() {
        rel_paths.push("publish/history.json");
    }

    let backup_root = root.join(BACKUP_DIR);
    let snap_dir = unique_snapshot_dir(&backup_root, PRE_IMPORT_PREFIX);
    let manifest = snapshot_files(root, &snap_dir, &rel_paths)?;
    // Prune older pre-import snapshots only after the new snapshot is safely synced.
    prune_backup_dirs(&backup_root, PRE_IMPORT_PREFIX, Some(&snap_dir));

    let maybe_fail = |step: usize| -> Result<(), BackupError> {
        if fail_at_step == Some(step) {
            return Err(BackupError::new(format!("Simulated write failure (step {step})")));
        }
        Ok(())
    };

    let write_res = (|| -> Result<(), BackupError> {
        maybe_fail(0)?;
        write_atomic(&workbench_store::archive_path(root), &parsed.workbench_bytes)
            .map_err(|err| BackupError::new(format!("Failed to write workbench: {err}")))?;

        maybe_fail(1)?;
        write_atomic(&workbench_store::backup_path(root), &parsed.workbench_bytes)
            .map_err(|err| BackupError::new(format!("Failed to sync workbench backup: {err}")))?;

        maybe_fail(2)?;
        let corrupt = workbench_store::corrupt_path(root);
        if corrupt.exists() {
            std::fs::remove_file(&corrupt)
                .map_err(|err| BackupError::new(format!("Failed to remove corrupted backup file: {err}")))?;
        }

        maybe_fail(3)?;
        write_atomic(&draft_store.path(), &drafts_bytes)
            .map_err(|err| BackupError::new(format!("Failed to write drafts: {err}")))?;

        maybe_fail(4)?;
        write_atomic(&draft_store.counter_path(), new_counter.to_string().as_bytes())
            .map_err(|err| BackupError::new(format!("Failed to write draft counter: {err}")))?;

        if let Some(bytes) = &engines_bytes {
            maybe_fail(5)?;
            write_atomic(&engine::engine_config_path(root), bytes)
                .map_err(|err| BackupError::new(format!("Failed to write engine config: {err}")))?;
        }
        if let Some(bytes) = &adapters_bytes {
            maybe_fail(6)?;
            write_atomic(&adapter_config::config_path(root), bytes)
                .map_err(|err| BackupError::new(format!("Failed to write tool config: {err}")))?;
        }
        if let Some(bytes) = &merged_history_bytes {
            maybe_fail(7)?;
            write_atomic(PublishHistoryStore::open(root).path(), bytes)
                .map_err(|err| BackupError::new(format!("Failed to write publish history: {err}")))?;
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        rollback_from_snapshot(root, &snap_dir, &manifest);
        return Err(BackupError::new(format!(
            "Import failed; restored pre-import state: {err}"
        )));
    }

    Ok(ImportWriteOutcome { engines_replaced })
}

pub fn minimal_initial_workbench_bytes() -> Vec<u8> {
    let mut data = Map::new();
    data.insert("activeNav".into(), Value::String("home".into()));
    data.insert("sidebarCollapsed".into(), Value::Bool(false));
    data.insert("recentExpanded".into(), Value::Bool(true));
    data.insert("workspaces".into(), Value::Array(Vec::new()));
    data.insert("projects".into(), Value::Array(Vec::new()));
    data.insert("personas".into(), Value::Array(Vec::new()));
    data.insert("activeWorkspaceId".into(), Value::String(String::new()));
    data.insert("activeProjectId".into(), Value::String(String::new()));
    data.insert("activePersonaId".into(), Value::String(String::new()));
    data.insert("chatThreads".into(), Value::Array(Vec::new()));
    data.insert("activeThreadId".into(), Value::String(String::new()));
    data.insert("homeComposerDraft".into(), Value::String(String::new()));
    data.insert("homeComposerIntent".into(), Value::String("quick".into()));
    data.insert("homeEngineId".into(), Value::String("cli-crevv".into()));
    data.insert("homeLinkedTools".into(), Value::Array(Vec::new()));
    data.insert("chatAttachedIds".into(), Value::Array(Vec::new()));
    data.insert("homeLocalFiles".into(), Value::Array(Vec::new()));
    data.insert(
        "studio".into(),
        serde_json::json!({
            "videoShots": [],
            "musicBpm": 88,
            "audioTranscript": "",
            "musicPrompt": "",
            "mode": "write",
            "writeScenario": "article",
            "postHabit": "text-pics",
            "bundleLayers": { "write": true, "picture": true, "video": false, "audio": false, "music": false },
            "title": "",
            "body": "",
            "hashtags": [],
            "pictureGallery": [],
            "selectedPlatforms": [],
            "rightTab": "distribute",
            "genPrompts": { "write": "", "picture": "", "video": "", "audio": "", "music": "" },
            "formatPinned": false,
            "formatsOpen": false,
            "writeCraftOpen": false,
            "lastChecks": null
        }),
    );
    data.insert("studioByProject".into(), Value::Object(Map::new()));
    data.insert(
        "canvas".into(),
        serde_json::json!({
            "activeBoardId": "",
            "sideTab": "craft",
            "inspectorOpen": true,
            "searchQuery": "",
            "nodeComposerPreset": "",
            "skills": [],
            "boards": []
        }),
    );
    data.insert("library".into(), Value::Array(Vec::new()));
    data.insert("libraryProjectFilter".into(), Value::String("all".into()));
    data.insert("libraryViewMode".into(), Value::String("grid".into()));
    data.insert("libraryFilter".into(), Value::String("all".into()));
    data.insert("libraryScheduleFilter".into(), Value::String("any".into()));
    data.insert("libraryPinnedOnly".into(), Value::Bool(false));
    data.insert("librarySearch".into(), Value::String(String::new()));
    data.insert("librarySelectedIds".into(), Value::Array(Vec::new()));
    data.insert("libraryPlayingId".into(), Value::Null);
    data.insert(
        "calendar".into(),
        serde_json::json!({
            "year": 2026,
            "month": 0,
            "todayIso": "2026-01-01",
            "focusedDate": "2026-01-01",
            "viewMode": "month",
            "agendaScope": "all",
            "personaFilter": "all",
            "platformFilter": "all",
            "statusFilter": "all",
            "searchQuery": "",
            "events": []
        }),
    );
    data.insert("plans".into(), Value::Array(Vec::new()));
    data.insert("activePlanId".into(), Value::String(String::new()));
    data.insert("workflows".into(), Value::Array(Vec::new()));
    data.insert("activeWorkflowId".into(), Value::String(String::new()));
    data.insert("workflowRunStep".into(), Value::from(0));
    data.insert(
        "closedLoop".into(),
        serde_json::json!({
            "activeStageTab": "all",
            "selectedSignalId": "",
            "signals": [],
            "analytics": []
        }),
    );
    data.insert("community".into(), Value::Array(Vec::new()));
    data.insert("communityFilter".into(), Value::String("all".into()));
    data.insert("communitySearch".into(), Value::String(String::new()));
    data.insert("communitySavedOnly".into(), Value::Bool(false));
    data.insert("communitySort".into(), Value::String("remixes".into()));
    data.insert("plugins".into(), Value::Array(Vec::new()));
    data.insert(
        "settings".into(),
        serde_json::json!({
            "section": "models",
            "activeCliId": "",
            "providerTab": "local-cli",
            "selectedProviderId": "anthropic",
            "showAvailableClis": true,
            "cliSearch": "",
            "rescanMessage": "",
            "memoryModel": "",
            "selectedMediaProviderId": "aihubmix",
            "showComingSoonMedia": true,
            "showMediaDefaults": false,
            "memoryEnabled": true,
            "memorySearch": "",
            "platformClis": [],
            "memoryEntries": [],
            "installedClis": [],
            "apiKeys": [],
            "general": {
                "language": "en",
                "defaultMode": "write",
                "timezone": "Asia/Taipei (UTC+8)",
                "dateFormat": "24-hour (YYYY-MM-DD)",
                "density": "standard",
                "fontScale": "standard",
                "autoSave": true
            },
            "instructions": "",
            "mediaEngines": {
                "picture": "",
                "pictureRatio": "4:5 Portrait",
                "video": "",
                "videoLockStrictness": "High (Outfit + Face Lock)",
                "audio": "",
                "audioLufs": "-16 LUFS (Podcast Standard)",
                "music": "",
                "fallbackProvider": true
            },
            "mcpServers": []
        }),
    );
    data.insert("notifications".into(), Value::Array(Vec::new()));

    let envelope = serde_json::json!({
        "schemaVersion": WORKBENCH_SCHEMA_VERSION,
        "savedAt": adapter_config::rfc3339_now(),
        "data": Value::Object(data)
    });
    serde_json::to_vec(&envelope).expect("minimal initial workbench serializes")
}

fn prepare_reset_workbench_bytes(workbench_payload: Option<&str>) -> Result<Vec<u8>, BackupError> {
    let Some(raw) = workbench_payload else {
        return Ok(minimal_initial_workbench_bytes());
    };
    if raw.len() > MAX_WORKBENCH_BYTES {
        return Err(BackupError::new(format!(
            "Initial workbench data exceeds 5 MB limit ({} bytes)",
            raw.len()
        )));
    }
    let mut envelope: Value = serde_json::from_str(raw)
        .map_err(|err| BackupError::new(format!("Invalid initial workbench data format: {err}")))?;
    validate_workbench_envelope(&envelope)?;
    strip_workbench_secrets(&mut envelope);
    serde_json::to_vec(&envelope)
        .map_err(|err| BackupError::new(format!("Failed to serialize initial workbench data: {err}")))
}

/// Reset workspace data (workbench + `.bak` + `.corrupt` + drafts + pre-import
/// snapshots) while preserving keys, social sessions, `engines.json`,
/// `adapters.json`, `draft_id.counter`, and (unless opted in) publish history.
pub fn execute_reset(
    root: &Path,
    clear_publish_history: bool,
    workbench_payload: Option<&str>,
    draft_store_lock: &Arc<Mutex<()>>,
    publish_lock: &Arc<Mutex<()>>,
) -> Result<(), BackupError> {
    execute_reset_inner(
        root,
        clear_publish_history,
        workbench_payload,
        draft_store_lock,
        publish_lock,
        None,
    )
}

pub(crate) fn execute_reset_inner(
    root: &Path,
    clear_publish_history: bool,
    workbench_payload: Option<&str>,
    draft_store_lock: &Arc<Mutex<()>>,
    publish_lock: &Arc<Mutex<()>>,
    fail_at_step: Option<usize>,
) -> Result<(), BackupError> {
    let workbench_bytes = prepare_reset_workbench_bytes(workbench_payload)?;

    let _draft_guard = draft_store_lock.lock().expect("draft store lock poisoned");
    let _pub_guard = if clear_publish_history {
        Some(publish_lock.lock().expect("publish lock poisoned"))
    } else {
        None
    };

    if clear_publish_history {
        PublishHistoryStore::open(root)
            .load_all()
            .map_err(|err| BackupError::new(format!("Publish history file is corrupted; reset aborted: {err}")))?;
    }

    let draft_store = DraftStore::open(root).map_err(|err| BackupError::new(err.to_string()))?;

    let mut rel_paths = vec![
        workbench_store::ARCHIVE_FILE,
        workbench_store::BACKUP_FILE,
        workbench_store::CORRUPT_FILE,
        "drafts/drafts.json",
    ];
    if clear_publish_history {
        rel_paths.push("publish/history.json");
    }

    let backup_root = root.join(BACKUP_DIR);
    let snap_dir = unique_snapshot_dir(&backup_root, PRE_RESET_PREFIX);
    let manifest = snapshot_files(root, &snap_dir, &rel_paths)?;

    let maybe_fail = |step: usize| -> Result<(), BackupError> {
        if fail_at_step == Some(step) {
            return Err(BackupError::new(format!("Simulated reset write failure (step {step})")));
        }
        Ok(())
    };

    let write_res = (|| -> Result<(), BackupError> {
        maybe_fail(0)?;
        // Direct write_atomic — never write_archive(..., repair = true), which copies main to .corrupt.
        write_atomic(&workbench_store::archive_path(root), &workbench_bytes)
            .map_err(|err| BackupError::new(format!("Failed to reset workbench: {err}")))?;

        maybe_fail(1)?;
        write_atomic(&draft_store.path(), b"[]")
            .map_err(|err| BackupError::new(format!("Failed to clear drafts: {err}")))?;

        if clear_publish_history {
            maybe_fail(2)?;
            write_atomic(PublishHistoryStore::open(root).path(), b"[]")
                .map_err(|err| BackupError::new(format!("Failed to clear publish history: {err}")))?;
        }

        maybe_fail(3)?;
        let bak = workbench_store::backup_path(root);
        if bak.exists() {
            std::fs::remove_file(&bak)
                .map_err(|err| BackupError::new(format!("Failed to delete workbench backup: {err}")))?;
        }

        maybe_fail(4)?;
        let corrupt = workbench_store::corrupt_path(root);
        if corrupt.exists() {
            std::fs::remove_file(&corrupt)
                .map_err(|err| BackupError::new(format!("Failed to delete corrupted archive file: {err}")))?;
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        rollback_from_snapshot(root, &snap_dir, &manifest);
        let _ = std::fs::remove_dir_all(&snap_dir);
        return Err(BackupError::new(format!(
            "Reset failed; restored pre-reset state: {err}"
        )));
    }

    prune_backup_dirs(&backup_root, PRE_IMPORT_PREFIX, None);
    let _ = std::fs::remove_dir_all(&snap_dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{EngineEntry, EngineKind};
    use tempfile::tempdir;

    fn sample_workbench() -> Value {
        serde_json::json!({
            "schemaVersion": 1,
            "savedAt": "2026-12-27T00:00:00Z",
            "data": {
                "activeNav": "home",
                "activeProjectId": "prj-1",
                "activePersonaId": "per-1",
                "projects": [{ "id": "prj-1", "name": "Demo" }],
                "personas": [{ "id": "per-1", "name": "Maya" }],
                "studio": { "draftId": "d1_1_000001", "body": "hello" },
                "canvas": { "boards": [{ "id": "b1", "nodes": [] }] },
                "library": [],
                "calendar": { "events": [] },
                "workflows": [],
                "settings": {
                    "apiKeys": [{ "id": "k1", "mask": "sk-canary1234567890" }],
                    "providerDrafts": {
                        "openai": {
                            "baseUrl": "https://api.openai.com/v1",
                            "secret": "sk-draftsecret123456",
                            "token": "ghp_12345678901234567890"
                        }
                    }
                }
            }
        })
    }

    fn sample_draft(id: &str, status: DraftStatus, text: &str) -> DraftRecord {
        DraftRecord {
            draft_id: id.to_string(),
            one_liner: "line".to_string(),
            engine: "api".to_string(),
            engine_id: "byok-openai".to_string(),
            persona: None,
            status,
            text: text.to_string(),
            created_at: "2026-12-27T00:00:00Z".to_string(),
            updated_at: "2026-12-27T00:00:00Z".to_string(),
            error: None,
            interrupted: None,
            form: None,
            artifacts: Vec::new(),
        }
    }

    fn sample_history(
        record_id: &str,
        idempotency_key: &str,
        status: PublishRecordStatus,
        created_at: &str,
    ) -> PublishHistoryRecord {
        PublishHistoryRecord {
            record_id: record_id.to_string(),
            platform: "bluesky".to_string(),
            draft_id: "d1".to_string(),
            did: "did:plc:alice".to_string(),
            rkey: "3l1234567890a".to_string(),
            idempotency_key: idempotency_key.to_string(),
            text_sha256: "sha256-abc".to_string(),
            status,
            uri: Some("at://did:plc:alice/app.bsky.feed.post/3l1234567890a".to_string()),
            cid: Some("bafy123".to_string()),
            url: Some("https://bsky.app/profile/alice.bsky.social/post/3l1234567890a".to_string()),
            handle: Some("alice.bsky.social".to_string()),
            failure_kind: None,
            message: None,
            created_at: created_at.to_string(),
            updated_at: created_at.to_string(),
            duplicate_of: None,
            target_id: None,
            instance_host: None,
            title_sha256: None,
            publish_mode: None,
            ai_disclosure_selected: None,
        }
    }

    fn seed_root(root: &Path) {
        let wb = sample_workbench();
        write_atomic(
            &workbench_store::archive_path(root),
            &serde_json::to_vec(&wb).unwrap(),
        )
        .unwrap();
        let drafts = DraftStore::open(root).unwrap();
        let rows: Vec<DraftRecord> = (1..=60)
            .map(|i| sample_draft(&format!("d10_1_{i:06}"), DraftStatus::Succeeded, &format!("draft {i}")))
            .collect();
        drafts.save_all(&rows).unwrap();
        drafts.write_id_counter_atomic(60).unwrap();

        let eng = EngineConfig {
            version: 1,
            active_engine_id: None,
            engines: vec![EngineEntry {
                kind: EngineKind::Api,
                engine_id: "byok-openai".into(),
                cli_id: None,
                command: None,
                args: Vec::new(),
                base_url: Some("https://api.openai.com/v1".into()),
                model: Some("gpt-test".into()),
                price_per_call_usd: None,
                key_ref: Some("file://~/.crevv/keys/byok-openai.key".into()),
                cli_key_env: None,
                cli_key_mask: None,
                allow_private: false,
                created_at: None,
                updated_at: None,
            }],
        };
        engine::save_engine_config(root, &eng).unwrap();
        adapter_config::save(root, &AdapterConfig::default()).unwrap();
    }

    #[test]
    fn key_shape_scanner_catches_real_secrets_and_ignores_benign_fragments() {
        let benign = serde_json::json!({
            "did": "did:web:risk-ops.example",
            "rkey": "3l1234567890a",
            "handle": "ask-me.bsky.social",
            "url": "https://bsky.app/profile/desk-notes.bsky.social/post/3l1234567890a",
            "idempotency_key": "task-12345678",
            "skill_id": "sk-1"
        });
        assert!(scan_key_shapes(&benign, "$", true).is_empty());

        let hits = scan_key_shapes(
            &serde_json::json!({
                "a": "prefix sk-12345678 suffix",
                "b": "AIzaSyD12345678",
                "c": "ghp_12345678901234567890",
                "d": "xoxb-1234-5678-9012-3456",
                "e": "Bearer abcdefghijklmnop",
                "f": "https://user:pass@example.com/api",
                "g": "https://example.com/api?api_key=realvalue123",
                "accessJwt": "safe-looking"
            }),
            "$",
            true,
        );
        for expected in ["$.a", "$.b", "$.c", "$.d", "$.e", "$.f", "$.g", "$.accessJwt"] {
            assert!(hits.contains(&expected.to_string()), "missing {expected} in {hits:?}");
        }
    }

    #[test]
    fn export_strips_secrets_includes_all_drafts_and_respects_history_opt_in() {
        let tmp = tempdir().unwrap();
        let dlock = Arc::new(Mutex::new(()));
        let plock = Arc::new(Mutex::new(()));
        seed_root(tmp.path());

        let res = export_backup(tmp.path(), "crevv", false, &dlock, &plock).unwrap();
        assert_eq!(res.backup["format"], "crevv-backup");
        assert_eq!(res.backup["backupVersion"], 1);
        assert_eq!(res.backup["drafts"].as_array().unwrap().len(), 60);
        assert!(res.backup.get("publishHistory").is_none());
        let text = serde_json::to_string(&res.backup).unwrap();
        assert!(!text.contains("sk-canary1234567890"));
        assert!(!text.contains("sk-draftsecret123456"));
        assert!(!text.contains("ghp_12345678901234567890"));
        assert!(res.backup["workbench"]["data"]["settings"].get("apiKeys").is_none());

        // Missing history file + includePublishHistory=true => empty array, no file created.
        let with_missing = export_backup(tmp.path(), "crevv", true, &dlock, &plock).unwrap();
        assert_eq!(with_missing.backup["publishHistory"], serde_json::json!([]));
        assert!(!PublishHistoryStore::open(tmp.path()).path().exists());

        // > 200 history records including sending => all exported, file untouched.
        let store = PublishHistoryStore::open(tmp.path());
        let mut records = Vec::new();
        for i in 0..210 {
            let status = if i == 0 {
                PublishRecordStatus::Sending
            } else {
                PublishRecordStatus::Published
            };
            records.push(sample_history(
                &format!("pub_{i:04}"),
                &format!("key_{i:04}"),
                status,
                &format!("2026-12-27T00:{:02}:{:02}Z", i / 60, i % 60),
            ));
        }
        store.save_all(&records).unwrap();
        let before = std::fs::read(store.path()).unwrap();
        let with_hist = export_backup(tmp.path(), "crevv", true, &dlock, &plock).unwrap();
        assert_eq!(with_hist.backup["publishHistory"].as_array().unwrap().len(), 210);
        assert_eq!(std::fs::read(store.path()).unwrap(), before);
    }

    #[test]
    fn export_fails_without_echoing_config_or_history_secrets() {
        let tmp = tempdir().unwrap();
        let dlock = Arc::new(Mutex::new(()));
        let plock = Arc::new(Mutex::new(()));
        seed_root(tmp.path());

        let canary = "sk-ConfigCanary987654321";
        let mut adp = AdapterConfig::default();
        adp.cli_engines.push(adapter_config::CliEngineEntry {
            id: "cli1".into(),
            name: "CLI".into(),
            command: "echo".into(),
            args: vec![format!("--key={canary}")],
        });
        adapter_config::save(tmp.path(), &adp).unwrap();

        let err = export_backup(tmp.path(), "crevv", false, &dlock, &plock).unwrap_err();
        assert!(err.message.contains("$.config.adapters"), "{}", err.message);
        assert!(!err.message.contains(canary), "canary leaked: {}", err.message);

        // Fix adapters, inject unknown credential field into history raw JSON.
        adapter_config::save(tmp.path(), &AdapterConfig::default()).unwrap();
        let hist_path = PublishHistoryStore::open(tmp.path()).path().to_path_buf();
        std::fs::create_dir_all(hist_path.parent().unwrap()).unwrap();
        let hist_canary = "secret-jwt-canary-99999";
        let mut raw = serde_json::to_value(sample_history(
            "r1",
            "k1",
            PublishRecordStatus::Published,
            "2026-12-27T00:00:00Z",
        ))
        .unwrap();
        raw["accessJwt"] = Value::String(hist_canary.into());
        std::fs::write(&hist_path, serde_json::to_vec(&vec![raw]).unwrap()).unwrap();

        // Excluded history: export still succeeds even though history has secret/corrupt data.
        assert!(export_backup(tmp.path(), "crevv", false, &dlock, &plock).is_ok());

        // Included history: fails before deserializing, no canary echo.
        let err = export_backup(tmp.path(), "crevv", true, &dlock, &plock).unwrap_err();
        assert!(err.message.contains("$.publishHistory[0].accessJwt"), "{}", err.message);
        assert!(!err.message.contains(hist_canary), "canary leaked: {}", err.message);
    }

    #[test]
    fn import_validates_rejects_oversize_and_unknown_history_fields() {
        let tmp = tempdir().unwrap();
        let dlock = Arc::new(Mutex::new(()));
        let plock = Arc::new(Mutex::new(()));
        seed_root(tmp.path());

        let exported = export_backup(tmp.path(), "crevv", true, &dlock, &plock).unwrap();
        let mut bad = exported.backup.clone();
        bad["publishHistory"] = serde_json::json!([{
            "record_id": "r1",
            "platform": "bluesky",
            "draft_id": "d1",
            "did": "did:plc:alice",
            "rkey": "3l1234567890a",
            "idempotency_key": "k1",
            "text_sha256": "abc",
            "status": "published",
            "created_at": "2026-12-27T00:00:00Z",
            "updated_at": "2026-12-27T00:00:00Z",
            "app_password": "abcd-efgh-ijkl-mnop"
        }]);
        let payload = serde_json::to_string(&bad).unwrap();
        let err = dry_run_import(tmp.path(), "crevv", &payload).unwrap_err();
        assert!(err.message.contains("app_password"), "{}", err.message);
        assert!(!err.message.contains("abcd-efgh-ijkl-mnop"));

        // Corrupt local publish history must NOT fail dryRun.
        let hist_path = PublishHistoryStore::open(tmp.path()).path().to_path_buf();
        std::fs::create_dir_all(hist_path.parent().unwrap()).unwrap();
        std::fs::write(&hist_path, "{corrupt").unwrap();
        let valid_payload = serde_json::to_string(&exported.backup).unwrap();
        let dry = dry_run_import(tmp.path(), "crevv", &valid_payload).unwrap();
        assert!(dry.valid);
        assert!(dry.summary.has_publish_history);

        // Oversize workbench (> 5 MB).
        let mut big = exported.backup.clone();
        big["workbench"]["data"]["big"] = Value::String("x".repeat(MAX_WORKBENCH_BYTES + 10));
        let err = dry_run_import(tmp.path(), "crevv", &serde_json::to_string(&big).unwrap())
            .unwrap_err();
        assert!(err.message.contains("5 MB"), "{}", err.message);

        // Non-object / bad format / version too high.
        assert!(dry_run_import(tmp.path(), "crevv", "not-json").is_err());
        assert!(dry_run_import(tmp.path(), "crevv", "{}").is_err());
        let mut v2 = exported.backup.clone();
        v2["backupVersion"] = serde_json::json!(2);
        assert!(dry_run_import(tmp.path(), "crevv", &serde_json::to_string(&v2).unwrap()).is_err());
    }

    #[test]
    fn merge_publish_history_handles_conflicts_priority_sending_and_sorting() {
        let local_failed = sample_history("r-local", "k-shared", PublishRecordStatus::Failed, "2026-12-27T00:00:02Z");
        let imp_published = sample_history("r-imp", "k-shared", PublishRecordStatus::Published, "2026-12-27T00:00:02Z");
        let imp_sending = sample_history("r-send", "k-send", PublishRecordStatus::Sending, "2026-12-27T00:00:01Z");
        let local_newer = sample_history("r-new", "k-new", PublishRecordStatus::Published, "2026-12-27T00:00:05Z");

        let merged = merge_publish_history(
            vec![local_newer, local_failed],
            vec![imp_published, imp_sending],
        )
        .unwrap();
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].record_id, "r-send");
        assert_eq!(merged[0].status, PublishRecordStatus::Unknown);
        assert_eq!(merged[0].failure_kind.as_deref(), Some("unknown_outcome"));
        assert_eq!(merged[1].idempotency_key, "k-shared");
        assert_eq!(merged[1].status, PublishRecordStatus::Published);
        assert_eq!(merged[2].record_id, "r-new");

        // Same record_id, different idempotency_key => conflict.
        assert!(merge_publish_history(
            vec![sample_history("r1", "k1", PublishRecordStatus::Published, "2026-12-27T00:00:00Z")],
            vec![sample_history("r1", "k2", PublishRecordStatus::Published, "2026-12-27T00:00:00Z")],
        )
        .is_err());

        // Different record_id, same idempotency_key, mismatched draft_id => conflict.
        let mut diff = sample_history("r2", "k1", PublishRecordStatus::Published, "2026-12-27T00:00:00Z");
        diff.draft_id = "d-other".into();
        assert!(merge_publish_history(
            vec![sample_history("r1", "k1", PublishRecordStatus::Published, "2026-12-27T00:00:00Z")],
            vec![diff],
        )
        .is_err());
    }

    #[test]
    fn import_rollback_restores_existing_and_removes_newly_created_files() {
        let tmp = tempdir().unwrap();
        let dlock = Arc::new(Mutex::new(()));
        let plock = Arc::new(Mutex::new(()));
        seed_root(tmp.path());

        let mut exported = export_backup(tmp.path(), "crevv", true, &dlock, &plock).unwrap();
        // Inject a running draft and a publish history record into the backup.
        exported.backup["drafts"][0]["status"] = serde_json::json!("running");
        exported.backup["publishHistory"] = serde_json::json!([
            sample_history("r1", "k1", PublishRecordStatus::Sending, "2026-12-27T00:00:00Z")
        ]);
        let payload = serde_json::to_string(&exported.backup).unwrap();

        let orig_wb = std::fs::read(workbench_store::archive_path(tmp.path())).unwrap();
        let orig_drafts = std::fs::read(tmp.path().join("drafts/drafts.json")).unwrap();
        let hist_path = PublishHistoryStore::open(tmp.path()).path().to_path_buf();
        assert!(!hist_path.exists());

        // Fail at step 7 (history write) => rollback everything; history stays absent.
        let err = execute_import_inner(tmp.path(), &payload, true, &dlock, &plock, Some(7)).unwrap_err();
        assert!(err.message.contains("restored pre-import state"), "{}", err.message);
        assert_eq!(std::fs::read(workbench_store::archive_path(tmp.path())).unwrap(), orig_wb);
        assert_eq!(std::fs::read(tmp.path().join("drafts/drafts.json")).unwrap(), orig_drafts);
        assert!(!hist_path.exists());
        assert!(!workbench_store::backup_path(tmp.path()).exists());

        // Succeeding import normalizes running draft -> failed+interrupted, syncs .bak, deletes .corrupt.
        std::fs::write(workbench_store::corrupt_path(tmp.path()), b"corrupt").unwrap();
        let outcome = execute_import(tmp.path(), &payload, true, &dlock, &plock).unwrap();
        assert!(outcome.engines_replaced);
        assert_eq!(
            std::fs::read(workbench_store::archive_path(tmp.path())).unwrap(),
            std::fs::read(workbench_store::backup_path(tmp.path())).unwrap()
        );
        assert!(!workbench_store::corrupt_path(tmp.path()).exists());
        let dstore = DraftStore::open(tmp.path()).unwrap();
        let d0 = dstore.load_all().unwrap().into_iter().next().unwrap();
        assert_eq!(d0.status, DraftStatus::Failed);
        assert_eq!(d0.interrupted, Some(true));
        let hist = PublishHistoryStore::open(tmp.path()).load_all().unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].status, PublishRecordStatus::Unknown);
        assert_eq!(hist[0].failure_kind.as_deref(), Some("unknown_outcome"));
    }

    #[test]
    fn reset_keeps_configs_counter_and_history_by_default_and_rolls_back_on_failure() {
        let tmp = tempdir().unwrap();
        let dlock = Arc::new(Mutex::new(()));
        let plock = Arc::new(Mutex::new(()));
        seed_root(tmp.path());
        std::fs::write(workbench_store::backup_path(tmp.path()), b"old-bak").unwrap();
        std::fs::write(workbench_store::corrupt_path(tmp.path()), b"old-corrupt").unwrap();
        let hist_store = PublishHistoryStore::open(tmp.path());
        hist_store
            .upsert(sample_history("r1", "k1", PublishRecordStatus::Published, "2026-12-27T00:00:00Z"))
            .unwrap();
        let orig_hist = std::fs::read(hist_store.path()).unwrap();
        let orig_wb = std::fs::read(workbench_store::archive_path(tmp.path())).unwrap();
        let orig_eng = std::fs::read(engine::engine_config_path(tmp.path())).unwrap();
        let orig_adp = std::fs::read(adapter_config::config_path(tmp.path())).unwrap();

        // Fail mid-reset => restore original workbench, drafts, history, and remove temp snap dir.
        let err = execute_reset_inner(tmp.path(), true, None, &dlock, &plock, Some(3)).unwrap_err();
        assert!(err.message.contains("restored pre-reset state"), "{}", err.message);
        assert_eq!(std::fs::read(workbench_store::archive_path(tmp.path())).unwrap(), orig_wb);
        assert_eq!(std::fs::read(hist_store.path()).unwrap(), orig_hist);
        assert!(workbench_store::backup_path(tmp.path()).exists());
        assert!(workbench_store::corrupt_path(tmp.path()).exists());

        // Default reset keeps engines, adapters, counter, and publish history.
        execute_reset(tmp.path(), false, None, &dlock, &plock).unwrap();
        assert!(!workbench_store::backup_path(tmp.path()).exists());
        assert!(!workbench_store::corrupt_path(tmp.path()).exists());
        assert_eq!(DraftStore::open(tmp.path()).unwrap().load_all().unwrap().len(), 0);
        assert_eq!(DraftStore::open(tmp.path()).unwrap().read_id_counter(), 60);
        assert_eq!(std::fs::read(engine::engine_config_path(tmp.path())).unwrap(), orig_eng);
        assert_eq!(std::fs::read(adapter_config::config_path(tmp.path())).unwrap(), orig_adp);
        assert_eq!(std::fs::read(hist_store.path()).unwrap(), orig_hist);

        // Opt-in clear history writes [] and leaves no temp snapshot dir.
        execute_reset(tmp.path(), true, None, &dlock, &plock).unwrap();
        assert_eq!(hist_store.load_all().unwrap(), Vec::new());
        let backup_root = tmp.path().join(BACKUP_DIR);
        let leftovers: Vec<_> = std::fs::read_dir(&backup_root)
            .map(|rd| rd.flatten().collect())
            .unwrap_or_default();
        assert!(leftovers.is_empty(), "leftover backup entries: {leftovers:?}");

        // Corrupt history + clearPublishHistory=true => fail closed, zero writes.
        std::fs::write(hist_store.path(), b"{corrupt").unwrap();
        let wb_before = std::fs::read(workbench_store::archive_path(tmp.path())).unwrap();
        assert!(execute_reset(tmp.path(), true, None, &dlock, &plock).is_err());
        assert_eq!(std::fs::read(workbench_store::archive_path(tmp.path())).unwrap(), wb_before);
    }

    #[test]
    fn minimal_initial_workbench_contains_all_frontend_field_checks() {
        let bytes = minimal_initial_workbench_bytes();
        let envelope: Value = serde_json::from_slice(&bytes).unwrap();
        let data = envelope["data"].as_object().unwrap();

        let expected: &[(&str, &str)] = &[
            ("activeNav", "string"),
            ("sidebarCollapsed", "bool"),
            ("recentExpanded", "bool"),
            ("workspaces", "array"),
            ("projects", "array"),
            ("personas", "array"),
            ("activeWorkspaceId", "string"),
            ("activeProjectId", "string"),
            ("activePersonaId", "string"),
            ("chatThreads", "array"),
            ("activeThreadId", "string"),
            ("homeComposerDraft", "string"),
            ("homeComposerIntent", "string"),
            ("homeEngineId", "string"),
            ("homeLinkedTools", "array"),
            ("chatAttachedIds", "array"),
            ("homeLocalFiles", "array"),
            ("studio", "object"),
            ("studioByProject", "object"),
            ("canvas", "object"),
            ("library", "array"),
            ("libraryProjectFilter", "string"),
            ("libraryViewMode", "string"),
            ("libraryFilter", "string"),
            ("libraryScheduleFilter", "string"),
            ("libraryPinnedOnly", "bool"),
            ("librarySearch", "string"),
            ("librarySelectedIds", "array"),
            ("libraryPlayingId", "string_or_null"),
            ("calendar", "object"),
            ("plans", "array"),
            ("activePlanId", "string"),
            ("workflows", "array"),
            ("activeWorkflowId", "string"),
            ("workflowRunStep", "number"),
            ("closedLoop", "object"),
            ("community", "array"),
            ("communityFilter", "string"),
            ("communitySearch", "string"),
            ("communitySavedOnly", "bool"),
            ("communitySort", "string"),
            ("plugins", "array"),
            ("settings", "object"),
            ("notifications", "array"),
        ];

        assert_eq!(expected.len(), 44);
        for (key, kind) in expected {
            let val = data.get(*key).unwrap_or_else(|| panic!("missing key {key}"));
            let ok = match *kind {
                "string" => val.is_string(),
                "bool" => val.is_boolean(),
                "number" => val.is_number(),
                "array" => val.is_array(),
                "object" => val.is_object(),
                "string_or_null" => val.is_string() || val.is_null(),
                _ => unreachable!(),
            };
            assert!(ok, "field {key} expected {kind}, got {val:?}");
        }
    }

    #[test]
    fn history_secret_scanner_recognizes_x_secret_keys() {
        for key in [
            "api_key",
            "api_secret",
            "api_key_secret",
            "consumer_key",
            "consumer_secret",
            "access_token",
            "access_token_secret",
            "client_secret",
            "refresh_token",
            "code_verifier",
            "bearer",
            "oauth_token",
            "oauth_token_secret",
        ] {
            assert!(
                is_secret_key_name(key, true),
                "backup history scanner must flag X secret key {key}"
            );
        }
    }
}
