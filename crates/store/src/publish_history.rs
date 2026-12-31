//! Publish history store under `<data_root>/publish/history.json`.
//!
//! Stores metadata for live publish attempts without persisting post body text,
//! tokens, or app passwords. Fail-closed on corruption: an unreadable or
//! malformed `history.json` always returns an explicit error and is never
//! overwritten or treated as empty history.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{write_atomic, AtomicWriteError, StoreError};

pub const PUBLISH_DIR: &str = "publish";
pub const PUBLISH_HISTORY_FILE: &str = "history.json";
pub const DEFAULT_HISTORY_LIMIT: usize = 50;
pub const MAX_HISTORY_LIMIT: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PublishRecordStatus {
    Sending,
    Published,
    Failed,
    Unknown,
    ExportedToStudio,
}

impl PublishRecordStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            PublishRecordStatus::Sending => "sending",
            PublishRecordStatus::Published => "published",
            PublishRecordStatus::Failed => "failed",
            PublishRecordStatus::Unknown => "unknown",
            PublishRecordStatus::ExportedToStudio => "exported_to_studio",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishHistoryRecord {
    pub record_id: String,
    pub platform: String,
    pub draft_id: String,
    pub did: String,
    pub rkey: String,
    pub idempotency_key: String,
    pub text_sha256: String,
    pub status: PublishRecordStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publish_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_disclosure_selected: Option<bool>,
}

/// File-backed publish history table under `<root>/publish/history.json`.
#[derive(Debug, Clone)]
pub struct PublishHistoryStore {
    path: PathBuf,
}

impl PublishHistoryStore {
    pub fn open(root: &Path) -> Self {
        Self {
            path: root.join(PUBLISH_DIR).join(PUBLISH_HISTORY_FILE),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Read all persisted publish records. Returns empty only when the file
    /// does not exist yet. Corrupt or unreadable files fail closed.
    pub fn load_all(&self) -> Result<Vec<PublishHistoryRecord>, StoreError> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(StoreError::PublishHistoryReadFailed(err.to_string())),
        };
        serde_json::from_str(&text)
            .map_err(|err| StoreError::PublishHistoryCorrupted(err.to_string()))
    }

    /// Atomically replace the history file via temp file + fsync + rename.
    pub fn save_all(&self, records: &[PublishHistoryRecord]) -> Result<(), StoreError> {
        let json = serde_json::to_vec_pretty(records)
            .map_err(|err| StoreError::PublishHistoryWriteFailed(err.to_string()))?;
        write_atomic(&self.path, &json).map_err(|err| match err {
            AtomicWriteError::Io(err) => StoreError::PublishHistoryWriteFailed(err.to_string()),
        })
    }

    /// Insert or update a record matched by `record_id`.
    pub fn upsert(&self, record: PublishHistoryRecord) -> Result<(), StoreError> {
        let mut records = self.load_all()?;
        if let Some(existing) = records.iter_mut().find(|r| r.record_id == record.record_id) {
            *existing = record;
        } else {
            records.push(record);
        }
        self.save_all(&records)
    }

    pub fn find_by_idempotency_key(
        &self,
        key: &str,
    ) -> Result<Option<PublishHistoryRecord>, StoreError> {
        Ok(self
            .load_all()?
            .into_iter()
            .find(|r| r.idempotency_key == key))
    }

    pub fn find_published_duplicate(
        &self,
        platform: &str,
        draft_id: &str,
        did: &str,
        text_sha256: &str,
    ) -> Result<Option<PublishHistoryRecord>, StoreError> {
        self.find_published_duplicate_ext(platform, draft_id, did, text_sha256, None, "publish")
    }

    /// Extended duplicate check scoped by destination `target_id` and
    /// `publish_mode`. Draft saves (`publish_mode == "draft"`) never block a
    /// live `publish`.
    pub fn find_published_duplicate_ext(
        &self,
        platform: &str,
        draft_id: &str,
        did: &str,
        text_sha256: &str,
        target_id: Option<&str>,
        publish_mode: &str,
    ) -> Result<Option<PublishHistoryRecord>, StoreError> {
        if publish_mode == "draft" {
            return Ok(None);
        }
        Ok(self
            .load_all()?
            .into_iter()
            .rev()
            .find(|r| {
                let rec_mode = r.publish_mode.as_deref().unwrap_or("publish");
                r.status == PublishRecordStatus::Published
                    && rec_mode != "draft"
                    && r.platform == platform
                    && r.draft_id == draft_id
                    && r.did == did
                    && r.text_sha256 == text_sha256
                    && r.target_id.as_deref() == target_id
            }))
    }

    /// Return matching records sorted newest first, clamped to `MAX_HISTORY_LIMIT`.
    pub fn list(
        &self,
        draft_id: Option<&str>,
        platform: Option<&str>,
        limit: Option<usize>,
    ) -> Result<Vec<PublishHistoryRecord>, StoreError> {
        let cap = limit.unwrap_or(DEFAULT_HISTORY_LIMIT).min(MAX_HISTORY_LIMIT);
        let records = self.load_all()?;
        let mut indexed: Vec<(usize, PublishHistoryRecord)> = records
            .into_iter()
            .enumerate()
            .filter(|(_, r)| draft_id.is_none_or(|id| r.draft_id == id))
            .filter(|(_, r)| platform.is_none_or(|p| r.platform == p))
            .collect();
        indexed.sort_by(|(ia, a), (ib, b)| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.record_id.cmp(&a.record_id))
                .then_with(|| ib.cmp(ia))
        });
        Ok(indexed.into_iter().take(cap).map(|(_, r)| r).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DraftRecord, DraftStatus, DraftStore};
    use tempfile::tempdir;

    fn sample(id: &str, key: &str, created_at: &str) -> PublishHistoryRecord {
        PublishHistoryRecord {
            record_id: id.to_string(),
            platform: "bluesky".to_string(),
            draft_id: "d1".to_string(),
            did: "did:plc:alice".to_string(),
            rkey: "3l1234567890a".to_string(),
            idempotency_key: key.to_string(),
            text_sha256: "abc123".to_string(),
            status: PublishRecordStatus::Published,
            uri: Some("at://did:plc:alice/app.bsky.feed.post/3l1234567890a".to_string()),
            cid: Some("bafy".to_string()),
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

    #[test]
    fn missing_file_reads_empty_and_upsert_round_trips() {
        let tmp = tempdir().unwrap();
        let store = PublishHistoryStore::open(tmp.path());
        assert_eq!(
            store.path(),
            tmp.path().join("publish").join("history.json")
        );
        assert!(store.load_all().unwrap().is_empty());

        let r1 = sample("r1", "k1", "2026-12-26T00:00:01Z");
        let r2 = sample("r2", "k2", "2026-12-26T00:00:02Z");
        store.upsert(r1.clone()).unwrap();
        store.upsert(r2.clone()).unwrap();

        let listed = store.list(None, None, None).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].record_id, "r2");
        assert_eq!(listed[1].record_id, "r1");

        let mut updated = r1;
        updated.status = PublishRecordStatus::Failed;
        updated.failure_kind = Some("network".to_string());
        store.upsert(updated).unwrap();
        let loaded = store.find_by_idempotency_key("k1").unwrap().unwrap();
        assert_eq!(loaded.status, PublishRecordStatus::Failed);
        assert_eq!(loaded.failure_kind.as_deref(), Some("network"));
        assert!(!std::fs::read_to_string(store.path()).unwrap().contains("\"text\""));
    }

    #[test]
    fn corrupt_history_fails_closed_without_overwriting() {
        let tmp = tempdir().unwrap();
        let store = PublishHistoryStore::open(tmp.path());
        std::fs::create_dir_all(store.path().parent().unwrap()).unwrap();
        let bad = "{not valid json";
        std::fs::write(store.path(), bad).unwrap();

        assert!(matches!(
            store.load_all(),
            Err(StoreError::PublishHistoryCorrupted(_))
        ));
        assert!(matches!(
            store.upsert(sample("r1", "k1", "2026-12-26T00:00:01Z")),
            Err(StoreError::PublishHistoryCorrupted(_))
        ));
        assert_eq!(std::fs::read_to_string(store.path()).unwrap(), bad);
    }

    #[test]
    fn empty_file_is_treated_as_corrupt_fail_closed() {
        let tmp = tempdir().unwrap();
        let store = PublishHistoryStore::open(tmp.path());
        std::fs::create_dir_all(store.path().parent().unwrap()).unwrap();
        std::fs::write(store.path(), "   ").unwrap();
        assert!(matches!(
            store.load_all(),
            Err(StoreError::PublishHistoryCorrupted(_))
        ));
    }

    #[test]
    fn deleting_draft_does_not_delete_publish_history() {
        let tmp = tempdir().unwrap();
        let drafts = DraftStore::open(tmp.path()).unwrap();
        drafts
            .insert(DraftRecord {
                draft_id: "d1".to_string(),
                one_liner: "note".to_string(),
                engine: "api".to_string(),
                engine_id: "manual".to_string(),
                persona: None,
                status: DraftStatus::Succeeded,
                text: "body text".to_string(),
                created_at: "2026-12-26T00:00:00Z".to_string(),
                updated_at: "2026-12-26T00:00:00Z".to_string(),
                error: None,
                interrupted: None,
                form: None,
                artifacts: Vec::new(),
            })
            .unwrap();
        let history = PublishHistoryStore::open(tmp.path());
        history
            .upsert(sample("r1", "k1", "2026-12-26T00:00:01Z"))
            .unwrap();

        drafts.delete("d1").unwrap();
        let listed = history.list(Some("d1"), None, None).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].record_id, "r1");
    }

    #[test]
    fn list_clamps_limit_above_200_and_filters() {
        let tmp = tempdir().unwrap();
        let store = PublishHistoryStore::open(tmp.path());
        let mut records = Vec::new();
        for i in 0..210 {
            let mut rec = sample(
                &format!("r{i:03}"),
                &format!("k{i}"),
                &format!("2026-12-26T00:{:02}:{:02}Z", i / 60, i % 60),
            );
            if i % 2 == 0 {
                rec.draft_id = "d-even".to_string();
            }
            records.push(rec);
        }
        store.save_all(&records).unwrap();
        assert_eq!(store.list(None, None, Some(500)).unwrap().len(), 200);
        assert_eq!(store.list(None, None, None).unwrap().len(), 50);
        assert_eq!(store.list(Some("d-even"), None, Some(200)).unwrap().len(), 105);
        assert_eq!(store.list(Some("d-even"), Some("x"), Some(200)).unwrap().len(), 0);
    }

    #[test]
    fn duplicate_lookup_requires_same_platform_draft_did_and_hash() {
        let tmp = tempdir().unwrap();
        let store = PublishHistoryStore::open(tmp.path());
        let mut failed = sample("r-fail", "k-fail", "2026-12-26T00:00:01Z");
        failed.status = PublishRecordStatus::Failed;
        store.upsert(failed).unwrap();
        assert!(store
            .find_published_duplicate("bluesky", "d1", "did:plc:alice", "abc123")
            .unwrap()
            .is_none());

        store
            .upsert(sample("r-ok", "k-ok", "2026-12-26T00:00:02Z"))
            .unwrap();
        assert!(store
            .find_published_duplicate("bluesky", "d1", "did:plc:alice", "abc123")
            .unwrap()
            .is_some());
        assert!(store
            .find_published_duplicate("bluesky", "d2", "did:plc:alice", "abc123")
            .unwrap()
            .is_none());
        assert!(store
            .find_published_duplicate("bluesky", "d1", "did:plc:bob", "abc123")
            .unwrap()
            .is_none());
        assert!(store
            .find_published_duplicate("bluesky", "d1", "did:plc:alice", "other")
            .unwrap()
            .is_none());
    }

    #[test]
    fn exported_to_studio_serializes_and_never_blocks_published_duplicate_check() {
        let tmp = tempdir().unwrap();
        let store = PublishHistoryStore::open(tmp.path());
        let mut exported = sample("r-export", "k-export", "2026-12-31T00:00:01Z");
        exported.platform = "weibo".to_string();
        exported.status = PublishRecordStatus::ExportedToStudio;
        exported.publish_mode = Some("export".to_string());
        store.upsert(exported).unwrap();

        let raw = std::fs::read_to_string(store.path()).unwrap();
        assert!(raw.contains("\"exported_to_studio\""));
        assert_eq!(PublishRecordStatus::ExportedToStudio.as_str(), "exported_to_studio");
        assert!(store
            .find_published_duplicate_ext("weibo", "d1", "did:plc:alice", "abc123", None, "publish")
            .unwrap()
            .is_none());

        let mut published = sample("r-pub", "k-pub", "2026-12-31T00:00:02Z");
        published.platform = "weibo".to_string();
        published.status = PublishRecordStatus::Published;
        published.publish_mode = Some("publish".to_string());
        store.upsert(published).unwrap();
        assert!(store
            .find_published_duplicate_ext("weibo", "d1", "did:plc:alice", "abc123", None, "publish")
            .unwrap()
            .is_some());
    }
}
