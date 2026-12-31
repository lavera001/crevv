//! Project-scoped local asset file storage.
//!
//! Stores real files under `<root>/projects/<project_id>/{sources,drafts,media}/`
//! with an atomic `manifest.json` index so large images, audio, video, and
//! drafts live on disk instead of inside the workbench JSON archive.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::write_atomic;

pub const PROJECTS_DIR: &str = "projects";
pub const PROJECT_MANIFEST_FILE: &str = "manifest.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectAssetKind {
    Source,
    Draft,
    Media,
}

impl ProjectAssetKind {
    pub fn subdir(self) -> &'static str {
        match self {
            Self::Source => "sources",
            Self::Draft => "drafts",
            Self::Media => "media",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectAssetEntry {
    pub id: String,
    pub kind: ProjectAssetKind,
    pub title: String,
    /// Relative path inside `<root>/projects/<project_id>/`, e.g. `media/photo.jpg`.
    pub rel_path: String,
    pub mime: String,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectManifest {
    pub project_id: String,
    #[serde(default)]
    pub assets: Vec<ProjectAssetEntry>,
}

#[derive(Debug, thiserror::Error)]
pub enum ProjectFileError {
    #[error("invalid project id: {0}")]
    InvalidProjectId(String),
    #[error("invalid file name: {0}")]
    InvalidFileName(String),
    #[error("asset not found: {0}")]
    NotFound(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("manifest json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("atomic write error: {0}")]
    AtomicWrite(#[from] crate::AtomicWriteError),
}

/// Reject empty ids, path separators, null bytes, and parent-dir traversal.
pub fn validate_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.contains('/')
        && !seg.contains('\\')
        && !seg.contains('\0')
        && !seg.contains("..")
}

/// File-backed store scoped to a single project directory under `root`.
#[derive(Debug, Clone)]
pub struct ProjectFileStore {
    project_id: String,
    project_dir: PathBuf,
}

impl ProjectFileStore {
    pub fn open(root: &Path, project_id: &str) -> Result<Self, ProjectFileError> {
        if !validate_segment(project_id) {
            return Err(ProjectFileError::InvalidProjectId(project_id.to_string()));
        }
        let project_dir = root.join(PROJECTS_DIR).join(project_id);
        Ok(Self {
            project_id: project_id.to_string(),
            project_dir,
        })
    }

    pub fn project_dir(&self) -> &Path {
        &self.project_dir
    }

    pub fn manifest_path(&self) -> PathBuf {
        self.project_dir.join(PROJECT_MANIFEST_FILE)
    }

    pub fn ensure_dirs(&self) -> Result<(), ProjectFileError> {
        std::fs::create_dir_all(self.project_dir.join(ProjectAssetKind::Source.subdir()))?;
        std::fs::create_dir_all(self.project_dir.join(ProjectAssetKind::Draft.subdir()))?;
        std::fs::create_dir_all(self.project_dir.join(ProjectAssetKind::Media.subdir()))?;
        Ok(())
    }

    pub fn load_manifest(&self) -> Result<ProjectManifest, ProjectFileError> {
        let path = self.manifest_path();
        if !path.exists() {
            return Ok(ProjectManifest {
                project_id: self.project_id.clone(),
                assets: Vec::new(),
            });
        }
        let raw = std::fs::read(&path)?;
        let mut manifest: ProjectManifest = serde_json::from_slice(&raw)?;
        if manifest.project_id.is_empty() {
            manifest.project_id = self.project_id.clone();
        }
        Ok(manifest)
    }

    pub fn save_manifest(&self, manifest: &ProjectManifest) -> Result<(), ProjectFileError> {
        std::fs::create_dir_all(&self.project_dir)?;
        let bytes = serde_json::to_vec_pretty(manifest)?;
        write_atomic(&self.manifest_path(), &bytes)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn write_asset(
        &self,
        id: String,
        kind: ProjectAssetKind,
        file_name: &str,
        bytes: &[u8],
        title: String,
        mime: String,
        source_ref: Option<String>,
        created_at: String,
    ) -> Result<ProjectAssetEntry, ProjectFileError> {
        if !validate_segment(file_name) {
            return Err(ProjectFileError::InvalidFileName(file_name.to_string()));
        }
        self.ensure_dirs()?;
        let rel_path = format!("{}/{file_name}", kind.subdir());
        let abs_path = self.project_dir.join(&rel_path);
        write_atomic(&abs_path, bytes)?;

        let entry = ProjectAssetEntry {
            id,
            kind,
            title,
            rel_path,
            mime,
            size_bytes: bytes.len() as u64,
            source_ref,
            created_at,
        };
        let mut manifest = self.load_manifest()?;
        manifest.assets.retain(|a| a.id != entry.id);
        manifest.assets.insert(0, entry.clone());
        self.save_manifest(&manifest)?;
        Ok(entry)
    }

    pub fn list_assets(
        &self,
        kind_filter: Option<ProjectAssetKind>,
    ) -> Result<Vec<ProjectAssetEntry>, ProjectFileError> {
        let manifest = self.load_manifest()?;
        Ok(match kind_filter {
            Some(k) => manifest.assets.into_iter().filter(|a| a.kind == k).collect(),
            None => manifest.assets,
        })
    }

    pub fn delete_asset(&self, asset_id: &str) -> Result<ProjectAssetEntry, ProjectFileError> {
        let mut manifest = self.load_manifest()?;
        let idx = manifest
            .assets
            .iter()
            .position(|a| a.id == asset_id)
            .ok_or_else(|| ProjectFileError::NotFound(asset_id.to_string()))?;
        let removed = manifest.assets.remove(idx);
        let abs_path = self.project_dir.join(&removed.rel_path);
        if abs_path.exists() {
            let _ = std::fs::remove_file(&abs_path);
        }
        self.save_manifest(&manifest)?;
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_file_store_write_list_delete_roundtrip() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-project-files-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let store = ProjectFileStore::open(&tmp, "prj-1").expect("open store");
        let e1 = store
            .write_asset(
                "asset-1".into(),
                ProjectAssetKind::Media,
                "cover.png",
                b"png-bytes",
                "Cover Image".into(),
                "image/png".into(),
                Some("upload".into()),
                "2026-12-31T00:00:00Z".into(),
            )
            .expect("write media");
        assert_eq!(e1.rel_path, "media/cover.png");
        assert_eq!(e1.size_bytes, 9);
        assert!(store.project_dir().join("media/cover.png").exists());

        store
            .write_asset(
                "asset-2".into(),
                ProjectAssetKind::Draft,
                "essay.md",
                b"hello",
                "Essay".into(),
                "text/markdown".into(),
                None,
                "2026-12-31T00:01:00Z".into(),
            )
            .expect("write draft");

        assert_eq!(store.list_assets(None).unwrap().len(), 2);
        assert_eq!(store.list_assets(Some(ProjectAssetKind::Media)).unwrap().len(), 1);
        assert_eq!(store.list_assets(Some(ProjectAssetKind::Draft)).unwrap().len(), 1);

        let removed = store.delete_asset("asset-1").expect("delete asset");
        assert_eq!(removed.id, "asset-1");
        assert!(!store.project_dir().join("media/cover.png").exists());
        assert_eq!(store.list_assets(None).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn project_file_store_rejects_traversal() {
        let tmp = std::env::temp_dir().join("crevv-project-files-traversal");
        assert!(matches!(
            ProjectFileStore::open(&tmp, "../escape"),
            Err(ProjectFileError::InvalidProjectId(_))
        ));
        assert!(matches!(
            ProjectFileStore::open(&tmp, "a/b"),
            Err(ProjectFileError::InvalidProjectId(_))
        ));
        let store = ProjectFileStore::open(&tmp, "safe-prj").unwrap();
        assert!(matches!(
            store.write_asset(
                "bad".into(),
                ProjectAssetKind::Source,
                "../secret.txt",
                b"x",
                "Bad".into(),
                "text/plain".into(),
                None,
                "2026-12-31T00:00:00Z".into(),
            ),
            Err(ProjectFileError::InvalidFileName(_))
        ));
    }
}
