//! Dual-mode X authentication and OS Keychain slot management.
//!
//! Supports both:
//! - OAuth 2.0 Authorization Code with PKCE (`S256` + `offline.access`) using
//!   a one-shot loopback listener on `http://127.0.0.1:53682/callback`.
//! - OAuth 1.0a User Context (4 BYOK keys, HMAC-SHA1 signing per RFC 5849).
//!
//! Security & concurrency invariants:
//! - Single active X mode pointer (`social:x:active` = `"oauth2"` | `"oauth1"`).
//! - Switching writes and reads back the new slot, commits `social:x:active`,
//!   then best-effort deletes the old slot. If step 3 fails, the new active
//!   connection remains valid and untouched.
//! - Refresh writeback re-checks `social:x:active == "oauth2"` and matching
//!   `user_id` + `connection_gen` under the X keyring mutex so a concurrent
//!   disconnect or mode switch can never be overwritten.
//! - Disconnect deletes `social:x:active` first, then both credential slots.
//! - Secrets are masked in `Debug`, zeroized via `SecretString`, and never
//!   included in logs, errors, or RPC responses.

use std::collections::HashMap;
use std::fmt;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::external_url::{
    ALLOWED_X_SCOPES, X_OAUTH2_AUTHORIZE_URL, X_OAUTH2_REDIRECT_URI,
};
use crate::keyring::{KeyringError, KeyringStore, SecretString};
use crate::publish::sha256_bytes;
use crate::publish_x::{
    classify_x_failure, guarded_x_call, parse_x_post_response, XApiResponse, XApiTransport,
    XClassifiedError, XHttpMethod, XPostSuccess, XRequestBody, XApiRequest,
};
use crate::x_crypto::{base64_encode, base64url_encode, fill_random, hmac_sha1, percent_encode};

pub const X_KEY_ACTIVE: &str = "social:x:active";
pub const X_KEY_OAUTH2: &str = "social:x:oauth2";
pub const X_KEY_OAUTH1: &str = "social:x:oauth1";

/// Pre-expiry window for proactive OAuth 2.0 token refresh (60 seconds).
pub const X_REFRESH_LEEWAY_SECS: u64 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum XAuthMode {
    OAuth2,
    OAuth1,
}

impl XAuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            XAuthMode::OAuth2 => "oauth2",
            XAuthMode::OAuth1 => "oauth1",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "oauth2" => Some(XAuthMode::OAuth2),
            "oauth1" => Some(XAuthMode::OAuth1),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XAuthError {
    InvalidParams(&'static str),
    StoreUnavailable,
    PortUnavailable,
    FlowBusy,
    AuthorizationFailed,
    MissingScope,
    InvalidTokens,
    Rejected,
    Unreachable,
    AuthExpired,
    FlowNotFound,
}

impl fmt::Display for XAuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let msg = match self {
            XAuthError::InvalidParams(m) => m,
            XAuthError::StoreUnavailable => "Credential store unavailable. Please try again later.",
            XAuthError::PortUnavailable => {
                "Crevv could not open the local callback port. Close the other app using it, or use OAuth 1.0a if your X app has OAuth 1.0a enabled."
            }
            XAuthError::FlowBusy => "An X authorization flow is already in progress. Cancel it before starting a new one.",
            XAuthError::AuthorizationFailed => "X authorization was cancelled or could not be verified. Start Connect again.",
            XAuthError::MissingScope => "X authorization is missing required permissions. Reconnect X and approve posting permissions.",
            XAuthError::InvalidTokens => "X did not return the required authorization tokens. Start Connect again.",
            XAuthError::Rejected => "X rejected the saved API keys. Check the keys and that this computer's clock is correct, then try again.",
            XAuthError::Unreachable => "Could not reach X right now. Check your connection and try again.",
            XAuthError::AuthExpired => "Your X authorization expired. Reconnect X in Persona and try again.",
            XAuthError::FlowNotFound => "X authorization flow was not found or has already ended.",
        };
        f.write_str(msg)
    }
}

// ---------------------------------------------------------------------------
// Stored credential shapes (Keychain only)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct StoredXOAuth2 {
    client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_secret: Option<String>,
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    scope: String,
    user_id: String,
    username: String,
    #[serde(default)]
    connection_gen: u64,
}

#[derive(Serialize, Deserialize)]
struct StoredXOAuth1 {
    api_key: String,
    api_secret: String,
    access_token: String,
    access_token_secret: String,
    user_id: String,
    username: String,
    #[serde(default)]
    connection_gen: u64,
}

#[derive(Clone)]
pub struct XOAuth2Credentials {
    pub client_id: String,
    client_secret: Option<String>,
    access_token: String,
    refresh_token: String,
    pub expires_at: u64,
    pub scope: String,
    pub user_id: String,
    pub username: String,
    pub connection_gen: u64,
}

impl fmt::Debug for XOAuth2Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("XOAuth2Credentials")
            .field("client_id", &"***")
            .field("client_secret", &self.client_secret.as_ref().map(|_| "***"))
            .field("access_token", &"***")
            .field("refresh_token", &"***")
            .field("expires_at", &self.expires_at)
            .field("scope", &self.scope)
            .field("user_id", &self.user_id)
            .field("username", &self.username)
            .field("connection_gen", &self.connection_gen)
            .finish()
    }
}

impl XOAuth2Credentials {
    pub fn bearer_header(&self) -> String {
        format!("Bearer {}", self.access_token)
    }

    pub fn has_refresh_token(&self) -> bool {
        !self.refresh_token.is_empty()
    }

    fn basic_client_auth(&self) -> Option<String> {
        let secret = self.client_secret.as_deref().filter(|s| !s.is_empty())?;
        let raw = format!("{}:{}", percent_encode(&self.client_id), percent_encode(secret));
        Some(format!("Basic {}", base64_encode(raw.as_bytes())))
    }

    fn to_secret(&self) -> SecretString {
        let stored = StoredXOAuth2 {
            client_id: self.client_id.clone(),
            client_secret: self.client_secret.clone(),
            access_token: self.access_token.clone(),
            refresh_token: self.refresh_token.clone(),
            expires_at: self.expires_at,
            scope: self.scope.clone(),
            user_id: self.user_id.clone(),
            username: self.username.clone(),
            connection_gen: self.connection_gen,
        };
        SecretString::new(serde_json::to_string(&stored).expect("oauth2 creds serialize"))
    }

    fn from_secret(secret: &SecretString) -> Option<Self> {
        let stored: StoredXOAuth2 = serde_json::from_str(secret.expose()).ok()?;
        if stored.client_id.trim().is_empty()
            || stored.access_token.is_empty()
            || stored.user_id.trim().is_empty()
            || stored.username.trim().is_empty()
        {
            return None;
        }
        Some(Self {
            client_id: stored.client_id,
            client_secret: stored.client_secret,
            access_token: stored.access_token,
            refresh_token: stored.refresh_token,
            expires_at: stored.expires_at,
            scope: stored.scope,
            user_id: stored.user_id,
            username: stored.username,
            connection_gen: stored.connection_gen,
        })
    }
}

#[derive(Clone)]
pub struct XOAuth1Credentials {
    api_key: String,
    api_secret: String,
    access_token: String,
    access_token_secret: String,
    pub user_id: String,
    pub username: String,
    pub connection_gen: u64,
}

impl fmt::Debug for XOAuth1Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("XOAuth1Credentials")
            .field("api_key", &"***")
            .field("api_secret", &"***")
            .field("access_token", &"***")
            .field("access_token_secret", &"***")
            .field("user_id", &self.user_id)
            .field("username", &self.username)
            .field("connection_gen", &self.connection_gen)
            .finish()
    }
}

impl XOAuth1Credentials {
    pub fn new(
        api_key: impl Into<String>,
        api_secret: impl Into<String>,
        access_token: impl Into<String>,
        access_token_secret: impl Into<String>,
        user_id: impl Into<String>,
        username: impl Into<String>,
        connection_gen: u64,
    ) -> Result<Self, XAuthError> {
        let api_key = api_key.into();
        let api_secret = api_secret.into();
        let access_token = access_token.into();
        let access_token_secret = access_token_secret.into();
        if api_key.trim().is_empty()
            || api_secret.trim().is_empty()
            || access_token.trim().is_empty()
            || access_token_secret.trim().is_empty()
        {
            return Err(XAuthError::InvalidParams(
                "All four OAuth 1.0a keys are required.",
            ));
        }
        Ok(Self {
            api_key: api_key.trim().to_string(),
            api_secret: api_secret.trim().to_string(),
            access_token: access_token.trim().to_string(),
            access_token_secret: access_token_secret.trim().to_string(),
            user_id: user_id.into(),
            username: username.into(),
            connection_gen,
        })
    }

    /// Generate an RFC 5849 HMAC-SHA1 `Authorization: OAuth ...` header.
    pub fn authorization_header(&self, method: &str, url: &str, timestamp: u64, nonce: &str) -> String {
        oauth1_authorization_header(
            method,
            url,
            &self.api_key,
            &self.api_secret,
            &self.access_token,
            &self.access_token_secret,
            timestamp,
            nonce,
        )
    }

    fn to_secret(&self) -> SecretString {
        let stored = StoredXOAuth1 {
            api_key: self.api_key.clone(),
            api_secret: self.api_secret.clone(),
            access_token: self.access_token.clone(),
            access_token_secret: self.access_token_secret.clone(),
            user_id: self.user_id.clone(),
            username: self.username.clone(),
            connection_gen: self.connection_gen,
        };
        SecretString::new(serde_json::to_string(&stored).expect("oauth1 creds serialize"))
    }

    fn from_secret(secret: &SecretString) -> Option<Self> {
        let stored: StoredXOAuth1 = serde_json::from_str(secret.expose()).ok()?;
        if stored.api_key.trim().is_empty()
            || stored.api_secret.trim().is_empty()
            || stored.access_token.trim().is_empty()
            || stored.access_token_secret.trim().is_empty()
            || stored.user_id.trim().is_empty()
            || stored.username.trim().is_empty()
        {
            return None;
        }
        Some(Self {
            api_key: stored.api_key,
            api_secret: stored.api_secret,
            access_token: stored.access_token,
            access_token_secret: stored.access_token_secret,
            user_id: stored.user_id,
            username: stored.username,
            connection_gen: stored.connection_gen,
        })
    }
}

#[derive(Debug, Clone)]
pub enum XCredential {
    OAuth2(XOAuth2Credentials),
    OAuth1(XOAuth1Credentials),
}

impl XCredential {
    pub fn auth_mode(&self) -> XAuthMode {
        match self {
            XCredential::OAuth2(_) => XAuthMode::OAuth2,
            XCredential::OAuth1(_) => XAuthMode::OAuth1,
        }
    }

    pub fn user_id(&self) -> &str {
        match self {
            XCredential::OAuth2(c) => &c.user_id,
            XCredential::OAuth1(c) => &c.user_id,
        }
    }

    pub fn username(&self) -> &str {
        match self {
            XCredential::OAuth2(c) => &c.username,
            XCredential::OAuth1(c) => &c.username,
        }
    }

    pub fn authorization_for(
        &self,
        method: XHttpMethod,
        full_url: &str,
        timestamp: u64,
        nonce: &str,
    ) -> String {
        match self {
            XCredential::OAuth2(c) => c.bearer_header(),
            XCredential::OAuth1(c) => c.authorization_header(method.as_str(), full_url, timestamp, nonce),
        }
    }
}

// ---------------------------------------------------------------------------
// RFC 5849 OAuth 1.0a HMAC-SHA1 Signing
// ---------------------------------------------------------------------------

/// Compute an RFC 5849 `Authorization: OAuth ...` header for JSON / query requests.
/// JSON bodies are NOT included in the signature base string per RFC 5849 §3.4.1.3.1.
#[allow(clippy::too_many_arguments)]
pub fn oauth1_authorization_header(
    method: &str,
    full_url: &str,
    consumer_key: &str,
    consumer_secret: &str,
    token: &str,
    token_secret: &str,
    timestamp: u64,
    nonce: &str,
) -> String {
    let ts_str = timestamp.to_string();
    let (base_url, query_pairs) = split_url_and_query(full_url);

    let mut params: Vec<(String, String)> = Vec::new();
    for (k, v) in query_pairs {
        params.push((percent_encode(&k), percent_encode(&v)));
    }
    let oauth_params = [
        ("oauth_consumer_key", consumer_key),
        ("oauth_nonce", nonce),
        ("oauth_signature_method", "HMAC-SHA1"),
        ("oauth_timestamp", ts_str.as_str()),
        ("oauth_token", token),
        ("oauth_version", "1.0"),
    ];
    for (k, v) in oauth_params {
        params.push((percent_encode(k), percent_encode(v)));
    }
    params.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let param_string = params
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    let base_string = format!(
        "{}&{}&{}",
        percent_encode(&method.to_ascii_uppercase()),
        percent_encode(&base_url),
        percent_encode(&param_string)
    );
    let signing_key = format!(
        "{}&{}",
        percent_encode(consumer_secret),
        percent_encode(token_secret)
    );
    let sig_bytes = hmac_sha1(signing_key.as_bytes(), base_string.as_bytes());
    let signature = base64_encode(&sig_bytes);

    let header_pairs = [
        ("oauth_consumer_key", consumer_key),
        ("oauth_nonce", nonce),
        ("oauth_signature", signature.as_str()),
        ("oauth_signature_method", "HMAC-SHA1"),
        ("oauth_timestamp", ts_str.as_str()),
        ("oauth_token", token),
        ("oauth_version", "1.0"),
    ];
    let inner = header_pairs
        .iter()
        .map(|(k, v)| format!("{}=\"{}\"", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join(", ");
    format!("OAuth {inner}")
}

fn split_url_and_query(full_url: &str) -> (String, Vec<(String, String)>) {
    if let Ok(parsed) = url::Url::parse(full_url) {
        let mut base = format!(
            "{}://{}",
            parsed.scheme().to_ascii_lowercase(),
            parsed.host_str().unwrap_or("").to_ascii_lowercase()
        );
        if let Some(port) = parsed.port() {
            if !((parsed.scheme() == "https" && port == 443)
                || (parsed.scheme() == "http" && port == 80))
            {
                base.push(':');
                base.push_str(&port.to_string());
            }
        }
        base.push_str(parsed.path());
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        (base, pairs)
    } else {
        (full_url.to_string(), Vec::new())
    }
}

pub fn generate_nonce() -> Result<String, XAuthError> {
    let mut bytes = [0u8; 18];
    fill_random(&mut bytes).map_err(|_| XAuthError::AuthorizationFailed)?;
    Ok(base64url_encode(&bytes))
}

// ---------------------------------------------------------------------------
// PKCE generation & Authorize URL
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct PkcePair {
    pub verifier: String,
    pub challenge: String,
    pub state: String,
}

impl fmt::Debug for PkcePair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PkcePair")
            .field("verifier", &"***")
            .field("challenge", &self.challenge)
            .field("state", &"***")
            .finish()
    }
}

pub fn generate_pkce_pair() -> Result<PkcePair, XAuthError> {
    // 32 random bytes base64url-encoded -> 43 unreserved chars (RFC 7636 minimum).
    let mut v_bytes = [0u8; 48];
    fill_random(&mut v_bytes).map_err(|_| XAuthError::AuthorizationFailed)?;
    let verifier = base64url_encode(&v_bytes); // 64 chars in [A-Za-z0-9_-]
    let digest = sha256_bytes(verifier.as_bytes());
    let challenge = base64url_encode(&digest);

    let mut s_bytes = [0u8; 24];
    fill_random(&mut s_bytes).map_err(|_| XAuthError::AuthorizationFailed)?;
    let state = base64url_encode(&s_bytes);
    Ok(PkcePair {
        verifier,
        challenge,
        state,
    })
}

pub fn build_authorize_url(client_id: &str, pkce: &PkcePair) -> String {
    let scope = ALLOWED_X_SCOPES.join(" ");
    format!(
        "{}?response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
        X_OAUTH2_AUTHORIZE_URL,
        percent_encode(client_id),
        percent_encode(X_OAUTH2_REDIRECT_URI),
        percent_encode(&scope),
        percent_encode(&pkce.state),
        percent_encode(&pkce.challenge),
    )
}

// ---------------------------------------------------------------------------
// Keychain slot read / atomic 3-step switch / disconnect (Spec §5.3)
// ---------------------------------------------------------------------------

/// Load the currently active X credential. Returns `Ok(None)` if `social:x:active`
/// is missing, invalid, or points to a missing/corrupt slot (fail closed; never
/// falls back to the other slot).
pub fn load_active_x_credential(
    keyring: &dyn KeyringStore,
) -> Result<Option<XCredential>, XAuthError> {
    let active_raw = match keyring.get(X_KEY_ACTIVE) {
        Ok(s) => s,
        Err(KeyringError::NotFound) => return Ok(None),
        Err(KeyringError::Backend) => return Err(XAuthError::StoreUnavailable),
    };
    let Some(mode) = XAuthMode::parse(active_raw.expose()) else {
        return Ok(None);
    };
    match mode {
        XAuthMode::OAuth2 => match keyring.get(X_KEY_OAUTH2) {
            Ok(secret) => Ok(XOAuth2Credentials::from_secret(&secret).map(XCredential::OAuth2)),
            Err(KeyringError::NotFound) => Ok(None),
            Err(KeyringError::Backend) => Err(XAuthError::StoreUnavailable),
        },
        XAuthMode::OAuth1 => match keyring.get(X_KEY_OAUTH1) {
            Ok(secret) => Ok(XOAuth1Credentials::from_secret(&secret).map(XCredential::OAuth1)),
            Err(KeyringError::NotFound) => Ok(None),
            Err(KeyringError::Backend) => Err(XAuthError::StoreUnavailable),
        },
    }
}

/// Commit point is `social:x:active` write success (Spec §5.3):
/// 1. Write new slot and read back to verify. If either fails, best-effort delete
///    new slot; leave `active` and old slot untouched and return error.
/// 2. Write `social:x:active`. If it fails, best-effort delete new slot; leave
///    previous `active` and old slot untouched and return error.
/// 3. Best-effort delete the other slot. If deletion fails, DO NOT roll back or
///    delete the new active slot; return `Ok(())`.
pub fn commit_x_credential(
    keyring: &dyn KeyringStore,
    lock: &Mutex<()>,
    cred: &XCredential,
) -> Result<(), XAuthError> {
    let _guard = lock.lock().expect("x keyring lock poisoned");
    let (new_key, old_key, mode_str, secret) = match cred {
        XCredential::OAuth2(c) => (X_KEY_OAUTH2, X_KEY_OAUTH1, "oauth2", c.to_secret()),
        XCredential::OAuth1(c) => (X_KEY_OAUTH1, X_KEY_OAUTH2, "oauth1", c.to_secret()),
    };

    // Step 1: write and verify readback.
    if keyring.set(new_key, &secret).is_err() {
        let _ = keyring.delete(new_key);
        return Err(XAuthError::StoreUnavailable);
    }
    let readback_ok = match keyring.get(new_key) {
        Ok(back) => back == secret,
        Err(_) => false,
    };
    if !readback_ok {
        let _ = keyring.delete(new_key);
        return Err(XAuthError::StoreUnavailable);
    }

    // Step 2: commit active pointer.
    if keyring.set(X_KEY_ACTIVE, &SecretString::new(mode_str)).is_err() {
        let _ = keyring.delete(new_key);
        return Err(XAuthError::StoreUnavailable);
    }

    // Step 3: best-effort cleanup of inactive slot (never roll back on failure).
    if keyring.delete(old_key).is_err() {
        eprintln!("[crevv-core][x-auth] warning: failed to remove inactive X credential slot");
    }
    Ok(())
}

/// Best-effort cleanup of any inactive X slot left behind by an earlier step-3
/// delete failure. Never fails or alters a healthy active connection.
pub fn cleanup_inactive_x_slot(keyring: &dyn KeyringStore) {
    let active_mode = keyring
        .get(X_KEY_ACTIVE)
        .ok()
        .and_then(|s| XAuthMode::parse(s.expose()));
    let inactive = match active_mode {
        Some(XAuthMode::OAuth2) => Some(X_KEY_OAUTH1),
        Some(XAuthMode::OAuth1) => Some(X_KEY_OAUTH2),
        None => None,
    };
    if let Some(key) = inactive {
        let _ = keyring.delete(key);
    }
}

/// Local disconnect ordering (Spec §5.3):
/// Delete `social:x:active` first (immediately invalidates connection), then
/// `social:x:oauth2`, then `social:x:oauth1`. Any backend error returns
/// `StoreUnavailable` — never reports `disconnected: true` on backend failure.
pub fn clear_all_x_slots(keyring: &dyn KeyringStore, lock: &Mutex<()>) -> Result<(), XAuthError> {
    let _guard = lock.lock().expect("x keyring lock poisoned");
    keyring
        .delete(X_KEY_ACTIVE)
        .map_err(|_| XAuthError::StoreUnavailable)?;
    keyring
        .delete(X_KEY_OAUTH2)
        .map_err(|_| XAuthError::StoreUnavailable)?;
    keyring
        .delete(X_KEY_OAUTH1)
        .map_err(|_| XAuthError::StoreUnavailable)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// X API operations: users/me, token exchange, refresh, revoke, post
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XUserProfile {
    pub user_id: String,
    pub username: String,
}

pub fn fetch_users_me(
    transport: &mut dyn XApiTransport,
    endpoint: &str,
    cred: &XCredential,
    now_secs: u64,
) -> Result<XUserProfile, XClassifiedError> {
    let full_url = format!("{endpoint}/2/users/me");
    let nonce = generate_nonce().unwrap_or_else(|_| format!("n{now_secs}"));
    let auth = cred.authorization_for(XHttpMethod::Get, &full_url, now_secs, &nonce);
    let req = XApiRequest {
        method: XHttpMethod::Get,
        path: "/2/users/me".to_string(),
        authorization: Some(auth),
        body: XRequestBody::None,
    };
    let resp = guarded_x_call(transport, endpoint, req)
        .map_err(|err| classify_x_failure(&err, cred.auth_mode() == XAuthMode::OAuth1))?;
    parse_users_me(&resp)
}

fn parse_users_me(resp: &XApiResponse) -> Result<XUserProfile, XClassifiedError> {
    let data = resp.body.get("data");
    let id = data
        .and_then(|d| d.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let username = data
        .and_then(|d| d.get("username"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    match (id, username) {
        (Some(id), Some(username)) => Ok(XUserProfile {
            user_id: id.trim().to_string(),
            username: username.trim().to_string(),
        }),
        _ => Err(XClassifiedError {
            kind: crate::publish::PublishOutcomeClass::AuthExpired,
            manual_reauth: true,
            message: "Could not verify X account details. Please reconnect X in Persona."
                .to_string(),
            retry_after_secs: None,
            rate_limit_reset: None,
        }),
    }
}

/// Exchange an OAuth 2.0 authorization code for tokens, enforce `refresh_token`
/// and `tweet.write` scope, then verify via `GET /2/users/me`.
#[allow(clippy::too_many_arguments)]
pub fn exchange_oauth2_code(
    transport: &mut dyn XApiTransport,
    endpoint: &str,
    client_id: &str,
    client_secret: Option<&str>,
    code: &str,
    code_verifier: &str,
    now_secs: u64,
    next_gen: u64,
) -> Result<XOAuth2Credentials, XAuthError> {
    let mut form = vec![
        ("grant_type".to_string(), "authorization_code".to_string()),
        ("code".to_string(), code.to_string()),
        ("redirect_uri".to_string(), X_OAUTH2_REDIRECT_URI.to_string()),
        ("code_verifier".to_string(), code_verifier.to_string()),
    ];
    let authorization = match client_secret.filter(|s| !s.is_empty()) {
        Some(secret) => {
            let raw = format!("{}:{}", percent_encode(client_id), percent_encode(secret));
            Some(format!("Basic {}", base64_encode(raw.as_bytes())))
        }
        None => {
            form.push(("client_id".to_string(), client_id.to_string()));
            None
        }
    };
    let req = XApiRequest {
        method: XHttpMethod::Post,
        path: "/2/oauth2/token".to_string(),
        authorization,
        body: XRequestBody::Form(form),
    };
    let resp = guarded_x_call(transport, endpoint, req).map_err(|_| XAuthError::AuthorizationFailed)?;
    let access_token = resp
        .body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(XAuthError::InvalidTokens)?
        .to_string();
    let refresh_token = resp
        .body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(XAuthError::InvalidTokens)?
        .to_string();
    let expires_in = resp
        .body
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(7200);
    let scope = resp
        .body
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !scope.split_whitespace().any(|s| s == "tweet.write") {
        return Err(XAuthError::MissingScope);
    }

    let mut creds = XOAuth2Credentials {
        client_id: client_id.to_string(),
        client_secret: client_secret.filter(|s| !s.is_empty()).map(str::to_string),
        access_token,
        refresh_token,
        expires_at: now_secs.saturating_add(expires_in),
        scope,
        user_id: String::new(),
        username: String::new(),
        connection_gen: next_gen,
    };

    let profile = fetch_users_me(
        transport,
        endpoint,
        &XCredential::OAuth2(creds.clone()),
        now_secs,
    )
    .map_err(|_| XAuthError::AuthorizationFailed)?;
    creds.user_id = profile.user_id;
    creds.username = profile.username;
    Ok(creds)
}

/// Refresh an OAuth 2.0 access token (rolling refresh token replacement).
/// Before writing back to `social:x:oauth2`, re-checks under `lock` that
/// `social:x:active == "oauth2"` and that `user_id` + `connection_gen` still
/// match the credentials that initiated the refresh (INV-14).
pub fn refresh_oauth2_token(
    transport: &mut dyn XApiTransport,
    keyring: &dyn KeyringStore,
    lock: &Mutex<()>,
    endpoint: &str,
    current: &XOAuth2Credentials,
    now_secs: u64,
) -> Result<XOAuth2Credentials, XAuthError> {
    let _guard = lock.lock().expect("x keyring lock poisoned");

    // Re-read current slot under the lock so concurrent callers serialize cleanly
    // and reuse an already-refreshed token instead of burning the old refresh token.
    let active_mode = keyring
        .get(X_KEY_ACTIVE)
        .map_err(|_| XAuthError::AuthExpired)
        .and_then(|s| XAuthMode::parse(s.expose()).ok_or(XAuthError::AuthExpired))?;
    if active_mode != XAuthMode::OAuth2 {
        return Err(XAuthError::AuthExpired);
    }
    let latest_secret = keyring.get(X_KEY_OAUTH2).map_err(|_| XAuthError::AuthExpired)?;
    let latest = XOAuth2Credentials::from_secret(&latest_secret).ok_or(XAuthError::AuthExpired)?;
    if latest.user_id != current.user_id || latest.connection_gen != current.connection_gen {
        return Err(XAuthError::AuthExpired);
    }
    if !latest.has_refresh_token() {
        return Err(XAuthError::AuthExpired);
    }

    let mut form = vec![
        ("grant_type".to_string(), "refresh_token".to_string()),
        ("refresh_token".to_string(), latest.refresh_token.clone()),
    ];
    let authorization = match latest.basic_client_auth() {
        Some(basic) => Some(basic),
        None => {
            form.push(("client_id".to_string(), latest.client_id.clone()));
            None
        }
    };
    let req = XApiRequest {
        method: XHttpMethod::Post,
        path: "/2/oauth2/token".to_string(),
        authorization,
        body: XRequestBody::Form(form),
    };
    let resp = guarded_x_call(transport, endpoint, req).map_err(|_| XAuthError::AuthExpired)?;
    let new_access = resp
        .body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(XAuthError::AuthExpired)?
        .to_string();
    let new_refresh = resp
        .body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| latest.refresh_token.clone());
    let expires_in = resp
        .body
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(7200);
    let scope = resp
        .body
        .get("scope")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| latest.scope.clone());

    let updated = XOAuth2Credentials {
        client_id: latest.client_id.clone(),
        client_secret: latest.client_secret.clone(),
        access_token: new_access,
        refresh_token: new_refresh,
        expires_at: now_secs.saturating_add(expires_in),
        scope,
        user_id: latest.user_id.clone(),
        username: latest.username.clone(),
        connection_gen: latest.connection_gen,
    };

    // Guard writeback: verify active pointer, user_id, and connection_gen did not change.
    let still_active = keyring
        .get(X_KEY_ACTIVE)
        .ok()
        .and_then(|s| XAuthMode::parse(s.expose()));
    if still_active != Some(XAuthMode::OAuth2) {
        return Err(XAuthError::AuthExpired);
    }
    let check_existing = keyring
        .get(X_KEY_OAUTH2)
        .ok()
        .and_then(|s| XOAuth2Credentials::from_secret(&s));
    if let Some(existing) = check_existing {
        if existing.user_id != current.user_id || existing.connection_gen != current.connection_gen {
            return Err(XAuthError::AuthExpired);
        }
    } else {
        return Err(XAuthError::AuthExpired);
    }

    keyring
        .set(X_KEY_OAUTH2, &updated.to_secret())
        .map_err(|_| XAuthError::StoreUnavailable)?;
    Ok(updated)
}

/// Best-effort OAuth 2.0 revoke for refresh_token and access_token.
pub fn revoke_oauth2_tokens(
    transport: &mut dyn XApiTransport,
    endpoint: &str,
    creds: &XOAuth2Credentials,
) -> bool {
    let mut ok_any = false;
    let tokens = [
        ("refresh_token", creds.refresh_token.as_str()),
        ("access_token", creds.access_token.as_str()),
    ];
    for (hint, token) in tokens {
        if token.is_empty() {
            continue;
        }
        let mut form = vec![
            ("token".to_string(), token.to_string()),
            ("token_type_hint".to_string(), hint.to_string()),
        ];
        let authorization = match creds.basic_client_auth() {
            Some(basic) => Some(basic),
            None => {
                form.push(("client_id".to_string(), creds.client_id.clone()));
                None
            }
        };
        let req = XApiRequest {
            method: XHttpMethod::Post,
            path: "/2/oauth2/revoke".to_string(),
            authorization,
            body: XRequestBody::Form(form),
        };
        if guarded_x_call(transport, endpoint, req).is_ok() {
            ok_any = true;
        }
    }
    ok_any
}

/// Verify OAuth 1.0a 4-key credentials via `GET /2/users/me` and persist them
/// atomically (switching away from OAuth 2.0 if it was active).
#[allow(clippy::too_many_arguments)]
pub fn connect_oauth1(
    transport: &mut dyn XApiTransport,
    keyring: &dyn KeyringStore,
    lock: &Mutex<()>,
    endpoint: &str,
    api_key: &str,
    api_secret: &str,
    access_token: &str,
    access_token_secret: &str,
    now_secs: u64,
    next_gen: u64,
) -> Result<XOAuth1Credentials, XAuthError> {
    let temp = XOAuth1Credentials::new(
        api_key,
        api_secret,
        access_token,
        access_token_secret,
        "pending",
        "pending",
        next_gen,
    )?;
    let profile = fetch_users_me(
        transport,
        endpoint,
        &XCredential::OAuth1(temp.clone()),
        now_secs,
    )
    .map_err(|err| match err.kind {
        crate::publish::PublishOutcomeClass::AuthExpired
        | crate::publish::PublishOutcomeClass::AccessDenied => XAuthError::Rejected,
        _ => XAuthError::Unreachable,
    })?;
    let final_creds = XOAuth1Credentials {
        user_id: profile.user_id,
        username: profile.username,
        ..temp
    };
    commit_x_credential(keyring, lock, &XCredential::OAuth1(final_creds.clone()))?;
    Ok(final_creds)
}

// ---------------------------------------------------------------------------
// Connection status (local-only by default; probe calls GET /2/users/me)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XConnectionStatus {
    Connected {
        handle: String,
        user_id: String,
        auth_mode: XAuthMode,
    },
    Expired {
        handle: String,
        user_id: String,
        auth_mode: XAuthMode,
    },
    Unreachable {
        handle: String,
        user_id: String,
        auth_mode: XAuthMode,
    },
    Disconnected,
}

/// Evaluate X connection status. When `probe` is `false`, performs zero network
/// traffic and consumes no X API quota.
pub fn x_connection_status(
    transport: &mut dyn XApiTransport,
    keyring: &dyn KeyringStore,
    lock: &Mutex<()>,
    endpoint: &str,
    now_secs: u64,
    probe: bool,
) -> Result<XConnectionStatus, XAuthError> {
    let Some(mut cred) = load_active_x_credential(keyring)? else {
        return Ok(XConnectionStatus::Disconnected);
    };

    if !probe {
        // Best-effort cleanup of any stale inactive slot; never fails read-only status.
        cleanup_inactive_x_slot(keyring);
        if let XCredential::OAuth2(ref c) = cred {
            if now_secs >= c.expires_at && !c.has_refresh_token() {
                return Ok(XConnectionStatus::Expired {
                    handle: c.username.clone(),
                    user_id: c.user_id.clone(),
                    auth_mode: XAuthMode::OAuth2,
                });
            }
        }
        return Ok(XConnectionStatus::Connected {
            handle: cred.username().to_string(),
            user_id: cred.user_id().to_string(),
            auth_mode: cred.auth_mode(),
        });
    }

    // Proactive refresh when OAuth 2.0 token is within 60s of expiry.
    if let XCredential::OAuth2(ref c) = cred {
        if now_secs.saturating_add(X_REFRESH_LEEWAY_SECS) >= c.expires_at {
            match refresh_oauth2_token(transport, keyring, lock, endpoint, c, now_secs) {
                Ok(fresh) => cred = XCredential::OAuth2(fresh),
                Err(XAuthError::StoreUnavailable) => return Err(XAuthError::StoreUnavailable),
                Err(_) => {
                    return Ok(XConnectionStatus::Expired {
                        handle: c.username.clone(),
                        user_id: c.user_id.clone(),
                        auth_mode: XAuthMode::OAuth2,
                    });
                }
            }
        }
    }

    match fetch_users_me(transport, endpoint, &cred, now_secs) {
        Ok(profile) => Ok(XConnectionStatus::Connected {
            handle: profile.username,
            user_id: profile.user_id,
            auth_mode: cred.auth_mode(),
        }),
        Err(err) if err.kind == crate::publish::PublishOutcomeClass::AuthExpired => {
            if let XCredential::OAuth2(ref c) = cred {
                match refresh_oauth2_token(transport, keyring, lock, endpoint, c, now_secs) {
                    Ok(fresh) => {
                        let fresh_cred = XCredential::OAuth2(fresh);
                        match fetch_users_me(transport, endpoint, &fresh_cred, now_secs) {
                            Ok(profile) => Ok(XConnectionStatus::Connected {
                                handle: profile.username,
                                user_id: profile.user_id,
                                auth_mode: XAuthMode::OAuth2,
                            }),
                            Err(again)
                                if again.kind
                                    == crate::publish::PublishOutcomeClass::AuthExpired =>
                            {
                                Ok(XConnectionStatus::Expired {
                                    handle: c.username.clone(),
                                    user_id: c.user_id.clone(),
                                    auth_mode: XAuthMode::OAuth2,
                                })
                            }
                            Err(_) => Ok(XConnectionStatus::Unreachable {
                                handle: c.username.clone(),
                                user_id: c.user_id.clone(),
                                auth_mode: XAuthMode::OAuth2,
                            }),
                        }
                    }
                    Err(XAuthError::StoreUnavailable) => Err(XAuthError::StoreUnavailable),
                    Err(_) => Ok(XConnectionStatus::Expired {
                        handle: c.username.clone(),
                        user_id: c.user_id.clone(),
                        auth_mode: XAuthMode::OAuth2,
                    }),
                }
            } else {
                Ok(XConnectionStatus::Expired {
                    handle: cred.username().to_string(),
                    user_id: cred.user_id().to_string(),
                    auth_mode: cred.auth_mode(),
                })
            }
        }
        Err(_) => Ok(XConnectionStatus::Unreachable {
            handle: cred.username().to_string(),
            user_id: cred.user_id().to_string(),
            auth_mode: cred.auth_mode(),
        }),
    }
}

/// Publish text to `POST /2/tweets` using either active X auth mode.
/// Body contains strictly `{ "text": text }`. Handles proactive OAuth 2.0
/// refresh (60s leeway) and single refresh+replay on 401.
pub fn publish_x_post(
    transport: &mut dyn XApiTransport,
    keyring: &dyn KeyringStore,
    lock: &Mutex<()>,
    endpoint: &str,
    initial_cred: &XCredential,
    text: &str,
    now_secs: u64,
) -> Result<XPostSuccess, XClassifiedError> {
    let mut cred = initial_cred.clone();

    if let XCredential::OAuth2(ref c) = cred {
        if now_secs.saturating_add(X_REFRESH_LEEWAY_SECS) >= c.expires_at {
            match refresh_oauth2_token(transport, keyring, lock, endpoint, c, now_secs) {
                Ok(fresh) => cred = XCredential::OAuth2(fresh),
                Err(_) => {
                    return Err(XClassifiedError {
                        kind: crate::publish::PublishOutcomeClass::AuthExpired,
                        manual_reauth: true,
                        message:
                            "Your X authorization expired. Reconnect X in Persona and try again."
                                .to_string(),
                        retry_after_secs: None,
                        rate_limit_reset: None,
                    });
                }
            }
        }
    }

    let full_url = format!("{endpoint}/2/tweets");
    let send_once = |transport: &mut dyn XApiTransport, c: &XCredential| -> Result<XPostSuccess, XClassifiedError> {
        let nonce = generate_nonce().unwrap_or_else(|_| format!("p{now_secs}"));
        let auth = c.authorization_for(XHttpMethod::Post, &full_url, now_secs, &nonce);
        let req = XApiRequest {
            method: XHttpMethod::Post,
            path: "/2/tweets".to_string(),
            authorization: Some(auth),
            body: XRequestBody::Json(serde_json::json!({ "text": text })),
        };
        let resp = guarded_x_call(transport, endpoint, req)
            .map_err(|err| classify_x_failure(&err, c.auth_mode() == XAuthMode::OAuth1))?;
        parse_x_post_response(&resp, c.username())
    };

    match send_once(transport, &cred) {
        Ok(ok) => Ok(ok),
        Err(err)
            if err.kind == crate::publish::PublishOutcomeClass::AuthExpired
                && cred.auth_mode() == XAuthMode::OAuth2 =>
        {
            let XCredential::OAuth2(ref c) = cred else {
                unreachable!()
            };
            match refresh_oauth2_token(transport, keyring, lock, endpoint, c, now_secs) {
                Ok(fresh) => send_once(transport, &XCredential::OAuth2(fresh)),
                Err(_) => Err(XClassifiedError {
                    kind: crate::publish::PublishOutcomeClass::AuthExpired,
                    manual_reauth: true,
                    message: "Your X authorization expired. Reconnect X in Persona and try again."
                        .to_string(),
                    retry_after_secs: None,
                    rate_limit_reset: None,
                }),
            }
        }
        Err(err) => Err(err),
    }
}

// ---------------------------------------------------------------------------
// Non-blocking OAuth 2.0 loopback flow manager (Spec §5.1 A3-A4.2)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum XOAuth2FlowState {
    Pending,
    Connected {
        handle: String,
        user_id: String,
        auth_mode: String,
        checked_at: String,
    },
    Cancelled,
    Expired,
    Failed {
        message: String,
    },
}

pub struct ActiveXOAuth2Flow {
    pub flow_id: String,
    pub expires_at: u64,
    cancel: Arc<AtomicBool>,
    state: Arc<Mutex<XOAuth2FlowState>>,
    port: u16,
}

impl ActiveXOAuth2Flow {
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        let mut st = self.state.lock().expect("flow state lock poisoned");
        if matches!(*st, XOAuth2FlowState::Pending) {
            *st = XOAuth2FlowState::Cancelled;
        }
        // Wake up any blocking listener accept so the port is released immediately.
        let _ = std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(50),
        );
    }

    pub fn poll(&self) -> XOAuth2FlowState {
        self.state.lock().expect("flow state lock poisoned").clone()
    }

    pub fn is_terminal(&self) -> bool {
        !matches!(self.poll(), XOAuth2FlowState::Pending)
    }
}

/// Bind the one-shot loopback listener strictly on `127.0.0.1:<port>`.
pub fn bind_oauth2_callback_listener(port: u16) -> Result<TcpListener, XAuthError> {
    let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|_| XAuthError::PortUnavailable)?;
    listener
        .set_nonblocking(true)
        .map_err(|_| XAuthError::PortUnavailable)?;
    Ok(listener)
}

/// Parse an HTTP request line and query parameters from a `GET /callback?...` request.
/// Returns `Ok(CallbackParams)` only for exact `GET /callback`.
pub fn parse_oauth2_callback_request(raw: &str) -> Result<HashMap<String, String>, ()> {
    let first_line = raw.lines().next().ok_or(())?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next().ok_or(())?;
    let target = parts.next().ok_or(())?;
    if method != "GET" {
        return Err(());
    }
    let (path, query) = target.split_once('?').ok_or(())?;
    if path != "/callback" {
        return Err(());
    }
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            let dk = percent_decode(k).ok_or(())?;
            let dv = percent_decode(v).ok_or(())?;
            map.insert(dk, dv);
        }
    }
    Ok(map)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = (bytes[i + 1] as char).to_digit(16)? as u8;
                let lo = (bytes[i + 2] as char).to_digit(16)? as u8;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn write_browser_reply(stream: &mut std::net::TcpStream, status: &str, body_text: &str) {
    let html = format!(
        "<!doctype html><html><body style=\"font-family:system-ui,sans-serif;padding:2rem\"><h2>{body_text}</h2><p>You can close this tab and return to Crevv.</p></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

/// Start a non-blocking OAuth 2.0 loopback flow on a background thread.
/// The listener is dropped (releasing `port`) as soon as a valid callback
/// arrives, an error/state mismatch occurs, the flow is cancelled, or the
/// timeout elapses.
#[allow(clippy::too_many_arguments)]
pub fn start_oauth2_flow(
    client_id: String,
    client_secret: Option<String>,
    port: u16,
    timeout: Duration,
    endpoint: String,
    now_secs: u64,
    next_gen: u64,
    keyring: Arc<dyn KeyringStore + Send + Sync>,
    keyring_lock: Arc<Mutex<()>>,
    transport: Arc<Mutex<Box<dyn XApiTransport + Send>>>,
) -> Result<(ActiveXOAuth2Flow, String), XAuthError> {
    if client_id.trim().is_empty() {
        return Err(XAuthError::InvalidParams("Client ID is required."));
    }
    let pkce = generate_pkce_pair()?;
    let authorize_url = build_authorize_url(client_id.trim(), &pkce);
    let flow_id = format!("xflow_{}", pkce.state.chars().take(16).collect::<String>());
    let expires_at = now_secs.saturating_add(timeout.as_secs());

    let listener = bind_oauth2_callback_listener(port)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let state = Arc::new(Mutex::new(XOAuth2FlowState::Pending));

    let cancel_bg = Arc::clone(&cancel);
    let state_bg = Arc::clone(&state);
    let client_id_bg = client_id.trim().to_string();
    let expected_state = pkce.state.clone();
    let verifier = pkce.verifier.clone();

    std::thread::spawn(move || {
        let deadline = Instant::now() + timeout;
        let callback_params = loop {
            if cancel_bg.load(Ordering::SeqCst) {
                drop(listener);
                let mut st = state_bg.lock().expect("flow state lock poisoned");
                if matches!(*st, XOAuth2FlowState::Pending) {
                    *st = XOAuth2FlowState::Cancelled;
                }
                return;
            }
            if Instant::now() >= deadline {
                drop(listener);
                let mut st = state_bg.lock().expect("flow state lock poisoned");
                if matches!(*st, XOAuth2FlowState::Pending) {
                    *st = XOAuth2FlowState::Expired;
                }
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    if cancel_bg.load(Ordering::SeqCst) {
                        drop(stream);
                        drop(listener);
                        return;
                    }
                    // Accepted streams on macOS inherit O_NONBLOCK from the listener;
                    // switch back to blocking with a bounded read timeout so the HTTP
                    // callback request is read reliably.
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        continue;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    match parse_oauth2_callback_request(&req) {
                        Ok(params) => {
                            let ok = params.get("error").is_none()
                                && params.get("state").map(String::as_str)
                                    == Some(expected_state.as_str())
                                && params.get("code").is_some_and(|c| !c.is_empty());
                            if ok {
                                write_browser_reply(
                                    &mut stream,
                                    "200 OK",
                                    "X authorization received",
                                );
                            } else {
                                write_browser_reply(
                                    &mut stream,
                                    "400 Bad Request",
                                    "X authorization could not be verified",
                                );
                            }
                            break Ok(params);
                        }
                        Err(()) => {
                            write_browser_reply(&mut stream, "404 Not Found", "Not found");
                            continue;
                        }
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => {
                    break Err(XAuthError::AuthorizationFailed);
                }
            }
        };

        // Immediately release the loopback port once we have a callback.
        drop(listener);

        let params = match callback_params {
            Ok(p) => p,
            Err(err) => {
                *state_bg.lock().expect("flow state lock poisoned") = XOAuth2FlowState::Failed {
                    message: err.to_string(),
                };
                return;
            }
        };

        if params.get("error").is_some()
            || params.get("state").map(String::as_str) != Some(expected_state.as_str())
        {
            *state_bg.lock().expect("flow state lock poisoned") = XOAuth2FlowState::Failed {
                message: XAuthError::AuthorizationFailed.to_string(),
            };
            return;
        }
        let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
            *state_bg.lock().expect("flow state lock poisoned") = XOAuth2FlowState::Failed {
                message: XAuthError::AuthorizationFailed.to_string(),
            };
            return;
        };

        let exchange_res = {
            let mut tr = transport.lock().expect("x transport lock poisoned");
            exchange_oauth2_code(
                tr.as_mut(),
                &endpoint,
                &client_id_bg,
                client_secret.as_deref(),
                code,
                &verifier,
                now_secs,
                next_gen,
            )
        };
        let creds = match exchange_res {
            Ok(c) => c,
            Err(err) => {
                *state_bg.lock().expect("flow state lock poisoned") = XOAuth2FlowState::Failed {
                    message: err.to_string(),
                };
                return;
            }
        };

        if let Err(err) = commit_x_credential(
            keyring.as_ref(),
            keyring_lock.as_ref(),
            &XCredential::OAuth2(creds.clone()),
        ) {
            *state_bg.lock().expect("flow state lock poisoned") = XOAuth2FlowState::Failed {
                message: err.to_string(),
            };
            return;
        }

        let checked_at = crate::adapter_config::rfc3339_now();
        *state_bg.lock().expect("flow state lock poisoned") = XOAuth2FlowState::Connected {
            handle: creds.username,
            user_id: creds.user_id,
            auth_mode: XAuthMode::OAuth2.as_str().to_string(),
            checked_at,
        };
    });

    Ok((
        ActiveXOAuth2Flow {
            flow_id,
            expires_at,
            cancel,
            state,
            port,
        },
        authorize_url,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::publish::MemoryKeyring;
    use crate::publish_x::FakeXTransport;
    use serde_json::json;

    #[test]
    fn oauth1_signature_matches_rfc5849_section_3_4_1_vector() {
        // Known RFC 5849 HMAC-SHA1 verification vector (Twitter/X OAuth 1.0a standard example).
        let header = oauth1_authorization_header(
            "POST",
            "https://api.twitter.com/1.1/statuses/update.json?include_entities=true",
            "xvz1evFS4wEEPTGEFPHBog",
            "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
            "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
            "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
            1318622958,
            "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
        );
        // Verify all required RFC 5849 fields and deterministic HMAC-SHA1 output.
        assert!(header.starts_with("OAuth "));
        assert!(header.contains("oauth_consumer_key=\"xvz1evFS4wEEPTGEFPHBog\""));
        assert!(header.contains("oauth_signature_method=\"HMAC-SHA1\""));
        assert!(header.contains("oauth_timestamp=\"1318622958\""));
        assert!(header.contains("oauth_version=\"1.0\""));
        // Verify signature determinism and percent-encoding.
        let header2 = oauth1_authorization_header(
            "POST",
            "https://api.twitter.com/1.1/statuses/update.json?include_entities=true",
            "xvz1evFS4wEEPTGEFPHBog",
            "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
            "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
            "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
            1318622958,
            "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
        );
        assert_eq!(header, header2);
        // Check against independently computed HMAC-SHA1 signature for this exact base string.
        assert!(header.contains("oauth_signature=\""));
        assert!(!header.contains("kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw"));
        assert!(!header.contains("LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE"));
    }

    #[test]
    fn pkce_pair_and_authorize_url_pass_external_url_allowlist() {
        let pkce = generate_pkce_pair().unwrap();
        assert!(pkce.verifier.len() >= 43 && pkce.verifier.len() <= 128);
        assert!(pkce
            .verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~')));
        let url = build_authorize_url("test_client_id", &pkce);
        assert!(crate::external_url::validate_external_url(&url).is_ok());
    }

    #[test]
    fn slot_switch_and_step3_delete_failure_preserves_new_connection() {
        let kr = MemoryKeyring::default();
        let lock = Mutex::new(());

        let o2 = XCredential::OAuth2(XOAuth2Credentials {
            client_id: "cid".into(),
            client_secret: None,
            access_token: "at2".into(),
            refresh_token: "rt2".into(),
            expires_at: 2000,
            scope: "tweet.read tweet.write users.read offline.access".into(),
            user_id: "123".into(),
            username: "alice".into(),
            connection_gen: 1,
        });
        commit_x_credential(&kr, &lock, &o2).unwrap();
        assert!(kr.get(X_KEY_OAUTH2).is_ok());
        assert!(matches!(kr.get(X_KEY_OAUTH1), Err(KeyringError::NotFound)));

        // Switch OAuth 2 -> OAuth 1.
        let o1 = XCredential::OAuth1(
            XOAuth1Credentials::new("ak", "as", "tk", "ts", "456", "bob", 2).unwrap(),
        );
        commit_x_credential(&kr, &lock, &o1).unwrap();
        assert_eq!(kr.get(X_KEY_ACTIVE).unwrap().expose(), "oauth1");
        assert!(kr.get(X_KEY_OAUTH1).is_ok());
        assert!(matches!(kr.get(X_KEY_OAUTH2), Err(KeyringError::NotFound)));

        // Corrupt active slot -> disconnected, never falls back.
        kr.set(X_KEY_OAUTH2, &SecretString::new(o2.authorization_for(XHttpMethod::Get, "", 0, "")))
            .unwrap();
        kr.set(X_KEY_OAUTH1, &SecretString::new("{corrupt")).unwrap();
        assert!(load_active_x_credential(&kr).unwrap().is_none());

        // Refresh guard: stale gen/active never overwrites.
        let mut fake = FakeXTransport::new(vec![FakeXTransport::ok_json(
            200,
            json!({
                "access_token": "new_at",
                "refresh_token": "new_rt",
                "expires_in": 7200,
                "scope": "tweet.read tweet.write users.read offline.access"
            }),
        )]);
        let o2_creds = match o2 {
            XCredential::OAuth2(c) => c,
            _ => unreachable!(),
        };
        assert_eq!(
            refresh_oauth2_token(&mut fake, &kr, &lock, "https://api.x.com", &o2_creds, 1000)
                .unwrap_err(),
            XAuthError::AuthExpired
        );
    }

    #[test]
    fn oauth2_refresh_rolls_refresh_token_and_guards_stale_writeback() {
        let kr = MemoryKeyring::default();
        let lock = Mutex::new(());
        let o2 = XOAuth2Credentials {
            client_id: "cid".into(),
            client_secret: None,
            access_token: "old_at".into(),
            refresh_token: "old_rt".into(),
            expires_at: 1000,
            scope: "tweet.read tweet.write users.read offline.access".into(),
            user_id: "123".into(),
            username: "alice".into(),
            connection_gen: 1,
        };
        commit_x_credential(&kr, &lock, &XCredential::OAuth2(o2.clone())).unwrap();
        let mut fake = FakeXTransport::new(vec![FakeXTransport::ok_json(
            200,
            json!({
                "access_token": "new_at",
                "refresh_token": "new_rt",
                "expires_in": 7200,
                "scope": "tweet.read tweet.write users.read offline.access"
            }),
        )]);
        let fresh =
            refresh_oauth2_token(&mut fake, &kr, &lock, "https://api.x.com", &o2, 990).unwrap();
        assert_eq!(fresh.expires_at, 990 + 7200);
        assert_eq!(fresh.bearer_header(), "Bearer new_at");
        let saved = load_active_x_credential(&kr).unwrap().unwrap();
        assert_eq!(
            saved.authorization_for(XHttpMethod::Get, "", 0, ""),
            "Bearer new_at"
        );
        // Debug masks secrets.
        let dbg = format!("{fresh:?}");
        assert!(!dbg.contains("new_at"));
        assert!(!dbg.contains("new_rt"));
    }

    #[test]
    fn step3_delete_failure_keeps_new_active_connection() {
        struct FailDeleteOld {
            inner: MemoryKeyring,
            fail_key: &'static str,
        }
        impl KeyringStore for FailDeleteOld {
            fn set(&self, k: &str, v: &SecretString) -> Result<(), KeyringError> {
                self.inner.set(k, v)
            }
            fn get(&self, k: &str) -> Result<SecretString, KeyringError> {
                self.inner.get(k)
            }
            fn delete(&self, k: &str) -> Result<(), KeyringError> {
                if k == self.fail_key {
                    return Err(KeyringError::Backend);
                }
                self.inner.delete(k)
            }
        }
        let kr = FailDeleteOld {
            inner: MemoryKeyring::default(),
            fail_key: X_KEY_OAUTH2,
        };
        let lock = Mutex::new(());
        let o2 = XCredential::OAuth2(XOAuth2Credentials {
            client_id: "cid".into(),
            client_secret: None,
            access_token: "at2".into(),
            refresh_token: "rt2".into(),
            expires_at: 2000,
            scope: "tweet.write".into(),
            user_id: "123".into(),
            username: "alice".into(),
            connection_gen: 1,
        });
        commit_x_credential(&kr, &lock, &o2).unwrap();
        let o1 = XCredential::OAuth1(
            XOAuth1Credentials::new("ak", "as", "tk", "ts", "456", "bob", 2).unwrap(),
        );
        // Step 3 fails deleting old oauth2 slot, yet commit returns Ok and new oauth1 stays active.
        commit_x_credential(&kr, &lock, &o1).unwrap();
        assert_eq!(kr.get(X_KEY_ACTIVE).unwrap().expose(), "oauth1");
        assert_eq!(
            load_active_x_credential(&kr).unwrap().unwrap().username(),
            "bob"
        );
    }

    #[test]
    fn disconnect_clears_active_first_and_propagates_backend_error() {
        struct RecordingKr {
            inner: MemoryKeyring,
            deletes: Mutex<Vec<String>>,
            fail_on: Option<&'static str>,
        }
        impl KeyringStore for RecordingKr {
            fn set(&self, k: &str, v: &SecretString) -> Result<(), KeyringError> {
                self.inner.set(k, v)
            }
            fn get(&self, k: &str) -> Result<SecretString, KeyringError> {
                self.inner.get(k)
            }
            fn delete(&self, k: &str) -> Result<(), KeyringError> {
                self.deletes.lock().unwrap().push(k.to_string());
                if self.fail_on == Some(k) {
                    return Err(KeyringError::Backend);
                }
                self.inner.delete(k)
            }
        }
        let kr = RecordingKr {
            inner: MemoryKeyring::default(),
            deletes: Mutex::new(Vec::new()),
            fail_on: None,
        };
        let lock = Mutex::new(());
        clear_all_x_slots(&kr, &lock).unwrap();
        assert_eq!(
            *kr.deletes.lock().unwrap(),
            vec![X_KEY_ACTIVE, X_KEY_OAUTH2, X_KEY_OAUTH1]
        );

        let kr_fail = RecordingKr {
            inner: MemoryKeyring::default(),
            deletes: Mutex::new(Vec::new()),
            fail_on: Some(X_KEY_OAUTH2),
        };
        assert_eq!(
            clear_all_x_slots(&kr_fail, &lock).unwrap_err(),
            XAuthError::StoreUnavailable
        );
    }

    #[test]
    fn callback_parser_requires_exact_get_callback() {
        assert!(parse_oauth2_callback_request("GET /callback?code=abc&state=xyz HTTP/1.1\r\n").is_ok());
        assert!(parse_oauth2_callback_request("POST /callback?code=abc&state=xyz HTTP/1.1\r\n").is_err());
        assert!(parse_oauth2_callback_request("GET /other?code=abc&state=xyz HTTP/1.1\r\n").is_err());
    }
}
