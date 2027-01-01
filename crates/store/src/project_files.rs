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

/// Which second-brain layer a memory note came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryLayer {
    Persona,
    Project,
}

impl MemoryLayer {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Persona => "persona",
            Self::Project => "project",
        }
    }
}

/// One text note read from a second-brain memory folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayeredMemoryNote {
    pub layer: MemoryLayer,
    /// Path relative to the data root, e.g. `personas/maya/memory/voice.md`.
    pub rel_path: String,
    pub text: String,
}

/// Ensure the project memory folder exists (nested under Persona when an id
/// is given, legacy flat otherwise). Invalid ids create nothing and error,
/// matching `ensure_persona_dirs` validation.
pub fn ensure_project_memory_dir(
    root: &Path,
    persona_id: Option<&str>,
    project_id: &str,
) -> Result<PathBuf, ProjectFileError> {
    if !validate_segment(project_id) {
        return Err(ProjectFileError::InvalidProjectId(project_id.to_string()));
    }
    let dir = match persona_id {
        Some(persona_id) => {
            ProjectFileStore::persona_dir(root, persona_id)?
                .join(PROJECTS_DIR)
                .join(project_id)
                .join(MEMORY_DIR)
        }
        None => root.join(PROJECTS_DIR).join(project_id).join(MEMORY_DIR),
    };
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Bounds for memory injected into a generation prompt: enough for real
/// notes, small enough that a stray huge file cannot flood the context.
pub const MAX_MEMORY_NOTES: usize = 16;
pub const MAX_MEMORY_NOTE_CHARS: usize = 4000;
pub const MAX_MEMORY_TOTAL_CHARS: usize = 8000;

fn read_memory_dir(
    root: &Path,
    dir: &Path,
    layer: MemoryLayer,
    notes: &mut Vec<LayeredMemoryNote>,
    total_chars: &mut usize,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        // Never follow symlinks out of the memory folder.
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() || file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let is_text = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("txt"));
        if is_text {
            files.push(path);
        }
    }
    files.sort();
    for path in files {
        if notes.len() >= MAX_MEMORY_NOTES || *total_chars >= MAX_MEMORY_TOTAL_CHARS {
            return;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let budget = MAX_MEMORY_NOTE_CHARS.min(MAX_MEMORY_TOTAL_CHARS - *total_chars);
        let text: String = trimmed.chars().take(budget).collect();
        *total_chars += text.chars().count();
        let rel_path = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        notes.push(LayeredMemoryNote {
            layer,
            rel_path,
            text,
        });
    }
}

/// Read Persona + Project second-brain memory notes for generation context.
///
/// Persona notes live in `<root>/personas/<persona_id>/memory/`, project
/// notes in `<root>/personas/<persona_id>/projects/<project_id>/memory/`
/// (legacy `<root>/projects/<project_id>/memory/` when no persona id).
/// Invalid ids, missing folders, and unreadable files yield fewer notes,
/// never an error: memory must not block generation.
pub fn read_layered_memory(
    root: &Path,
    persona_id: Option<&str>,
    project_id: Option<&str>,
) -> Vec<LayeredMemoryNote> {
    let mut notes = Vec::new();
    let mut total_chars = 0usize;
    let persona_id = persona_id.map(str::trim).filter(|id| validate_segment(id));
    let project_id = project_id.map(str::trim).filter(|id| validate_segment(id));
    if let Some(persona_id) = persona_id {
        let dir = root.join(PERSONAS_DIR).join(persona_id).join(MEMORY_DIR);
        read_memory_dir(root, &dir, MemoryLayer::Persona, &mut notes, &mut total_chars);
    }
    if let Some(project_id) = project_id {
        let dir = match persona_id {
            Some(persona_id) => root
                .join(PERSONAS_DIR)
                .join(persona_id)
                .join(PROJECTS_DIR)
                .join(project_id)
                .join(MEMORY_DIR),
            None => root.join(PROJECTS_DIR).join(project_id).join(MEMORY_DIR),
        };
        read_memory_dir(root, &dir, MemoryLayer::Project, &mut notes, &mut total_chars);
    }
    notes
}

/// Format layered memory notes as a prompt context block, or `None` when
/// there is nothing to inject.
pub fn format_layered_memory_block(notes: &[LayeredMemoryNote]) -> Option<String> {
    if notes.is_empty() {
        return None;
    }
    let mut sections: Vec<String> = Vec::new();
    for (layer, heading) in [
        (MemoryLayer::Persona, "Second Brain Memory (Persona):"),
        (MemoryLayer::Project, "Second Brain Memory (Project):"),
    ] {
        let lines: Vec<String> = notes
            .iter()
            .filter(|n| n.layer == layer)
            .map(|n| {
                let stem = Path::new(&n.rel_path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("note");
                format!("- {stem}: {}", n.text)
            })
            .collect();
        if !lines.is_empty() {
            sections.push(format!("{heading}\n{}", lines.join("\n")));
        }
    }
    if sections.is_empty() {
        None
    } else {
        Some(sections.join("\n\n"))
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
    fn layered_memory_reads_persona_and_project_notes_into_block() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-layered-memory-read-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let persona_mem = tmp.join("personas/maya/memory");
        let project_mem = tmp.join("personas/maya/projects/launch/memory");
        std::fs::create_dir_all(&persona_mem).unwrap();
        std::fs::create_dir_all(&project_mem).unwrap();
        std::fs::write(persona_mem.join("voice.md"), "PERSONA-CANARY warm and direct").unwrap();
        std::fs::write(project_mem.join("facts.txt"), "PROJECT-CANARY ships in June").unwrap();
        std::fs::write(project_mem.join("photo.png"), "not text").unwrap();
        std::fs::write(persona_mem.join("empty.md"), "   ").unwrap();

        let notes = read_layered_memory(&tmp, Some("maya"), Some("launch"));
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0].layer, MemoryLayer::Persona);
        assert_eq!(notes[0].rel_path, "personas/maya/memory/voice.md");
        assert_eq!(notes[1].layer, MemoryLayer::Project);
        let block = format_layered_memory_block(&notes).expect("block");
        assert!(block.contains("Second Brain Memory (Persona):"));
        assert!(block.contains("PERSONA-CANARY"));
        assert!(block.contains("Second Brain Memory (Project):"));
        assert!(block.contains("PROJECT-CANARY"));

        // Other persona/project see nothing; traversal ids are ignored.
        assert!(read_layered_memory(&tmp, Some("alex"), Some("other")).is_empty());
        assert!(read_layered_memory(&tmp, Some("../maya"), Some("../../etc")).is_empty());
        assert!(format_layered_memory_block(&[]).is_none());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn layered_memory_legacy_project_path_and_caps() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-layered-memory-legacy-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let legacy = tmp.join("projects/solo/memory");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("big.md"), "x".repeat(20000)).unwrap();
        let notes = read_layered_memory(&tmp, None, Some("solo"));
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].text.chars().count(), MAX_MEMORY_NOTE_CHARS);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn layered_memory_skips_symlinks() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-layered-memory-symlink-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let persona_mem = tmp.join("personas/maya/memory");
        std::fs::create_dir_all(&persona_mem).unwrap();
        let outside = tmp.join("outside.md");
        std::fs::write(&outside, "OUTSIDE-CANARY").unwrap();
        std::os::unix::fs::symlink(&outside, persona_mem.join("linked.md")).unwrap();
        std::fs::write(persona_mem.join("real.md"), "REAL-CANARY").unwrap();
        let notes = read_layered_memory(&tmp, Some("maya"), None);
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].text, "REAL-CANARY");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn layered_memory_note_count_and_total_caps() {
        let tmp = std::env::temp_dir().join(format!(
            "crevv-layered-memory-caps-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let persona_mem = tmp.join("personas/maya/memory");
        std::fs::create_dir_all(&persona_mem).unwrap();
        for i in 0..20 {
            std::fs::write(persona_mem.join(format!("n{i:02}.md")), "note").unwrap();
        }
        let notes = read_layered_memory(&tmp, Some("maya"), None);
        assert_eq!(notes.len(), MAX_MEMORY_NOTES);

        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&persona_mem).unwrap();
        for i in 0..3 {
            std::fs::write(persona_mem.join(format!("big{i}.md")), "y".repeat(6000)).unwrap();
        }
        let notes = read_layered_memory(&tmp, Some("maya"), None);
        let total: usize = notes.iter().map(|n| n.text.chars().count()).sum();
        assert_eq!(total, MAX_MEMORY_TOTAL_CHARS);
        assert_eq!(notes.len(), 2);
        let _ = std::fs::remove_dir_all(&tmp);
    }

}
