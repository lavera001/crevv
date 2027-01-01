//! Local data directories for Crevv.
//!
//! Responsible for choosing the process data directory and for refusing the
//! directory this build is not allowed to open, and for the draft table
//! (`draft.list`/`draft.read`/`draft.save`/`draft.delete`) plus the atomic
//! file write that backs it.
//!
//! Not responsible for sockets, adapter sessions, or which caller writes
//! which draft.
//!
//! Exists so a development build and an everyday-use build cannot open each
//! other's data. The choice is fixed when the crate is compiled: the
//! `dev-data` feature selects the development directory, and a build without
//! that feature selects the everyday-use directory.

pub mod brand_pack;
pub mod marketing_calendar;
pub mod project_files;
pub mod publish_history;
pub mod workbench;
pub mod x_pricing;

pub use project_files::{
    ensure_project_memory_dir, format_layered_memory_block, read_layered_memory,
    LayeredMemoryNote, MemoryLayer,
    ProjectAssetEntry, ProjectAssetKind, ProjectFileError, ProjectFileStore, ProjectManifest,
    MAX_MEMORY_NOTES, MAX_MEMORY_NOTE_CHARS, MAX_MEMORY_TOTAL_CHARS, MEMORY_DIR, PERSONAS_DIR,
    PROJECTS_DIR, PROJECT_MANIFEST_FILE,
};

pub use publish_history::{
    PublishHistoryRecord, PublishHistoryStore, PublishRecordStatus, DEFAULT_HISTORY_LIMIT,
    MAX_HISTORY_LIMIT, PUBLISH_DIR, PUBLISH_HISTORY_FILE,
};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Which data tree a path refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataProfile {
    /// Development data (`crevv-dev`).
    Dev,
    /// Everyday-use data (`crevv`).
    User,
}

impl DataProfile {
    pub fn dir_name(self) -> &'static str {
        match self {
            DataProfile::Dev => "crevv-dev",
            DataProfile::User => "crevv",
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum StoreError {
    #[error("development builds cannot open the everyday-use data directory")]
    DevBuildRefusesUserData,
    #[error("everyday-use builds cannot open the development data directory")]
    UserBuildRefusesDevData,
    /// `draft.save` saw a concurrent edit: the caller's `updatedAt` no longer
    /// matches the stored row (last write wins only through the check).
    #[error("Draft was updated elsewhere. Refresh and try again (updatedAt mismatch).")]
    DraftUpdatedAtMismatch,
    #[error("Draft not found: {0}")]
    DraftNotFound(String),
    #[error("Failed to read draft store: {0}")]
    DraftReadFailed(String),
    #[error("Failed to write draft store: {0}")]
    DraftWriteFailed(String),
    #[error("Draft store data is corrupted. Check drafts.json: {0}")]
    DraftCorrupted(String),
    #[error("Invalid draft parameter: {0}")]
    DraftInvalidParam(String),
    #[error("Failed to read publish history: {0}")]
    PublishHistoryReadFailed(String),
    #[error("Failed to write publish history: {0}")]
    PublishHistoryWriteFailed(String),
    #[error("Publish history file is corrupted. Check publish/history.json: {0}")]
    PublishHistoryCorrupted(String),
}

/// Parent directory under which the selected data directory is placed.
///
/// Tests pass a temporary directory. The profile subdirectory is still chosen
/// by the build configuration.
#[derive(Debug, Clone)]
pub struct DataRoots {
    pub base: PathBuf,
}

impl DataRoots {
    pub fn under(base: impl Into<PathBuf>) -> Self {
        Self { base: base.into() }
    }

    pub fn path_for(&self, profile: DataProfile) -> PathBuf {
        self.base.join(profile.dir_name())
    }
}

/// Lifecycle state of one draft row (SPEC-CREATE-DRAFT-001 §3.4 states).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl DraftStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            DraftStatus::Queued => "queued",
            DraftStatus::Running => "running",
            DraftStatus::Succeeded => "succeeded",
            DraftStatus::Failed => "failed",
            DraftStatus::Cancelled => "cancelled",
        }
    }
}

/// Content form produced by a draft generation request.
/// Defaults to `Text` so older records and requests stay compatible.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftForm {
    #[default]
    Text,
    Image,
    Video,
    Audio,
    Music,
}

impl DraftForm {
    pub fn as_str(self) -> &'static str {
        match self {
            DraftForm::Text => "text",
            DraftForm::Image => "image",
            DraftForm::Video => "video",
            DraftForm::Audio => "audio",
            DraftForm::Music => "music",
        }
    }

    pub fn is_media(self) -> bool {
        !matches!(self, DraftForm::Text)
    }

    pub fn expected_mime_prefix(self) -> Option<&'static str> {
        match self {
            DraftForm::Text => None,
            DraftForm::Image => Some("image/"),
            DraftForm::Video => Some("video/"),
            DraftForm::Audio | DraftForm::Music => Some("audio/"),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            DraftForm::Text => "Text",
            DraftForm::Image => "Image",
            DraftForm::Video => "Video",
            DraftForm::Audio => "Audio",
            DraftForm::Music => "Music",
        }
    }
}

/// Host-verified media artifact metadata persisted on a draft row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftArtifact {
    pub artifact_id: String,
    pub form: DraftForm,
    pub mime: String,
    pub file_ref: String,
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

/// One draft row (SPEC-CREATE-DRAFT-001 §3.5 data model).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftRecord {
    pub draft_id: String,
    pub one_liner: String,
    /// `"cli"` or `"api"`.
    pub engine: String,
    pub engine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<String>,
    pub status: DraftStatus,
    pub text: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<DraftForm>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<DraftArtifact>,
}

impl DraftRecord {
    /// Effective content form; legacy records missing `form` read as `Text`.
    pub fn effective_form(&self) -> DraftForm {
        self.form.unwrap_or(DraftForm::Text)
    }
}

/// One page of `draft.list`, oldest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftPage {
    pub drafts: Vec<DraftRecord>,
    /// Pass back as `DraftListCursor::after` to get the next page.
    pub next_cursor: Option<String>,
}

/// Cursor for `draft.list` paging. `Start` returns the first page; `After`
/// resumes strictly past the named draft.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DraftListCursor {
    Start,
    After(String),
}

/// Monotonic counter base for draft ids so a restarted process cannot mint a
/// colliding id. The counter file lives in the draft directory and is read
/// once per id mint.
const DRAFTS_FILE: &str = "drafts.json";
const DRAFT_ID_COUNTER_FILE: &str = "draft_id.counter";
/// Utc 2026-01-01, the id epoch; ids only need to sort and never collide.
const DRAFT_ID_EPOCH_SECS: u64 = 1_767_225_600;

fn load_id_counter(dir: &Path) -> u64 {
    std::fs::read_to_string(dir.join(DRAFT_ID_COUNTER_FILE))
        .ok()
        .and_then(|text| text.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

/// Draft table: a single JSON file under `<data root>/drafts/`, guarded by an
/// atomic temp-fsync-rename write.
#[derive(Debug)]
pub struct DraftStore {
    dir: PathBuf,
}

impl DraftStore {
    /// Open (creating if absent) the draft directory under `root`.
    pub fn open(root: &Path) -> Result<Self, StoreError> {
        let dir = root.join("drafts");
        std::fs::create_dir_all(&dir)
            .map_err(|err| StoreError::DraftWriteFailed(format!("{}: {err}", dir.display())))?;
        Ok(Self { dir })
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(DRAFTS_FILE)
    }

    pub fn counter_path(&self) -> PathBuf {
        self.dir.join(DRAFT_ID_COUNTER_FILE)
    }

    pub fn load_all(&self) -> Result<Vec<DraftRecord>, StoreError> {
        self.load()
    }

    pub fn save_all(&self, drafts: &[DraftRecord]) -> Result<(), StoreError> {
        self.store(drafts)
    }

    pub fn read_id_counter(&self) -> u64 {
        load_id_counter(&self.dir)
    }

    pub fn write_id_counter_atomic(&self, value: u64) -> Result<(), StoreError> {
        write_atomic(&self.counter_path(), value.to_string().as_bytes()).map_err(|err| match err {
            AtomicWriteError::Io(err) => StoreError::DraftWriteFailed(err.to_string()),
        })
    }

    fn load(&self) -> Result<Vec<DraftRecord>, StoreError> {
        let text = match std::fs::read_to_string(self.path()) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(StoreError::DraftReadFailed(err.to_string())),
        };
        if text.trim().is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_str(&text).map_err(|err| StoreError::DraftCorrupted(err.to_string()))
    }

    fn store(&self, drafts: &[DraftRecord]) -> Result<(), StoreError> {
        let json = serde_json::to_vec_pretty(drafts)
            .map_err(|err| StoreError::DraftWriteFailed(err.to_string()))?;
        write_atomic(&self.path(), &json).map_err(|err| match err {
            AtomicWriteError::Io(err) => StoreError::DraftWriteFailed(err.to_string()),
        })
    }

    /// Mint the next draft id. Monotonic per data directory plus a timestamp
    /// component, so ids never collide across restarts.
    pub fn next_draft_id(&self, now_millis: u64) -> Result<String, StoreError> {
        let last = load_id_counter(&self.dir);
        let next = last + 1;
        let secs = now_millis / 1000;
        let rel = secs.saturating_sub(DRAFT_ID_EPOCH_SECS);
        let id = format!("d{}_{}_{:06}", rel, now_millis % 1000, next);
        std::fs::write(self.dir.join(DRAFT_ID_COUNTER_FILE), next.to_string())
            .map_err(|err| StoreError::DraftWriteFailed(err.to_string()))?;
        Ok(id)
    }

    /// Insert a fully-formed record. The draft is created in its terminal
    /// state directly by the caller's flow; no in-store state machine here.
    pub fn insert(&self, record: DraftRecord) -> Result<(), StoreError> {
        let mut drafts = self.load()?;
        if record.draft_id.trim().is_empty() {
            return Err(StoreError::DraftInvalidParam("draftId cannot be empty".into()));
        }
        if drafts.iter().any(|d| d.draft_id == record.draft_id) {
            return Err(StoreError::DraftWriteFailed(format!(
                "Draft already exists: {}",
                record.draft_id
            )));
        }
        drafts.push(record);
        self.store(&drafts)
    }

    /// Full-text read of one draft.
    pub fn read(&self, draft_id: &str) -> Result<DraftRecord, StoreError> {
        self.load()?
            .into_iter()
            .find(|d| d.draft_id == draft_id)
            .ok_or_else(|| StoreError::DraftNotFound(draft_id.to_string()))
    }

    /// Save text over an existing draft. Concurrent-edit protection: the
    /// caller must pass the `updated_at` it read; a mismatch is an error and
    /// the file keeps the newer row (last write wins through the check).
    pub fn save_text(
        &self,
        draft_id: &str,
        text: &str,
        expected_updated_at: &str,
        new_updated_at: &str,
    ) -> Result<DraftRecord, StoreError> {
        let mut drafts = self.load()?;
        let row = drafts
            .iter_mut()
            .find(|d| d.draft_id == draft_id)
            .ok_or_else(|| StoreError::DraftNotFound(draft_id.to_string()))?;
        if row.updated_at != expected_updated_at {
            return Err(StoreError::DraftUpdatedAtMismatch);
        }
        row.text = text.to_string();
        row.updated_at = new_updated_at.to_string();
        let saved = row.clone();
        self.store(&drafts)?;
        Ok(saved)
    }

    /// Replace a draft's status and text on generation settle (terminal
    /// persistence for the dispatch worker). Absent draft is an error.
    pub fn finalize(
        &self,
        draft_id: &str,
        status: DraftStatus,
        text: &str,
        new_updated_at: &str,
    ) -> Result<DraftRecord, StoreError> {
        self.finalize_with_outcome(draft_id, status, text, new_updated_at, None, None)
    }

    /// Replace a draft's terminal state, text, sanitized error reason, and
    /// verified media artifacts. `save_text` never overwrites `form`/`artifacts`.
    pub fn finalize_with_outcome(
        &self,
        draft_id: &str,
        status: DraftStatus,
        text: &str,
        new_updated_at: &str,
        error: Option<&str>,
        artifacts: Option<&[DraftArtifact]>,
    ) -> Result<DraftRecord, StoreError> {
        let mut drafts = self.load()?;
        let row = drafts
            .iter_mut()
            .find(|d| d.draft_id == draft_id)
            .ok_or_else(|| StoreError::DraftNotFound(draft_id.to_string()))?;
        row.status = status;
        row.text = text.to_string();
        row.updated_at = new_updated_at.to_string();
        row.interrupted = None;
        row.error = if status == DraftStatus::Failed {
            error.filter(|s| !s.trim().is_empty()).map(str::to_string)
        } else {
            None
        };
        if let Some(items) = artifacts {
            row.artifacts = if status == DraftStatus::Succeeded {
                items.to_vec()
            } else {
                Vec::new()
            };
        } else if status != DraftStatus::Succeeded {
            row.artifacts.clear();
        }
        let saved = row.clone();
        self.store(&drafts)?;
        Ok(saved)
    }

    /// Transition orphaned `running`/`queued` rows left behind by an abrupt
    /// exit into `failed` with `interrupted = true`, preserving partial text.
    pub fn recover_orphaned(&self, now: &str) -> Result<usize, StoreError> {
        let mut drafts = self.load()?;
        let mut recovered = 0usize;
        for row in &mut drafts {
            if matches!(row.status, DraftStatus::Running | DraftStatus::Queued) {
                row.status = DraftStatus::Failed;
                row.interrupted = Some(true);
                row.error = Some("Generation was interrupted when the app restarted. Existing content was kept.".into());
                row.updated_at = now.to_string();
                recovered += 1;
            }
        }
        if recovered > 0 {
            self.store(&drafts)?;
        }
        Ok(recovered)
    }

    /// Physical delete. Absent draft is an error (SPEC §3.3 row 8).
    pub fn delete(&self, draft_id: &str) -> Result<DraftRecord, StoreError> {
        let mut drafts = self.load()?;
        let pos = drafts
            .iter()
            .position(|d| d.draft_id == draft_id)
            .ok_or_else(|| StoreError::DraftNotFound(draft_id.to_string()))?;
        let removed = drafts.remove(pos);
        self.store(&drafts)?;
        Ok(removed)
    }

    /// One page of drafts, oldest first. `page_size` clamps to 1..=200.
    pub fn list(&self, cursor: DraftListCursor, page_size: usize) -> Result<DraftPage, StoreError> {
        let drafts = self.load()?;
        let page_size = page_size.clamp(1, 200);
        let start = match &cursor {
            DraftListCursor::Start => 0,
            DraftListCursor::After(id) => {
                let pos = drafts
                    .iter()
                    .position(|d| &d.draft_id == id)
                    .ok_or_else(|| {
                        StoreError::DraftInvalidParam(format!("Draft referenced by cursor not found: {id}"))
                    })?;
                pos + 1
            }
        };
        let remaining = &drafts[start.min(drafts.len())..];
        let page: Vec<DraftRecord> = remaining.iter().take(page_size).cloned().collect();
        let next_cursor = if remaining.len() > page.len() {
            page.last().map(|d| d.draft_id.clone())
        } else {
            None
        };
        Ok(DraftPage {
            drafts: page,
            next_cursor,
        })
    }
}

/// Why an atomic write failed.
#[derive(Debug, Error)]
pub enum AtomicWriteError {
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// Write `bytes` to `path` atomically: temp file in the same directory, data
/// + fsync, close, rename over the target, fsync the directory.
///
/// A crash at any point leaves either the old file or the new file, never a
/// partial one.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), AtomicWriteError> {
    let dir = path.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "atomic write target has no parent directory",
        )
    })?;
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".crevv-tmp-")
        .tempfile_in(dir)?;
    use std::io::Write as _;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|err| err.error)?;
    // Best effort: durable directory entry for the rename.
    if let Ok(handle) = std::fs::File::open(dir) {
        let _ = handle.sync_all();
    }
    Ok(())
}

/// Data directory opened for this process.
///
/// Fields stay private so the only way to obtain a layout is through a build
/// lock. A caller cannot point a layout at the other directory by filling in
/// the path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataLayout {
    profile: DataProfile,
    root: PathBuf,
}

impl DataLayout {
    /// Open the data directory selected for this build.
    pub fn open(roots: &DataRoots) -> Self {
        ThisBuild::open(roots)
    }

    /// Open `profile` only when it is the directory this build is allowed to use.
    pub fn open_profile(profile: DataProfile, roots: &DataRoots) -> Result<Self, StoreError> {
        ThisBuild::open_profile(profile, roots)
    }

    pub fn profile(&self) -> DataProfile {
        self.profile
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

/// Compile-time lock for one build configuration.
///
/// `DEV = true` is a development build. `DEV = false` is an everyday-use build.
/// Both locks are compiled so each refusal can be tested; [`ThisBuild`] is the
/// lock the running binary actually uses.
#[derive(Debug, Clone, Copy)]
pub struct LockedLayout<const DEV: bool>;

impl<const DEV: bool> LockedLayout<DEV> {
    pub const PROFILE: DataProfile = if DEV {
        DataProfile::Dev
    } else {
        DataProfile::User
    };

    pub fn open(roots: &DataRoots) -> DataLayout {
        DataLayout {
            profile: Self::PROFILE,
            root: roots.path_for(Self::PROFILE),
        }
    }

    pub fn open_profile(profile: DataProfile, roots: &DataRoots) -> Result<DataLayout, StoreError> {
        if profile != Self::PROFILE {
            return Err(Self::refusal());
        }
        Ok(Self::open(roots))
    }

    const fn refusal() -> StoreError {
        if DEV {
            StoreError::DevBuildRefusesUserData
        } else {
            StoreError::UserBuildRefusesDevData
        }
    }
}

#[cfg(feature = "dev-data")]
pub type ThisBuild = LockedLayout<true>;

#[cfg(not(feature = "dev-data"))]
pub type ThisBuild = LockedLayout<false>;

/// Directory profile compiled into this build.
pub fn build_data_profile() -> DataProfile {
    ThisBuild::PROFILE
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn record(id: &str, text: &str) -> DraftRecord {
        DraftRecord {
            draft_id: id.to_string(),
            one_liner: format!("one liner for {id}"),
            engine: "api".into(),
            engine_id: "e-openai".into(),
            persona: None,
            status: DraftStatus::Succeeded,
            text: text.to_string(),
            created_at: "2026-12-16T00:00:00Z".into(),
            updated_at: "2026-12-16T00:00:00Z".into(),
            error: None,
            interrupted: None,
            form: None,
            artifacts: Vec::new(),
        }
    }

    fn fresh(dir: &Path) -> DraftStore {
        DraftStore::open(dir).expect("open draft store")
    }

    #[test]
    fn dev_build_uses_development_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = LockedLayout::<true>::open(&roots);
        assert_eq!(layout.profile(), DataProfile::Dev);
        assert_eq!(layout.root(), roots.path_for(DataProfile::Dev).as_path());
        assert!(!layout.root().exists());
    }

    #[test]
    fn user_build_uses_everyday_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = LockedLayout::<false>::open(&roots);
        assert_eq!(layout.profile(), DataProfile::User);
        assert_eq!(layout.root(), roots.path_for(DataProfile::User).as_path());
        assert!(!layout.root().exists());
    }

    #[test]
    fn dev_build_cannot_open_everyday_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = LockedLayout::<true>::open_profile(DataProfile::User, &roots).unwrap_err();
        assert_eq!(err, StoreError::DevBuildRefusesUserData);
        assert!(!roots.path_for(DataProfile::User).exists());
        let allowed = LockedLayout::<true>::open_profile(DataProfile::Dev, &roots).unwrap();
        assert_eq!(allowed.root(), LockedLayout::<true>::open(&roots).root());
    }

    #[test]
    fn user_build_cannot_open_development_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = LockedLayout::<false>::open_profile(DataProfile::Dev, &roots).unwrap_err();
        assert_eq!(err, StoreError::UserBuildRefusesDevData);
        assert!(!roots.path_for(DataProfile::Dev).exists());
        let allowed = LockedLayout::<false>::open_profile(DataProfile::User, &roots).unwrap();
        assert_eq!(allowed.root(), LockedLayout::<false>::open(&roots).root());
    }

    #[test]
    fn this_build_follows_the_compiled_feature() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let profile = build_data_profile();
        if cfg!(feature = "dev-data") {
            assert_eq!(profile, DataProfile::Dev);
        } else {
            assert_eq!(profile, DataProfile::User);
        }
        let layout = DataLayout::open(&roots);
        assert_eq!(layout.profile(), profile);
        assert_eq!(layout.root(), roots.path_for(profile).as_path());
        let other = match profile {
            DataProfile::Dev => DataProfile::User,
            DataProfile::User => DataProfile::Dev,
        };
        assert!(DataLayout::open_profile(other, &roots).is_err());
        assert!(!roots.path_for(other).exists());
    }

    #[test]
    fn profile_dir_names_are_distinct() {
        assert_ne!(DataProfile::Dev.dir_name(), DataProfile::User.dir_name());
        assert_eq!(DataProfile::Dev.dir_name(), "crevv-dev");
        assert_eq!(DataProfile::User.dir_name(), "crevv");
    }

    #[test]
    fn empty_store_lists_nothing() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        let page = store.list(DraftListCursor::Start, 50).unwrap();
        assert!(page.drafts.is_empty());
        assert!(page.next_cursor.is_none());
    }

    #[test]
    fn insert_read_save_round_trip() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        let mut rec = record("d1", "first text");
        rec.status = DraftStatus::Running;
        store.insert(rec.clone()).unwrap();
        let got = store.read("d1").unwrap();
        assert_eq!(got.text, "first text");
        assert_eq!(got.status, DraftStatus::Running);

        let saved = store
            .save_text("d1", "second text", &rec.updated_at, "2026-12-16T00:01:00Z")
            .unwrap();
        assert_eq!(saved.text, "second text");
        assert_eq!(saved.updated_at, "2026-12-16T00:01:00Z");
        assert_eq!(store.read("d1").unwrap().text, "second text");
    }

    #[test]
    fn save_with_stale_updated_at_is_rejected() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        let rec = record("d1", "v1");
        store.insert(rec.clone()).unwrap();
        // Winner writes first with the matching stamp.
        store
            .save_text("d1", "v2", &rec.updated_at, "2026-12-16T00:02:00Z")
            .unwrap();
        // The loser's stamp no longer matches.
        let err = store
            .save_text("d1", "v3", &rec.updated_at, "2026-12-16T00:03:00Z")
            .unwrap_err();
        assert_eq!(err, StoreError::DraftUpdatedAtMismatch);
        assert_eq!(store.read("d1").unwrap().text, "v2");
    }

    #[test]
    fn missing_draft_read_save_delete_are_not_found() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        store.insert(record("d1", "t")).unwrap();
        {
            let op = "d-missing";
            assert_eq!(
                store.read(op).unwrap_err(),
                StoreError::DraftNotFound("d-missing".into())
            );
            assert_eq!(
                store.delete(op).unwrap_err(),
                StoreError::DraftNotFound("d-missing".into())
            );
            let err = store
                .save_text(op, "x", "2026-12-16T00:00:00Z", "2026-12-16T00:00:01Z")
                .unwrap_err();
            assert_eq!(err, StoreError::DraftNotFound("d-missing".into()));
        }
    }

    #[test]
    fn delete_is_physical_and_remaining_rows_survive() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        store.insert(record("d1", "one")).unwrap();
        store.insert(record("d2", "two")).unwrap();
        let removed = store.delete("d1").unwrap();
        assert_eq!(removed.text, "one");
        assert_eq!(
            store.read("d1").unwrap_err(),
            StoreError::DraftNotFound("d1".into())
        );
        assert_eq!(store.read("d2").unwrap().text, "two");
    }

    #[test]
    fn insert_rejects_duplicate_id() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        store.insert(record("d1", "one")).unwrap();
        let err = store.insert(record("d1", "again")).unwrap_err();
        assert!(matches!(err, StoreError::DraftWriteFailed(_)));
        assert_eq!(store.read("d1").unwrap().text, "one");
    }

    #[test]
    fn list_pagination_walks_every_row_with_cursor() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        for i in 0..5 {
            store.insert(record(&format!("d{i}"), "t")).unwrap();
        }
        let page1 = store.list(DraftListCursor::Start, 2).unwrap();
        assert_eq!(
            page1
                .drafts
                .iter()
                .map(|d| d.draft_id.as_str())
                .collect::<Vec<_>>(),
            vec!["d0", "d1"]
        );
        assert_eq!(page1.next_cursor.as_deref(), Some("d1"));
        let page2 = store
            .list(DraftListCursor::After(page1.next_cursor.unwrap()), 2)
            .unwrap();
        assert_eq!(
            page2
                .drafts
                .iter()
                .map(|d| d.draft_id.as_str())
                .collect::<Vec<_>>(),
            vec!["d2", "d3"]
        );
        let page3 = store
            .list(
                DraftListCursor::After(page2.next_cursor.clone().unwrap()),
                2,
            )
            .unwrap();
        assert_eq!(page3.drafts.len(), 1);
        assert!(page3.next_cursor.is_none());
        // A last-page cursor yields an empty page, not an error.
        let page4 = store.list(DraftListCursor::After("d4".into()), 2).unwrap();
        assert!(page4.drafts.is_empty());
    }

    #[test]
    fn list_cursor_to_unknown_draft_is_invalid_param() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        let err = store
            .list(DraftListCursor::After("ghost".into()), 10)
            .unwrap_err();
        assert!(matches!(err, StoreError::DraftInvalidParam(_)));
    }

    #[test]
    fn draft_ids_are_monotonic_across_store_reopen() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        let a = store.next_draft_id(1_767_225_600_000).unwrap();
        let b = store.next_draft_id(1_767_225_600_001).unwrap();
        drop(store);
        let store = fresh(tmp.path());
        let c = store.next_draft_id(1_767_225_600_002).unwrap();
        assert!(a < b && b < c, "{a} {b} {c}");
        assert!(a.starts_with('d'));
        // Same millisecond must still give distinct ids.
        let d = store.next_draft_id(1_767_225_600_002).unwrap();
        assert_ne!(c, d);
    }

    #[test]
    fn drafts_persist_across_store_reopen() {
        let tmp = tempdir().unwrap();
        {
            let store = fresh(tmp.path());
            store.insert(record("d-keep", "survives")).unwrap();
        }
        let store = fresh(tmp.path());
        assert_eq!(store.read("d-keep").unwrap().text, "survives");
    }

    #[test]
    fn corrupted_drafts_file_is_a_readable_error() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        store.insert(record("d1", "t")).unwrap();
        std::fs::write(tmp.path().join("drafts").join("drafts.json"), "{not json").unwrap();
        let err = store.read("d1").unwrap_err();
        assert!(matches!(err, StoreError::DraftCorrupted(_)));
    }

    #[test]
    fn atomic_write_leaves_no_temp_files_behind() {
        let tmp = tempdir().unwrap();
        let target = tmp.path().join("sub").join("out.json");
        write_atomic(&target, b"payload").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"payload");
        let entries: Vec<_> = std::fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["out.json".to_string()]);
    }

    #[test]
    fn atomic_write_replaces_existing_content_fully() {
        let tmp = tempdir().unwrap();
        let target = tmp.path().join("out.json");
        write_atomic(&target, b"longer original payload").unwrap();
        write_atomic(&target, b"short").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"short");
        // Failure mode: parent directory missing entirely.
        let missing = tmp.path().join("no").join("such").join("file");
        write_atomic(&missing, b"x").unwrap();
        assert_eq!(std::fs::read(&missing).unwrap(), b"x");
    }

    #[test]
    fn recover_orphaned_transitions_running_and_queued_preserving_text() {
        let tmp = tempdir().unwrap();
        let store = fresh(tmp.path());
        let mut running = record("d-run", "partial running text");
        running.status = DraftStatus::Running;
        let mut queued = record("d-q", "partial queued text");
        queued.status = DraftStatus::Queued;
        let done = record("d-ok", "finished text");
        let mut cancelled = record("d-cancel", "cancelled prefix");
        cancelled.status = DraftStatus::Cancelled;
        store.insert(running).unwrap();
        store.insert(queued).unwrap();
        store.insert(done).unwrap();
        store.insert(cancelled).unwrap();

        let count = store.recover_orphaned("2026-12-26T12:00:00Z").unwrap();
        assert_eq!(count, 2);

        let r = store.read("d-run").unwrap();
        assert_eq!(r.status, DraftStatus::Failed);
        assert_eq!(r.interrupted, Some(true));
        assert!(r.error.is_some());
        assert_eq!(r.text, "partial running text");

        let q = store.read("d-q").unwrap();
        assert_eq!(q.status, DraftStatus::Failed);
        assert_eq!(q.interrupted, Some(true));
        assert_eq!(q.text, "partial queued text");

        let ok_row = store.read("d-ok").unwrap();
        assert_eq!(ok_row.status, DraftStatus::Succeeded);
        assert_eq!(ok_row.interrupted, None);

        let c_row = store.read("d-cancel").unwrap();
        assert_eq!(c_row.status, DraftStatus::Cancelled);
        assert_eq!(c_row.interrupted, None);

        // Idempotent on second call.
        assert_eq!(store.recover_orphaned("2026-12-26T12:01:00Z").unwrap(), 0);
    }
}
