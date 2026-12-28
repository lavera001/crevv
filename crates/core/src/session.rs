//! M4 social session state (CV-68).
//!
//! Owns the token pair returned by `createSession` / `refreshSession` and its
//! single-secret round-trip through [`KeyringStore`]. Deliberately pure with
//! respect to I/O: every network call goes through an injected
//! [`crate::publish::XrpcTransport`] and every credential store through
//! [`KeyringStore`], so CI never touches a real keychain or a real endpoint.
//!
//! Security boundary (spec v0.3 C2/C3/INV-2/INV-3):
//! - The app password is used exactly once, in memory, as `createSession`
//!   input, then dropped (its `SecretString` zeroes the buffer on Drop). It is
//!   never serialized, stored, logged, or echoed in an error.
//! - The whole token pair is serialized to one JSON value and stored as a
//!   single [`SecretString`] under a stable account key. There is no KEK,
//!   ciphertext file, AEAD nonce, or plaintext downgrade path.
//! - No error variant carries the password, a token, or backend detail.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::keyring::{KeyringError, KeyringStore, SecretString};
use crate::publish::{
    guarded_call, validate_bluesky_endpoint, HttpVerb, XrpcCall, XrpcFailure, XrpcTransport,
};

/// Stable keyring account for the Bluesky token pair. Chosen here (P-3 lets
/// the implementation card lock the constant). Never contains a credential.
pub const SESSION_KEY_REF: &str = "session:bluesky";

/// Errors from session operations. Fixed messages only: no secret, no backend
/// detail, no endpoint echo (spec C9 / AC-PUB-8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionError {
    /// The configured endpoint failed the official-host/HTTPS guard before
    /// any dial (spec C1 / AC-PUB-1).
    EndpointRejected,
    /// No stored session, or a stored value that failed to parse.
    NoSession,
    /// `createSession` refused the credentials (401 / InvalidRequest).
    AuthRejected,
    /// `refreshSession` failed; the only safe next step is a manual re-auth.
    ManualReauth,
    /// Remote endpoint could not be reached due to a network or server fault.
    Unreachable,
    /// The credential store was unavailable; never fall back to a file.
    StoreUnavailable,
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let msg = match self {
            SessionError::EndpointRejected => "Connection endpoint is not allowed",
            SessionError::NoSession => "No saved sign-in session",
            SessionError::AuthRejected => "Invalid sign-in credentials",
            SessionError::ManualReauth => "Session expired. Please reconnect",
            SessionError::Unreachable => "Cannot reach Bluesky right now. Check your connection and try again.",
            SessionError::StoreUnavailable => "Credential store unavailable. Please try again later",
        };
        f.write_str(msg)
    }
}

/// Serialization shape stored in the keyring as one JSON secret. Field names
/// are stable; no password field exists, by construction.
#[derive(Serialize, Deserialize)]
struct StoredTokens {
    access_jwt: String,
    refresh_jwt: String,
    did: String,
    handle: String,
}

/// In-memory token pair. Both JWTs are [`SecretString`]s: masked `Debug`, no
/// `Display`, zeroized on Drop. `did` / `handle` are non-secret identifiers.
pub struct SessionTokens {
    access_jwt: SecretString,
    refresh_jwt: SecretString,
    pub did: String,
    pub handle: String,
}

impl SessionTokens {
    /// Build from the four fields returned by `createSession` / `refreshSession`.
    /// Empty JWTs are rejected so a malformed success can never be stored.
    pub fn new(
        access_jwt: impl Into<String>,
        refresh_jwt: impl Into<String>,
        did: impl Into<String>,
        handle: impl Into<String>,
    ) -> Result<Self, SessionError> {
        let access_jwt = SecretString::new(access_jwt);
        let refresh_jwt = SecretString::new(refresh_jwt);
        if access_jwt.is_empty() || refresh_jwt.is_empty() {
            return Err(SessionError::NoSession);
        }
        Ok(Self {
            access_jwt,
            refresh_jwt,
            did: did.into(),
            handle: handle.into(),
        })
    }

    /// Authorization value for resource/repo calls (`getSession`,
    /// `createRecord`, `deleteRecord`, `getRecord`). Uses the access JWT only.
    pub fn access_authorization(&self) -> String {
        format!("Bearer {}", self.access_jwt.expose())
    }

    /// Authorization value for `refreshSession` / `deleteSession`. Uses the
    /// refresh JWT only (spec C4 / INV-9).
    pub fn refresh_authorization(&self) -> String {
        format!("Bearer {}", self.refresh_jwt.expose())
    }

    /// Serialize the pair into one JSON secret for the keyring.
    pub fn to_secret(&self) -> SecretString {
        let stored = StoredTokens {
            access_jwt: self.access_jwt.expose().to_string(),
            refresh_jwt: self.refresh_jwt.expose().to_string(),
            did: self.did.clone(),
            handle: self.handle.clone(),
        };
        // Serialization of a plain struct of Strings cannot fail.
        SecretString::new(serde_json::to_string(&stored).expect("stored tokens serialize"))
    }

    /// Parse a stored secret back into a pair. A record missing either JWT is
    /// treated as no usable session (never partially restored).
    pub fn from_secret(secret: &SecretString) -> Result<Self, SessionError> {
        let stored: StoredTokens = serde_json::from_str(secret.expose())
            .map_err(|_| SessionError::NoSession)?;
        Self::new(stored.access_jwt, stored.refresh_jwt, stored.did, stored.handle)
    }
}

impl fmt::Debug for SessionTokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionTokens")
            .field("access_jwt", &self.access_jwt)
            .field("refresh_jwt", &self.refresh_jwt)
            .field("did", &self.did)
            .field("handle", &self.handle)
            .finish()
    }
}

/// Persist the whole pair under [`SESSION_KEY_REF`] (atomic single write).
pub fn store_session<S: KeyringStore>(
    store: &S,
    tokens: &SessionTokens,
) -> Result<(), SessionError> {
    store
        .set(SESSION_KEY_REF, &tokens.to_secret())
        .map_err(|_| SessionError::StoreUnavailable)
}

/// Load the pair from the keyring. `NotFound` maps to `None` (not an error):
/// a cold-but-configured state is `logged_out`, never `unreachable`.
pub fn load_session<S: KeyringStore>(store: &S) -> Result<Option<SessionTokens>, SessionError> {
    match store.get(SESSION_KEY_REF) {
        Ok(secret) => SessionTokens::from_secret(&secret).map(Some),
        Err(KeyringError::NotFound) => Ok(None),
        Err(KeyringError::Backend) => Err(SessionError::StoreUnavailable),
    }
}

/// Clear the stored pair (idempotent). Used by disconnect.
pub fn clear_session<S: KeyringStore>(store: &S) -> Result<(), SessionError> {
    store
        .delete(SESSION_KEY_REF)
        .map_err(|_| SessionError::StoreUnavailable)
}

fn read_jwt(value: &serde_json::Value, key: &str) -> Option<String> {
    value.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

/// Explicit connect: exactly one `createSession` call, using the app password
/// once, then persisting the returned pair as a single keyring secret.
///
/// `base_url` is validated before any dial (fail-closed, spec C1). The password
/// never leaves this function's stack in a persisted form.
pub fn connect<T: XrpcTransport, S: KeyringStore>(
    transport: &mut T,
    store: &S,
    base_url: &str,
    identifier: &str,
    app_password: &SecretString,
) -> Result<SessionTokens, SessionError> {
    validate_bluesky_endpoint(base_url).map_err(|_| SessionError::EndpointRejected)?;
    let body = serde_json::json!({
        "identifier": identifier,
        "password": app_password.expose(),
    });
    let call = XrpcCall {
        nsid: "com.atproto.server.createSession",
        verb: HttpVerb::Post,
        auth: None,
        query: None,
        body: Some(body),
    };
    let value = guarded_call(transport, base_url, call).map_err(classify_auth_error)?;
    let tokens = SessionTokens::new(
        read_jwt(&value, "accessJwt").ok_or(SessionError::AuthRejected)?,
        read_jwt(&value, "refreshJwt").ok_or(SessionError::AuthRejected)?,
        read_jwt(&value, "did").ok_or(SessionError::AuthRejected)?,
        read_jwt(&value, "handle").ok_or(SessionError::AuthRejected)?,
    )?;
    store_session(store, &tokens)?;
    Ok(tokens)
}

/// Refresh the pair with `refreshSession`, authenticated by the refresh JWT.
/// On success the new pair atomically replaces the old one in the keyring.
pub fn refresh<T: XrpcTransport, S: KeyringStore>(
    transport: &mut T,
    store: &S,
    base_url: &str,
    current: &SessionTokens,
) -> Result<SessionTokens, SessionError> {
    let call = XrpcCall {
        nsid: "com.atproto.server.refreshSession",
        verb: HttpVerb::Post,
        auth: Some(current.refresh_authorization()),
        query: None,
        body: None,
    };
    let value = guarded_call(transport, base_url, call).map_err(|_| SessionError::ManualReauth)?;
    let tokens = SessionTokens::new(
        read_jwt(&value, "accessJwt").ok_or(SessionError::ManualReauth)?,
        read_jwt(&value, "refreshJwt").unwrap_or_else(|| current.refresh_jwt.expose().to_string()),
        read_jwt(&value, "did").unwrap_or_else(|| current.did.clone()),
        read_jwt(&value, "handle").unwrap_or_else(|| current.handle.clone()),
    )?;
    store_session(store, &tokens)?;
    Ok(tokens)
}

/// Disconnect: `deleteSession` with the refresh JWT, then clear the keyring.
/// A failed remote delete still clears the local pair (best-effort logout).
pub fn disconnect<T: XrpcTransport, S: KeyringStore>(
    transport: &mut T,
    store: &S,
    base_url: &str,
    current: &SessionTokens,
) -> Result<(), SessionError> {
    let _ = disconnect_reporting(transport, store, base_url, current)?;
    Ok(())
}

/// Same as [`disconnect`], returning whether the remote `deleteSession` call
/// succeeded. The local keyring entry is always cleared even on remote failure.
pub fn disconnect_reporting<T: XrpcTransport, S: KeyringStore>(
    transport: &mut T,
    store: &S,
    base_url: &str,
    current: &SessionTokens,
) -> Result<bool, SessionError> {
    let call = XrpcCall {
        nsid: "com.atproto.server.deleteSession",
        verb: HttpVerb::Post,
        auth: Some(current.refresh_authorization()),
        query: None,
        body: None,
    };
    let remote_deleted = guarded_call(transport, base_url, call).is_ok();
    clear_session(store)?;
    Ok(remote_deleted)
}

/// Map a `createSession` transport failure to a fixed, non-echoing error.
fn classify_auth_error(err: XrpcFailure) -> SessionError {
    match err.error.as_str() {
        "InvalidRequest" | "AuthenticationRequired" | "AccountTakenDown" => {
            SessionError::AuthRejected
        }
        _ => match err.fault {
            crate::publish::TransportFault::Dial
            | crate::publish::TransportFault::Timeout
            | crate::publish::TransportFault::Disconnect
            | crate::publish::TransportFault::BodyRead
            | crate::publish::TransportFault::Server
            | crate::publish::TransportFault::Rejected => SessionError::Unreachable,
            crate::publish::TransportFault::Protocol => SessionError::ManualReauth,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tokens() -> SessionTokens {
        SessionTokens::new("access-canary", "refresh-canary", "did:plc:x", "alice.bsky.social")
            .unwrap()
    }

    #[test]
    fn to_secret_roundtrip_and_password_absent() {
        let secret = tokens().to_secret();
        let back = SessionTokens::from_secret(&secret).unwrap();
        assert_eq!(back.access_authorization(), "Bearer access-canary");
        assert_eq!(back.refresh_authorization(), "Bearer refresh-canary");
        assert_eq!(back.did, "did:plc:x");
        // No password field exists in the serialized shape.
        assert!(!secret.expose().contains("password"));
    }

    #[test]
    fn debug_masks_both_jwts() {
        let shown = format!("{:?}", tokens());
        assert!(!shown.contains("access-canary"));
        assert!(!shown.contains("refresh-canary"));
    }

    #[test]
    fn empty_jwt_rejected() {
        assert!(SessionTokens::new("", "r", "d", "h").is_err());
        assert!(SessionTokens::new("a", "", "d", "h").is_err());
    }

    #[test]
    fn malformed_stored_secret_is_no_session() {
        let bad = SecretString::new("{not json");
        assert_eq!(
            SessionTokens::from_secret(&bad).unwrap_err(),
            SessionError::NoSession
        );
    }
}
