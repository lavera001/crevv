//! Cross-platform OS credential storage for engine API keys (CV-36, L1).
//!
//! Backed by the `keyring` crate's `v1` feature, which selects the platform
//! store automatically: macOS Keychain, Windows Credential Manager, and
//! Linux Secret Service (via zbus). Secrets live only in the OS store —
//! never in a plaintext file, never in a log line.
//!
//! Boundary (CV-37 T2a anti-collision): this module owns nothing but the
//! OS-store round-trip. It does not read config files, does not know about
//! `engine.*` / `draft.*` routing, and is not wired into `dispatch`.
//! Callers pass a `key_ref` (the credential account name) and get a
//! [`SecretString`] back; the plaintext is never formatted, logged, or
//! included in an error message by this module.
//!
//! Error policy: `keyring::Error::NoEntry` (never set, or already deleted)
//! maps to [`KeyringError::NotFound`]. Every other backend failure maps to
//! [`KeyringError::Backend`] with a fixed message — the backend's own error
//! text is deliberately discarded because platform errors can echo the
//! credential specifiers or store internals.

use std::fmt;

/// Service name registered in every OS credential store. One service for
/// the whole app; the per-engine distinction rides in the account name
/// ([`KeyringStore::set`] / [`KeyringStore::get`] take the `key_ref`).
pub const SERVICE: &str = "crevv";

/// Errors surfaced by this module. Neither variant carries the secret or
/// the backend's raw error text, so formatting an error (or a `Debug` of
/// any value that contains one) can never leak a key.
#[derive(Debug, thiserror::Error)]
pub enum KeyringError {
    /// No credential exists for this `key_ref` (never set, or deleted).
    #[error("no stored secret for key ref")]
    NotFound,
    /// The platform credential store itself failed (locked, unavailable,
    /// unsupported platform, ...). The detail is intentionally generic.
    #[error("credential store unavailable")]
    Backend,
}

impl From<keyring::Error> for KeyringError {
    fn from(err: keyring::Error) -> Self {
        match err {
            keyring::Error::NoEntry => KeyringError::NotFound,
            _ => KeyringError::Backend,
        }
    }
}

/// A secret string that refuses to reveal itself through formatting.
///
/// `Debug` prints a fixed mask, `Display` is not implemented, and the
/// value is only reachable through [`SecretString::expose`]. Dropping it
/// zeroizes the backing buffer on a best-effort basis.
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The one deliberate way to read the plaintext (e.g. to build an
    /// `Authorization` header). Callers must not log the returned `&str`.
    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretString(***)")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        // Best-effort scrub of the heap buffer before it is freed.
        // SAFETY: `self.0` is a valid `String`; overwriting its bytes
        // with zeroes keeps it valid UTF-8 (NUL is valid UTF-8).
        unsafe {
            let bytes = self.0.as_bytes_mut();
            bytes.fill(0);
        }
    }
}

impl PartialEq for SecretString {
    fn eq(&self, other: &Self) -> bool {
        // Note: not constant-time. Equality is only used by tests and by
        // "did the stored value change" round-trip checks, never to
        // compare against attacker-controlled input.
        self.0 == other.0
    }
}

impl Eq for SecretString {}

/// The store seam. Production code uses [`OsKeyringStore`]; unit tests use
/// an in-memory fake so CI never touches a real keychain (headless Linux
/// has no Secret Service, and a real macOS keychain prompt would hang CI).
pub trait KeyringStore {
    /// Store `secret` under `key_ref`, overwriting any previous value.
    fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError>;
    /// Fetch the secret stored under `key_ref`.
    fn get(&self, key_ref: &str) -> Result<SecretString, KeyringError>;
    /// Remove the secret stored under `key_ref`. Deleting a missing entry
    /// is success (idempotent), matching `draft.delete` semantics.
    fn delete(&self, key_ref: &str) -> Result<(), KeyringError>;
}

/// Production store: the OS credential store via the `keyring` crate.
#[derive(Debug, Default)]
pub struct OsKeyringStore;

fn entry_for(key_ref: &str) -> Result<keyring::Entry, KeyringError> {
    // A blank account name would silently address a shared/empty slot on
    // some platforms; refuse it before it reaches the OS store.
    if key_ref.trim().is_empty() {
        return Err(KeyringError::Backend);
    }
    keyring::Entry::new(SERVICE, key_ref).map_err(KeyringError::from)
}

impl KeyringStore for OsKeyringStore {
    fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError> {
        entry_for(key_ref)?.set_password(secret.expose())?;
        Ok(())
    }

    fn get(&self, key_ref: &str) -> Result<SecretString, KeyringError> {
        let value = entry_for(key_ref)?.get_password()?;
        Ok(SecretString::new(value))
    }

    fn delete(&self, key_ref: &str) -> Result<(), KeyringError> {
        match entry_for(key_ref)?.delete_credential() {
            Ok(()) => Ok(()),
            // Already gone (or never set): the caller's goal state holds.
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(KeyringError::from(err)),
        }
    }
}

/// Convenience constructor for the production store.
pub fn os_store() -> OsKeyringStore {
    OsKeyringStore
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    const CANARY: &str = "sk-canary-CV36-do-not-print";

    /// In-memory fake: same contract as the OS store, no keychain touched.
    /// Also lets tests inject a backend failure on demand.
    #[derive(Default)]
    struct FakeStore {
        values: Mutex<HashMap<String, String>>,
        fail_next: Mutex<bool>,
    }

    impl FakeStore {
        fn failing() -> Self {
            Self {
                values: Mutex::new(HashMap::new()),
                fail_next: Mutex::new(true),
            }
        }
        fn check_fail(&self) -> Result<(), KeyringError> {
            let mut fail = self.fail_next.lock().unwrap();
            if *fail {
                *fail = false;
                return Err(KeyringError::Backend);
            }
            Ok(())
        }
    }

    impl KeyringStore for FakeStore {
        fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError> {
            self.check_fail()?;
            self.values
                .lock()
                .unwrap()
                .insert(key_ref.to_string(), secret.expose().to_string());
            Ok(())
        }
        fn get(&self, key_ref: &str) -> Result<SecretString, KeyringError> {
            self.check_fail()?;
            self.values
                .lock()
                .unwrap()
                .get(key_ref)
                .map(SecretString::new)
                .ok_or(KeyringError::NotFound)
        }
        fn delete(&self, key_ref: &str) -> Result<(), KeyringError> {
            self.check_fail()?;
            self.values.lock().unwrap().remove(key_ref);
            Ok(())
        }
    }

    #[test]
    fn set_get_delete_roundtrip() {
        let store = FakeStore::default();
        store.set("engine-a", &SecretString::new(CANARY)).unwrap();
        let got = store.get("engine-a").unwrap();
        assert_eq!(got.expose(), CANARY);
        store.delete("engine-a").unwrap();
        assert!(matches!(store.get("engine-a"), Err(KeyringError::NotFound)));
    }

    #[test]
    fn get_missing_is_not_found() {
        let store = FakeStore::default();
        assert!(matches!(
            store.get("never-set"),
            Err(KeyringError::NotFound)
        ));
    }

    #[test]
    fn overwrite_replaces_value() {
        let store = FakeStore::default();
        store.set("k", &SecretString::new("first")).unwrap();
        store.set("k", &SecretString::new("second")).unwrap();
        assert_eq!(store.get("k").unwrap().expose(), "second");
    }

    #[test]
    fn delete_missing_is_idempotent() {
        let store = FakeStore::default();
        store.delete("never-set").unwrap();
        store.delete("never-set").unwrap();
    }

    #[test]
    #[ignore = "reaches the OS store; run explicitly on a desktop session"]
    fn os_delete_missing_entry_is_ok() {
        // The idempotent-delete contract lives in `OsKeyringStore::delete`
        // (it swallows `NoEntry`); pin it here. A unique account name per
        // run keeps this off any real credential, and `Entry::new` on a
        // missing slot does not prompt on macOS.
        let store = OsKeyringStore;
        let account = format!("cv36-delete-missing-{}", std::process::id());
        store.delete(&account).unwrap();
    }

    #[test]
    fn backend_error_never_echoes_secret() {
        let store = FakeStore::failing();
        let err = store.set("k", &SecretString::new(CANARY)).unwrap_err();
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains(CANARY), "error text leaked the secret");
        assert!(matches!(err, KeyringError::Backend));
    }

    #[test]
    fn debug_redacts_secret() {
        let secret = SecretString::new(CANARY);
        let shown = format!("{secret:?}");
        assert_eq!(shown, "SecretString(***)");
        assert!(!shown.contains(CANARY));
    }

    #[test]
    #[ignore = "reaches the OS store; run explicitly on a desktop session"]
    fn blank_key_ref_is_rejected_before_store() {
        // Exercise the OS-store guard without touching a real keychain:
        // the blank check runs before Entry::new, so this is safe anywhere.
        let store = OsKeyringStore;
        assert!(matches!(store.get("   "), Err(KeyringError::Backend)));
        assert!(matches!(
            store.set("", &SecretString::new(CANARY)),
            Err(KeyringError::Backend)
        ));
        assert!(matches!(store.delete(""), Err(KeyringError::Backend)));
    }

    #[test]
    fn error_mapping_no_entry_is_not_found_others_are_backend() {
        assert!(matches!(
            KeyringError::from(keyring::Error::NoEntry),
            KeyringError::NotFound
        ));
        assert!(matches!(
            KeyringError::from(keyring::Error::NoDefaultStore),
            KeyringError::Backend
        ));
        assert!(matches!(
            KeyringError::from(keyring::Error::Invalid(
                "platform".into(),
                "unsupported".into()
            )),
            KeyringError::Backend
        ));
        // The generic backend message must not echo backend detail (the
        // Invalid value above contains sentinel words that must not show).
        let shown = format!(
            "{}",
            KeyringError::from(keyring::Error::Invalid(
                "platform".into(),
                "unsupported".into()
            ))
        );
        assert!(!shown.contains("unsupported"));
        assert!(!shown.contains("platform"));
    }

    /// Real OS-store round-trip. Ignored by default because it touches the
    /// developer's actual keychain; run explicitly with:
    /// `cargo test -p crevv-core --lib keyring:: -- --ignored --nocapture`
    #[test]
    #[ignore = "reaches the OS store; run explicitly on a desktop session"]
    fn os_store_roundtrip_real_keychain() {
        let store = OsKeyringStore;
        let account = format!("cv36-probe-{}", std::process::id());
        let _ = store.delete(&account); // clean slate, ignore result
        store.set(&account, &SecretString::new(CANARY)).unwrap();
        assert_eq!(store.get(&account).unwrap().expose(), CANARY);
        store.delete(&account).unwrap();
        assert!(matches!(store.get(&account), Err(KeyringError::NotFound)));
        store.delete(&account).unwrap(); // second delete: still Ok
    }
}
