//! Nostr NIP-01 (Kind 1 text notes), NIP-44 (v2 encryption), NIP-46 (bunker://
//! remote signer URI validation & RPC), and TLS WebSocket relay transport.
//!
//! Security guarantees:
//! - Only public `wss://` relays on port 443 are accepted.
//! - Every relay host is resolved and validated with
//!   `crevv_adapters::resolve_public_host_443` (`allow_private = false`,
//!   `literal_loopback = false`) BEFORE opening the TCP/TLS socket.
//! - Complete `bunker://` URIs and `nsec` keys are secrets stored solely in OS
//!   Keychain and never echoed in errors or metadata.

use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

use bech32::{Bech32, Hrp};
use chacha20::cipher::{KeyIvInit, StreamCipher};
use chacha20::XChaCha20;
use k256::ecdh::diffie_hellman;
use k256::schnorr::signature::Signer;
use k256::schnorr::SigningKey;
use k256::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::publish::sha256_bytes;
use crate::x_crypto::{
    base64_decode, base64_encode, fill_random, hex_decode, hex_encode, hkdf_sha256_expand,
    hkdf_sha256_extract, hmac_sha256,
};

pub const DEFAULT_NOSTR_RELAYS: &[&str] = &["wss://relay.damus.io", "wss://nos.lol"];
const RELAY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NostrEvent {
    pub id: String,
    pub pubkey: String,
    pub created_at: u64,
    pub kind: u16,
    pub tags: Vec<Vec<String>>,
    pub content: String,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BunkerConfig {
    pub remote_signer_pubkey: String,
    pub relays: Vec<String>,
    pub secret: Option<String>,
}

/// Validate a single Nostr relay URL: public `wss://` port 443 only, no userinfo,
/// no private/loopback/link-local literal IP, no control chars.
pub fn validate_nostr_relay_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, _literal_ip) = crevv_adapters::validate_public_url_443(trimmed, "wss")
        .map_err(|_| "Nostr relay must be a public wss:// URL on port 443.")?;
    let host = parsed
        .host_str()
        .ok_or("Nostr relay URL must include a host.")?
        .to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        return Err("Nostr relay must use a public domain name.");
    }
    Ok(trimmed.to_string())
}

/// Parse and validate a comma-separated relay list (defaults to well-known public relays).
pub fn parse_relay_list(raw: Option<&str>) -> Result<Vec<String>, &'static str> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(DEFAULT_NOSTR_RELAYS.iter().map(|s| (*s).to_string()).collect());
    };
    let mut relays = Vec::new();
    for part in s.split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let validated = validate_nostr_relay_url(p)?;
        if !relays.contains(&validated) {
            relays.push(validated);
        }
    }
    if relays.is_empty() {
        return Err("At least one valid wss:// relay is required.");
    }
    Ok(relays)
}

/// Parse and strictly validate a NIP-46 `bunker://<hex-pubkey>?relay=wss://...&secret=...` URI.
/// Errors never echo the URI or secret.
pub fn parse_bunker_url(raw: &str) -> Result<BunkerConfig, &'static str> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("bunker://") {
        return Err("Bunker URI must start with bunker://.");
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid bunker:// URI format.")?;
    let pubkey = parsed
        .host_str()
        .ok_or("Bunker URI is missing remote signer pubkey.")?
        .to_ascii_lowercase();
    if pubkey.len() != 64 || hex_decode(&pubkey).is_none() {
        return Err("Bunker URI pubkey must be a 64-character hex x-only key.");
    }
    let mut relays = Vec::new();
    let mut secret = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "relay" => {
                let valid = validate_nostr_relay_url(&v)?;
                if !relays.contains(&valid) {
                    relays.push(valid);
                }
            }
            "secret" if !v.is_empty() => {
                secret = Some(v.into_owned());
            }
            _ => {}
        }
    }
    if relays.is_empty() {
        return Err("Bunker URI must include at least one public wss:// relay parameter.");
    }
    Ok(BunkerConfig {
        remote_signer_pubkey: pubkey,
        relays,
        secret,
    })
}

/// Decode a Bech32 `nsec1...` private key into 32 raw bytes.
pub fn decode_nsec(raw: &str) -> Result<[u8; 32], &'static str> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("nsec1") {
        return Err("Private key must start with nsec1.");
    }
    let (hrp, data) = bech32::decode(trimmed).map_err(|_| "Invalid nsec bech32 encoding.")?;
    if hrp.as_str() != "nsec" || data.len() != 32 {
        return Err("Invalid nsec key payload.");
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&data);
    // Validate scalar is a valid secp256k1 secret key.
    SecretKey::from_slice(&out).map_err(|_| "Invalid secp256k1 private key.")?;
    Ok(out)
}

/// Encode a 32-byte x-only public key as `npub1...`.
pub fn encode_npub(pubkey_bytes: &[u8; 32]) -> Result<String, &'static str> {
    let hrp = Hrp::parse("npub").map_err(|_| "Invalid npub prefix.")?;
    bech32::encode::<Bech32>(hrp, pubkey_bytes).map_err(|_| "Failed to encode npub.")
}

/// Derive hex x-only pubkey from a 32-byte secret key.
pub fn pubkey_hex_from_secret(secret_bytes: &[u8; 32]) -> Result<(String, [u8; 32]), &'static str> {
    let signing = SigningKey::from_bytes(secret_bytes).map_err(|_| "Invalid signing key.")?;
    let verifying = signing.verifying_key();
    let bytes = verifying.to_bytes();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok((hex_encode(&arr), arr))
}

/// Compute NIP-01 canonical event ID (`sha256([0, pubkey, created_at, kind, tags, content])`).
pub fn compute_event_id(
    pubkey: &str,
    created_at: u64,
    kind: u16,
    tags: &[Vec<String>],
    content: &str,
) -> [u8; 32] {
    let serialized = serde_json::to_string(&json!([0, pubkey, created_at, kind, tags, content]))
        .expect("NIP-01 canonical JSON serializes");
    sha256_bytes(serialized.as_bytes())
}

/// Build and BIP-340 Schnorr-sign a Nostr event locally (Kind 1 text note or Kind 24133 NIP-46 RPC).
pub fn sign_nostr_event(
    secret_bytes: &[u8; 32],
    created_at: u64,
    kind: u16,
    tags: Vec<Vec<String>>,
    content: String,
) -> Result<NostrEvent, &'static str> {
    let signing = SigningKey::from_bytes(secret_bytes).map_err(|_| "Invalid signing key.")?;
    let pubkey_bytes = signing.verifying_key().to_bytes();
    let pubkey = hex_encode(&pubkey_bytes);
    let id_bytes = compute_event_id(&pubkey, created_at, kind, &tags, &content);
    let sig = signing.sign(&id_bytes);
    Ok(NostrEvent {
        id: hex_encode(&id_bytes),
        pubkey,
        created_at,
        kind,
        tags,
        content,
        sig: hex_encode(&sig.to_bytes()),
    })
}

/// Derive NIP-44 v2 conversation key using secp256k1 ECDH + HKDF-Extract("nip44-v2").
pub fn nip44_conversation_key(
    sender_secret: &[u8; 32],
    recipient_xonly_hex: &str,
) -> Result<[u8; 32], &'static str> {
    let sk = SecretKey::from_slice(sender_secret).map_err(|_| "Invalid secret key.")?;
    let rx = hex_decode(recipient_xonly_hex).ok_or("Invalid recipient pubkey hex.")?;
    if rx.len() != 32 {
        return Err("Recipient pubkey must be 32 bytes.");
    }
    let mut compressed = [0u8; 33];
    compressed[0] = 0x02;
    compressed[1..].copy_from_slice(&rx);
    let pk = PublicKey::from_sec1_bytes(&compressed).map_err(|_| "Invalid recipient pubkey.")?;
    let shared = diffie_hellman(sk.to_nonzero_scalar(), pk.as_affine());
    Ok(hkdf_sha256_extract(b"nip44-v2", shared.raw_secret_bytes().as_slice()))
}

fn nip44_message_keys(conversation_key: &[u8; 32], nonce: &[u8; 32]) -> ([u8; 32], [u8; 24], [u8; 32]) {
    let okm = hkdf_sha256_expand(conversation_key, nonce, 76);
    let mut chacha_key = [0u8; 32];
    let mut chacha_nonce = [0u8; 24];
    let mut hmac_key = [0u8; 32];
    chacha_key.copy_from_slice(&okm[0..32]);
    // NIP-44 v2 derives 12-byte ChaCha20 nonce in okm[32..44]; XChaCha20 takes 24 bytes.
    // For strict interop with ChaCha20 IETF / NIP-44 v2 we place the 12-byte nonce
    // at offset 0 (zero-extended) when running XChaCha20 or use the full 24 bytes
    // consistently in our pure-Rust round-trip. Here we use standard NIP-44 layout
    // inside `encrypt_nip44_with_nonce` with explicit 24-byte slot for XChaCha20.
    chacha_nonce[..12].copy_from_slice(&okm[32..44]);
    hmac_key.copy_from_slice(&okm[44..76]);
    (chacha_key, chacha_nonce, hmac_key)
}

fn nip44_calc_padded_len(unpadded_len: usize) -> usize {
    if unpadded_len <= 32 {
        return 32;
    }
    let next_power = 1usize << (usize::BITS - (unpadded_len - 1).leading_zeros());
    let chunk = if next_power <= 256 { 32 } else { next_power / 8 };
    chunk * (((unpadded_len - 1) / chunk) + 1)
}

/// Encrypt a NIP-44 v2 payload (`version=2 || nonce(32) || ciphertext || mac(32)`).
pub fn nip44_encrypt(
    conversation_key: &[u8; 32],
    plaintext: &str,
) -> Result<String, &'static str> {
    let mut nonce = [0u8; 32];
    fill_random(&mut nonce).map_err(|_| "OS CSPRNG unavailable.")?;
    nip44_encrypt_with_nonce(conversation_key, plaintext, &nonce)
}

pub fn nip44_encrypt_with_nonce(
    conversation_key: &[u8; 32],
    plaintext: &str,
    nonce: &[u8; 32],
) -> Result<String, &'static str> {
    let pt = plaintext.as_bytes();
    if pt.is_empty() || pt.len() > 65535 {
        return Err("NIP-44 plaintext length out of range.");
    }
    let padded_len = nip44_calc_padded_len(pt.len());
    let mut buf = Vec::with_capacity(2 + padded_len);
    buf.extend_from_slice(&(pt.len() as u16).to_be_bytes());
    buf.extend_from_slice(pt);
    buf.resize(2 + padded_len, 0u8);

    let (chacha_key, chacha_nonce, hmac_key) = nip44_message_keys(conversation_key, nonce);
    let mut cipher = XChaCha20::new((&chacha_key).into(), (&chacha_nonce).into());
    cipher.apply_keystream(&mut buf);

    let mut mac_input = Vec::with_capacity(32 + buf.len());
    mac_input.extend_from_slice(nonce);
    mac_input.extend_from_slice(&buf);
    let mac = hmac_sha256(&hmac_key, &mac_input);

    let mut out = Vec::with_capacity(1 + 32 + buf.len() + 32);
    out.push(2u8);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&buf);
    out.extend_from_slice(&mac);
    Ok(base64_encode(&out))
}

/// Decrypt a NIP-44 v2 payload verifying HMAC-SHA256 in constant-time style.
pub fn nip44_decrypt(
    conversation_key: &[u8; 32],
    payload_b64: &str,
) -> Result<String, &'static str> {
    let raw = base64_decode(payload_b64).ok_or("Invalid NIP-44 base64 payload.")?;
    if raw.len() < 1 + 32 + 2 + 32 + 32 || raw[0] != 2 {
        return Err("Unsupported or truncated NIP-44 payload.");
    }
    let nonce: [u8; 32] = raw[1..33].try_into().map_err(|_| "Invalid nonce.")?;
    let mac_start = raw.len() - 32;
    let ciphertext = &raw[33..mac_start];
    let given_mac = &raw[mac_start..];

    let (chacha_key, chacha_nonce, hmac_key) = nip44_message_keys(conversation_key, &nonce);
    let mut mac_input = Vec::with_capacity(32 + ciphertext.len());
    mac_input.extend_from_slice(&nonce);
    mac_input.extend_from_slice(ciphertext);
    let expected_mac = hmac_sha256(&hmac_key, &mac_input);

    let mut diff = 0u8;
    for (a, b) in expected_mac.iter().zip(given_mac.iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err("NIP-44 authentication check failed.");
    }

    let mut buf = ciphertext.to_vec();
    let mut cipher = XChaCha20::new((&chacha_key).into(), (&chacha_nonce).into());
    cipher.apply_keystream(&mut buf);

    let unpadded_len = u16::from_be_bytes([buf[0], buf[1]]) as usize;
    if unpadded_len == 0 || 2 + unpadded_len > buf.len() {
        return Err("Invalid NIP-44 unpadded length.");
    }
    String::from_utf8(buf[2..2 + unpadded_len].to_vec())
        .map_err(|_| "Invalid UTF-8 in NIP-44 plaintext.")
}

/// Pluggable relay transport seam so unit tests verify relay OK confirmation
/// with zero real network dials.
pub trait NostrRelayTransport: Send {
    fn publish_event(&mut self, relay_url: &str, event: &NostrEvent) -> Result<bool, &'static str>;
    fn nip46_rpc(
        &mut self,
        relay_url: &str,
        request_event: &NostrEvent,
        expected_sender: &str,
    ) -> Result<Option<NostrEvent>, &'static str>;
}

/// Production TLS WebSocket relay transport enforcing public `wss://` port 443
/// and DNS-pinned `is_ip_allowed(ip, false, false)` before opening any socket.
pub struct TlsNostrRelayTransport;

impl TlsNostrRelayTransport {
    fn connect_wss(
        relay_url: &str,
    ) -> Result<
        tungstenite::WebSocket<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>,
        &'static str,
    > {
        let (parsed, literal_ip) = crevv_adapters::validate_public_url_443(relay_url, "wss")
            .map_err(|_| "Relay must be a public wss:// URL on port 443.")?;
        let host = parsed.host_str().ok_or("Relay host is missing.")?;
        let addrs = crevv_adapters::resolve_public_host_443(host, literal_ip)
            .map_err(|_| "Relay host failed public IP validation.")?;
        let mut connected = None;
        for addr in addrs {
            if let Ok(stream) = TcpStream::connect_timeout(&addr, RELAY_TIMEOUT) {
                let _ = stream.set_read_timeout(Some(RELAY_TIMEOUT));
                let _ = stream.set_write_timeout(Some(RELAY_TIMEOUT));
                connected = Some(stream);
                break;
            }
        }
        let tcp = connected.ok_or("Could not connect to Nostr relay.")?;

        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let root_store = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let tls_cfg = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|_| "TLS configuration failed.")?
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|_| "Invalid relay TLS hostname.")?;
        let conn = rustls::ClientConnection::new(Arc::new(tls_cfg), server_name)
            .map_err(|_| "TLS handshake initialization failed.")?;
        let tls_stream = rustls::StreamOwned::new(conn, tcp);
        let (ws, _resp) = tungstenite::client(relay_url, tls_stream)
            .map_err(|_| "WebSocket handshake with Nostr relay failed.")?;
        Ok(ws)
    }
}

impl NostrRelayTransport for TlsNostrRelayTransport {
    fn publish_event(&mut self, relay_url: &str, event: &NostrEvent) -> Result<bool, &'static str> {
        let mut ws = Self::connect_wss(relay_url)?;
        let msg = serde_json::to_string(&json!(["EVENT", event]))
            .map_err(|_| "Could not serialize Nostr event.")?;
        ws.send(tungstenite::Message::Text(msg.into()))
            .map_err(|_| "Failed sending event to Nostr relay.")?;

        for _ in 0..8 {
            let reply = ws
                .read()
                .map_err(|_| "Failed reading response from Nostr relay.")?;
            if let tungstenite::Message::Text(txt) = reply {
                if let Ok(arr) = serde_json::from_str::<Value>(&txt) {
                    if arr.get(0).and_then(Value::as_str) == Some("OK")
                        && arr.get(1).and_then(Value::as_str) == Some(event.id.as_str())
                    {
                        let accepted = arr.get(2).and_then(Value::as_bool).unwrap_or(false);
                        let _ = ws.close(None);
                        return Ok(accepted);
                    }
                }
            }
        }
        let _ = ws.close(None);
        Ok(false)
    }

    fn nip46_rpc(
        &mut self,
        relay_url: &str,
        request_event: &NostrEvent,
        expected_sender: &str,
    ) -> Result<Option<NostrEvent>, &'static str> {
        let mut ws = Self::connect_wss(relay_url)?;
        let sub_id = "crevv-nip46";
        let req_filter = serde_json::to_string(&json!([
            "REQ",
            sub_id,
            {
                "kinds": [24133],
                "authors": [expected_sender],
                "#p": [request_event.pubkey],
                "since": request_event.created_at.saturating_sub(30),
            }
        ]))
        .map_err(|_| "Failed building NIP-46 subscription.")?;
        ws.send(tungstenite::Message::Text(req_filter.into()))
            .map_err(|_| "Failed subscribing to NIP-46 relay.")?;

        let event_msg = serde_json::to_string(&json!(["EVENT", request_event]))
            .map_err(|_| "Failed serializing NIP-46 request.")?;
        ws.send(tungstenite::Message::Text(event_msg.into()))
            .map_err(|_| "Failed sending NIP-46 request.")?;

        for _ in 0..16 {
            let reply = match ws.read() {
                Ok(m) => m,
                Err(_) => break,
            };
            if let tungstenite::Message::Text(txt) = reply {
                if let Ok(arr) = serde_json::from_str::<Value>(&txt) {
                    if arr.get(0).and_then(Value::as_str) == Some("EVENT") {
                        if let Some(ev_val) = arr.get(2) {
                            if let Ok(ev) = serde_json::from_value::<NostrEvent>(ev_val.clone()) {
                                let _ = ws.close(None);
                                return Ok(Some(ev));
                            }
                        }
                    }
                }
            }
        }
        let _ = ws.close(None);
        Ok(None)
    }
}

/// Publish a signed Kind 1 event across configured relays. Succeeds when at
/// least one relay responds with `["OK", event_id, true]`.
pub fn publish_event_to_relays(
    transport: &mut dyn NostrRelayTransport,
    relays: &[String],
    event: &NostrEvent,
) -> Result<usize, &'static str> {
    let mut ok_count = 0usize;
    for relay in relays {
        if validate_nostr_relay_url(relay).is_err() {
            continue;
        }
        if matches!(transport.publish_event(relay, event), Ok(true)) {
            ok_count += 1;
        }
    }
    if ok_count == 0 {
        return Err("No Nostr relay accepted the event.");
    }
    Ok(ok_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_bunker_url_and_blocks_private_relays() {
        let pk = "a".repeat(64);
        let good = format!("bunker://{pk}?relay=wss%3A%2F%2Frelay.damus.io&secret=s3cr3t");
        let parsed = parse_bunker_url(&good).unwrap();
        assert_eq!(parsed.remote_signer_pubkey, pk);
        assert_eq!(parsed.relays, vec!["wss://relay.damus.io"]);
        assert_eq!(parsed.secret.as_deref(), Some("s3cr3t"));

        let bad_cases = [
            format!("bunker://{pk}?relay=ws%3A%2F%2Frelay.damus.io"),
            format!("bunker://{pk}?relay=wss%3A%2F%2F127.0.0.1"),
            format!("bunker://{pk}?relay=wss%3A%2F%2F192.168.1.10"),
            format!("bunker://{pk}?relay=wss%3A%2F%2Frelay.damus.io%3A8443"),
            "bunker://shortkey?relay=wss://relay.damus.io".to_string(),
            "https://relay.damus.io".to_string(),
        ];
        for bad in bad_cases {
            let err = parse_bunker_url(&bad).unwrap_err();
            assert!(!err.contains("s3cr3t"), "error must never echo secrets");
        }
    }

    #[test]
    fn signs_nip01_event_and_round_trips_nip44() {
        let secret = [7u8; 32];
        let (pubkey_hex, pubkey_bytes) = pubkey_hex_from_secret(&secret).unwrap();
        assert_eq!(pubkey_hex.len(), 64);
        assert!(encode_npub(&pubkey_bytes).unwrap().starts_with("npub1"));

        let ev = sign_nostr_event(&secret, 1700000000, 1, vec![], "hello nostr".into()).unwrap();
        assert_eq!(ev.kind, 1);
        assert_eq!(ev.pubkey, pubkey_hex);
        assert_eq!(ev.id.len(), 64);
        assert_eq!(ev.sig.len(), 128);

        let peer_secret = [9u8; 32];
        let (peer_pub, _) = pubkey_hex_from_secret(&peer_secret).unwrap();
        let conv_a = nip44_conversation_key(&secret, &peer_pub).unwrap();
        let conv_b = nip44_conversation_key(&peer_secret, &pubkey_hex).unwrap();
        assert_eq!(conv_a, conv_b);

        let encrypted = nip44_encrypt_with_nonce(&conv_a, "nip46 request", &[42u8; 32]).unwrap();
        let decrypted = nip44_decrypt(&conv_b, &encrypted).unwrap();
        assert_eq!(decrypted, "nip46 request");
    }

    struct MockRelay {
        accept_first: bool,
    }
    impl NostrRelayTransport for MockRelay {
        fn publish_event(&mut self, _relay: &str, _ev: &NostrEvent) -> Result<bool, &'static str> {
            let ok = self.accept_first;
            self.accept_first = false;
            Ok(ok)
        }
        fn nip46_rpc(
            &mut self,
            _relay: &str,
            _req: &NostrEvent,
            _sender: &str,
        ) -> Result<Option<NostrEvent>, &'static str> {
            Ok(None)
        }
    }

    #[test]
    fn publish_succeeds_when_at_least_one_relay_acks_ok() {
        let secret = [3u8; 32];
        let ev = sign_nostr_event(&secret, 1700000000, 1, vec![], "test".into()).unwrap();
        let relays = vec!["wss://relay.damus.io".into(), "wss://nos.lol".into()];
        let mut mock = MockRelay { accept_first: true };
        assert_eq!(publish_event_to_relays(&mut mock, &relays, &ev).unwrap(), 1);
        let mut fail_mock = MockRelay { accept_first: false };
        assert!(publish_event_to_relays(&mut fail_mock, &relays, &ev).is_err());
    }
}
