//! Deterministic host-script contracts for the topic loop (batch 2).
//!
//! A/B/C stages share these primitives. No network access, no key storage,
//! no real model calls happen here: this module only models the deterministic
//! parts (gap markers, brand-package validation, dedup keys, audit gate,
//! and executor-side call records).
//!
//! Hard semantics:
//!   - A missing metric is a marker object, never numeric 0 (AC-G-4 / M1).
//!   - `rendered: true` is reserved for host-rendered pixel/file artifacts;
//!     A/B structured nodes never carry it (generation_mode distinguishes).
//!   - All calls are BYOK user-direct; no shared key / no fallback gateway.

use std::collections::BTreeMap;
use std::fmt;

/// A data-gap marker: {gap:true, field, reason}. Never a numeric fact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataGap {
    pub field: String,
    pub reason: String,
}

impl DataGap {
    pub fn new(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self { field: field.into(), reason: reason.into() }
    }
}

/// A metric value is either a real value or an explicit gap marker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MetricValue {
    Value(String),
    Gap(DataGap),
}

impl MetricValue {
    /// Deterministic resolution: a missing/empty input becomes a gap marker.
    pub fn resolve(field: &str, raw: Option<&str>, reason: &str) -> Self {
        match raw {
            Some(v) if !v.trim().is_empty() => Self::Value(v.to_string()),
            _ => Self::Gap(DataGap::new(field, reason)),
        }
    }
    pub fn is_gap(&self) -> bool {
        matches!(self, Self::Gap(_))
    }
}

/// Host-side call record (executor-side, not a node stamp).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostCallRecord {
    pub call_id: String,
    pub timestamp: String,
    pub script_name: String,
    pub status: String,
    pub cost_visible: String,
}

/// In-memory executor-side call ledger used by AC-PV-11 verification.
#[derive(Debug, Default)]
pub struct CallLedger {
    records: Vec<HostCallRecord>,
}

impl CallLedger {
    pub fn new() -> Self {
        Self { records: Vec::new() }
    }
    pub fn record(&mut self, rec: HostCallRecord) {
        self.records.push(rec);
    }
    pub fn all(&self) -> &[HostCallRecord] {
        &self.records
    }
    pub fn has_script(&self, script: &str) -> bool {
        self.records.iter().any(|r| r.script_name == script)
    }
    pub fn count(&self) -> usize {
        self.records.len()
    }
}

/// Brand package validation: ref path must exist and referenced fields be non-empty.
#[derive(Debug, Default, Clone)]
pub struct BrandPackage {
    pub fields: BTreeMap<String, String>,
}

impl BrandPackage {
    pub fn is_valid(&self) -> bool {
        self.fields.values().any(|v| !v.trim().is_empty())
    }
    pub fn used_fields(&self) -> Vec<String> {
        self.fields
            .iter()
            .filter(|(_, v)| !v.trim().is_empty())
            .map(|(k, _)| k.clone())
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TopicLoopError {
    NoKey { script: String, detail: String },
    NoSession { script: String, detail: String },
    InvalidBrandRef { detail: String },
    NoBrandMapping { detail: String },
}

impl fmt::Display for TopicLoopError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoKey { script, detail } => write!(f, "[{script}] {detail}"),
            Self::NoSession { script, detail } => write!(f, "[{script}] {detail}"),
            Self::InvalidBrandRef { detail } | Self::NoBrandMapping { detail } => write!(f, "{detail}"),
        }
    }
}

impl std::error::Error for TopicLoopError {}

/// BYOK gate: no key => structured error with concrete key name, zero network.
pub fn assert_user_key(script: &str, key: &str, key_name: &str) -> Result<(), TopicLoopError> {
    if key.trim().is_empty() {
        return Err(TopicLoopError::NoKey {
            script: script.to_string(),
            detail: format!("Configure a {key_name} key: no valid user key found, no network request sent"),
        });
    }
    Ok(())
}

/// Session gate: no login state => explicit gap, no bypass, no credential read.
pub fn assert_session(script: &str, session_available: bool, platform: &str) -> Result<(), TopicLoopError> {
    if !session_available {
        return Err(TopicLoopError::NoSession {
            script: script.to_string(),
            detail: format!("{platform} requires sign-in; no active session found, marked as gap without bypass, no network request sent"),
        });
    }
    Ok(())
}

/// attach_candidate: model rationale alone is not a mapping; brand ref must be valid.
pub fn validate_brand_mapping(
    rationale: &str,
    brand: Option<&BrandPackage>,
) -> Result<Vec<String>, TopicLoopError> {
    if rationale.trim().is_empty() {
        return Err(TopicLoopError::NoBrandMapping { detail: "rationale is empty".to_string() });
    }
    let brand = brand.ok_or_else(|| TopicLoopError::InvalidBrandRef {
        detail: "File referenced by brand_package_ref does not exist".to_string(),
    })?;
    if !brand.is_valid() {
        return Err(TopicLoopError::InvalidBrandRef {
            detail: "All fields referenced by brand_package_ref are empty".to_string(),
        });
    }
    Ok(brand.used_fields())
}

/// Deduplicate keys across the three stages without allocating duplicate nodes.
#[derive(Debug, Default)]
pub struct DedupKeys {
    keys: std::collections::BTreeSet<String>,
}

impl DedupKeys {
    pub fn new() -> Self {
        Self { keys: std::collections::BTreeSet::new() }
    }
    /// Returns true if the key was newly inserted (i.e. a node should be created).
    pub fn insert(&mut self, key: impl Into<String>) -> bool {
        self.keys.insert(key.into())
    }
    pub fn len(&self) -> usize {
        self.keys.len()
    }
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_metric_is_a_gap_marker_not_zero() {
        let missing = MetricValue::resolve("views", None, "read failed");
        assert!(missing.is_gap());
        assert_eq!(missing, MetricValue::Gap(DataGap::new("views", "read failed")));
        let real = MetricValue::resolve("views", Some("42"), "");
        assert_eq!(real, MetricValue::Value("42".to_string()));
    }

    #[test]
    fn no_key_gives_concrete_prompt_without_network() {
        let err = assert_user_key("fetch_trends", "  ", "hotspot").unwrap_err();
        assert!(err.to_string().contains("hotspot"));
        assert!(err.to_string().contains("no network request sent"));
        assert!(assert_user_key("fetch_trends", "user-key", "hotspot").is_ok());
    }

    #[test]
    fn no_session_is_explicit_not_bypassed() {
        let err = assert_session("fetch_trends", false, "instagram").unwrap_err();
        assert!(err.to_string().contains("instagram"));
        assert!(err.to_string().contains("without bypass"));
    }

    #[test]
    fn model_rationale_alone_is_not_a_brand_mapping() {
        assert!(validate_brand_mapping("nice fit", None).is_err());
        let empty = BrandPackage::default();
        assert!(validate_brand_mapping("nice fit", Some(&empty)).is_err());
        let mut brand = BrandPackage::default();
        brand.fields.insert("tone".to_string(), "direct".to_string());
        assert_eq!(validate_brand_mapping("nice fit", Some(&brand)).unwrap(), vec!["tone".to_string()]);
    }

    #[test]
    fn executor_ledger_records_host_calls_not_node_stamps() {
        let mut ledger = CallLedger::new();
        ledger.record(HostCallRecord {
            call_id: "c1".to_string(),
            timestamp: "t1".to_string(),
            script_name: "render_card".to_string(),
            status: "ok".to_string(),
            cost_visible: "0".to_string(),
        });
        assert!(ledger.has_script("render_card"));
        assert!(!ledger.has_script("card_audit"));
        assert_eq!(ledger.count(), 1);
    }

    #[test]
    fn dedup_keys_are_idempotent_across_stages() {
        let mut keys = DedupKeys::new();
        assert!(keys.insert("A|youtube|url|24h"));
        assert!(!keys.insert("A|youtube|url|24h"));
        assert!(keys.insert("B|n1|schema"));
        assert_eq!(keys.len(), 2);
    }
}
