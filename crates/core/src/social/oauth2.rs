//! Generic loopback OAuth 2.0 PKCE flow runner for Mastodon (dynamic app
//! registration) and Tumblr, sharing the single global callback port 53682.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use crate::external_url::{
    validate_external_url, TUMBLR_OAUTH2_AUTHORIZE_URL, X_OAUTH2_REDIRECT_URI,
};
use crate::keyring::KeyringStore;
use crate::publish::sha256_bytes;
use crate::social::http::{
    normalize_public_instance_url, PinnedSocialHttpTransport, SocialHttpRequest,
    SocialHttpTransport,
};
use crate::social::platforms::connect_platform;
use crate::social::SocialStatusInfo;
use crate::x_auth::{bind_oauth2_callback_listener, parse_oauth2_callback_request};
use crate::x_crypto::{base64url_encode, fill_random, hex_encode, percent_encode};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum GenericOAuth2State {
    Pending,
    Connected { account: SocialStatusInfo },
    Cancelled,
    TimedOut,
    Failed { message: String },
}

pub struct ActiveGenericOAuth2Flow {
    pub flow_id: String,
    pub platform: String,
    pub expires_at: u64,
    port: u16,
    cancel: Arc<AtomicBool>,
    state: Arc<Mutex<GenericOAuth2State>>,
}

impl ActiveGenericOAuth2Flow {
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        let mut st = self.state.lock().expect("oauth2 flow lock poisoned");
        if matches!(*st, GenericOAuth2State::Pending) {
            *st = GenericOAuth2State::Cancelled;
        }
        let _ = std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(50),
        );
    }

    pub fn poll(&self) -> GenericOAuth2State {
        self.state.lock().expect("oauth2 flow lock poisoned").clone()
    }

    pub fn is_terminal(&self) -> bool {
        !matches!(self.poll(), GenericOAuth2State::Pending)
    }
}

fn gen_token(len: usize) -> Result<String, &'static str> {
    let mut buf = vec![0u8; len];
    fill_random(&mut buf).map_err(|_| "OS random source unavailable.")?;
    Ok(base64url_encode(&buf))
}

fn gen_flow_id() -> Result<String, &'static str> {
    let mut buf = [0u8; 16];
    fill_random(&mut buf).map_err(|_| "OS random source unavailable.")?;
    Ok(hex_encode(&buf))
}

/// Start a loopback OAuth 2.0 PKCE flow for `mastodon` or `tumblr`.
#[allow(clippy::too_many_arguments)]
pub fn start_generic_oauth2_flow(
    platform: &str,
    params: &Value,
    port: u16,
    timeout: Duration,
    now_secs: u64,
    root: PathBuf,
    keyring: Arc<dyn KeyringStore + Send + Sync>,
    http: &mut dyn SocialHttpTransport,
) -> Result<(ActiveGenericOAuth2Flow, String), String> {
    let (client_id, client_secret, authorize_url, token_url, instance_url) = match platform {
        "mastodon" => {
            let raw_instance = params
                .get("instance_url")
                .and_then(Value::as_str)
                .ok_or_else(|| "Mastodon instance domain is required.".to_string())?;
            let (base, _host) = normalize_public_instance_url(raw_instance)
                .map_err(|m| m.to_string())?;
            // Dynamic app registration per Mastodon spec.
            let reg = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/api/v1/apps"),
                    headers: vec![],
                    body: Some(
                        json!({
                            "client_name": "Crevv Desktop",
                            "redirect_uris": X_OAUTH2_REDIRECT_URI,
                            "scopes": "read read:accounts write:statuses",
                        })
                        .to_string(),
                    ),
                    form_encoded: false,
                })
                .map_err(|e| e.message.to_string())?;
            if !(200..300).contains(&reg.status) {
                return Err("Mastodon app registration failed.".into());
            }
            let data = reg.json().ok_or_else(|| "Invalid Mastodon registration response.".to_string())?;
            let cid = data
                .get("client_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Mastodon did not return client_id.".to_string())?
                .to_string();
            let csec = data
                .get("client_secret")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            (
                cid,
                csec,
                format!("{base}/oauth/authorize"),
                format!("{base}/oauth/token"),
                Some(base),
            )
        }
        "tumblr" => {
            let cid = params
                .get("client_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Tumblr client_id is required.".to_string())?
                .to_string();
            let csec = params
                .get("client_secret")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            (
                cid,
                csec,
                TUMBLR_OAUTH2_AUTHORIZE_URL.to_string(),
                "https://api.tumblr.com/v2/oauth2/token".to_string(),
                None,
            )
        }
        _ => return Err("OAuth 2.0 browser flow is not supported for this platform.".into()),
    };

    let verifier = gen_token(32).map_err(|m| m.to_string())?;
    let challenge = base64url_encode(&sha256_bytes(verifier.as_bytes()));
    let state_tok = gen_token(24).map_err(|m| m.to_string())?;
    let flow_id = gen_flow_id().map_err(|m| m.to_string())?;
    let scope = match platform {
        "mastodon" => "read read:accounts write:statuses",
        "tumblr" => "basic write offline_access",
        _ => "",
    };

    let auth_url = format!(
        "{authorize_url}?response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
        percent_encode(&client_id),
        percent_encode(X_OAUTH2_REDIRECT_URI),
        percent_encode(scope),
        percent_encode(&state_tok),
        percent_encode(&challenge),
    );
    validate_external_url(&auth_url)
        .map_err(|_| "Generated authorization URL failed safety validation.".to_string())?;

    let listener = bind_oauth2_callback_listener(port)
        .map_err(|_| "Callback port 53682 is busy. Cancel any pending login and try again.".to_string())?;

    let cancel = Arc::new(AtomicBool::new(false));
    let state = Arc::new(Mutex::new(GenericOAuth2State::Pending));
    let cancel_bg = Arc::clone(&cancel);
    let state_bg = Arc::clone(&state);
    let platform_bg = platform.to_string();

    std::thread::spawn(move || {
        let deadline = Instant::now() + timeout;
        let code = loop {
            if cancel_bg.load(Ordering::SeqCst) {
                return;
            }
            if Instant::now() >= deadline {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::TimedOut;
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 4096];
                    use std::io::{Read, Write};
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let params = match parse_oauth2_callback_request(&raw) {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                    if params.get("state").map(String::as_str) != Some(state_tok.as_str()) {
                        let body = "<html><body><h2>Authorization failed</h2><p>State mismatch. Return to Crevv and try again.</p></body></html>";
                        let _ = stream.write_all(format!("HTTP/1.1 400 Bad Request\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
                        *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                            message: "Authorization state mismatch.".into(),
                        };
                        return;
                    }
                    let Some(auth_code) = params.get("code").cloned().filter(|c| !c.is_empty()) else {
                        *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                            message: "Authorization was cancelled or denied.".into(),
                        };
                        return;
                    };
                    let body = "<html><body><h2>Connected</h2><p>You can close this tab and return to Crevv.</p></body></html>";
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
                    break auth_code;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(_) => {
                    *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                        message: "Local callback listener failed.".into(),
                    };
                    return;
                }
            }
        };

        let mut form = format!(
            "grant_type=authorization_code&code={}&redirect_uri={}&client_id={}&code_verifier={}",
            percent_encode(&code),
            percent_encode(X_OAUTH2_REDIRECT_URI),
            percent_encode(&client_id),
            percent_encode(&verifier),
        );
        if let Some(ref secret) = client_secret {
            form.push_str("&client_secret=");
            form.push_str(&percent_encode(secret));
        }

        let mut tr = PinnedSocialHttpTransport;
        let token_resp = match tr.execute(&SocialHttpRequest {
            method: "POST".into(),
            url: token_url,
            headers: vec![],
            body: Some(form),
            form_encoded: true,
        }) {
            Ok(r) if (200..300).contains(&r.status) => r,
            _ => {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                    message: "Token exchange failed.".into(),
                };
                return;
            }
        };
        let tok_json = token_resp.json().unwrap_or(Value::Null);
        let Some(access_token) = tok_json.get("access_token").and_then(Value::as_str).map(str::to_string) else {
            *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                message: "Provider did not return an access token.".into(),
            };
            return;
        };
        let mut connect_params = json!({ "access_token": access_token });
        if let Some(inst) = instance_url {
            connect_params["instance_url"] = Value::String(inst);
        }
        if let Some(refresh) = tok_json.get("refresh_token").and_then(Value::as_str) {
            connect_params["refresh_token"] = Value::String(refresh.to_string());
        }
        let mut relay = crate::social::nostr::TlsNostrRelayTransport;
        let _ = &mut relay;
        match connect_platform(
            &platform_bg,
            &connect_params,
            &root,
            keyring.as_ref(),
            &mut tr,
            now_secs,
        ) {
            Ok(account) => {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Connected { account };
            }
            Err(err) => {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                    message: err.message,
                };
            }
        }
    });

    Ok((
        ActiveGenericOAuth2Flow {
            flow_id,
            platform: platform.to_string(),
            expires_at: now_secs + timeout.as_secs(),
            port,
            cancel,
            state,
        },
        auth_url,
    ))
}
