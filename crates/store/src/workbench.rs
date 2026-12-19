//! CV-52 workbench archive — atomic write, `.bak` backup and raw-slot reads.
//!
//! Responsible for the byte-level storage of the desktop workbench archive:
//! writing the target through `crate::write_atomic` (same-dir temp + fsync +
//! rename + dir fsync), keeping exactly one previous full snapshot in `.bak`,
//! preserving a corrupt target in `.corrupt` on a repair write, and reading
//! both slots back as raw text for the caller to parse/hydrate.
//!
//! Not responsible for JSON parsing, schema version migration, type validation
//! or UI notices — those belong to the frozen `persist.ts` and to the frontend
//! `localSave.ts`. Keeping this crate at the byte level is why it can be tested
//! with a temp directory and no core, no Tauri runtime and no network.
//!
//! Exists so a crash at any write interruption point leaves either the complete
//! old archive or the complete new one, never a half-written file, and so a
//! damaged target can always be rolled back to a known-good snapshot.

use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::{write_atomic, AtomicWriteError};

/// Archive file name under the application config directory.
pub const ARCHIVE_FILE: &str = "crevv_workbench.json";
/// Single rolling backup — the previous *complete* archive.
pub const BACKUP_FILE: &str = "crevv_workbench.json.bak";
/// Corrupt target preserved for forensics when a repair write replaces it.
pub const CORRUPT_FILE: &str = "crevv_workbench.json.corrupt";

#[derive(Debug, Error)]
pub enum WorkbenchError {
    #[error("workbench archive io failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("workbench archive atomic write failed: {0}")]
    Atomic(#[from] AtomicWriteError),
}

/// Path of the main archive inside `dir`.
pub fn archive_path(dir: &Path) -> PathBuf {
    dir.join(ARCHIVE_FILE)
}

/// Path of the rolling backup inside `dir`.
pub fn backup_path(dir: &Path) -> PathBuf {
    dir.join(BACKUP_FILE)
}

/// Path of the preserved corrupt file inside `dir`.
pub fn corrupt_path(dir: &Path) -> PathBuf {
    dir.join(CORRUPT_FILE)
}

/// Write `bytes` as the current archive.
///
/// Order is hard (spec §3.2): back up the previous *complete* target first,
/// then atomically write the new target. `repair = true` is the recovery path:
/// the current target is known-damaged, so it is preserved as `.corrupt`, the
/// clean snapshot is written to `.bak` as well, and the damaged bytes are never
/// promoted into the backup slot.
pub fn write_archive(dir: &Path, bytes: &[u8], repair: bool) -> Result<(), WorkbenchError> {
    std::fs::create_dir_all(dir)?;
    let target = archive_path(dir);
    let backup = backup_path(dir);

    if target.exists() {
        let current = std::fs::read(&target)?;
        if repair {
            // Keep the damaged file for investigation, never back it up.
            write_atomic(&corrupt_path(dir), &current)?;
            write_atomic(&backup, bytes)?;
        } else {
            // The backup itself is written atomically so `.bak` is never a
            // half-written snapshot (INV-52-12).
            write_atomic(&backup, &current)?;
        }
    } else if repair {
        // No damaged target to preserve, but `.bak` must still be complete.
        write_atomic(&backup, bytes)?;
    }

    write_atomic(&target, bytes)?;
    Ok(())
}

/// Both raw archive slots. `None` means absent, unreadable or invalid UTF-8;
/// the caller treats that as a recoverable miss rather than an error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveSlots {
    pub main: Option<String>,
    pub backup: Option<String>,
}

/// Read the main file and `.bak` as raw text. Never throws: damaged bytes are
/// reported as `None` so the caller can fall back to the next slot.
pub fn read_archive(dir: &Path) -> ArchiveSlots {
    let read_slot = |path: PathBuf| -> Option<String> {
        std::fs::read(path)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
    };
    ArchiveSlots {
        main: read_slot(archive_path(dir)),
        backup: read_slot(backup_path(dir)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    fn slots(dir: &Path) -> (Option<String>, Option<String>) {
        let s = read_archive(dir);
        (s.main, s.backup)
    }

    #[test]
    fn first_write_creates_archive_without_backup() {
        let tmp = tempdir().unwrap();
        write_archive(tmp.path(), b"v1", false).unwrap();
        assert_eq!(slots(tmp.path()), (Some("v1".into()), None));
    }

    #[test]
    fn backup_is_always_the_previous_full_snapshot() {
        let tmp = tempdir().unwrap();
        write_archive(tmp.path(), b"first full snapshot", false).unwrap();
        write_archive(tmp.path(), b"second", false).unwrap();
        assert_eq!(
            slots(tmp.path()),
            (Some("second".into()), Some("first full snapshot".into()))
        );
        write_archive(tmp.path(), b"third", false).unwrap();
        assert_eq!(
            slots(tmp.path()),
            (Some("third".into()), Some("second".into()))
        );
    }

    #[test]
    fn replaced_content_is_never_appended_or_truncated() {
        let tmp = tempdir().unwrap();
        write_archive(tmp.path(), b"a much longer payload", false).unwrap();
        write_archive(tmp.path(), b"short", false).unwrap();
        assert_eq!(std::fs::read(archive_path(tmp.path())).unwrap(), b"short");
    }

    #[test]
    fn atomic_write_renames_over_target_not_in_place_overwrite() {
        // Mutation detector for M1: hold an open fd to the old target, then
        // write again. A temp+rename atomic write installs a NEW inode, so the
        // old fd still reads the ORIGINAL bytes; a direct std::fs::write
        // overwrites in place and the old fd sees the NEW bytes. This is the
        // defining semantic of atomic replacement and is deterministic on all
        // platforms (no chmod/inode-number/symlink-follow flakiness).
        use std::io::Read;
        let tmp = tempdir().unwrap();
        write_archive(tmp.path(), b"original", false).unwrap();
        let target = archive_path(tmp.path());
        let mut old_fd = std::fs::File::open(&target).unwrap();

        write_archive(tmp.path(), b"replacement", false).unwrap();

        let mut via_old_fd = Vec::new();
        old_fd.read_to_end(&mut via_old_fd).unwrap();
        // Old fd pinned to the replaced inode still sees the original bytes.
        assert_eq!(via_old_fd, b"original");
        // The path now resolves to the new inode with fresh bytes.
        assert_eq!(std::fs::read(&target).unwrap(), b"replacement");
        assert_eq!(std::fs::read(backup_path(tmp.path())).unwrap(), b"original");
    }

    #[test]
    fn repair_preserves_corrupt_target_and_never_baks_it_up() {
        let tmp = tempdir().unwrap();
        write_archive(tmp.path(), b"good-v1", false).unwrap();
        std::fs::write(archive_path(tmp.path()), b"{corrupt-half").unwrap();

        write_archive(tmp.path(), b"clean-v2", true).unwrap();
        assert_eq!(slots(tmp.path()), (Some("clean-v2".into()), Some("clean-v2".into())));
        assert_eq!(
            std::fs::read(corrupt_path(tmp.path())).unwrap(),
            b"{corrupt-half"
        );
    }

    #[test]
    fn invalid_utf8_slot_reads_as_none_not_an_error() {
        let tmp = tempdir().unwrap();
        std::fs::write(archive_path(tmp.path()), [0xff, 0xfe]).unwrap();
        std::fs::write(backup_path(tmp.path()), b"bak").unwrap();
        assert_eq!(slots(tmp.path()), (None, Some("bak".into())));
    }

    #[test]
    fn read_of_missing_directory_is_two_misses() {
        let tmp = tempdir().unwrap();
        assert_eq!(slots(&tmp.path().join("absent")), (None, None));
    }
}
