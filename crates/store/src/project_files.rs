//! Second-brain local asset file storage.
//!
//! Supports persona-layered directories under
//! `<root>/personas/<persona_id>/projects/<project_id>/{sources,drafts,media}/`
//! (with persona memory at `<root>/personas/<persona_id>/memory/`) and keeps
//! legacy flat `<root>/projects/<project_id>/{sources,drafts,media}/` via
//! `ProjectFileStore::open`. Each project stores an atomic `manifest.json` index
//! so large images, audio, video, and drafts live on disk instead of inside the
//! workbench JSON archive.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::write_atomic;

pub const PERSONAS_DIR: &str = "personas";
pub const MEMORY_DIR: &str = "memory";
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona_id: Option<String>,
    pub project_id: String,
    #[serde(default)]
    pub assets: Vec<ProjectAssetEntry>,
}

#[derive(Debug, thiserror::Error)]
pub enum ProjectFileError {
    #[error("invalid persona id: {0}")]
    InvalidPersonaId(String),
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
    persona_id: Option<String>,
    project_id: String,
    project_dir: PathBuf,
}

impl ProjectFileStore {
    /// Return `<root>/personas/<persona_id>` after validating `persona_id`.
    pub fn persona_dir(root: &Path, persona_id: &str) -> Result<PathBuf, ProjectFileError> {
        if !validate_segment(persona_id) {
            return Err(ProjectFileError::InvalidPersonaId(persona_id.to_string()));
        }
        Ok(root.join(PERSONAS_DIR).join(persona_id))
    }

    /// Ensure `<root>/personas/<persona_id>/{memory,projects}` exist on disk.
    pub fn ensure_persona_dirs(root: &Path, persona_id: &str) -> Result<PathBuf, ProjectFileError> {
        let dir = Self::persona_dir(root, persona_id)?;
        std::fs::create_dir_all(dir.join(MEMORY_DIR))?;
        std::fs::create_dir_all(dir.join(PROJECTS_DIR))?;
        Ok(dir)
    }

    /// Open a project store layered under `<root>/personas/<persona_id>/projects/<project_id>`.
    pub fn open_for_persona(
        root: &Path,
        persona_id: &str,
        project_id: &str,
    ) -> Result<Self, ProjectFileError> {
        let persona_dir = Self::persona_dir(root, persona_id)?;
        if !validate_segment(project_id) {
            return Err(ProjectFileError::InvalidProjectId(project_id.to_string()));
        }
        Ok(Self {
            persona_id: Some(persona_id.to_string()),
            project_id: project_id.to_string(),
            project_dir: persona_dir.join(PROJECTS_DIR).join(project_id),
        })
    }

    /// List sorted project IDs present under `<root>/personas/<persona_id>/projects`.
    pub fn list_projects_for_persona(
        root: &Path,
        persona_id: &str,
    ) -> Result<Vec<String>, ProjectFileError> {
        let projects_dir = Self::persona_dir(root, persona_id)?.join(PROJECTS_DIR);
        if !projects_dir.exists() {
            return Ok(Vec::new());
        }
        let mut ids = Vec::new();
        for entry in std::fs::read_dir(projects_dir)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                if let Some(name) = entry.file_name().to_str() {
                    if validate_segment(name) {
                        ids.push(name.to_string());
                    }
                }
            }
        }
        ids.sort();
        Ok(ids)
    }

    pub fn open(root: &Path, project_id: &str) -> Result<Self, ProjectFileError> {
        if !validate_segment(project_id) {
            return Err(ProjectFileError::InvalidProjectId(project_id.to_string()));
        }
        let project_dir = root.join(PROJECTS_DIR).join(project_id);
        Ok(Self {
            persona_id: None,
            project_id: project_id.to_string(),
            project_dir,
        })
    }

    pub fn persona_id(&self) -> Option<&str> {
        self.persona_id.as_deref()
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
        std::fs::create_dir_all(self.project_dir.join(MEMORY_DIR))?;
        Ok(())
    }

    pub fn load_manifest(&self) -> Result<ProjectManifest, ProjectFileError> {
        let path = self.manifest_path();
        if !path.exists() {
            return Ok(ProjectManifest {
                persona_id: self.persona_id.clone(),
                project_id: self.project_id.clone(),
                assets: Vec::new(),
            });
        }
        let raw = std::fs::read(&path)?;
        let mut manifest: ProjectManifest = serde_json::from_slice(&raw)?;
        if manifest.persona_id.is_none() {
            manifest.persona_id = self.persona_id.clone();
        }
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

/// Bounds for layered second-brain memory injected into generation.
pub const MEMORY_MAX_FILES: usize = 12;
pub const MEMORY_MAX_CHARS_PER_FILE: usize = 2000;
pub const MEMORY_MAX_TOTAL_CHARS: usize = 6000;

/// Layered memory loaded from disk: prompt block plus provenance sources.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LayeredMemory {
    pub block: Option<String>,
    pub sources: Vec<String>,
}

struct MemoryFile { locked: bool, project_layer: bool, name: String, rel: String, text: String }

fn read_memory_dir(dir: &Path, rel_prefix: &str, project_layer: bool, out: &mut Vec<MemoryFile>) {
    let Ok(canon_dir) = dir.canonicalize() else { return };
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if !(lower.ends_with(".md") || lower.ends_with(".txt")) { continue; }
        let Ok(canon) = entry.path().canonicalize() else { continue };
        if !canon.starts_with(&canon_dir) || !canon.is_file() { continue; }
        let Ok(raw) = std::fs::read(&canon) else { continue };
        let Ok(text) = String::from_utf8(raw) else { continue };
        let text = text.trim().to_string();
        if text.is_empty() { continue; }
        out.push(MemoryFile { locked: lower.starts_with("locked-"), project_layer, rel: format!("{rel_prefix}/{name}"), name, text });
    }
}

/// Best-effort creation of the layered memory folders named by the UI.
/// Invalid ids are ignored; errors are swallowed (never block generation).
pub fn ensure_layered_memory_dirs(root: &Path, persona_id: Option<&str>, project_id: Option<&str>) {
    let Some(persona_id) = persona_id.map(str::trim).filter(|s| validate_segment(s)) else { return };
    let persona_dir = root.join(PERSONAS_DIR).join(persona_id);
    let _ = std::fs::create_dir_all(persona_dir.join(MEMORY_DIR));
    if let Some(project_id) = project_id.map(str::trim).filter(|s| validate_segment(s)) {
        let _ = std::fs::create_dir_all(persona_dir.join(PROJECTS_DIR).join(project_id).join(MEMORY_DIR));
    }
}

/// Load Persona + Project layered second-brain memory for generation.
/// Single production reader of the layered folders: only
/// `personas/<persona_id>/memory/*.{md,txt}` and (when named)
/// `personas/<persona_id>/projects/<project_id>/memory/*.{md,txt}` are opened,
/// so another Persona's memory cannot leak by construction. Invalid ids and
/// missing folders yield empty memory (generation falls back unchanged).
/// Priority: `locked-` first, project before persona within tier, filename.
pub fn load_layered_memory(root: &Path, persona_id: Option<&str>, project_id: Option<&str>) -> LayeredMemory {
    let Some(persona_id) = persona_id.map(str::trim).filter(|s| validate_segment(s)) else {
        return LayeredMemory::default();
    };
    let persona_dir = root.join(PERSONAS_DIR).join(persona_id);
    let mut files = Vec::new();
    read_memory_dir(&persona_dir.join(MEMORY_DIR), &format!("{PERSONAS_DIR}/{persona_id}/{MEMORY_DIR}"), false, &mut files);
    if let Some(project_id) = project_id.map(str::trim).filter(|s| validate_segment(s)) {
        let dir = persona_dir.join(PROJECTS_DIR).join(project_id).join(MEMORY_DIR);
        let rel = format!("{PERSONAS_DIR}/{persona_id}/{PROJECTS_DIR}/{project_id}/{MEMORY_DIR}");
        read_memory_dir(&dir, &rel, true, &mut files);
    }
    files.sort_by(|a, b| b.locked.cmp(&a.locked).then(b.project_layer.cmp(&a.project_layer)).then(a.name.cmp(&b.name)));
    files.truncate(MEMORY_MAX_FILES);
    if files.is_empty() { return LayeredMemory::default(); }
    let mut lines = vec!["Second-Brain Memory (layered files):".to_string()];
    let mut sources = Vec::new();
    let mut budget = MEMORY_MAX_TOTAL_CHARS;
    for f in files {
        if budget == 0 { break; }
        let take = f.text.chars().take(MEMORY_MAX_CHARS_PER_FILE.min(budget)).collect::<String>();
        budget -= take.chars().count();
        let lock = if f.locked { "[Locked] " } else { "" };
        lines.push(format!("- {lock}[memory: {}] {}", f.rel, take.replace('\n', " ")));
        sources.push(f.rel);
    }
    LayeredMemory { block: Some(lines.join("\n")), sources }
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

    #[test]
    fn second_brain_persona_project_layered_roundtrip() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-second-brain-layered-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);

        let persona_dir = ProjectFileStore::ensure_persona_dirs(&tmp, "maya").unwrap();
        assert!(persona_dir.join("memory").is_dir());
        assert!(persona_dir.join("projects").is_dir());

        let store = ProjectFileStore::open_for_persona(&tmp, "maya", "launch").unwrap();
        assert_eq!(store.persona_id(), Some("maya"));
        assert_eq!(
            store.project_dir(),
            tmp.join("personas").join("maya").join("projects").join("launch")
        );
        store
            .write_asset(
                "a1".into(),
                ProjectAssetKind::Draft,
                "note.md",
                b"layered note",
                "Note".into(),
                "text/markdown".into(),
                None,
                "2027-01-01T00:00:00Z".into(),
            )
            .unwrap();
        assert!(store.project_dir().join("drafts/note.md").exists());
        assert_eq!(store.load_manifest().unwrap().persona_id.as_deref(), Some("maya"));
        assert_eq!(
            ProjectFileStore::list_projects_for_persona(&tmp, "maya").unwrap(),
            vec!["launch".to_string()]
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn second_brain_isolates_same_project_id_across_personas() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-second-brain-iso-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);

        let maya = ProjectFileStore::open_for_persona(&tmp, "maya", "shared-id").unwrap();
        let alex = ProjectFileStore::open_for_persona(&tmp, "alex", "shared-id").unwrap();
        maya.write_asset(
            "m1".into(),
            ProjectAssetKind::Source,
            "brief.txt",
            b"maya brief",
            "Maya Brief".into(),
            "text/plain".into(),
            None,
            "2027-01-01T00:00:00Z".into(),
        )
        .unwrap();
        assert_eq!(maya.list_assets(None).unwrap().len(), 1);
        assert_eq!(alex.list_assets(None).unwrap().len(), 0);
        assert_eq!(
            ProjectFileStore::list_projects_for_persona(&tmp, "alex").unwrap(),
            Vec::<String>::new()
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn second_brain_rejects_persona_traversal() {
        let tmp = std::env::temp_dir().join("crevv-second-brain-traversal");
        assert!(matches!(
            ProjectFileStore::open_for_persona(&tmp, "../escape", "prj-1"),
            Err(ProjectFileError::InvalidPersonaId(_))
        ));
        assert!(matches!(
            ProjectFileStore::ensure_persona_dirs(&tmp, "a/b"),
            Err(ProjectFileError::InvalidPersonaId(_))
        ));
        assert!(matches!(
            ProjectFileStore::list_projects_for_persona(&tmp, ""),
            Err(ProjectFileError::InvalidPersonaId(_))
        ));
    }

    #[test]
    fn layered_memory_reads_persona_and_project_with_locked_priority_and_isolation() {
        let tmp = std::env::temp_dir().join(format!("crevv-cv134-mem-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let write = |rel: &str, body: &str| { let p = tmp.join(rel); std::fs::create_dir_all(p.parent().unwrap()).unwrap(); std::fs::write(p, body).unwrap(); };
        write("personas/maya/memory/voice.md", "MAYA_VOICE warm plain");
        write("personas/maya/memory/locked-brand.md", "MAYA_LOCKED never hype");
        write("personas/maya/projects/launch/memory/notes.md", "LAUNCH_NOTE ship friday");
        write("personas/maya/projects/other/memory/notes.md", "OTHER_PROJECT secret");
        write("personas/alex/memory/secret.md", "ALEX_SECRET leak");
        write("personas/maya/memory/photo.png", "PNG_NOT_MEMORY");
        let mem = load_layered_memory(&tmp, Some("maya"), Some("launch"));
        let block = mem.block.expect("block");
        assert!(block.contains("MAYA_LOCKED"), "{block}");
        assert!(block.contains("MAYA_VOICE"), "{block}");
        assert!(block.contains("LAUNCH_NOTE"), "{block}");
        assert!(block.contains("[memory: personas/maya/memory/locked-brand.md]"), "{block}");
        assert!(!block.contains("ALEX_SECRET"), "isolation: {block}");
        assert!(!block.contains("OTHER_PROJECT"), "project isolation: {block}");
        assert!(!block.contains("PNG_NOT_MEMORY"), "{block}");
        assert!(block.find("MAYA_LOCKED").unwrap() < block.find("LAUNCH_NOTE").unwrap());
        assert_eq!(mem.sources.len(), 3);
        assert_eq!(load_layered_memory(&tmp, None, Some("launch")), LayeredMemory::default());
        assert_eq!(load_layered_memory(&tmp, Some("../alex"), None), LayeredMemory::default());
        assert_eq!(load_layered_memory(&tmp, Some("nobody"), None), LayeredMemory::default());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn layered_memory_is_bounded_and_skips_symlink_escape() {
        let tmp = std::env::temp_dir().join(format!("crevv-cv134-bound-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let dir = tmp.join("personas/maya/memory");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("big.md"), "x".repeat(50_000)).unwrap();
        let outside = tmp.join("outside.md");
        std::fs::write(&outside, "OUTSIDE_SECRET").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("escape.md")).unwrap();
        let mem = load_layered_memory(&tmp, Some("maya"), None);
        let block = mem.block.expect("block");
        assert!(!block.contains("OUTSIDE_SECRET"), "{block}");
        assert!(block.chars().count() <= MEMORY_MAX_TOTAL_CHARS + 200, "{}", block.chars().count());
        let _ = std::fs::remove_dir_all(&tmp);
    }
    #[test]
    fn layered_memory_file_count_cap() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-cv134-count-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let dir = tmp.join("personas/maya/memory");
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..20 {
            std::fs::write(dir.join(format!("n{i:02}.md")), "note").unwrap();
        }
        let mem = load_layered_memory(&tmp, Some("maya"), None);
        assert_eq!(mem.sources.len(), MEMORY_MAX_FILES);
        let _ = std::fs::remove_dir_all(&tmp);
    }

}
