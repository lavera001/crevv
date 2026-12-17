//! Local brand packs (CV-39 / SPEC-BRAND-PACK-001 v1 + v2 + v3).
//!
//! One pack per JSON file under `<data root>/brand-packs/<id>.json`. Writes are
//! atomic (temp file, fsync, rename over target, fsync directory) by reusing
//! [`crate::write_atomic`]. No clock-dependent identity in tests, no network,
//! no global mutable state other than a counter that only feeds id entropy.
//!
//! Scope contract (v3):
//! - An id contains only `[a-z0-9-]`; anything else is refused so an id can
//!   never escape its directory (`..`, `/`, `\`, `.` are all rejected).
//! - `create` mints `slug(name)` + a 6-character lowercase alphanumeric
//!   suffix; a taken id is retried at most 5 times.
//! - A corrupt JSON file is never overwritten: `update` refuses it, `list`
//!   skips it and reports it in `damaged`, `get` treats it as absent.
//! - Unknown JSON fields are tolerated; `logo_path` is optional and its path
//!   is not checked for existence.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Brand palette. Every slot is a `#RRGGBB` string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Colors {
    pub primary: String,
    pub secondary: String,
    pub accent: String,
    pub bg: String,
    pub text: String,
}

impl Colors {
    fn fields(&self) -> [(&'static str, &str); 5] {
        [
            ("primary", &self.primary),
            ("secondary", &self.secondary),
            ("accent", &self.accent),
            ("bg", &self.bg),
            ("text", &self.text),
        ]
    }
}

/// Heading and body font names (free-form strings, not validated).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fonts {
    pub heading: String,
    pub body: String,
}

/// Voice rules. `do` is a Rust keyword, so the field is `do_` on the wire as
/// `do` via serde rename.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Voice {
    #[serde(rename = "do")]
    pub do_: Vec<String>,
    pub dont: Vec<String>,
    pub tone: String,
}

/// A complete brand pack, including its system-assigned id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrandPack {
    pub id: String,
    pub name: String,
    pub colors: Colors,
    pub fonts: Fonts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo_path: Option<String>,
    pub voice: Voice,
    #[serde(default)]
    pub handles: BTreeMap<String, String>,
}

/// Result of `list`: valid packs sorted by name plus ids of corrupt files.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BrandPackList {
    pub packs: Vec<BrandPack>,
    pub damaged: Vec<String>,
}

/// Why a brand-pack operation failed.
#[derive(Debug, Error)]
pub enum BrandPackError {
    #[error("invalid name: must be 1..=80 characters")]
    InvalidName,
    #[error("invalid color {field}: expected #RRGGBB")]
    InvalidColor { field: &'static str },
    #[error("invalid handle for {platform}: must not contain whitespace")]
    InvalidHandle { platform: String },
    #[error("invalid id {0:?}: only [a-z0-9-] is allowed")]
    InvalidId(String),
    #[error("brand pack not found: {0}")]
    NotFound(String),
    #[error("update id mismatch: path {path} vs pack {pack}")]
    IdMismatch { path: String, pack: String },
    #[error("corrupt brand pack at {0}; original left untouched")]
    Corrupt(String),
    #[error("could not mint a free id after 5 retries")]
    IdGenerationFailed,
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    AtomicWrite(#[from] crate::AtomicWriteError),
}

/// Downcase `name`, fold every character outside `[a-z0-9]` into `-`, collapse
/// runs of `-`, trim edge `-`, and fall back to `brand` when nothing is left.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "brand".to_string()
    } else {
        trimmed.to_string()
    }
}

/// True when `id` is non-empty and made only of `[a-z0-9-]`. This is the
/// path-traversal guard: `.` (hence `..`), `/` and `\` are all rejected.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// True for `#RRGGBB` with six hex digits (either case).
pub fn is_hex_color(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7 && b[0] == b'#' && b[1..].iter().all(u8::is_ascii_hexdigit)
}

const ALPHANUM: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
static ID_COUNTER: AtomicU64 = AtomicU64::new(0);
/// Maximum number of id candidates minted per `create` (SPEC v3: retry cap 5).
const MAX_ID_RETRIES: usize = 5;

/// Exactly 6 lowercase alphanumeric characters derived from `v`.
fn suffix_from(mut v: u64) -> String {
    let mut out = [0u8; 6];
    for i in 0..6 {
        out[5 - i] = ALPHANUM[(v % 36) as usize];
        v /= 36;
    }
    String::from_utf8(out.to_vec()).expect("suffix bytes are ascii")
}

/// Mint a fresh 6-character suffix from wall-clock nanos mixed with a counter.
fn fresh_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let c = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    suffix_from(nanos ^ c.rotate_left(17) ^ c.wrapping_mul(0x9E37_79B9_7F4A_7C15))
}

/// A brand pack minted from `name` and `suffix`, for callers/tests that want a
/// deterministic id. `create` uses [`fresh_suffix`] internally.
pub fn id_from(name: &str, suffix: &str) -> String {
    format!("{}-{}", slug(name), suffix)
}

/// Validate all content fields (everything except the system-owned id).
fn validate_pack(pack: &BrandPack) -> Result<(), BrandPackError> {
    let n = pack.name.chars().count();
    if !(1..=80).contains(&n) {
        return Err(BrandPackError::InvalidName);
    }
    for (field, color) in pack.colors.fields() {
        if !is_hex_color(color) {
            return Err(BrandPackError::InvalidColor { field });
        }
    }
    for (platform, handle) in &pack.handles {
        if handle.chars().any(char::is_whitespace) {
            return Err(BrandPackError::InvalidHandle {
                platform: platform.clone(),
            });
        }
    }
    // `logo_path` is optional and deliberately NOT checked for existence.
    Ok(())
}

/// Filesystem-backed collection of brand packs.
#[derive(Debug, Clone)]
pub struct BrandPackStore {
    dir: PathBuf,
}

impl BrandPackStore {
    /// Open (creating if absent) the `brand-packs` directory under `root`.
    pub fn open(root: &Path) -> Result<Self, BrandPackError> {
        let dir = root.join("brand-packs");
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn path_for(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    /// Create a pack, returning its freshly minted id. The incoming `pack.id`
    /// is ignored: identity always comes from `slug(name)` + a random suffix.
    /// A taken id is retried at most 5 times.
    pub fn create(&self, pack: &BrandPack) -> Result<String, BrandPackError> {
        let suffixes: Vec<String> = (0..MAX_ID_RETRIES).map(|_| fresh_suffix()).collect();
        self.create_with_suffixes(pack, &suffixes)
    }

    /// Create using an explicit suffix sequence, retrying a taken id until the
    /// sequence is exhausted. Split out from `create` so the retry cap is
    /// deterministically testable (a random suffix almost never collides).
    fn create_with_suffixes(
        &self,
        pack: &BrandPack,
        suffixes: &[String],
    ) -> Result<String, BrandPackError> {
        validate_pack(pack)?;
        for suffix in suffixes.iter().take(MAX_ID_RETRIES) {
            let id = id_from(&pack.name, suffix);
            if !valid_id(&id) {
                return Err(BrandPackError::InvalidId(id));
            }
            let path = self.path_for(&id);
            if path.exists() {
                continue;
            }
            let mut stored = pack.clone();
            stored.id = id.clone();
            let bytes = serde_json::to_vec_pretty(&stored)?;
            crate::write_atomic(&path, &bytes)?;
            return Ok(id);
        }
        Err(BrandPackError::IdGenerationFailed)
    }

    /// Read a pack by id. An invalid id, a missing file, a corrupt file, or a
    /// stale id inside the file all yield `None`; use [`Self::get_checked`] to
    /// distinguish corruption from absence.
    pub fn get(&self, id: &str) -> Option<BrandPack> {
        self.get_checked(id).ok().flatten()
    }

    /// Like [`Self::get`] but reports a corrupt file as [`BrandPackError::Corrupt`].
    pub fn get_checked(&self, id: &str) -> Result<Option<BrandPack>, BrandPackError> {
        if !valid_id(id) {
            return Err(BrandPackError::InvalidId(id.to_string()));
        }
        let path = self.path_for(id);
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let pack: BrandPack =
            serde_json::from_slice(&bytes).map_err(|_| BrandPackError::Corrupt(id.to_string()))?;
        if pack.id != id {
            return Err(BrandPackError::IdMismatch {
                path: id.to_string(),
                pack: pack.id,
            });
        }
        Ok(Some(pack))
    }

    /// List all packs sorted by name. Corrupt or id-mismatched files are
    /// skipped and their ids collected into [`BrandPackList::damaged`].
    pub fn list(&self) -> Result<BrandPackList, BrandPackError> {
        let mut out = BrandPackList::default();
        for entry in std::fs::read_dir(&self.dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".json") {
                continue;
            }
            let id = &name[..name.len() - ".json".len()];
            if !valid_id(id) {
                out.damaged.push(id.to_string());
                continue;
            }
            match self.get_checked(id) {
                Ok(Some(pack)) => out.packs.push(pack),
                _ => out.damaged.push(id.to_string()),
            }
        }
        // Case-insensitive by name; original name then id as stable tie-break.
        out.packs.sort_by(|a, b| {
            a.name
                .to_lowercase()
                .cmp(&b.name.to_lowercase())
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.id.cmp(&b.id))
        });
        out.damaged.sort();
        Ok(out)
    }

    /// Replace a pack in full. `id` must be valid, must equal `pack.id`, and
    /// the target must exist. A corrupt target is refused and left untouched.
    pub fn update(&self, id: &str, pack: &BrandPack) -> Result<(), BrandPackError> {
        if !valid_id(id) {
            return Err(BrandPackError::InvalidId(id.to_string()));
        }
        if id != pack.id {
            return Err(BrandPackError::IdMismatch {
                path: id.to_string(),
                pack: pack.id.clone(),
            });
        }
        validate_pack(pack)?;
        let path = self.path_for(id);
        if !path.exists() {
            return Err(BrandPackError::NotFound(id.to_string()));
        }
        // Read first so a corrupt file is never overwritten.
        let _ = self.get_checked(id)?;
        let bytes = serde_json::to_vec_pretty(pack)?;
        crate::write_atomic(&path, &bytes)?;
        Ok(())
    }

    /// Delete a pack. A missing id is an error.
    pub fn delete(&self, id: &str) -> Result<(), BrandPackError> {
        if !valid_id(id) {
            return Err(BrandPackError::InvalidId(id.to_string()));
        }
        let path = self.path_for(id);
        if !path.exists() {
            return Err(BrandPackError::NotFound(id.to_string()));
        }
        std::fs::remove_file(&path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const OK: &str = "#1a2b3c";

    fn colors() -> Colors {
        Colors {
            primary: OK.to_string(),
            secondary: "#FFFFFF".to_string(),
            accent: "#abc123".to_string(),
            bg: "#000000".to_string(),
            text: "#EEEEEE".to_string(),
        }
    }

    fn sample(name: &str) -> BrandPack {
        let mut handles = BTreeMap::new();
        handles.insert("x".to_string(), "brand_x".to_string());
        handles.insert("ig".to_string(), "brand.ig".to_string());
        BrandPack {
            id: String::new(),
            name: name.to_string(),
            colors: colors(),
            fonts: Fonts {
                heading: "Serif".to_string(),
                body: "Sans".to_string(),
            },
            logo_path: None,
            voice: Voice {
                do_: vec!["be clear".to_string()],
                dont: vec!["be vague".to_string()],
                tone: "calm".to_string(),
            },
            handles,
        }
    }

    fn store() -> (tempfile::TempDir, BrandPackStore) {
        let tmp = tempdir().unwrap();
        let s = BrandPackStore::open(tmp.path()).unwrap();
        (tmp, s)
    }

    // ---- id / slug / path safety -----------------------------------------

    #[test]
    fn slug_lowercases_and_folds() {
        assert_eq!(slug("My Brand!"), "my-brand");
        assert_eq!(slug("  A  B  "), "a-b");
        assert_eq!(slug("A___B"), "a-b");
    }

    #[test]
    fn slug_empty_falls_back_to_brand() {
        assert_eq!(slug(""), "brand");
        assert_eq!(slug("!!!"), "brand");
        assert_eq!(slug("中文"), "brand");
    }

    #[test]
    fn suffix_is_six_lowercase_alphanumerics() {
        let s = suffix_from(12345);
        assert_eq!(s.len(), 6);
        assert!(s
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    }

    #[test]
    fn id_from_uses_slug_and_suffix() {
        assert_eq!(id_from("My Brand", "abcdef"), "my-brand-abcdef");
    }

    #[test]
    fn valid_id_accepts_only_lowercase_digits_and_dash() {
        assert!(valid_id("my-brand-abc123"));
        assert!(valid_id("brand"));
        for bad in [
            "",
            "UPPER",
            "has space",
            "a/b",
            "a\\b",
            "..",
            ".",
            "a.b",
            "x_y",
        ] {
            assert!(!valid_id(bad), "id must be rejected: {bad:?}");
        }
    }

    #[test]
    fn invalid_id_is_refused_by_get_update_delete() {
        let (_tmp, s) = store();
        assert!(s.get("../escape").is_none());
        assert!(matches!(
            s.update("a/b", &sample("x")),
            Err(BrandPackError::InvalidId(_))
        ));
        assert!(matches!(s.delete(".."), Err(BrandPackError::InvalidId(_))));
    }

    // ---- name validation -------------------------------------------------

    #[test]
    fn name_boundaries_accepted() {
        validate_pack(&sample("a")).unwrap();
        validate_pack(&sample(&"x".repeat(80))).unwrap();
    }

    #[test]
    fn name_empty_rejected() {
        assert!(matches!(
            validate_pack(&sample("")),
            Err(BrandPackError::InvalidName)
        ));
    }

    #[test]
    fn name_over_80_rejected() {
        assert!(matches!(
            validate_pack(&sample(&"x".repeat(81))),
            Err(BrandPackError::InvalidName)
        ));
    }

    // ---- color validation (one test per slot: kills per-field mutants) ---

    #[test]
    fn hex_color_recognizes_valid_and_invalid() {
        assert!(is_hex_color("#1a2b3c"));
        assert!(is_hex_color("#ABCDEF"));
        assert!(!is_hex_color("1a2b3c"));
        assert!(!is_hex_color("#FFF"));
        assert!(!is_hex_color("#GGGGGG"));
        assert!(!is_hex_color("#12345"));
    }

    #[test]
    fn each_color_slot_is_checked() {
        for field in ["primary", "secondary", "accent", "bg", "text"] {
            let mut p = sample("x");
            let bad = "not-a-color".to_string();
            match field {
                "primary" => p.colors.primary = bad,
                "secondary" => p.colors.secondary = bad,
                "accent" => p.colors.accent = bad,
                "bg" => p.colors.bg = bad,
                "text" => p.colors.text = bad,
                _ => unreachable!(),
            }
            assert!(
                matches!(
                    validate_pack(&p),
                    Err(BrandPackError::InvalidColor { field: got }) if got == field
                ),
                "slot {field} must be validated"
            );
        }
    }

    // ---- handle validation ----------------------------------------------

    #[test]
    fn handle_without_space_accepted_with_space_rejected() {
        let mut p = sample("x");
        p.handles.insert("x".to_string(), "no_space".to_string());
        validate_pack(&p).unwrap();
        p.handles.insert("x".to_string(), "has space".to_string());
        assert!(matches!(
            validate_pack(&p),
            Err(BrandPackError::InvalidHandle { ref platform }) if platform == "x"
        ));
    }

    // ---- create / get / list ---------------------------------------------

    #[test]
    fn create_mints_id_and_get_reads_back() {
        let (_tmp, s) = store();
        let p = sample("My Brand");
        let id = s.create(&p).unwrap();
        assert!(id.starts_with("my-brand-"));
        assert_eq!(id.len(), "my-brand-".len() + 6);
        let got = s.get(&id).unwrap();
        assert_eq!(got.id, id);
        assert_eq!(got.name, "My Brand");
        assert_eq!(got.voice.do_, vec!["be clear".to_string()]);
        assert_eq!(got.handles.get("x").unwrap(), "brand_x");
    }

    #[test]
    fn create_retries_a_taken_id() {
        let (_tmp, s) = store();
        // Pre-occupy the first candidate id (`retry-aaaaaa`) with a pack.
        let first = s
            .create_with_suffixes(&sample("Retry"), &["aaaaaa".to_string()])
            .unwrap();
        assert_eq!(first, id_from("Retry", "aaaaaa"));

        // Now creating "Retry" with the same first suffix must skip it and use
        // the second suffix. This is deterministic and pins the retry behavior.
        let id = s
            .create_with_suffixes(
                &sample("Retry"),
                &["aaaaaa".to_string(), "bbbbbb".to_string()],
            )
            .unwrap();
        assert_eq!(id, id_from("Retry", "bbbbbb"));
        assert_eq!(s.get(&id).unwrap().name, "Retry");
        assert_eq!(s.get(&first).unwrap().name, "Retry"); // original intact
    }

    #[test]
    fn create_fails_when_all_suffixes_taken() {
        let (_tmp, s) = store();
        // Occupy both candidate ids `full-aaaaaa` and `full-bbbbbb`.
        s.create_with_suffixes(&sample("Full"), &["aaaaaa".to_string()])
            .unwrap();
        s.create_with_suffixes(&sample("Full"), &["bbbbbb".to_string()])
            .unwrap();
        assert!(matches!(
            s.create_with_suffixes(
                &sample("Full"),
                &["aaaaaa".to_string(), "bbbbbb".to_string()],
            ),
            Err(BrandPackError::IdGenerationFailed)
        ));
    }

    #[test]
    fn retry_cap_is_five_not_more() {
        let (_tmp, s) = store();
        // Occupy exactly the first 5 candidates; the 6th is left free.
        let suffixes = ["aaaaaa", "bbbbbb", "cccccc", "dddddd", "eeeeee", "ffffff"];
        for suf in &suffixes[..5] {
            s.create_with_suffixes(&sample("Cap"), &[suf.to_string()])
                .unwrap();
        }
        // A 6th candidate exists and is free, but the cap forbids trying it.
        assert!(matches!(
            s.create_with_suffixes(
                &sample("Cap"),
                &suffixes.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            ),
            Err(BrandPackError::IdGenerationFailed)
        ));
        assert_eq!(MAX_ID_RETRIES, 5);
    }

    #[test]
    fn create_ignores_incoming_id() {
        let (_tmp, s) = store();
        let mut p = sample("Fixed");
        p.id = "attacker-id".to_string();
        let id = s.create(&p).unwrap();
        assert_ne!(id, "attacker-id");
        assert!(id.starts_with("fixed-"));
    }

    #[test]
    fn list_sorts_by_name() {
        let (_tmp, s) = store();
        for n in ["Zulu", "alpha", "Mike"] {
            let id = s.create(&sample(n)).unwrap();
            assert!(!id.is_empty());
        }
        let list = s.list().unwrap();
        let names: Vec<_> = list.packs.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, vec!["alpha", "Mike", "Zulu"]);
        assert!(list.damaged.is_empty());
    }

    #[test]
    fn one_pack_per_file_under_brand_packs() {
        let (tmp, s) = store();
        let id = s.create(&sample("Solo")).unwrap();
        let dir = tmp.path().join("brand-packs");
        let entries: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![format!("{id}.json")]);
        assert_eq!(s.dir(), dir.as_path());
    }

    #[test]
    fn unknown_fields_are_tolerated() {
        let (_tmp, s) = store();
        let id = s.create(&sample("Tolerant")).unwrap();
        let path = s.path_for(&id);
        let mut json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        json["brand_new_field"] = serde_json::json!(42);
        std::fs::write(&path, serde_json::to_vec(&json).unwrap()).unwrap();
        assert_eq!(s.get(&id).unwrap().name, "Tolerant");
    }

    #[test]
    fn logo_path_is_optional_and_existence_not_checked() {
        let (_tmp, s) = store();
        let mut p = sample("Logo");
        p.logo_path = Some("/definitely/not/a/real/file.svg".to_string());
        let id = s.create(&p).unwrap();
        assert_eq!(s.get(&id).unwrap().logo_path, p.logo_path);
    }

    // ---- update / delete -------------------------------------------------

    #[test]
    fn update_replaces_in_full() {
        let (_tmp, s) = store();
        let id = s.create(&sample("Before")).unwrap();
        let mut p = sample("After");
        p.id = id.clone();
        s.update(&id, &p).unwrap();
        let got = s.get(&id).unwrap();
        assert_eq!(got.name, "After");
        assert_eq!(got.colors.primary, OK);
    }

    #[test]
    fn update_missing_is_not_found() {
        let (_tmp, s) = store();
        let mut p = sample("Ghost");
        p.id = "ghost-aaaaaa".to_string();
        assert!(matches!(
            s.update("ghost-aaaaaa", &p),
            Err(BrandPackError::NotFound(ref id)) if id == "ghost-aaaaaa"
        ));
    }

    #[test]
    fn update_id_mismatch_is_refused() {
        let (_tmp, s) = store();
        let id = s.create(&sample("Mismatch")).unwrap();
        let mut p = sample("Mismatch");
        p.id = "other-aaaaaa".to_string();
        assert!(matches!(
            s.update(&id, &p),
            Err(BrandPackError::IdMismatch { .. })
        ));
    }

    #[test]
    fn delete_missing_errors_and_existing_removes() {
        let (_tmp, s) = store();
        assert!(matches!(
            s.delete("none-aaaaaa"),
            Err(BrandPackError::NotFound(ref id)) if id == "none-aaaaaa"
        ));
        let id = s.create(&sample("Gone")).unwrap();
        s.delete(&id).unwrap();
        assert!(s.get(&id).is_none());
    }

    // ---- corruption ------------------------------------------------------

    #[test]
    fn corrupt_file_is_skipped_by_list_and_absent_from_get() {
        let (tmp, s) = store();
        let id = s.create(&sample("Good")).unwrap();
        let bad_id = "bad-json01";
        let dir = tmp.path().join("brand-packs");
        std::fs::write(dir.join(format!("{bad_id}.json")), b"{ not json").unwrap();

        let list = s.list().unwrap();
        assert_eq!(list.packs.len(), 1);
        assert_eq!(list.packs[0].id, id);
        assert_eq!(list.damaged, vec![bad_id.to_string()]);
        assert!(s.get(bad_id).is_none());
        assert!(matches!(
            s.get_checked(bad_id),
            Err(BrandPackError::Corrupt(_))
        ));
    }

    #[test]
    fn update_refuses_corrupt_file_and_preserves_original_bytes() {
        let (_tmp, s) = store();
        let id = s.create(&sample("Victim")).unwrap();
        let path = s.path_for(&id);
        let broken = b"{ this is broken json";
        std::fs::write(&path, broken).unwrap();

        let mut p = sample("Overwrite");
        p.id = id.clone();
        assert!(matches!(s.update(&id, &p), Err(BrandPackError::Corrupt(_))));
        assert_eq!(std::fs::read(&path).unwrap(), broken);
    }

    #[test]
    fn delete_can_remove_a_corrupt_file() {
        let (tmp, s) = store();
        let bad_id = "bad-del001";
        let dir = tmp.path().join("brand-packs");
        std::fs::write(dir.join(format!("{bad_id}.json")), b"garbage").unwrap();
        s.delete(bad_id).unwrap();
        assert!(!dir.join(format!("{bad_id}.json")).exists());
    }

    // ---- atomic write ----------------------------------------------------

    #[test]
    fn create_writes_parseable_json_atomically() {
        let (_tmp, s) = store();
        let id = s.create(&sample("Atomic")).unwrap();
        let bytes = std::fs::read(s.path_for(&id)).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["id"], serde_json::json!(id));
        assert_eq!(v["name"], serde_json::json!("Atomic"));
        // no temp files left behind
        let leftovers: Vec<_> = std::fs::read_dir(s.dir())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains("tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }
}
