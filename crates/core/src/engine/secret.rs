//! Local encrypted secret file for api-engine keys (SPEC-CREATE-DRAFT-001
//! §3.7).
//!
//! Responsible for the exact on-disk contract, all five frozen items:
//! 1. AES-256-GCM with a scrypt-derived key (`N=2^17, r=8, p=1`, 16-byte
//!    salt, 32-byte derived key).
//! 2. The master secret is the user's passphrase — never system entropy —
//!    so the file stays recoverable across sessions.
//! 3. File permissions `0600`, parent directory `0700`, both stat-checked
//!    before any write.
//! 4. Atomic write: temp file, fsync, rename (via `crevv_store::write_atomic`).
//! 5. Rotation: re-running `engine.secret.set` re-encrypts with the new
//!    passphrase and atomically replaces the old file; `keyRef` is unchanged.
//!
//! File layout: `salt(16B) || nonce(12B) || AES-GCM(key_len(u32 LE) || key)`
//! where the ciphertext carries the 16-byte GCM tag. Plaintext key never
//! appears in any response, error, log, or persisted config — this module
//! returns only success booleans and `keyRef` strings.

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use scrypt::scrypt;

use crevv_store::write_atomic;

/// scrypt cost parameters, frozen by SPEC §3.7 item 1: `N=2^17, r=8, p=1`.
const SCRYPT_LOG_N: u8 = 17;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
/// Frozen derived-key length (32 bytes) and salt/nonce sizes.
const KEY_LEN: usize = 32;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
/// Length prefix before the key plaintext inside the ciphertext.
const LEN_PREFIX_LEN: usize = 4;

/// Byte length of a persisted secret file.
pub const SECRET_FILE_LEN: usize = SALT_LEN + NONCE_LEN + LEN_PREFIX_LEN + KEY_LEN + 16;

/// Errors from the secret store. Every variant renders a message safe to
/// surface; none ever embeds key material or the passphrase.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SecretError {
    #[error("Invalid directory permissions: {path} has mode {actual:o}, expected {required:o}")]
    BadPermission {
        path: String,
        actual: u32,
        required: u32,
    },
    #[error("Invalid engine ID: cannot be empty or contain path separators")]
    BadEngineId,
    #[error("Encryption failed; secret file was not written")]
    EncryptFailed,
    #[error("Failed to read secret file")]
    ReadFailed,
    #[error("Secret file is corrupted or passphrase is incorrect")]
    CorruptedOrWrongPassphrase,
}

/// Where the key directory lives. Overridable for tests and for the
/// sandboxed dev data layout; default is `~/.crevv/keys`.
#[derive(Debug, Clone)]
pub struct KeyRoot {
    dir: PathBuf,
}

impl KeyRoot {
    pub fn home() -> Self {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"));
        Self {
            dir: home.join(".crevv").join("keys"),
        }
    }

    pub fn under(base: impl Into<PathBuf>) -> Self {
        Self { dir: base.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn file_path(&self, engine_id: &str) -> PathBuf {
        self.dir.join(format!("{engine_id}.key"))
    }
}

/// The `keyRef` string persisted by `engine.config.save` — a reference only,
/// never the key itself.
pub fn key_ref_for(engine_id: &str) -> String {
    format!("file://~/.crevv/keys/{engine_id}.key")
}

fn ring_or_system_random(buf: &mut [u8]) {
    // OS CSPRNG via getrandom(2)/getentropy(2); a failure here must not
    // silently produce predictable salts, so it aborts the write.
    getrandom::fill(buf).expect("no secure random source available");
}

fn scrypt_params() -> scrypt::Params {
    // Frozen parameters cannot be invalid by construction.
    scrypt::Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P).expect("frozen scrypt parameters")
}

fn derive_key(passphrase: &[u8], salt: &[u8]) -> [u8; KEY_LEN] {
    let mut out = [0u8; KEY_LEN];
    scrypt(passphrase, salt, &scrypt_params(), &mut out).expect("32-byte scrypt output");
    out
}

fn validate_engine_id(engine_id: &str) -> Result<(), SecretError> {
    if engine_id.trim().is_empty()
        || engine_id.contains('/')
        || engine_id.contains('\\')
        || engine_id.contains("..")
        || engine_id.contains('\0')
    {
        return Err(SecretError::BadEngineId);
    }
    Ok(())
}

/// Store (or rotate) the api-engine key for `engine_id`, encrypting it with
/// `passphrase` per the §3.7 contract. Returns the `keyRef` string on
/// success. The plaintext key and passphrase are consumed by this call and
/// never returned, logged, or persisted outside the encrypted file.
pub fn store_key(
    key_root: &KeyRoot,
    engine_id: &str,
    passphrase: &str,
    key: &[u8],
) -> Result<String, SecretError> {
    validate_engine_id(engine_id)?;
    let dir = key_root.dir();
    #[cfg(unix)]
    let existed = dir.is_dir();
    std::fs::create_dir_all(dir).map_err(|_| SecretError::EncryptFailed)?;

    // Item 3: the key directory must be 0700 before any write. A directory
    // we just created (or inherited from a permissive umask) is tightened to
    // 0700 first; one that stays group/world-accessible after that is a real
    // error, not something to write into.
    //
    // Windows has no POSIX mode bits; the directory inherits the ACL of the
    // user profile, so the 0700 setup and stat check are skipped there rather
    // than failing the write.
    #[cfg(unix)]
    {
        if !existed {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| SecretError::EncryptFailed)?;
        }
        let dir_mode = std::fs::metadata(dir)
            .map_err(|_| SecretError::EncryptFailed)?
            .permissions()
            .mode()
            & 0o777;
        if dir_mode & 0o077 != 0 {
            return Err(SecretError::BadPermission {
                path: dir.display().to_string(),
                actual: dir_mode,
                required: 0o700,
            });
        }
    }

    // Item 1: fresh salt + nonce per write, scrypt-derive the AES key.
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    ring_or_system_random(&mut salt);
    ring_or_system_random(&mut nonce_bytes);
    let derived = derive_key(passphrase.as_bytes(), &salt);

    let cipher = Aes256Gcm::new((&derived).into());
    let mut plaintext = Vec::with_capacity(LEN_PREFIX_LEN + key.len());
    plaintext.extend_from_slice(&(key.len() as u32).to_le_bytes());
    plaintext.extend_from_slice(key);
    let ciphertext = cipher
        .encrypt(
            (&nonce_bytes).into(),
            Payload {
                msg: &plaintext,
                aad: engine_id.as_bytes(),
            },
        )
        .map_err(|_| SecretError::EncryptFailed)?;

    let mut blob = Vec::with_capacity(SECRET_FILE_LEN);
    blob.extend_from_slice(&salt);
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&ciphertext);

    // Item 4: atomic temp-fsync-rename write, then pin the file to 0600.
    let path = key_root.file_path(engine_id);
    write_atomic(&path, &blob).map_err(|_| SecretError::EncryptFailed)?;
    // Windows has no POSIX mode bits; the file inherits the ACL of the user
    // profile, so the 0600 setup and stat check are skipped there.
    #[cfg(unix)]
    {
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| SecretError::EncryptFailed)?;
        let mode = std::fs::metadata(&path)
            .map_err(|_| SecretError::EncryptFailed)?
            .permissions()
            .mode()
            & 0o777;
        if mode != 0o600 {
            return Err(SecretError::BadPermission {
                path: path.display().to_string(),
                actual: mode,
                required: 0o600,
            });
        }
    }

    Ok(key_ref_for(engine_id))
}

/// Load the api-engine key for `engine_id`, decrypting with `passphrase`.
/// Returns the plaintext key only to the caller in-process.
pub fn load_key(
    key_root: &KeyRoot,
    engine_id: &str,
    passphrase: &str,
) -> Result<Vec<u8>, SecretError> {
    validate_engine_id(engine_id)?;
    let path = key_root.file_path(engine_id);
    let blob = std::fs::read(&path).map_err(|_| SecretError::ReadFailed)?;
    if blob.len() < SALT_LEN + NONCE_LEN + LEN_PREFIX_LEN + 16 {
        return Err(SecretError::CorruptedOrWrongPassphrase);
    }
    let salt = &blob[..SALT_LEN];
    let nonce_bytes: [u8; NONCE_LEN] = blob[SALT_LEN..SALT_LEN + NONCE_LEN]
        .try_into()
        .map_err(|_| SecretError::CorruptedOrWrongPassphrase)?;
    let ciphertext = &blob[SALT_LEN + NONCE_LEN..];

    let derived = derive_key(passphrase.as_bytes(), salt);
    let cipher = Aes256Gcm::new((&derived).into());
    let plaintext = cipher
        .decrypt(
            (&nonce_bytes).into(),
            Payload {
                msg: ciphertext,
                aad: engine_id.as_bytes(),
            },
        )
        .map_err(|_| SecretError::CorruptedOrWrongPassphrase)?;
    if plaintext.len() < LEN_PREFIX_LEN {
        return Err(SecretError::CorruptedOrWrongPassphrase);
    }
    let key_len =
        u32::from_le_bytes(plaintext[..LEN_PREFIX_LEN].try_into().expect("4 bytes")) as usize;
    if key_len != plaintext.len() - LEN_PREFIX_LEN || key_len == 0 {
        return Err(SecretError::CorruptedOrWrongPassphrase);
    }
    Ok(plaintext[LEN_PREFIX_LEN..].to_vec())
}

/// Whether a secret file exists for `engine_id` (used by `engine.list` to
/// report `key_configured` without ever reading the key).
pub fn has_key(key_root: &KeyRoot, engine_id: &str) -> bool {
    key_root.file_path(engine_id).is_file()
}

/// Remove the encrypted secret file for `engine_id` if it exists.
/// Returns `Ok(true)` when a file was deleted, `Ok(false)` when none existed.
pub fn delete_key(key_root: &KeyRoot, engine_id: &str) -> Result<bool, SecretError> {
    validate_engine_id(engine_id)?;
    let path = key_root.file_path(engine_id);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(SecretError::ReadFailed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const PASSPHRASE: &str = "correct horse battery staple";
    const CANARY_KEY: &str = "sk-canary-canary-canary-0123456789";

    #[test]
    fn store_then_load_round_trips_the_key() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        let key_ref = store_key(&root, "e-openai", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        assert_eq!(key_ref, "file://~/.crevv/keys/e-openai.key");
        let loaded = load_key(&root, "e-openai", PASSPHRASE).unwrap();
        assert_eq!(loaded, CANARY_KEY.as_bytes());
    }

    #[test]
    fn file_layout_is_salt_nonce_ciphertext_at_frozen_lengths() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        store_key(&root, "e", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        let blob = std::fs::read(root.file_path("e")).unwrap();
        assert_eq!(
            blob.len(),
            SALT_LEN + NONCE_LEN + LEN_PREFIX_LEN + CANARY_KEY.len() + 16
        );
        // Two stores of the same key must differ (fresh salt + nonce each).
        store_key(&root, "e2", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        let blob2 = std::fs::read(root.file_path("e2")).unwrap();
        assert_ne!(blob[..SALT_LEN], blob2[..SALT_LEN]);
        assert_ne!(
            blob[SALT_LEN..SALT_LEN + NONCE_LEN],
            blob2[SALT_LEN..SALT_LEN + NONCE_LEN]
        );
    }

    #[test]
    fn rotation_replaces_file_and_keeps_key_ref_stable() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        let ref1 = store_key(&root, "e", PASSPHRASE, b"first-key").unwrap();
        let ref2 = store_key(&root, "e", "new passphrase!", b"rotated-key").unwrap();
        assert_eq!(ref1, ref2);
        assert_eq!(
            load_key(&root, "e", "new passphrase!").unwrap(),
            b"rotated-key"
        );
        // Old passphrase no longer decrypts (file was fully replaced).
        assert_eq!(
            load_key(&root, "e", PASSPHRASE).unwrap_err(),
            SecretError::CorruptedOrWrongPassphrase
        );
    }

    #[test]
    fn wrong_passphrase_never_decrypts() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        store_key(&root, "e", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        assert_eq!(
            load_key(&root, "e", "wrong passphrase").unwrap_err(),
            SecretError::CorruptedOrWrongPassphrase
        );
    }

    #[cfg(unix)]
    #[test]
    fn file_and_dir_permissions_are_enforced() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        store_key(&root, "e", PASSPHRASE, b"k").unwrap();
        let file_mode = std::fs::metadata(root.file_path("e"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let dir_mode = std::fs::metadata(root.dir()).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600);
        assert_eq!(dir_mode, 0o700);
    }

    #[cfg(unix)]
    #[test]
    fn group_readable_directory_is_refused() {
        let tmp = tempdir().unwrap();
        let dir = tmp.path().join("keys");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o750)).unwrap();
        let root = KeyRoot::under(dir);
        let err = store_key(&root, "e", PASSPHRASE, b"k").unwrap_err();
        assert!(
            matches!(
                err,
                SecretError::BadPermission {
                    actual: 0o750,
                    required: 0o700,
                    ..
                }
            ),
            "got {err:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn fresh_directory_from_permissive_umask_is_tightened() {
        let tmp = tempdir().unwrap();
        // Not pre-created: store_key must create it and tighten it to 0700
        // regardless of the process umask.
        let root = KeyRoot::under(tmp.path().join("fresh"));
        store_key(&root, "e", PASSPHRASE, b"k").unwrap();
        let mode = std::fs::metadata(root.dir()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[cfg(not(unix))]
    #[test]
    fn store_and_load_skip_posix_mode_checks() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        store_key(&root, "e", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        let loaded = load_key(&root, "e", PASSPHRASE).unwrap();
        assert_eq!(loaded, CANARY_KEY.as_bytes());
    }

    #[test]
    fn engine_id_path_traversal_is_rejected() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        for bad in ["", "../escape", "a/b", "a\\b", "..", "a..b"] {
            assert!(
                matches!(
                    store_key(&root, bad, PASSPHRASE, b"k"),
                    Err(SecretError::BadEngineId)
                ),
                "engine id {bad:?} must be rejected"
            );
        }
    }

    #[test]
    fn truncated_or_tampered_file_is_rejected() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        store_key(&root, "e", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        let path = root.file_path("e");
        let mut blob = std::fs::read(&path).unwrap();
        blob.truncate(SALT_LEN + NONCE_LEN + 4);
        std::fs::write(&path, &blob).unwrap();
        assert_eq!(
            load_key(&root, "e", PASSPHRASE).unwrap_err(),
            SecretError::CorruptedOrWrongPassphrase
        );
    }

    #[test]
    fn stored_file_and_errors_never_contain_key_material() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        let _ = store_key(&root, "e", PASSPHRASE, CANARY_KEY.as_bytes()).unwrap();
        // The raw bytes on disk must not contain the plaintext key.
        let blob = std::fs::read(root.file_path("e")).unwrap();
        assert!(!windows_or_plain_contains(&blob, CANARY_KEY.as_bytes()));
        // Error strings never embed key material either.
        let err = load_key(&root, "e", "nope").unwrap_err().to_string();
        assert!(!err.contains(CANARY_KEY));
        assert!(!err.contains(PASSPHRASE));
    }

    fn windows_or_plain_contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn has_key_reports_presence_without_reading() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        assert!(!has_key(&root, "e"));
        store_key(&root, "e", PASSPHRASE, b"k").unwrap();
        assert!(has_key(&root, "e"));
    }

    #[test]
    fn no_temp_files_left_behind_after_store() {
        let tmp = tempdir().unwrap();
        let root = KeyRoot::under(tmp.path().join("keys"));
        store_key(&root, "e", PASSPHRASE, b"k").unwrap();
        let entries: Vec<_> = std::fs::read_dir(root.dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["e.key".to_string()]);
    }
}
