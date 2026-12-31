//! Batch-1 platform implementations (13 platforms):
//! Mastodon, Nostr, Lemmy, Farcaster, WordPress (self-hosted), Ghost,
//! Dev.to, Hashnode, Medium, Tumblr, Telegram, Discord, Slack.
//!
//! Each platform implements:
//! - Credential validation & connection (`connect_platform`)
//! - Zero-network cached status vs optional live probe (`status_platform`)
//! - Idempotent disconnect (`disconnect_platform`)
//! - Optional read-only permission probe for Telegram/Discord/Slack (`probe_permissions`)
//! - Platform-specific preflight & AI disclosure evaluation (`preflight_platform`)
//! - Publishing with D6 `publish` / `draft` support where applicable (`publish_platform`)

use std::path::Path;

use serde_json::{json, Value};

use crate::adapter_config::rfc3339_now;
use crate::html_sanitize::{has_dangerous_html, has_h1_heading, markdown_to_safe_html};
use crate::keyring::KeyringStore;
use crate::platform_registry::{evaluate_ai_disclosure_hint, platform_descriptor};
use crate::social::http::{
    normalize_public_instance_url, validate_discord_webhook_url, validate_slack_webhook_url,
    SocialHttpRequest, SocialHttpTransport,
};
use crate::social::nostr::{
    decode_nsec, decode_secret_hex, encode_npub, generate_client_secret_key, nip46_connect,
    nip46_sign_event, parse_bunker_url, parse_relay_list, pubkey_hex_from_secret,
    publish_event_to_relays, sign_nostr_event, NostrRelayTransport,
};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta, save_secret_bounded,
    PermissionProbeResult, PreflightCheckItem, SocialAccountMeta, SocialAdapterError,
    SocialPreflightOutcome, SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo,
    SocialTarget,
};
use crate::x_crypto::{
    base64_encode, base64url_encode, hex_decode, hex_encode, hmac_sha256, percent_encode,
};

fn ensure_bunker_client_secret(keyring: &dyn KeyringStore) -> Result<[u8; 32], SocialAdapterError> {
    if let Some(existing) = load_secret(keyring, "nostr", "bunker_client_key")? {
        if let Ok(bytes) = decode_secret_hex(existing.expose()) {
            return Ok(bytes);
        }
    }
    let bytes = generate_client_secret_key()
        .map_err(|m| SocialAdapterError::new("keyring_error", m))?;
    save_secret_bounded(keyring, "nostr", "bunker_client_key", &hex_encode(&bytes))?;
    Ok(bytes)
}

fn req_str(params: &Value, key: &str) -> Result<String, SocialAdapterError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| SocialAdapterError::new("invalid_params", format!("{key} is required.")))
}

fn opt_str(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Sign a 5-minute HS256 JWT for Ghost Admin API using pure-Rust `hmac_sha256`.
pub fn sign_ghost_admin_jwt(admin_api_key: &str, now_secs: u64) -> Result<String, SocialAdapterError> {
    let (kid, secret_hex) = admin_api_key.trim().split_once(':').ok_or_else(|| {
        SocialAdapterError::new(
            "invalid_credentials",
            "Ghost Admin API key must be in <id>:<hex-secret> format.",
        )
    })?;
    if kid.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_credentials",
            "Ghost Admin API key id is empty.",
        ));
    }
    let secret_bytes = hex_decode(secret_hex).ok_or_else(|| {
        SocialAdapterError::new(
            "invalid_credentials",
            "Ghost Admin API key secret must be valid hex.",
        )
    })?;
    let header = base64url_encode(
        serde_json::to_string(&json!({ "alg": "HS256", "typ": "JWT", "kid": kid }))
            .unwrap()
            .as_bytes(),
    );
    let claims = base64url_encode(
        serde_json::to_string(&json!({
            "iat": now_secs,
            "exp": now_secs + 300,
            "aud": "/admin/"
        }))
        .unwrap()
        .as_bytes(),
    );
    let signing_input = format!("{header}.{claims}");
    let sig = base64url_encode(&hmac_sha256(&secret_bytes, signing_input.as_bytes()));
    Ok(format!("{signing_input}.{sig}"))
}

/// Validate a MarkdownV2 string for unescaped reserved characters (outside simple text).
pub fn find_unescaped_markdownv2(text: &str) -> Vec<char> {
    const RESERVED: &[char] = &['_', '*', '[', ']', '(', ')', '~', '`', '>', '#', '+', '-', '=', '|', '{', '}', '.', '!'];
    let chars: Vec<char> = text.chars().collect();
    let mut found = Vec::new();
    for (i, &ch) in chars.iter().enumerate() {
        if RESERVED.contains(&ch) {
            let escaped = i > 0 && chars[i - 1] == '\\';
            if !escaped && !found.contains(&ch) {
                found.push(ch);
            }
        }
    }
    found
}

/// Validate Dev.to tags: max 4, lowercase ASCII alphanumeric only.
pub fn validate_devto_tags(tags: &[String]) -> Option<String> {
    if tags.len() > 4 {
        return Some(format!("Dev.to allows at most 4 tags (got {}).", tags.len()));
    }
    for tag in tags {
        let t = tag.trim();
        if t.is_empty() || !t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
            return Some(format!(
                "Dev.to tag \"{t}\" must be lowercase letters and digits only."
            ));
        }
    }
    None
}

/// Detect CamelCase accessibility issue on multi-word Mastodon hashtags (e.g. `#buildinpublic`).
pub fn has_uncapitalized_long_hashtag(text: &str) -> bool {
    text.split_whitespace().any(|tok| {
        if let Some(tag) = tok.strip_prefix('#') {
            let clean: String = tag.chars().take_while(|c| c.is_alphanumeric()).collect();
            clean.len() >= 12 && clean.chars().all(|c| c.is_ascii_lowercase())
        } else {
            false
        }
    })
}

/// Validate Telegram chat_id format (`@channel` or `-100...` numeric ID).
pub fn is_valid_telegram_chat_id(chat_id: &str) -> bool {
    let s = chat_id.trim();
    if let Some(rest) = s.strip_prefix('@') {
        return rest.len() >= 5
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_');
    }
    if let Some(rest) = s.strip_prefix("-100") {
        return rest.len() >= 6 && rest.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

/// Connect a batch-1 platform and persist secrets strictly in OS Keychain.
pub fn connect_platform(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    if opt_str(params, "auth_mode").as_deref() == Some("import_only") {
        let supported = platform_descriptor(platform)
            .map(|d| d.capabilities.supports_manual_import)
            .unwrap_or(false);
        if !supported {
            return Err(SocialAdapterError::new(
                "invalid_params",
                "Creator Studio Export is not supported for this platform.",
            ));
        }
        let checked_at = rfc3339_now();
        let meta = SocialAccountMeta {
            platform: platform.to_string(),
            auth_mode: "import_only".into(),
            account_id: format!("studio_export:{platform}"),
            handle: "Creator Studio Export".into(),
            updated_at: checked_at.clone(),
            ..Default::default()
        };
        save_meta(root, &meta)?;
        return Ok(SocialStatusInfo {
            platform: platform.to_string(),
            status: "connected".into(),
            handle: Some(meta.handle),
            account_id: Some(meta.account_id),
            auth_mode: Some("import_only".into()),
            instance_host: None,
            targets: vec![],
            char_limit: platform_descriptor(platform).map(|d| d.capabilities.max_length),
            checked_at,
        });
    }
    if crate::social::is_batch2_pr2a_platform(platform) {
        return crate::social::batch2_pr2a::connect_pr2a(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch2_pr2b_platform(platform) {
        return crate::social::batch2_pr2b::connect_pr2b(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch2_pr2c_platform(platform) {
        return crate::social::batch2_pr2c::connect_pr2c(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch3_pr3a_platform(platform) {
        return crate::social::batch3_pr3a::connect_pr3a(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch3_pr3b_platform(platform) {
        return crate::social::batch3_pr3b::connect_pr3b(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch3_pr3c_platform(platform) {
        return crate::social::batch3_pr3c::connect_pr3c(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch4_pr4a_platform(platform) {
        return crate::social::batch4_pr4a::connect_pr4a(
            platform, params, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch4_pr4b_platform(platform) {
        return crate::social::batch4_pr4b::connect_pr4b(
            platform, params, root, keyring, http, now_secs,
        );
    }
    let checked_at = rfc3339_now();
    match platform {
        "mastodon" => {
            let (base, host) = normalize_public_instance_url(&req_str(params, "instance_url")?)
                .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
            let token = req_str(params, "access_token")?;
            let verify = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/api/v1/accounts/verify_credentials"),
                    headers: vec![("Authorization".into(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if verify.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Mastodon rejected the access token.",
                ));
            }
            let data = verify.json().unwrap_or(Value::Null);
            let account_id = data.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let handle = data
                .get("acct")
                .and_then(Value::as_str)
                .map(|a| format!("@{a}@{host}"))
                .unwrap_or_else(|| host.clone());

            // Fetch dynamic instance character limit (fallback to 500).
            let char_limit = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/api/v2/instance"),
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .ok()
                .and_then(|r| if r.status == 200 { r.json() } else { None })
                .and_then(|v| {
                    v.pointer("/configuration/statuses/max_characters")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize)
                })
                .unwrap_or(500);

            save_secret_bounded(keyring, "mastodon", "token", &token)?;
            let meta = SocialAccountMeta {
                platform: "mastodon".into(),
                auth_mode: "access_token".into(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                instance_host: Some(host.clone()),
                instance_url: Some(base),
                char_limit: Some(char_limit),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "mastodon".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("access_token".into()),
                instance_host: Some(host),
                targets: vec![],
                char_limit: Some(char_limit),
                checked_at,
            })
        }
        "nostr" => {
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "bunker".into());
            let relays = parse_relay_list(opt_str(params, "relays").as_deref())
                .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
            if auth_mode == "bunker" {
                let bunker_url = req_str(params, "bunker_url")?;
                let parsed = parse_bunker_url(&bunker_url)
                    .map_err(|m| SocialAdapterError::new("invalid_credentials", m))?;
                let effective_relays = if opt_str(params, "relays").is_some() {
                    relays
                } else {
                    parsed.relays
                };
                let short_pk = format!("{}…", &parsed.remote_signer_pubkey[..12]);
                save_secret_bounded(keyring, "nostr", "bunker", &bunker_url)?;
                ensure_bunker_client_secret(keyring)?;
                delete_secret(keyring, "nostr", "nsec");
                let meta = SocialAccountMeta {
                    platform: "nostr".into(),
                    auth_mode: "bunker".into(),
                    account_id: parsed.remote_signer_pubkey.clone(),
                    handle: format!("bunker:{short_pk}"),
                    relays: effective_relays,
                    updated_at: checked_at.clone(),
                    ..Default::default()
                };
                save_meta(root, &meta)?;
                Ok(SocialStatusInfo {
                    platform: "nostr".into(),
                    status: "connected".into(),
                    handle: Some(meta.handle),
                    account_id: Some(meta.account_id),
                    auth_mode: Some("bunker".into()),
                    instance_host: None,
                    targets: vec![],
                    char_limit: None,
                    checked_at,
                })
            } else if auth_mode == "nsec" {
                let nsec = req_str(params, "nsec")?;
                let secret_bytes = decode_nsec(&nsec)
                    .map_err(|m| SocialAdapterError::new("invalid_credentials", m))?;
                let (pk_hex, pk_bytes) = pubkey_hex_from_secret(&secret_bytes)
                    .map_err(|m| SocialAdapterError::new("invalid_credentials", m))?;
                let npub = encode_npub(&pk_bytes)
                    .map_err(|m| SocialAdapterError::new("invalid_credentials", m))?;
                save_secret_bounded(keyring, "nostr", "nsec", &nsec)?;
                delete_secret(keyring, "nostr", "bunker");
                delete_secret(keyring, "nostr", "bunker_client_key");
                let handle = format!("{}…{}", &npub[..10], &npub[npub.len() - 6..]);
                let meta = SocialAccountMeta {
                    platform: "nostr".into(),
                    auth_mode: "nsec".into(),
                    account_id: pk_hex.clone(),
                    handle: handle.clone(),
                    relays,
                    updated_at: checked_at.clone(),
                    ..Default::default()
                };
                save_meta(root, &meta)?;
                Ok(SocialStatusInfo {
                    platform: "nostr".into(),
                    status: "connected".into(),
                    handle: Some(handle),
                    account_id: Some(pk_hex),
                    auth_mode: Some("nsec".into()),
                    instance_host: None,
                    targets: vec![],
                    char_limit: None,
                    checked_at,
                })
            } else {
                Err(SocialAdapterError::new(
                    "invalid_params",
                    "Nostr auth_mode must be bunker or nsec.",
                ))
            }
        }
        "lemmy" => {
            let (base, host) = normalize_public_instance_url(&req_str(params, "instance_url")?)
                .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
            let username_or_email = req_str(params, "username_or_email")?;
            let password = req_str(params, "password")?;
            let totp = opt_str(params, "totp_2fa_token");
            // Password & TOTP are used strictly in memory for this single login request.
            let mut login_body = json!({
                "username_or_email": username_or_email,
                "password": password,
            });
            if let Some(code) = totp {
                login_body["totp_2fa_token"] = Value::String(code);
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/api/v3/user/login"),
                    headers: vec![],
                    body: Some(login_body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Lemmy login failed. Check your credentials and 2FA code.",
                ));
            }
            let jwt = resp
                .json()
                .and_then(|v| v.get("jwt").and_then(Value::as_str).map(str::to_string))
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new("auth_failed", "Lemmy did not return a session JWT.")
                })?;

            // Load subscribed/available communities for target selector.
            let targets = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/api/v3/community/list?limit=25"),
                    headers: vec![("Authorization".into(), format!("Bearer {jwt}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .ok()
                .and_then(|r| if r.status == 200 { r.json() } else { None })
                .and_then(|v| v.get("communities").and_then(Value::as_array).cloned())
                .map(|arr| {
                    arr.into_iter()
                        .filter_map(|item| {
                            let c = item.get("community")?;
                            let id = c.get("id")?.as_u64()?.to_string();
                            let name = c.get("name")?.as_str()?;
                            Some(SocialTarget {
                                id,
                                label: format!("!{name}@{host}"),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();

            save_secret_bounded(keyring, "lemmy", "jwt", &jwt)?;
            let handle = format!("{username_or_email}@{host}");
            let meta = SocialAccountMeta {
                platform: "lemmy".into(),
                auth_mode: "password_jwt".into(),
                account_id: handle.clone(),
                handle: handle.clone(),
                instance_host: Some(host.clone()),
                instance_url: Some(base),
                default_target_id: targets.first().map(|t| t.id.clone()),
                targets: targets.clone(),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "lemmy".into(),
                status: "connected".into(),
                handle: Some(handle.clone()),
                account_id: Some(handle),
                auth_mode: Some("password_jwt".into()),
                instance_host: Some(host),
                targets,
                char_limit: None,
                checked_at,
            })
        }
        "farcaster" => {
            let api_key = req_str(params, "neynar_api_key")?;
            let signer_uuid = req_str(params, "signer_uuid")?;
            let channel_id = opt_str(params, "channel_id");
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!(
                        "https://api.neynar.com/v2/farcaster/signer?signer_uuid={}",
                        percent_encode(&signer_uuid)
                    ),
                    headers: vec![("api_key".into(), api_key.clone())],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Neynar rejected the API key or Signer UUID.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let status_str = data.get("status").and_then(Value::as_str).unwrap_or("");
            if !status_str.is_empty() && status_str != "approved" {
                return Err(SocialAdapterError::new(
                    "signer_not_approved",
                    "Neynar Managed Signer is not yet approved.",
                ));
            }
            let fid = data
                .get("fid")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "neynar".into());
            let handle = format!("fid:{fid}");
            save_secret_bounded(keyring, "farcaster", "api_key", &api_key)?;
            save_secret_bounded(keyring, "farcaster", "signer_uuid", &signer_uuid)?;
            let meta = SocialAccountMeta {
                platform: "farcaster".into(),
                auth_mode: "neynar_byok".into(),
                account_id: fid.clone(),
                handle: handle.clone(),
                default_target_id: channel_id.clone(),
                channel_id,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "farcaster".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(fid),
                auth_mode: Some("neynar_byok".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(320),
                checked_at,
            })
        }
        "wordpress" => {
            let (base, host) = normalize_public_instance_url(&req_str(params, "site_url")?)
                .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
            let username = req_str(params, "username")?;
            let app_password = req_str(params, "app_password")?;
            let basic = base64_encode(format!("{username}:{app_password}").as_bytes());
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/wp-json/wp/v2/users/me"),
                    headers: vec![("Authorization".into(), format!("Basic {basic}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "WordPress rejected the username or Application Password.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let account_id = data
                .get("id")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| username.clone());
            let handle = format!("{username}@{host}");
            save_secret_bounded(keyring, "wordpress", "app_password", &app_password)?;
            let meta = SocialAccountMeta {
                platform: "wordpress".into(),
                auth_mode: "application_password".into(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                instance_host: Some(host.clone()),
                instance_url: Some(base),
                username: Some(username),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "wordpress".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("application_password".into()),
                instance_host: Some(host),
                targets: vec![],
                char_limit: None,
                checked_at,
            })
        }
        "ghost" => {
            let (base, host) = normalize_public_instance_url(&req_str(params, "site_url")?)
                .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
            let admin_key = req_str(params, "admin_api_key")?;
            let jwt = sign_ghost_admin_jwt(&admin_key, now_secs)?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/ghost/api/admin/site/"),
                    headers: vec![("Authorization".into(), format!("Ghost {jwt}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Ghost rejected the Admin API key.",
                ));
            }
            let site_title = resp
                .json()
                .and_then(|v| v.pointer("/site/title").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_else(|| host.clone());
            save_secret_bounded(keyring, "ghost", "admin_api_key", &admin_key)?;
            let meta = SocialAccountMeta {
                platform: "ghost".into(),
                auth_mode: "admin_api_key".into(),
                account_id: host.clone(),
                handle: site_title.clone(),
                instance_host: Some(host.clone()),
                instance_url: Some(base),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "ghost".into(),
                status: "connected".into(),
                handle: Some(site_title),
                account_id: Some(host.clone()),
                auth_mode: Some("admin_api_key".into()),
                instance_host: Some(host),
                targets: vec![],
                char_limit: None,
                checked_at,
            })
        }
        "devto" => {
            let api_key = req_str(params, "api_key")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: "https://dev.to/api/users/me".into(),
                    headers: vec![("api-key".into(), api_key.clone())],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Dev.to rejected the API key.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let username = data.get("username").and_then(Value::as_str).unwrap_or("devto").to_string();
            let account_id = data
                .get("id")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| username.clone());
            save_secret_bounded(keyring, "devto", "api_key", &api_key)?;
            let meta = SocialAccountMeta {
                platform: "devto".into(),
                auth_mode: "api_key".into(),
                account_id: account_id.clone(),
                handle: format!("@{username}"),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "devto".into(),
                status: "connected".into(),
                handle: Some(format!("@{username}")),
                account_id: Some(account_id),
                auth_mode: Some("api_key".into()),
                instance_host: None,
                targets: vec![],
                char_limit: None,
                checked_at,
            })
        }
        "hashnode" => {
            let pat = req_str(params, "pat")?;
            let query = json!({
                "query": "query { me { id username publications(first: 20) { edges { node { id title host } } } } }"
            });
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: "https://gql.hashnode.com".into(),
                    headers: vec![("Authorization".into(), pat.clone())],
                    body: Some(query.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Hashnode rejected the Personal Access Token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let me = data.pointer("/data/me").ok_or_else(|| {
                SocialAdapterError::new("auth_failed", "Hashnode token returned no user profile.")
            })?;
            let account_id = me.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let username = me.get("username").and_then(Value::as_str).unwrap_or("hashnode");
            let targets = me
                .pointer("/publications/edges")
                .and_then(Value::as_array)
                .map(|edges| {
                    edges
                        .iter()
                        .filter_map(|e| {
                            let n = e.get("node")?;
                            Some(SocialTarget {
                                id: n.get("id")?.as_str()?.to_string(),
                                label: n
                                    .get("title")
                                    .or_else(|| n.get("host"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("Publication")
                                    .to_string(),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            save_secret_bounded(keyring, "hashnode", "pat", &pat)?;
            let meta = SocialAccountMeta {
                platform: "hashnode".into(),
                auth_mode: "pat".into(),
                account_id: account_id.clone(),
                handle: format!("@{username}"),
                default_target_id: targets.first().map(|t| t.id.clone()),
                targets: targets.clone(),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "hashnode".into(),
                status: "connected".into(),
                handle: Some(format!("@{username}")),
                account_id: Some(account_id),
                auth_mode: Some("pat".into()),
                instance_host: None,
                targets,
                char_limit: None,
                checked_at,
            })
        }
        "medium" => {
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "legacy_token".into());
            if auth_mode == "import_only" {
                return Err(SocialAdapterError::new(
                    "manual_import_only",
                    "Medium no longer issues new Integration Tokens. Copy Markdown and use Medium Import.",
                ));
            }
            let token = req_str(params, "integration_token")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: "https://api.medium.com/v1/me".into(),
                    headers: vec![("Authorization".into(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Medium rejected the legacy Integration Token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let author_id = data
                .pointer("/data/id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let username = data
                .pointer("/data/username")
                .and_then(Value::as_str)
                .unwrap_or("medium");
            save_secret_bounded(keyring, "medium", "integration_token", &token)?;
            let meta = SocialAccountMeta {
                platform: "medium".into(),
                auth_mode: "legacy_token".into(),
                account_id: author_id.clone(),
                handle: format!("@{username}"),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "medium".into(),
                status: "connected".into(),
                handle: Some(format!("@{username}")),
                account_id: Some(author_id),
                auth_mode: Some("legacy_token".into()),
                instance_host: None,
                targets: vec![],
                char_limit: None,
                checked_at,
            })
        }
        "tumblr" => {
            let token = req_str(params, "access_token")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: "https://api.tumblr.com/v2/user/info".into(),
                    headers: vec![("Authorization".into(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Tumblr rejected the OAuth 2.0 token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let user = data.pointer("/response/user").unwrap_or(&Value::Null);
            let name = user.get("name").and_then(Value::as_str).unwrap_or("tumblr").to_string();
            let targets = user
                .get("blogs")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|b| {
                            let bname = b.get("name")?.as_str()?;
                            Some(SocialTarget {
                                id: bname.to_string(),
                                label: format!("{bname}.tumblr.com"),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            save_secret_bounded(keyring, "tumblr", "access_token", &token)?;
            if let Some(refresh) = opt_str(params, "refresh_token") {
                save_secret_bounded(keyring, "tumblr", "refresh_token", &refresh)?;
            }
            let meta = SocialAccountMeta {
                platform: "tumblr".into(),
                auth_mode: "oauth2".into(),
                account_id: name.clone(),
                handle: format!("{name}.tumblr.com"),
                default_target_id: targets.first().map(|t| t.id.clone()),
                targets: targets.clone(),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "tumblr".into(),
                status: "connected".into(),
                handle: Some(meta.handle),
                account_id: Some(name),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets,
                char_limit: None,
                checked_at,
            })
        }
        "telegram" => {
            let bot_token = req_str(params, "bot_token")?;
            let chat_id = req_str(params, "chat_id")?;
            if !is_valid_telegram_chat_id(&chat_id) {
                return Err(SocialAdapterError::new(
                    "invalid_params",
                    "Telegram chat_id must be @channelname or a numeric -100... ID.",
                ));
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("https://api.telegram.org/bot{bot_token}/getMe"),
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Telegram rejected the bot token.",
                ));
            }
            let bot_username = resp
                .json()
                .and_then(|v| {
                    v.pointer("/result/username")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "bot".into());
            let bot_id = resp
                .json()
                .and_then(|v| v.pointer("/result/id").and_then(Value::as_u64))
                .map(|n| n.to_string())
                .unwrap_or_else(|| bot_username.clone());
            save_secret_bounded(keyring, "telegram", "bot_token", &bot_token)?;
            let meta = SocialAccountMeta {
                platform: "telegram".into(),
                auth_mode: "bot_token".into(),
                account_id: bot_id.clone(),
                handle: format!("@{bot_username} -> {chat_id}"),
                chat_id: Some(chat_id),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "telegram".into(),
                status: "connected".into(),
                handle: Some(meta.handle),
                account_id: Some(bot_id),
                auth_mode: Some("bot_token".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(4096),
                checked_at,
            })
        }
        "discord" => {
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| {
                if opt_str(params, "webhook_url").is_some() {
                    "webhook".into()
                } else {
                    "bot_token".into()
                }
            });
            if auth_mode == "webhook" {
                let webhook = validate_discord_webhook_url(&req_str(params, "webhook_url")?)
                    .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
                save_secret_bounded(keyring, "discord", "webhook_url", &webhook)?;
                delete_secret(keyring, "discord", "bot_token");
                let meta = SocialAccountMeta {
                    platform: "discord".into(),
                    auth_mode: "webhook".into(),
                    account_id: "discord-webhook".into(),
                    handle: "Discord Webhook".into(),
                    updated_at: checked_at.clone(),
                    ..Default::default()
                };
                save_meta(root, &meta)?;
                Ok(SocialStatusInfo {
                    platform: "discord".into(),
                    status: "connected".into(),
                    handle: Some(meta.handle),
                    account_id: Some(meta.account_id),
                    auth_mode: Some("webhook".into()),
                    instance_host: None,
                    targets: vec![],
                    char_limit: Some(2000),
                    checked_at,
                })
            } else {
                let bot_token = req_str(params, "bot_token")?;
                let channel_id = req_str(params, "channel_id")?;
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "GET".into(),
                        url: "https://discord.com/api/v10/users/@me".into(),
                        headers: vec![("Authorization".into(), format!("Bot {bot_token}"))],
                        body: None,
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                if resp.status != 200 {
                    return Err(SocialAdapterError::new(
                        "auth_failed",
                        "Discord rejected the bot token.",
                    ));
                }
                let username = resp
                    .json()
                    .and_then(|v| v.get("username").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_else(|| "Discord Bot".into());
                save_secret_bounded(keyring, "discord", "bot_token", &bot_token)?;
                delete_secret(keyring, "discord", "webhook_url");
                let meta = SocialAccountMeta {
                    platform: "discord".into(),
                    auth_mode: "bot_token".into(),
                    account_id: channel_id.clone(),
                    handle: format!("{username} (#{channel_id})"),
                    channel_id: Some(channel_id.clone()),
                    updated_at: checked_at.clone(),
                    ..Default::default()
                };
                save_meta(root, &meta)?;
                Ok(SocialStatusInfo {
                    platform: "discord".into(),
                    status: "connected".into(),
                    handle: Some(meta.handle),
                    account_id: Some(channel_id),
                    auth_mode: Some("bot_token".into()),
                    instance_host: None,
                    targets: vec![],
                    char_limit: Some(2000),
                    checked_at,
                })
            }
        }
        "slack" => {
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| {
                if opt_str(params, "webhook_url").is_some() {
                    "webhook".into()
                } else {
                    "bot_token".into()
                }
            });
            if auth_mode == "webhook" {
                let webhook = validate_slack_webhook_url(&req_str(params, "webhook_url")?)
                    .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
                save_secret_bounded(keyring, "slack", "webhook_url", &webhook)?;
                delete_secret(keyring, "slack", "bot_token");
                let meta = SocialAccountMeta {
                    platform: "slack".into(),
                    auth_mode: "webhook".into(),
                    account_id: "slack-webhook".into(),
                    handle: "Slack Webhook".into(),
                    updated_at: checked_at.clone(),
                    ..Default::default()
                };
                save_meta(root, &meta)?;
                Ok(SocialStatusInfo {
                    platform: "slack".into(),
                    status: "connected".into(),
                    handle: Some(meta.handle),
                    account_id: Some(meta.account_id),
                    auth_mode: Some("webhook".into()),
                    instance_host: None,
                    targets: vec![],
                    char_limit: Some(40_000),
                    checked_at,
                })
            } else {
                let bot_token = req_str(params, "bot_token")?;
                let channel_id = req_str(params, "channel_id")?;
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: "https://slack.com/api/auth.test".into(),
                        headers: vec![("Authorization".into(), format!("Bearer {bot_token}"))],
                        body: Some("{}".into()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                let parsed = resp.json().unwrap_or(Value::Null);
                if resp.status != 200 || parsed.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(SocialAdapterError::new(
                        "auth_failed",
                        "Slack rejected the bot token.",
                    ));
                }
                let team = parsed.get("team").and_then(Value::as_str).unwrap_or("Slack");
                save_secret_bounded(keyring, "slack", "bot_token", &bot_token)?;
                delete_secret(keyring, "slack", "webhook_url");
                let meta = SocialAccountMeta {
                    platform: "slack".into(),
                    auth_mode: "bot_token".into(),
                    account_id: channel_id.clone(),
                    handle: format!("{team} (#{channel_id})"),
                    channel_id: Some(channel_id.clone()),
                    updated_at: checked_at.clone(),
                    ..Default::default()
                };
                save_meta(root, &meta)?;
                Ok(SocialStatusInfo {
                    platform: "slack".into(),
                    status: "connected".into(),
                    handle: Some(meta.handle),
                    account_id: Some(channel_id),
                    auth_mode: Some("bot_token".into()),
                    instance_host: None,
                    targets: vec![],
                    char_limit: Some(40_000),
                    checked_at,
                })
            }
        }
        _ => Err(SocialAdapterError::new(
            "platform_unsupported",
            "This platform is not supported yet.",
        )),
    }
}

/// Read local connection status for a batch-1 platform. NEVER performs network
/// I/O when `probe == false`.
pub fn status_platform(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    probe: bool,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    if let Some(meta) = load_meta(root, platform)? {
        if meta.auth_mode == "import_only" {
            return Ok(SocialStatusInfo {
                platform: platform.to_string(),
                status: "connected".into(),
                handle: Some(meta.handle),
                account_id: Some(meta.account_id),
                auth_mode: Some("import_only".into()),
                instance_host: None,
                targets: vec![],
                char_limit: platform_descriptor(platform).map(|d| d.capabilities.max_length),
                checked_at: rfc3339_now(),
            });
        }
    }
    if crate::social::is_batch2_pr2a_platform(platform) {
        return crate::social::batch2_pr2a::status_pr2a(
            platform, root, keyring, probe, http, now_secs,
        );
    }
    if crate::social::is_batch2_pr2b_platform(platform) {
        return crate::social::batch2_pr2b::status_pr2b(
            platform, root, keyring, probe, http, now_secs,
        );
    }
    if crate::social::is_batch2_pr2c_platform(platform) {
        return crate::social::batch2_pr2c::status_pr2c(platform, root, keyring, now_secs);
    }
    if crate::social::is_batch3_pr3a_platform(platform) {
        return crate::social::batch3_pr3a::status_pr3a(platform, root, keyring, now_secs);
    }
    if crate::social::is_batch3_pr3b_platform(platform) {
        return crate::social::batch3_pr3b::status_pr3b(platform, root, keyring, now_secs);
    }
    if crate::social::is_batch3_pr3c_platform(platform) {
        return crate::social::batch3_pr3c::status_pr3c(platform, root, keyring, now_secs);
    }
    if crate::social::is_batch4_pr4a_platform(platform) {
        return crate::social::batch4_pr4a::status_pr4a(platform, root, keyring, now_secs);
    }
    if crate::social::is_batch4_pr4b_platform(platform) {
        return crate::social::batch4_pr4b::status_pr4b(platform, root, keyring, now_secs);
    }
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    let primary_slot = match (platform, meta.auth_mode.as_str()) {
        ("mastodon", _) => "token",
        ("nostr", "bunker") => "bunker",
        ("nostr", _) => "nsec",
        ("lemmy", _) => "jwt",
        ("farcaster", _) => "api_key",
        ("wordpress", _) => "app_password",
        ("ghost", _) => "admin_api_key",
        ("devto", _) => "api_key",
        ("hashnode", _) => "pat",
        ("medium", _) => "integration_token",
        ("tumblr", _) => "access_token",
        ("telegram", _) => "bot_token",
        ("discord", "webhook") => "webhook_url",
        ("discord", _) => "bot_token",
        ("slack", "webhook") => "webhook_url",
        ("slack", _) => "bot_token",
        _ => return Ok(SocialStatusInfo::disconnected(platform, checked_at)),
    };
    let Some(secret) = load_secret(keyring, platform, primary_slot)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };

    let mut status = "connected".to_string();
    if probe {
        let probe_res = match platform {
            "mastodon" => meta.instance_url.as_ref().map(|base| {
                http.execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/api/v1/accounts/verify_credentials"),
                    headers: vec![("Authorization".into(), format!("Bearer {}", secret.expose()))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
            }),
            "devto" => Some(http.execute(&SocialHttpRequest {
                method: "GET".into(),
                url: "https://dev.to/api/users/me".into(),
                headers: vec![("api-key".into(), secret.expose().to_string())],
                body: None,
                form_encoded: false, max_response_bytes: None,
            })),
            "ghost" => meta.instance_url.as_ref().and_then(|base| {
                let jwt = sign_ghost_admin_jwt(secret.expose(), now_secs).ok()?;
                Some(http.execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!("{base}/ghost/api/admin/site/"),
                    headers: vec![("Authorization".into(), format!("Ghost {jwt}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                }))
            }),
            "telegram" => Some(http.execute(&SocialHttpRequest {
                method: "GET".into(),
                url: format!("https://api.telegram.org/bot{}/getMe", secret.expose()),
                headers: vec![],
                body: None,
                form_encoded: false, max_response_bytes: None,
            })),
            _ => None,
        };
        if let Some(res) = probe_res {
            status = match res {
                Ok(r) if (200..300).contains(&r.status) => "connected".into(),
                Ok(r) if r.status == 401 || r.status == 403 => "expired".into(),
                _ => "unreachable".into(),
            };
        }
    }

    Ok(SocialStatusInfo {
        platform: platform.into(),
        status,
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: meta.instance_host,
        targets: meta.targets,
        char_limit: meta.char_limit,
        checked_at,
    })
}

/// Idempotently disconnect a batch-1 platform, clearing all keyring slots and metadata.
pub fn disconnect_platform(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    if crate::social::is_batch2_pr2a_platform(platform) {
        crate::social::batch2_pr2a::disconnect_pr2a(platform, root, keyring);
        return;
    }
    if crate::social::is_batch2_pr2b_platform(platform) {
        crate::social::batch2_pr2b::disconnect_pr2b(platform, root, keyring);
        return;
    }
    if crate::social::is_batch2_pr2c_platform(platform) {
        crate::social::batch2_pr2c::disconnect_pr2c(platform, root, keyring);
        return;
    }
    if crate::social::is_batch3_pr3a_platform(platform) {
        crate::social::batch3_pr3a::disconnect_pr3a(platform, root, keyring);
        return;
    }
    if crate::social::is_batch3_pr3b_platform(platform) {
        crate::social::batch3_pr3b::disconnect_pr3b(platform, root, keyring);
        return;
    }
    if crate::social::is_batch3_pr3c_platform(platform) {
        crate::social::batch3_pr3c::disconnect_pr3c(platform, root, keyring);
        return;
    }
    if crate::social::is_batch4_pr4a_platform(platform) {
        crate::social::batch4_pr4a::disconnect_pr4a(platform, root, keyring);
        return;
    }
    if crate::social::is_batch4_pr4b_platform(platform) {
        crate::social::batch4_pr4b::disconnect_pr4b(platform, root, keyring);
        return;
    }
    for slot in [
        "token",
        "bunker",
        "bunker_client_key",
        "nsec",
        "jwt",
        "api_key",
        "signer_uuid",
        "app_password",
        "admin_api_key",
        "pat",
        "integration_token",
        "access_token",
        "refresh_token",
        "bot_token",
        "webhook_url",
        "client_secret",
    ] {
        delete_secret(keyring, platform, slot);
    }
    delete_meta(root, platform);
}

/// Optional read-only permission probe for Telegram, Discord, and Slack.
pub fn probe_permissions(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<PermissionProbeResult, SocialAdapterError> {
    if crate::social::is_batch2_pr2c_platform(platform) {
        return crate::social::batch2_pr2c::probe_permissions_pr2c(platform, root, keyring, http);
    }
    if crate::social::is_batch4_pr4a_platform(platform) {
        return crate::social::batch4_pr4a::probe_permissions_pr4a(platform, root, keyring, http);
    }
    if crate::social::is_batch4_pr4b_platform(platform) {
        return crate::social::batch4_pr4b::probe_permissions_pr4b(platform, root, keyring, http);
    }
    let Some(meta) = load_meta(root, platform)? else {
        return Err(SocialAdapterError::new("not_connected", "Connect this platform first."));
    };
    match platform {
        "telegram" => {
            let token = load_secret(keyring, "telegram", "bot_token")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "No Telegram bot token stored."))?;
            let chat_id = meta.chat_id.unwrap_or_default();
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!(
                        "https://api.telegram.org/bot{}/getChatMember?chat_id={}&user_id={}",
                        token.expose(),
                        percent_encode(&chat_id),
                        percent_encode(&meta.account_id)
                    ),
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            let body = resp.json().unwrap_or(Value::Null);
            let can_post = body
                .pointer("/result/can_post_messages")
                .and_then(Value::as_bool)
                .or_else(|| {
                    matches!(
                        body.pointer("/result/status").and_then(Value::as_str),
                        Some("creator" | "administrator")
                    )
                    .then_some(true)
                });
            Ok(PermissionProbeResult {
                ok: resp.status == 200 && can_post.unwrap_or(false),
                can_post,
                summary: if can_post == Some(true) {
                    "Bot appears allowed to post to the target channel.".into()
                } else {
                    "Could not confirm can_post_messages. Check the bot's admin permissions.".into()
                },
                creator_info: None,
            })
        }
        "discord" => {
            if meta.auth_mode == "webhook" {
                let url = load_secret(keyring, "discord", "webhook_url")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "No Discord webhook stored."))?;
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "GET".into(),
                        url: url.expose().to_string(),
                        headers: vec![],
                        body: None,
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                Ok(PermissionProbeResult {
                    ok: resp.status == 200,
                    can_post: Some(resp.status == 200),
                    summary: if resp.status == 200 {
                        "Discord webhook is reachable (read-only check passed).".into()
                    } else {
                        "Discord webhook check failed. Verify the webhook still exists.".into()
                    },
                    creator_info: None,
                })
            } else {
                let token = load_secret(keyring, "discord", "bot_token")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "No Discord bot token stored."))?;
                let channel_id = meta.channel_id.unwrap_or_default();
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "GET".into(),
                        url: format!("https://discord.com/api/v10/channels/{channel_id}"),
                        headers: vec![("Authorization".into(), format!("Bot {}", token.expose()))],
                        body: None,
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                Ok(PermissionProbeResult {
                    ok: resp.status == 200,
                    can_post: (resp.status == 200).then_some(true),
                    summary: if resp.status == 200 {
                        "Bot can access the target channel.".into()
                    } else {
                        "Bot cannot access the target channel. Verify Send Messages permission.".into()
                    },
                    creator_info: None,
                })
            }
        }
        "slack" => {
            if meta.auth_mode == "webhook" {
                Ok(PermissionProbeResult {
                    ok: true,
                    can_post: None,
                    summary: "Slack Incoming Webhooks have no read-only permission endpoint.".into(),
                    creator_info: None,
                })
            } else {
                let token = load_secret(keyring, "slack", "bot_token")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "No Slack bot token stored."))?;
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: "https://slack.com/api/auth.test".into(),
                        headers: vec![("Authorization".into(), format!("Bearer {}", token.expose()))],
                        body: Some("{}".into()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                let ok = resp.status == 200 && resp.json().and_then(|v| v.get("ok").and_then(Value::as_bool)) == Some(true);
                Ok(PermissionProbeResult {
                    ok,
                    can_post: ok.then_some(true),
                    summary: if ok {
                        "Slack token is valid. Ensure the chat:write scope is enabled.".into()
                    } else {
                        "Slack auth.test failed. Verify your bot token.".into()
                    },
                    creator_info: None,
                })
            }
        }
        _ => Err(SocialAdapterError::new(
            "unsupported",
            "Permission probe is only available for Telegram, Discord, and Slack.",
        )),
    }
}

/// Platform-specific preflight checks driven strictly by each platform's real
/// constraints (non-identical across all 13 batch-1 platforms).
pub fn preflight_platform(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    if crate::social::is_batch2_pr2a_platform(platform) {
        return crate::social::batch2_pr2a::preflight_pr2a(platform, req, meta);
    }
    if crate::social::is_batch2_pr2b_platform(platform) {
        return crate::social::batch2_pr2b::preflight_pr2b(platform, req, meta);
    }
    if crate::social::is_batch2_pr2c_platform(platform) {
        return crate::social::batch2_pr2c::preflight_pr2c(platform, req, meta);
    }
    if crate::social::is_batch3_pr3a_platform(platform) {
        return crate::social::batch3_pr3a::preflight_pr3a(platform, req, meta);
    }
    if crate::social::is_batch3_pr3b_platform(platform) {
        return crate::social::batch3_pr3b::preflight_pr3b(platform, req, meta);
    }
    if crate::social::is_batch3_pr3c_platform(platform) {
        return crate::social::batch3_pr3c::preflight_pr3c(platform, req, meta);
    }
    if crate::social::is_batch4_pr4a_platform(platform) {
        return crate::social::batch4_pr4a::preflight_pr4a(platform, req, meta);
    }
    if crate::social::is_batch4_pr4b_platform(platform) {
        return crate::social::batch4_pr4b::preflight_pr4b(platform, req, meta);
    }
    let mut checks: Vec<PreflightCheckItem> = Vec::new();
    let desc = platform_descriptor(platform);
    let text = req.text.trim();
    let chars = text.chars().count();
    let bytes = text.len();

    let (measured, limit, unit) = match platform {
        "farcaster" => (bytes, 320usize, "bytes"),
        "nostr" => (bytes, 8000usize, "bytes"),
        "tumblr" => (bytes, 1_000_000usize, "bytes"),
        "mastodon" => (chars, meta.and_then(|m| m.char_limit).unwrap_or(500), "chars"),
        "telegram" => (
            chars,
            if req.has_media_caption { 1024 } else { 4096 },
            "chars",
        ),
        "discord" => (chars, 2000usize, "chars"),
        "slack" => (chars, 40_000usize, "chars"),
        _ => (
            chars,
            desc.as_ref().map(|d| d.capabilities.max_length).unwrap_or(10_000),
            "chars",
        ),
    };

    if text.is_empty() {
        checks.push(PreflightCheckItem {
            id: "empty_text".into(),
            ok: false,
            level: "block".into(),
            message: "Post body cannot be empty.".into(),
            detail: None,
        });
    }

    if measured > limit {
        checks.push(PreflightCheckItem {
            id: format!("{platform}_length_limit"),
            ok: false,
            level: "block".into(),
            message: format!("Exceeds {platform} limit: {measured} / {limit} {unit}."),
            detail: Some("length_exceeded".into()),
        });
    } else {
        checks.push(PreflightCheckItem {
            id: format!("{platform}_length_limit"),
            ok: true,
            level: "pass".into(),
            message: format!("Length OK ({measured} / {limit} {unit})."),
            detail: None,
        });
    }

    let title = req.title.as_deref().map(str::trim).unwrap_or("");
    let target_id = req
        .target_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| meta.and_then(|m| m.default_target_id.as_deref()));

    match platform {
        "mastodon" => {
            if has_uncapitalized_long_hashtag(text) {
                checks.push(PreflightCheckItem {
                    id: "mastodon_camelcase_hashtag".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Use CamelCase for multi-word hashtags on Mastodon for screen-reader accessibility.".into(),
                    detail: Some("camelcase_hashtag".into()),
                });
            }
        }
        "nostr" => {
            if text.contains("nsec1") || text.contains("bunker://") {
                checks.push(PreflightCheckItem {
                    id: "nostr_secret_scan".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Detected a possible Nostr private key or bunker URI in post text.".into(),
                    detail: Some("secret_detected".into()),
                });
            }
        }
        "lemmy" => {
            if target_id.is_none() {
                checks.push(PreflightCheckItem {
                    id: "lemmy_community_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Select a target Lemmy community before posting.".into(),
                    detail: Some("target_required".into()),
                });
            }
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "lemmy_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Lemmy posts require a descriptive title.".into(),
                    detail: Some("title_required".into()),
                });
            }
            if (text.starts_with("http://") || text.starts_with("https://"))
                && !text.contains(' ')
                && !text.contains('\n')
            {
                checks.push(PreflightCheckItem {
                    id: "lemmy_bare_link".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Bare links are often removed on Lemmy; add a short summary or discussion question.".into(),
                    detail: Some("bare_link".into()),
                });
            }
        }
        "farcaster" => {
            if chars <= 320 && bytes > 320 {
                checks.push(PreflightCheckItem {
                    id: "farcaster_utf8_bytes".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Farcaster counts UTF-8 bytes ({bytes}/320), not characters ({chars})."
                    ),
                    detail: Some("utf8_byte_limit".into()),
                });
            }
        }
        "wordpress" | "ghost" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: format!("{platform}_title_required"),
                    ok: false,
                    level: "block".into(),
                    message: "A post title is required.".into(),
                    detail: Some("title_required".into()),
                });
            }
            if has_h1_heading(text) {
                checks.push(PreflightCheckItem {
                    id: format!("{platform}_duplicate_h1"),
                    ok: true,
                    level: "warn".into(),
                    message: "Body contains an H1 heading; themes typically render the post title as H1 already.".into(),
                    detail: Some("duplicate_h1".into()),
                });
            }
            if has_dangerous_html(text) {
                checks.push(PreflightCheckItem {
                    id: format!("{platform}_html_sanitized"),
                    ok: true,
                    level: "warn".into(),
                    message: "Unsafe HTML tags/attributes were detected and will be stripped before publishing.".into(),
                    detail: Some("html_sanitization".into()),
                });
            }
        }
        "devto" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "devto_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Dev.to articles require a title.".into(),
                    detail: Some("title_required".into()),
                });
            }
            if let Some(msg) = validate_devto_tags(&req.tags) {
                checks.push(PreflightCheckItem {
                    id: "devto_tags_invalid".into(),
                    ok: false,
                    level: "block".into(),
                    message: msg,
                    detail: Some("tags_invalid".into()),
                });
            }
            if text.matches("```").count() % 2 != 0 {
                checks.push(PreflightCheckItem {
                    id: "devto_unbalanced_fence".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Unclosed fenced code block (```) detected in Markdown.".into(),
                    detail: Some("unbalanced_fence".into()),
                });
            }
        }
        "hashnode" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "hashnode_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Hashnode posts require a title.".into(),
                    detail: Some("title_required".into()),
                });
            }
            if target_id.is_none() {
                checks.push(PreflightCheckItem {
                    id: "hashnode_publication_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Select a Hashnode publication before posting.".into(),
                    detail: Some("target_required".into()),
                });
            }
        }
        "medium" => {
            if meta.is_none() {
                checks.push(PreflightCheckItem {
                    id: "medium_import_guidance".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Medium no longer issues new tokens. Use Copy Markdown and Open Medium Import.".into(),
                    detail: Some("manual_import_only".into()),
                });
            }
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "medium_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Medium posts require a title.".into(),
                    detail: Some("title_required".into()),
                });
            }
            if req.tags.len() > 5 {
                checks.push(PreflightCheckItem {
                    id: "medium_tags_max_5".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Medium allows at most 5 tags.".into(),
                    detail: Some("tags_invalid".into()),
                });
            }
        }
        "tumblr" => {
            if target_id.is_none() {
                checks.push(PreflightCheckItem {
                    id: "tumblr_blog_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Select a target Tumblr blog before posting.".into(),
                    detail: Some("target_required".into()),
                });
            }
            if req.tags.len() > 30 {
                checks.push(PreflightCheckItem {
                    id: "tumblr_tags_max_30".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Tumblr allows at most 30 tags.".into(),
                    detail: Some("tags_invalid".into()),
                });
            }
        }
        "telegram" => {
            if req.content_format.as_deref() == Some("markdownv2") {
                let unescaped = find_unescaped_markdownv2(text);
                if !unescaped.is_empty() {
                    checks.push(PreflightCheckItem {
                        id: "telegram_markdownv2_escape".into(),
                        ok: true,
                        level: "warn".into(),
                        message: "Unescaped MarkdownV2 characters detected; Telegram may return HTTP 400.".into(),
                        detail: Some("markdownv2_escape".into()),
                    });
                }
            }
            if let Some(m) = meta {
                if let Some(ref cid) = m.chat_id {
                    if !is_valid_telegram_chat_id(cid) {
                        checks.push(PreflightCheckItem {
                            id: "telegram_chat_id_format".into(),
                            ok: false,
                            level: "block".into(),
                            message: "Telegram chat_id format is invalid.".into(),
                            detail: Some("invalid_chat_id".into()),
                        });
                    }
                }
            }
        }
        "discord" => {
            if text.contains("@everyone") || text.contains("@here") {
                checks.push(PreflightCheckItem {
                    id: "discord_everyone_mention".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Message contains @everyone or @here. Crevv disables mass-mention notifications by default.".into(),
                    detail: Some("mass_mention".into()),
                });
            }
        }
        "slack" => {
            if text.contains("**") {
                checks.push(PreflightCheckItem {
                    id: "slack_mrkdwn_bold".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Slack mrkdwn uses *single asterisks* for bold rather than **double asterisks**.".into(),
                    detail: Some("mrkdwn_bold".into()),
                });
            }
            if text.contains("<!channel>") || text.contains("<!here>") {
                checks.push(PreflightCheckItem {
                    id: "slack_channel_mention".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Message includes <!channel> or <!here> which notifies the whole channel.".into(),
                    detail: Some("mass_mention".into()),
                });
            }
        }
        _ => {}
    }

    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);
    let ok = checks.iter().all(|c| c.level != "block");
    SocialPreflightOutcome {
        ok,
        checks,
        measured,
        limit,
        length_unit: unit.into(),
        bytes,
        byte_limit: if unit == "bytes" { limit } else { 0 },
        ai_disclosure_hint,
    }
}

/// Publish a post or draft to any batch-1 platform.
pub fn publish_platform(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    relay: &mut dyn NostrRelayTransport,
    now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    if crate::social::is_batch2_pr2a_platform(platform) {
        return crate::social::batch2_pr2a::publish_pr2a(platform, req, root, keyring, http);
    }
    if crate::social::is_batch2_pr2b_platform(platform) {
        return crate::social::batch2_pr2b::publish_pr2b(platform, req, root, keyring, http);
    }
    if crate::social::is_batch2_pr2c_platform(platform) {
        return crate::social::batch2_pr2c::publish_pr2c(
            platform, req, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch3_pr3a_platform(platform) {
        return crate::social::batch3_pr3a::publish_pr3a(
            platform, req, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch3_pr3b_platform(platform) {
        return crate::social::batch3_pr3b::publish_pr3b(
            platform, req, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch3_pr3c_platform(platform) {
        return crate::social::batch3_pr3c::publish_pr3c(
            platform, req, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch4_pr4a_platform(platform) {
        return crate::social::batch4_pr4a::publish_pr4a(
            platform, req, root, keyring, http, now_secs,
        );
    }
    if crate::social::is_batch4_pr4b_platform(platform) {
        return crate::social::batch4_pr4b::publish_pr4b(
            platform, req, root, keyring, http, now_secs,
        );
    }
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect this platform first."))?;
    let publish_mode = if req.publish_mode == "draft" {
        "draft".to_string()
    } else {
        "publish".to_string()
    };
    let title = req.title.clone().unwrap_or_default();

    match platform {
        "mastodon" => {
            let base = meta.instance_url.ok_or_else(|| {
                SocialAdapterError::new("not_connected", "Missing Mastodon instance URL.")
            })?;
            let token = load_secret(keyring, "mastodon", "token")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Mastodon token."))?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/api/v1/statuses"),
                    headers: vec![("Authorization".into(), format!("Bearer {}", token.expose()))],
                    body: Some(json!({ "status": req.text }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Mastodon"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            Ok(SocialPublishOutcome {
                external_id: data.get("id").and_then(Value::as_str).unwrap_or("posted").into(),
                url: data.get("url").and_then(Value::as_str).map(str::to_string),
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        "nostr" => {
            let tags: Vec<Vec<String>> = req
                .tags
                .iter()
                .map(|t| vec!["t".into(), t.trim().to_ascii_lowercase()])
                .collect();
            let event = if meta.auth_mode == "bunker" {
                let bunker_url = load_secret(keyring, "nostr", "bunker")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Nostr bunker URI."))?;
                let bunker_config = parse_bunker_url(bunker_url.expose())
                    .map_err(|m| SocialAdapterError::new("invalid_credentials", m))?;
                let client_secret = ensure_bunker_client_secret(keyring)?;
                if meta.bunker_connected_at.is_none() {
                    nip46_connect(relay, &bunker_config, &client_secret, now_secs)
                        .map_err(|e| SocialAdapterError::new(e.kind(), e.message()))?;
                    let mut updated = meta.clone();
                    updated.bunker_connected_at = Some(rfc3339_now());
                    save_meta(root, &updated)?;
                }
                nip46_sign_event(
                    relay,
                    &bunker_config,
                    &client_secret,
                    now_secs,
                    1,
                    &tags,
                    &req.text,
                )
                .map_err(|e| SocialAdapterError::new(e.kind(), e.message()))?
            } else {
                let nsec = load_secret(keyring, "nostr", "nsec")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Nostr key."))?;
                let secret_bytes = decode_nsec(nsec.expose())
                    .map_err(|m| SocialAdapterError::new("invalid_credentials", m))?;
                sign_nostr_event(&secret_bytes, now_secs, 1, tags, req.text.clone())
                    .map_err(|m| SocialAdapterError::new("signing_failed", m))?
            };
            publish_event_to_relays(relay, &meta.relays, &event)
                .map_err(|m| SocialAdapterError::unknown(m))?;
            Ok(SocialPublishOutcome {
                external_id: event.id,
                url: None,
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        "lemmy" => {
            let base = meta.instance_url.ok_or_else(|| {
                SocialAdapterError::new("not_connected", "Missing Lemmy instance URL.")
            })?;
            let jwt = load_secret(keyring, "lemmy", "jwt")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Lemmy JWT."))?;
            let cid_str = req
                .target_id
                .as_deref()
                .or(meta.default_target_id.as_deref())
                .ok_or_else(|| SocialAdapterError::new("invalid_params", "Select a Lemmy community."))?;
            let community_id: u64 = cid_str
                .parse()
                .map_err(|_| SocialAdapterError::new("invalid_params", "Invalid Lemmy community ID."))?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/api/v3/post"),
                    headers: vec![("Authorization".into(), format!("Bearer {}", jwt.expose()))],
                    body: Some(json!({
                        "community_id": community_id,
                        "name": title,
                        "body": req.text,
                    }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Lemmy"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let post_id = data
                .pointer("/post_view/post/id")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "posted".into());
            let url = data
                .pointer("/post_view/post/ap_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(SocialPublishOutcome {
                external_id: post_id,
                url,
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        "farcaster" => {
            let api_key = load_secret(keyring, "farcaster", "api_key")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Neynar API key."))?;
            let signer_uuid = load_secret(keyring, "farcaster", "signer_uuid")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing signer UUID."))?;
            let mut body = json!({
                "signer_uuid": signer_uuid.expose(),
                "text": req.text,
            });
            if let Some(ch) = req.target_id.as_deref().or(meta.channel_id.as_deref()) {
                if !ch.is_empty() {
                    body["channel_id"] = Value::String(ch.into());
                }
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: "https://api.neynar.com/v2/farcaster/cast".into(),
                    headers: vec![("api_key".into(), api_key.expose().to_string())],
                    body: Some(body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Farcaster"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let hash = data
                .pointer("/cast/hash")
                .and_then(Value::as_str)
                .unwrap_or("posted")
                .to_string();
            Ok(SocialPublishOutcome {
                external_id: hash.clone(),
                url: Some(format!("https://warpcast.com/~/conversations/{hash}")),
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        "wordpress" => {
            let base = meta.instance_url.ok_or_else(|| {
                SocialAdapterError::new("not_connected", "Missing WordPress site URL.")
            })?;
            let username = meta.username.unwrap_or_default();
            let app_pw = load_secret(keyring, "wordpress", "app_password")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing WordPress password."))?;
            let basic = base64_encode(format!("{username}:{}", app_pw.expose()).as_bytes());
            let html = markdown_to_safe_html(&req.text);
            let wp_status = if publish_mode == "draft" { "draft" } else { "publish" };
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/wp-json/wp/v2/posts"),
                    headers: vec![("Authorization".into(), format!("Basic {basic}"))],
                    body: Some(json!({
                        "title": title,
                        "content": html,
                        "status": wp_status,
                    }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "WordPress"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            Ok(SocialPublishOutcome {
                external_id: data
                    .get("id")
                    .and_then(Value::as_u64)
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "posted".into()),
                url: data.get("link").and_then(Value::as_str).map(str::to_string),
                handle: Some(meta.handle),
                publish_mode,
            })
        }
        "ghost" => {
            let base = meta.instance_url.ok_or_else(|| {
                SocialAdapterError::new("not_connected", "Missing Ghost site URL.")
            })?;
            let admin_key = load_secret(keyring, "ghost", "admin_api_key")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Ghost API key."))?;
            let jwt = sign_ghost_admin_jwt(admin_key.expose(), now_secs)?;
            let html = markdown_to_safe_html(&req.text);
            let ghost_status = if publish_mode == "draft" { "draft" } else { "published" };
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/ghost/api/admin/posts/?source=html"),
                    headers: vec![("Authorization".into(), format!("Ghost {jwt}"))],
                    body: Some(json!({
                        "posts": [{
                            "title": title,
                            "html": html,
                            "status": ghost_status,
                        }]
                    }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Ghost"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let post = data.pointer("/posts/0").unwrap_or(&Value::Null);
            Ok(SocialPublishOutcome {
                external_id: post.get("id").and_then(Value::as_str).unwrap_or("posted").into(),
                url: post.get("url").and_then(Value::as_str).map(str::to_string),
                handle: Some(meta.handle),
                publish_mode,
            })
        }
        "devto" => {
            let api_key = load_secret(keyring, "devto", "api_key")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Dev.to API key."))?;
            if let Some(msg) = validate_devto_tags(&req.tags) {
                return Err(SocialAdapterError::new("invalid_params", msg));
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: "https://dev.to/api/articles".into(),
                    headers: vec![("api-key".into(), api_key.expose().to_string())],
                    body: Some(json!({
                        "article": {
                            "title": title,
                            "body_markdown": req.text,
                            "published": publish_mode != "draft",
                            "tags": req.tags,
                        }
                    }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Dev.to"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            Ok(SocialPublishOutcome {
                external_id: data
                    .get("id")
                    .and_then(Value::as_u64)
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "posted".into()),
                url: data.get("url").and_then(Value::as_str).map(str::to_string),
                handle: Some(meta.handle),
                publish_mode,
            })
        }
        "hashnode" => {
            let pat = load_secret(keyring, "hashnode", "pat")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Hashnode PAT."))?;
            let pub_id = req
                .target_id
                .as_deref()
                .or(meta.default_target_id.as_deref())
                .ok_or_else(|| SocialAdapterError::new("invalid_params", "Select a Hashnode publication."))?;
            let tags_json: Vec<Value> = req
                .tags
                .iter()
                .map(|t| json!({ "slug": t.trim().to_ascii_lowercase(), "name": t.trim() }))
                .collect();
            let mutation = if publish_mode == "draft" {
                json!({
                    "query": "mutation CreateDraft($input: CreateDraftInput!) { createDraft(input: $input) { draft { id title } } }",
                    "variables": { "input": { "publicationId": pub_id, "title": title, "contentMarkdown": req.text, "tags": tags_json } }
                })
            } else {
                json!({
                    "query": "mutation PublishPost($input: PublishPostInput!) { publishPost(input: $input) { post { id url } } }",
                    "variables": { "input": { "publicationId": pub_id, "title": title, "contentMarkdown": req.text, "tags": tags_json } }
                })
            };
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: "https://gql.hashnode.com".into(),
                    headers: vec![("Authorization".into(), pat.expose().to_string())],
                    body: Some(mutation.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Hashnode"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            if data.get("errors").is_some() {
                return Err(SocialAdapterError::new("api_error", "Hashnode rejected the post."));
            }
            let node = if publish_mode == "draft" {
                data.pointer("/data/createDraft/draft")
            } else {
                data.pointer("/data/publishPost/post")
            };
            Ok(SocialPublishOutcome {
                external_id: node.and_then(|n| n.get("id")).and_then(Value::as_str).unwrap_or("posted").into(),
                url: node.and_then(|n| n.get("url")).and_then(Value::as_str).map(str::to_string),
                handle: Some(meta.handle),
                publish_mode,
            })
        }
        "medium" => {
            let token = load_secret(keyring, "medium", "integration_token")?
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "manual_import_only",
                        "No legacy Medium token stored. Copy Markdown and use Medium Import.",
                    )
                })?;
            let pub_status = if publish_mode == "draft" { "draft" } else { "public" };
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("https://api.medium.com/v1/users/{}/posts", meta.account_id),
                    headers: vec![("Authorization".into(), format!("Bearer {}", token.expose()))],
                    body: Some(json!({
                        "title": title,
                        "contentFormat": "markdown",
                        "content": req.text,
                        "tags": req.tags.iter().take(5).collect::<Vec<_>>(),
                        "publishStatus": pub_status,
                    }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Medium"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            Ok(SocialPublishOutcome {
                external_id: data.pointer("/data/id").and_then(Value::as_str).unwrap_or("posted").into(),
                url: data.pointer("/data/url").and_then(Value::as_str).map(str::to_string),
                handle: Some(meta.handle),
                publish_mode,
            })
        }
        "tumblr" => {
            let token = load_secret(keyring, "tumblr", "access_token")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Tumblr token."))?;
            let blog = req
                .target_id
                .as_deref()
                .or(meta.default_target_id.as_deref())
                .ok_or_else(|| SocialAdapterError::new("invalid_params", "Select a Tumblr blog."))?;
            let state = if publish_mode == "draft" { "draft" } else { "published" };
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("https://api.tumblr.com/v2/blog/{}/posts", percent_encode(blog)),
                    headers: vec![("Authorization".into(), format!("Bearer {}", token.expose()))],
                    body: Some(json!({
                        "content": [{ "type": "text", "text": req.text }],
                        "state": state,
                        "tags": req.tags.join(","),
                    }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if resp.status == 403 {
                return Err(SocialAdapterError::new(
                    "rate_limited",
                    "Tumblr rejected the post (check daily post limit or blog permissions).",
                ));
            }
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Tumblr"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            Ok(SocialPublishOutcome {
                external_id: data
                    .pointer("/response/id")
                    .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
                    .unwrap_or_else(|| "posted".into()),
                url: None,
                handle: Some(meta.handle),
                publish_mode,
            })
        }
        "telegram" => {
            let token = load_secret(keyring, "telegram", "bot_token")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Telegram bot token."))?;
            let chat_id = meta.chat_id.ok_or_else(|| {
                SocialAdapterError::new("not_connected", "Missing Telegram chat_id.")
            })?;
            let mut body = json!({
                "chat_id": chat_id,
                "text": req.text,
            });
            if req.content_format.as_deref() == Some("html") {
                body["parse_mode"] = Value::String("HTML".into());
            } else if req.content_format.as_deref() == Some("markdownv2") {
                body["parse_mode"] = Value::String("MarkdownV2".into());
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("https://api.telegram.org/bot{}/sendMessage", token.expose()),
                    headers: vec![],
                    body: Some(body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status_error(resp.status, "Telegram"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let msg_id = data
                .pointer("/result/message_id")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "posted".into());
            let url = chat_id
                .strip_prefix('@')
                .map(|u| format!("https://t.me/{u}/{msg_id}"));
            Ok(SocialPublishOutcome {
                external_id: msg_id,
                url,
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        "discord" => {
            if meta.auth_mode == "webhook" {
                let raw = load_secret(keyring, "discord", "webhook_url")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Discord webhook."))?;
                let validated = validate_discord_webhook_url(raw.expose())
                    .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
                let url = if validated.contains("?wait=true") {
                    validated
                } else {
                    format!("{validated}?wait=true")
                };
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url,
                        headers: vec![],
                        body: Some(json!({
                            "content": req.text,
                            "allowed_mentions": { "parse": [] },
                        }).to_string()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::unknown(e.message))?;
                if !(200..300).contains(&resp.status) {
                    return Err(map_http_status_error(resp.status, "Discord"));
                }
                let id = resp
                    .json()
                    .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_else(|| "posted".into());
                Ok(SocialPublishOutcome {
                    external_id: id,
                    url: None,
                    handle: Some(meta.handle),
                    publish_mode: "publish".into(),
                })
            } else {
                let token = load_secret(keyring, "discord", "bot_token")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Discord bot token."))?;
                let channel_id = meta.channel_id.unwrap_or_default();
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: format!("https://discord.com/api/v10/channels/{channel_id}/messages"),
                        headers: vec![("Authorization".into(), format!("Bot {}", token.expose()))],
                        body: Some(json!({
                            "content": req.text,
                            "allowed_mentions": { "parse": [] },
                        }).to_string()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::unknown(e.message))?;
                if !(200..300).contains(&resp.status) {
                    return Err(map_http_status_error(resp.status, "Discord"));
                }
                let id = resp
                    .json()
                    .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_else(|| "posted".into());
                Ok(SocialPublishOutcome {
                    external_id: id,
                    url: None,
                    handle: Some(meta.handle),
                    publish_mode: "publish".into(),
                })
            }
        }
        "slack" => {
            if meta.auth_mode == "webhook" {
                let raw = load_secret(keyring, "slack", "webhook_url")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Slack webhook."))?;
                let validated = validate_slack_webhook_url(raw.expose())
                    .map_err(|m| SocialAdapterError::new("invalid_url", m))?;
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: validated,
                        headers: vec![],
                        body: Some(json!({ "text": req.text }).to_string()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::unknown(e.message))?;
                if !(200..300).contains(&resp.status) {
                    return Err(map_http_status_error(resp.status, "Slack"));
                }
                Ok(SocialPublishOutcome {
                    external_id: "ok".into(),
                    url: None,
                    handle: Some(meta.handle),
                    publish_mode: "publish".into(),
                })
            } else {
                let token = load_secret(keyring, "slack", "bot_token")?
                    .ok_or_else(|| SocialAdapterError::new("not_connected", "Missing Slack bot token."))?;
                let channel_id = meta.channel_id.unwrap_or_default();
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: "https://slack.com/api/chat.postMessage".into(),
                        headers: vec![("Authorization".into(), format!("Bearer {}", token.expose()))],
                        body: Some(json!({ "channel": channel_id, "text": req.text }).to_string()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::unknown(e.message))?;
                let data = resp.json().unwrap_or(Value::Null);
                if !(200..300).contains(&resp.status) || data.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(SocialAdapterError::new("api_error", "Slack rejected the message."));
                }
                Ok(SocialPublishOutcome {
                    external_id: data.get("ts").and_then(Value::as_str).unwrap_or("ok").into(),
                    url: None,
                    handle: Some(meta.handle),
                    publish_mode: "publish".into(),
                })
            }
        }
        _ => Err(SocialAdapterError::new(
            "platform_unsupported",
            "Platform is not supported.",
        )),
    }
}

fn map_http_status_error(status: u16, platform_name: &str) -> SocialAdapterError {
    match status {
        401 | 403 => SocialAdapterError::new(
            "auth_failed",
            format!("{platform_name} rejected the stored credentials or permissions."),
        ),
        429 => SocialAdapterError::new(
            "rate_limited",
            format!("{platform_name} rate-limited this request. Try again later."),
        ),
        500..=599 => SocialAdapterError::unknown(format!(
            "{platform_name} returned a server error. Check the platform before retrying."
        )),
        _ => SocialAdapterError::new(
            "api_error",
            format!("{platform_name} rejected the request (HTTP {status})."),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::KeyringError;
    use crate::platform_registry::AiMediaKind;
    use crate::social::http::{SocialHttpError, SocialHttpResponse};
    use crate::social::nostr::NostrEvent;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tempfile::tempdir;

    #[derive(Default)]
    struct MemoryKeyring(Mutex<HashMap<String, String>>);
    impl MemoryKeyring {
        fn new() -> Self {
            Self::default()
        }
    }
    impl KeyringStore for MemoryKeyring {
        fn set(&self, key_ref: &str, secret: &crate::keyring::SecretString) -> Result<(), KeyringError> {
            self.0.lock().unwrap().insert(key_ref.to_string(), secret.expose().to_string());
            Ok(())
        }
        fn get(&self, key_ref: &str) -> Result<crate::keyring::SecretString, KeyringError> {
            self.0
                .lock()
                .unwrap()
                .get(key_ref)
                .map(|v| crate::keyring::SecretString::new(v.clone()))
                .ok_or(KeyringError::NotFound)
        }
        fn delete(&self, key_ref: &str) -> Result<(), KeyringError> {
            self.0.lock().unwrap().remove(key_ref);
            Ok(())
        }
    }

    struct MockHttp {
        handler: Box<dyn FnMut(&SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> + Send>,
    }

    impl SocialHttpTransport for MockHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            (self.handler)(req)
        }
    }

    struct MockNostr;
    impl NostrRelayTransport for MockNostr {
        fn publish_event(&mut self, _r: &str, _e: &NostrEvent) -> Result<bool, &'static str> {
            Ok(true)
        }
        fn nip46_rpc(&mut self, _r: &str, _e: &NostrEvent, _s: &str) -> Result<Option<NostrEvent>, &'static str> {
            Ok(None)
        }
    }

    #[test]
    fn golden_fixture_preflight_produces_distinct_platform_findings() {
        // One shared stressful draft tested across all 13 batch-1 platforms.
        let body = format!(
            "# Heading\n**bold** @everyone <!channel> #buildinpublic {}\n```rs\nlet x = 1;",
            "🚀".repeat(90)
        );
        let req = SocialPublishRequest {
            text: body,
            title: None,
            tags: vec!["Rust".into(), "a".into(), "b".into(), "c".into(), "d".into()],
            target_id: None,
            publish_mode: "publish".into(),
            content_format: Some("markdownv2".into()),
            ai_media_kind: AiMediaKind::TextOnly,
            ai_disclosure_selected: false,
            has_media_caption: false,
                    ..Default::default()
        };

        let farcaster = preflight_platform("farcaster", &req, None);
        assert!(!farcaster.ok);
        assert!(farcaster.checks.iter().any(|c| c.id == "farcaster_utf8_bytes"));

        let devto = preflight_platform("devto", &req, None);
        assert!(!devto.ok);
        assert!(devto.checks.iter().any(|c| c.id == "devto_tags_invalid"));
        assert!(devto.checks.iter().any(|c| c.id == "devto_unbalanced_fence"));

        let slack = preflight_platform("slack", &req, None);
        assert!(slack.checks.iter().any(|c| c.id == "slack_mrkdwn_bold"));
        assert!(slack.checks.iter().any(|c| c.id == "slack_channel_mention"));

        let discord = preflight_platform("discord", &req, None);
        assert!(discord.checks.iter().any(|c| c.id == "discord_everyone_mention"));

        let mastodon = preflight_platform("mastodon", &req, None);
        assert!(mastodon.checks.iter().any(|c| c.id == "mastodon_camelcase_hashtag"));

        let lemmy = preflight_platform("lemmy", &req, None);
        assert!(lemmy.checks.iter().any(|c| c.id == "lemmy_community_required"));
        assert!(lemmy.checks.iter().any(|c| c.id == "lemmy_title_required"));

        let wp = preflight_platform("wordpress", &req, None);
        assert!(wp.checks.iter().any(|c| c.id == "wordpress_duplicate_h1"));

        let tg = preflight_platform("telegram", &req, None);
        assert!(tg.checks.iter().any(|c| c.id == "telegram_markdownv2_escape"));

        let hashnode = preflight_platform("hashnode", &req, None);
        assert!(hashnode.checks.iter().any(|c| c.id == "hashnode_publication_required"));

        // Plain text MUST NOT trigger AI disclosure nudge on any platform.
        for id in crate::social::BATCH1_PLATFORM_IDS {
            let res = preflight_platform(id, &req, None);
            assert!(!res.ai_disclosure_hint.should_nudge, "{id} should not nudge on text_only");
        }
    }

    #[test]
    fn ghost_hs256_jwt_has_three_base64url_segments() {
        let jwt = sign_ghost_admin_jwt("64aa11:0123456789abcdef0123456789abcdef", 1700000000).unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        assert!(sign_ghost_admin_jwt("no-colon", 1700000000).is_err());
        assert!(sign_ghost_admin_jwt("id:not-hex!", 1700000000).is_err());
    }

    #[test]
    fn lemmy_never_persists_password_or_totp_and_mastodon_uses_dynamic_limit() {
        let tmp = tempdir().unwrap();
        let kr = MemoryKeyring::new();
        let mut http = MockHttp {
            handler: Box::new(|req| {
                if req.url.ends_with("/api/v3/user/login") {
                    Ok(SocialHttpResponse { status: 200, body: r#"{"jwt":"lemmy-jwt-123"}"#.into() })
                } else if req.url.contains("/api/v3/community/list") {
                    Ok(SocialHttpResponse { status: 200, body: r#"{"communities":[{"community":{"id":42,"name":"rust"}}]}"#.into() })
                } else if req.url.ends_with("/api/v1/accounts/verify_credentials") {
                    Ok(SocialHttpResponse { status: 200, body: r#"{"id":"9","acct":"alice"}"#.into() })
                } else if req.url.ends_with("/api/v2/instance") {
                    Ok(SocialHttpResponse { status: 200, body: r#"{"configuration":{"statuses":{"max_characters":1200}}}"#.into() })
                } else {
                    Ok(SocialHttpResponse { status: 404, body: "{}".into() })
                }
            }),
        };

        let lemmy_status = connect_platform(
            "lemmy",
            &json!({
                "instance_url": "lemmy.world",
                "username_or_email": "alice",
                "password": "SUPER_SECRET_PASSWORD",
                "totp_2fa_token": "123456"
            }),
            tmp.path(),
            &kr,
            &mut http,
            1700000000,
        ).unwrap();
        assert_eq!(lemmy_status.targets.len(), 1);
        let meta_raw = std::fs::read_to_string(tmp.path().join("social/lemmy.json")).unwrap();
        assert!(!meta_raw.contains("SUPER_SECRET_PASSWORD"));
        assert!(!meta_raw.contains("123456"));
        assert!(!meta_raw.contains("lemmy-jwt-123"));

        let masto_status = connect_platform(
            "mastodon",
            &json!({ "instance_url": "mastodon.social", "access_token": "tok-abc" }),
            tmp.path(),
            &kr,
            &mut http,
            1700000000,
        ).unwrap();
        assert_eq!(masto_status.char_limit, Some(1200));

        // Zero-network status check when probe=false
        let mut exploding_http = MockHttp {
            handler: Box::new(|_| panic!("must not dial when probe=false")),
        };
        let cached = status_platform("mastodon", tmp.path(), &kr, false, &mut exploding_http, 1700000000).unwrap();
        assert_eq!(cached.status, "connected");
        assert_eq!(cached.char_limit, Some(1200));
    }

    #[test]
    fn discord_webhook_never_echoes_url_and_blocks_private_hosts() {
        assert!(validate_discord_webhook_url("https://discord.com/api/webhooks/123/secret").is_ok());
        let err = validate_discord_webhook_url("https://evil.example/api/webhooks/123/secret").unwrap_err();
        assert!(!err.contains("secret"));
        assert!(validate_slack_webhook_url("https://hooks.slack.com/services/T/B/X").is_ok());
        let err2 = validate_slack_webhook_url("https://127.0.0.1/services/T/B/X").unwrap_err();
        assert!(!err2.contains("127.0.0.1"));
    }

    #[test]
    fn wordpress_sanitizes_html_and_supports_draft_mode() {
        use std::sync::Arc;
        let tmp = tempdir().unwrap();
        let kr = MemoryKeyring::new();
        let seen_body = Arc::new(Mutex::new(String::new()));
        let seen_clone = Arc::clone(&seen_body);
        let mut http = MockHttp {
            handler: Box::new(move |req| {
                if req.url.ends_with("/users/me") {
                    Ok(SocialHttpResponse { status: 200, body: r#"{"id":1}"#.into() })
                } else {
                    *seen_clone.lock().unwrap() = req.body.clone().unwrap_or_default();
                    Ok(SocialHttpResponse { status: 201, body: r#"{"id":99,"link":"https://blog.example.com/?p=99"}"#.into() })
                }
            }),
        };
        connect_platform(
            "wordpress",
            &json!({ "site_url": "https://blog.example.com", "username": "ed", "app_password": "pw" }),
            tmp.path(),
            &kr,
            &mut http,
            1700000000,
        ).unwrap();
        let mut nostr = MockNostr;
        let out = publish_platform(
            "wordpress",
            &SocialPublishRequest {
                title: Some("Hello".into()),
                text: "Hi <script>alert(1)</script> world".into(),
                publish_mode: "draft".into(),
                ..Default::default()
            },
            tmp.path(),
            &kr,
            &mut http,
            &mut nostr,
            1700000000,
        ).unwrap();
        assert_eq!(out.publish_mode, "draft");
        let body = seen_body.lock().unwrap();
        assert!(body.contains("\"status\":\"draft\""));
        assert!(!body.contains("<script"));
    }

    enum MockSignerMode {
        Valid,
        NoResponse,
        AuthUrl,
        ErrorWithSecret,
        TamperedSignedEvent,
        RejectRelays,
    }

    struct MockNip46Relay {
        signer_secret: [u8; 32],
        user_secret: [u8; 32],
        mode: MockSignerMode,
        methods_seen: Vec<String>,
        published_events: Vec<NostrEvent>,
        last_connect_secret: Option<String>,
    }

    impl NostrRelayTransport for MockNip46Relay {
        fn publish_event(&mut self, _relay: &str, event: &NostrEvent) -> Result<bool, &'static str> {
            self.published_events.push(event.clone());
            Ok(!matches!(self.mode, MockSignerMode::RejectRelays))
        }

        fn nip46_rpc(
            &mut self,
            _relay: &str,
            request_event: &NostrEvent,
            expected_sender: &str,
        ) -> Result<Option<NostrEvent>, &'static str> {
            use crate::social::nostr::{nip44_conversation_key, nip44_decrypt, nip44_encrypt};
            let (signer_pk, _) = pubkey_hex_from_secret(&self.signer_secret)?;
            assert_eq!(signer_pk, expected_sender);
            if matches!(self.mode, MockSignerMode::NoResponse) {
                return Ok(None);
            }
            let conv = nip44_conversation_key(&self.signer_secret, &request_event.pubkey)?;
            let req_json: Value = serde_json::from_str(&nip44_decrypt(&conv, &request_event.content)?)
                .map_err(|_| "bad req json")?;
            let id = req_json["id"].as_str().unwrap_or_default().to_string();
            let method = req_json["method"].as_str().unwrap_or_default().to_string();
            self.methods_seen.push(method.clone());

            let resp_body = match (&self.mode, method.as_str()) {
                (MockSignerMode::AuthUrl, _) => json!({
                    "id": id,
                    "result": "auth_url",
                    "error": "https://signer.example/approve?token=topsecret_auth_tok"
                }),
                (MockSignerMode::ErrorWithSecret, _) => json!({
                    "id": id,
                    "error": "denied: topsecret_bunker_tok"
                }),
                (_, "connect") => {
                    self.last_connect_secret = req_json["params"].get(1).and_then(Value::as_str).map(str::to_string);
                    json!({ "id": id, "result": "ack" })
                }
                (MockSignerMode::TamperedSignedEvent, "sign_event") => {
                    let unsigned: Value = serde_json::from_str(req_json["params"][0].as_str().unwrap()).unwrap();
                    let tags: Vec<Vec<String>> = serde_json::from_value(unsigned["tags"].clone()).unwrap();
                    let mut ev = sign_nostr_event(
                        &self.user_secret,
                        unsigned["created_at"].as_u64().unwrap(),
                        unsigned["kind"].as_u64().unwrap() as u16,
                        tags,
                        unsigned["content"].as_str().unwrap().to_string(),
                    )?;
                    ev.content = "tampered content".into();
                    json!({ "id": id, "result": serde_json::to_string(&ev).unwrap() })
                }
                (_, "sign_event") => {
                    let unsigned: Value = serde_json::from_str(req_json["params"][0].as_str().unwrap()).unwrap();
                    let tags: Vec<Vec<String>> = serde_json::from_value(unsigned["tags"].clone()).unwrap();
                    let ev = sign_nostr_event(
                        &self.user_secret,
                        unsigned["created_at"].as_u64().unwrap(),
                        unsigned["kind"].as_u64().unwrap() as u16,
                        tags,
                        unsigned["content"].as_str().unwrap().to_string(),
                    )?;
                    json!({ "id": id, "result": serde_json::to_string(&ev).unwrap() })
                }
                _ => json!({ "id": id, "error": "unsupported" }),
            };

            let enc = nip44_encrypt(&conv, &resp_body.to_string())?;
            let resp_ev = sign_nostr_event(
                &self.signer_secret,
                request_event.created_at,
                24133,
                vec![vec!["p".into(), request_event.pubkey.clone()]],
                enc,
            )?;
            Ok(Some(resp_ev))
        }
    }

    #[test]
    fn nostr_bunker_connect_and_publish_succeed_with_mock_signer() {
        let tmp = tempdir().unwrap();
        let kr = MemoryKeyring::new();
        let mut http = MockHttp {
            handler: Box::new(|_| unreachable!("nostr must not use HTTP transport")),
        };
        let signer_secret = [21u8; 32];
        let user_secret = [22u8; 32];
        let (signer_pk, _) = pubkey_hex_from_secret(&signer_secret).unwrap();
        let (user_pk, _) = pubkey_hex_from_secret(&user_secret).unwrap();
        let secret_token = "topsecret_bunker_tok";
        let bunker_url = format!("bunker://{signer_pk}?relay=wss%3A%2F%2Frelay.damus.io&secret={secret_token}");

        let status = connect_platform(
            "nostr",
            &json!({ "bunker_url": bunker_url }),
            tmp.path(),
            &kr,
            &mut http,
            1700000000,
        )
        .unwrap();
        assert_eq!(status.auth_mode.as_deref(), Some("bunker"));

        // Local client keypair generated and stored ONLY in OS Keychain.
        let client_key_hex = load_secret(&kr, "nostr", "bunker_client_key")
            .unwrap()
            .expect("client keypair must be stored in keyring")
            .expose()
            .to_string();
        assert_eq!(client_key_hex.len(), 64);

        // Reconnecting with bunker:// preserves existing client keypair.
        connect_platform(
            "nostr",
            &json!({ "bunker_url": bunker_url }),
            tmp.path(),
            &kr,
            &mut http,
            1700000001,
        )
        .unwrap();
        assert_eq!(
            load_secret(&kr, "nostr", "bunker_client_key").unwrap().unwrap().expose(),
            client_key_hex
        );

        let meta_raw = std::fs::read_to_string(tmp.path().join("social/nostr.json")).unwrap();
        assert!(!meta_raw.contains(secret_token));
        assert!(!meta_raw.contains(&client_key_hex));
        assert!(!meta_raw.contains("bunker://"));
        let status_json = status.to_json().to_string();
        assert!(!status_json.contains(secret_token));
        assert!(!status_json.contains(&client_key_hex));
        assert!(!status_json.contains("bunker://"));

        let mut mock = MockNip46Relay {
            signer_secret,
            user_secret,
            mode: MockSignerMode::Valid,
            methods_seen: vec![],
            published_events: vec![],
            last_connect_secret: None,
        };
        let req = SocialPublishRequest {
            text: "Hello from NIP-46".into(),
            tags: vec!["Nostr".into()],
            publish_mode: "publish".into(),
            ..Default::default()
        };
        let out = publish_platform("nostr", &req, tmp.path(), &kr, &mut http, &mut mock, 1700000100).unwrap();
        assert_eq!(mock.methods_seen, vec!["connect", "sign_event"]);
        assert_eq!(mock.last_connect_secret.as_deref(), Some(secret_token));
        assert_eq!(mock.published_events.len(), 1);
        assert_eq!(mock.published_events[0].kind, 1);
        assert_eq!(mock.published_events[0].pubkey, user_pk);
        assert_eq!(mock.published_events[0].content, "Hello from NIP-46");
        assert_eq!(mock.published_events[0].tags, vec![vec!["t".to_string(), "nostr".to_string()]]);
        assert_eq!(out.external_id, mock.published_events[0].id);
        let out_json = serde_json::to_string(&out).unwrap();
        assert!(!out_json.contains(secret_token));
        assert!(!out_json.contains(&client_key_hex));

        // Second publish reuses the connected session without re-sending connect.
        let _ = publish_platform("nostr", &req, tmp.path(), &kr, &mut http, &mut mock, 1700000200).unwrap();
        assert_eq!(mock.methods_seen, vec!["connect", "sign_event", "sign_event"]);

        // Disconnect removes bunker URI and client keypair from OS Keychain.
        disconnect_platform("nostr", tmp.path(), &kr);
        assert!(load_secret(&kr, "nostr", "bunker").unwrap().is_none());
        assert!(load_secret(&kr, "nostr", "bunker_client_key").unwrap().is_none());
    }

    #[test]
    fn nostr_bunker_fails_clearly_without_response_approval_or_valid_sig() {
        let secret_token = "topsecret_bunker_tok";
        let signer_secret = [31u8; 32];
        let user_secret = [32u8; 32];
        let (signer_pk, _) = pubkey_hex_from_secret(&signer_secret).unwrap();
        let bunker_url = format!("bunker://{signer_pk}?relay=wss%3A%2F%2Frelay.damus.io&secret={secret_token}");
        let req = SocialPublishRequest {
            text: "Wait for signer".into(),
            publish_mode: "publish".into(),
            ..Default::default()
        };

        for (mode, expected_kind, check_no_publish) in [
            (MockSignerMode::NoResponse, "remote_signer_approval_required", true),
            (MockSignerMode::AuthUrl, "remote_signer_approval_required", true),
            (MockSignerMode::ErrorWithSecret, "remote_signer_approval_required", true),
            (MockSignerMode::TamperedSignedEvent, "invalid_signed_event", true),
            (MockSignerMode::RejectRelays, "unknown_outcome", false),
        ] {
            let tmp = tempdir().unwrap();
            let kr = MemoryKeyring::new();
            let mut http = MockHttp {
                handler: Box::new(|_| unreachable!("nostr must not use HTTP transport")),
            };
            connect_platform(
                "nostr",
                &json!({ "bunker_url": bunker_url }),
                tmp.path(),
                &kr,
                &mut http,
                1700000000,
            )
            .unwrap();
            let client_key_hex = load_secret(&kr, "nostr", "bunker_client_key")
                .unwrap()
                .unwrap()
                .expose()
                .to_string();
            let mut mock = MockNip46Relay {
                signer_secret,
                user_secret,
                mode,
                methods_seen: vec![],
                published_events: vec![],
                last_connect_secret: None,
            };
            let err = publish_platform("nostr", &req, tmp.path(), &kr, &mut http, &mut mock, 1700000100)
                .unwrap_err();
            assert_eq!(err.kind, expected_kind);
            if check_no_publish {
                assert!(!err.uncertain_outcome);
                assert!(mock.published_events.is_empty());
            }
            if expected_kind == "remote_signer_approval_required" {
                let meta = load_meta(tmp.path(), "nostr").unwrap().unwrap();
                assert!(meta.bunker_connected_at.is_none());
                assert!(
                    err.message.to_ascii_lowercase().contains("approve")
                        && err.message.to_ascii_lowercase().contains("signer app"),
                    "expected approval guidance, got: {}",
                    err.message
                );
            }
            assert!(!err.message.contains(secret_token));
            assert!(!err.message.contains("topsecret_auth_tok"));
            assert!(!err.message.contains(&client_key_hex));
            assert!(!err.message.contains("bunker://"));
        }
    }

    #[test]
    fn nostr_nsec_publish_still_works_and_does_not_echo_key() {
        let tmp = tempdir().unwrap();
        let kr = MemoryKeyring::new();
        let mut http = MockHttp {
            handler: Box::new(|_| unreachable!("nostr must not use HTTP transport")),
        };
        let sk_bytes = [41u8; 32];
        let hrp = bech32::Hrp::parse("nsec").unwrap();
        let nsec = bech32::encode::<bech32::Bech32>(hrp, &sk_bytes).unwrap();
        let (expected_pk, _) = pubkey_hex_from_secret(&sk_bytes).unwrap();

        let status = connect_platform(
            "nostr",
            &json!({ "auth_mode": "nsec", "nsec": nsec }),
            tmp.path(),
            &kr,
            &mut http,
            1700000000,
        )
        .unwrap();
        assert_eq!(status.auth_mode.as_deref(), Some("nsec"));
        assert!(!status.to_json().to_string().contains(&nsec));

        let mut mock = MockNip46Relay {
            signer_secret: [51u8; 32],
            user_secret: [52u8; 32],
            mode: MockSignerMode::Valid,
            methods_seen: vec![],
            published_events: vec![],
            last_connect_secret: None,
        };
        let out = publish_platform(
            "nostr",
            &SocialPublishRequest {
                text: "Local nsec post".into(),
                publish_mode: "publish".into(),
                ..Default::default()
            },
            tmp.path(),
            &kr,
            &mut http,
            &mut mock,
            1700000100,
        )
        .unwrap();
        assert!(mock.methods_seen.is_empty());
        assert_eq!(
            mock.published_events.len(),
            crate::social::nostr::DEFAULT_NOSTR_RELAYS.len()
        );
        assert!(mock.published_events.iter().all(|ev| ev.pubkey == expected_pk));
        assert_eq!(out.external_id, mock.published_events[0].id);
        assert!(!serde_json::to_string(&out).unwrap().contains(&nsec));
        let meta_raw = std::fs::read_to_string(tmp.path().join("social/nostr.json")).unwrap();
        assert!(!meta_raw.contains(&nsec));
    }
}
