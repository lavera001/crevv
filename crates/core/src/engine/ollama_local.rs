//! CV-141: local Ollama engine route (keyless, free, private).
//!
//! Responsible for:
//! - the single keyless-loopback predicate that gates every keyless
//!   behaviour (generation, probe, engine.list labelling). There is no
//!   engine-id bypass: an engine named `ollama-local` pointing at a remote
//!   URL still requires a key, and any api engine pointing at loopback is
//!   keyless because it can only ever talk to this machine.
//! - normalising `localhost` to the `127.0.0.1` literal so the existing
//!   secure-transport loopback pinning applies with no DNS lookup at all
//!   (no rebinding surface).
//! - probing a local Ollama for its real installed models
//!   (`GET /api/tags`, bounded timeout, no redirects, no Authorization,
//!   never aimed at a non-loopback host — no SSRF oracle).
//!
//! Not responsible for installing Ollama or pulling models (guidance text
//! only), for Ollama Cloud BYOK, or for other local runtimes.

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::Duration;

use serde::Serialize;

/// Engine id of the saved local Ollama entry.
pub const OLLAMA_LOCAL_ENGINE_ID: &str = "ollama-local";
/// Display label everywhere the engine is listed or picked.
pub const OLLAMA_LOCAL_LABEL: &str = "Ollama (Local)";
/// Default OpenAI-compatible base URL of a local Ollama.
pub const OLLAMA_LOCAL_BASE_URL: &str = "http://127.0.0.1:11434/v1";
/// Default Ollama port; a keyless row on this port is labelled Ollama.
pub const OLLAMA_LOCAL_PORT: u16 = 11434;
/// Probe timeout used by the RPC face: bounded so the UI never hangs.
pub const OLLAMA_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Cap on the /api/tags response body we are willing to read.
const MAX_TAGS_BYTES: usize = 1024 * 1024;

/// Parse and shape-check a candidate keyless endpoint. Returns the parsed
/// URL only when every rule holds; `None` means "not keyless" (the caller
/// falls back to the normal key-required path or refuses the probe).
fn parse_keyless_loopback(raw: &str) -> Option<url::Url> {
    if raw.is_empty() || raw.trim() != raw || raw.chars().any(|c| c.is_control()) {
        return None;
    }
    let parsed = url::Url::parse(raw).ok()?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return None,
    }
    // Userinfo is the classic loopback-lookalike trick
    // (http://127.0.0.1@evil.example, http://evil.example@127.0.0.1).
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.fragment().is_some() {
        return None;
    }
    if let Some(query) = parsed.query() {
        if query.contains("key=") || query.contains("api_key=") {
            return None;
        }
    }
    if parsed.port_or_known_default().is_none_or(|port| port == 0) {
        return None;
    }
    let host_ok = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
        Some(url::Host::Ipv6(ip)) => ip == Ipv6Addr::LOCALHOST,
        // Exact "localhost" only: no trailing dot, no subdomains, no
        // lookalikes. The url crate lowercases domain hosts.
        Some(url::Host::Domain(domain)) => domain == "localhost",
        None => false,
    };
    if !host_ok {
        return None;
    }
    Some(parsed)
}

/// Whether `raw` is a loopback endpoint that may run without an API key:
/// scheme http/https, host exactly `127.0.0.1`, `[::1]`, or `localhost`,
/// no userinfo/fragment/key-query. Everything else — remote hosts,
/// private/LAN addresses, other 127/8 addresses, `0.0.0.0`, integer IP
/// forms that do not parse to exactly 127.0.0.1 — is not keyless.
pub fn is_keyless_loopback_endpoint(raw: &str) -> bool {
    parse_keyless_loopback(raw).is_some()
}

/// Normalise a keyless endpoint for dialling: `localhost` becomes the
/// `127.0.0.1` literal so no DNS resolution is involved. Returns `None`
/// for non-keyless endpoints.
pub fn normalize_keyless_loopback_url(raw: &str) -> Option<String> {
    let mut parsed = parse_keyless_loopback(raw)?;
    if matches!(parsed.host(), Some(url::Host::Domain(_))) {
        parsed.set_host(Some("127.0.0.1")).ok()?;
    }
    Some(parsed.to_string())
}

/// Chat-completions request URL for a keyless loopback base: append
/// `/chat/completions` unless already present. Ollama serves the
/// OpenAI-compatible route at `/v1/chat/completions`, not at `/v1`.
/// Returns `None` for non-keyless endpoints (their URL is used as-is by
/// the existing BYOK path, unchanged).
pub fn keyless_chat_completions_url(raw: &str) -> Option<String> {
    let normalized = normalize_keyless_loopback_url(raw)?;
    let mut parsed = url::Url::parse(&normalized).ok()?;
    let path = parsed.path().trim_end_matches('/').to_string();
    if !path.ends_with("/chat/completions") {
        parsed.set_path(&format!("{path}/chat/completions"));
    } else {
        parsed.set_path(&path);
    }
    parsed.set_query(None);
    Some(parsed.to_string())
}

/// Whether a saved api row should be labelled as the local Ollama engine:
/// the canonical engine id, or a keyless endpoint on the Ollama port.
pub fn is_ollama_local_row(engine_id: &str, base_url: Option<&str>) -> bool {
    if engine_id == OLLAMA_LOCAL_ENGINE_ID {
        return base_url.is_some_and(is_keyless_loopback_endpoint);
    }
    base_url
        .and_then(parse_keyless_loopback)
        .is_some_and(|u| u.port_or_known_default() == Some(OLLAMA_LOCAL_PORT))
}

/// Result of probing a local Ollama. `status` is one of "running",
/// "no_models", "not_running", "unexpected_response", "invalid_endpoint".
/// Models are real installed chat models only — never invented.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OllamaLocalProbe {
    pub status: &'static str,
    pub base_url: String,
    pub models: Vec<String>,
    pub embedding_only_count: usize,
    pub guidance: String,
}

fn guidance_for(status: &str) -> String {
    match status {
        "running" => "Ollama is running on this device. Pick a model and save — no API key needed.".into(),
        "no_models" => "Ollama is running but has no chat models yet. Pull one first, for example: ollama pull qwen3:8b — then Refresh.".into(),
        "not_running" => "Ollama is not running on this device. Install Ollama from ollama.com, start it, pull a model (for example: ollama pull qwen3:8b), then Refresh. No API key is needed.".into(),
        "unexpected_response" => "Something answered on the Ollama address but it did not look like Ollama. Check that Ollama is running, then Refresh.".into(),
        _ => "The local Ollama address must be a loopback address such as http://127.0.0.1:11434/v1.".into(),
    }
}

fn probe_result(status: &'static str, base_url: String) -> OllamaLocalProbe {
    OllamaLocalProbe {
        status,
        base_url,
        models: Vec::new(),
        embedding_only_count: 0,
        guidance: guidance_for(status),
    }
}

/// Parse an Ollama `/api/tags` body into (chat models, embedding-only
/// count). `None` when the body is not the expected shape.
pub fn parse_ollama_tags(body: &[u8]) -> Option<(Vec<String>, usize)> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let entries = value.get("models")?.as_array()?;
    let mut models: Vec<String> = Vec::new();
    let mut embedding_only = 0usize;
    for entry in entries {
        let Some(name) = entry.get("name").and_then(|n| n.as_str()) else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let caps: Vec<&str> = entry
            .get("capabilities")
            .and_then(|c| c.as_array())
            .map(|arr| arr.iter().filter_map(|c| c.as_str()).collect())
            .unwrap_or_default();
        if caps == ["embedding"] {
            embedding_only += 1;
            continue;
        }
        if !models.iter().any(|m| m == name) {
            models.push(name.to_string());
        }
    }
    models.sort();
    Some((models, embedding_only))
}

/// Probe a local Ollama for installed models. `base_url` defaults to
/// [`OLLAMA_LOCAL_BASE_URL`]; a supplied base must be keyless-loopback or
/// the probe refuses with `invalid_endpoint` and makes no network call.
/// The GET goes to `{origin}/api/tags` over a direct loopback socket:
/// connect and read are both bounded by `timeout`, redirects are not
/// followed, and no Authorization header or proxy is involved.
pub fn probe_local_ollama(base_url: Option<&str>, timeout: Duration) -> OllamaLocalProbe {
    let raw = base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(OLLAMA_LOCAL_BASE_URL);
    let Some(parsed) = parse_keyless_loopback(raw) else {
        return probe_result("invalid_endpoint", raw.to_string());
    };
    let port = parsed.port_or_known_default().unwrap_or(OLLAMA_LOCAL_PORT);
    let ip: IpAddr = match parsed.host() {
        Some(url::Host::Ipv6(ip)) => IpAddr::V6(ip),
        // 127.0.0.1 literal and localhost both dial the v4 loopback
        // literal directly — no DNS, no rebinding.
        _ => IpAddr::V4(Ipv4Addr::LOCALHOST),
    };
    let display_base = normalize_keyless_loopback_url(raw).unwrap_or_else(|| raw.to_string());
    let addr = SocketAddr::new(ip, port);
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(stream) => stream,
        Err(_) => return probe_result("not_running", display_base),
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let host_header = if ip.is_ipv6() {
        format!("[::1]:{port}")
    } else {
        format!("127.0.0.1:{port}")
    };
    let request = format!(
        "GET /api/tags HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return probe_result("not_running", display_base);
    }
    let mut raw_response = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                raw_response.extend_from_slice(&chunk[..n]);
                if raw_response.len() > MAX_TAGS_BYTES {
                    return probe_result("unexpected_response", display_base);
                }
            }
            Err(_) => return probe_result("not_running", display_base),
        }
    }
    let Some(header_end) = find_header_end(&raw_response) else {
        return probe_result("unexpected_response", display_base);
    };
    let head = String::from_utf8_lossy(&raw_response[..header_end]).to_string();
    let status_line = head.lines().next().unwrap_or("");
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if status_code != 200 {
        // Redirects included: never followed, never replayed anywhere.
        return probe_result("not_running", display_base);
    }
    let body = &raw_response[header_end..];
    // Ollama answers with Content-Length; tolerate chunked by falling back
    // to a JSON-object slice when the raw body does not parse.
    let parsed_tags = parse_ollama_tags(body).or_else(|| {
        let start = body.iter().position(|b| *b == b'{')?;
        let end = body.iter().rposition(|b| *b == b'}')?;
        parse_ollama_tags(&body[start..=end])
    });
    match parsed_tags {
        Some((models, embedding_only_count)) => {
            let status = if models.is_empty() { "no_models" } else { "running" };
            OllamaLocalProbe {
                status,
                base_url: display_base,
                models,
                embedding_only_count,
                guidance: guidance_for(status),
            }
        }
        None => probe_result("unexpected_response", display_base),
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
        .or_else(|| buf.windows(2).position(|w| w == b"\n\n").map(|i| i + 2))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::Instant;

    #[test]
    fn keyless_predicate_accepts_loopback_only() {
        for ok in [
            "http://127.0.0.1:11434/v1",
            "http://[::1]:11434/v1",
            "http://localhost:11434/v1",
            "https://127.0.0.1:11434/v1",
            "http://LOCALHOST:11434/v1",
            "http://127.0.0.1/v1",
        ] {
            assert!(is_keyless_loopback_endpoint(ok), "{ok} must be keyless");
        }
    }

    #[test]
    fn keyless_predicate_rejects_bypass_attempts() {
        for bad in [
            "https://api.ollama.com/v1",
            "http://api.example.com/v1",
            "http://192.168.1.9:11434/v1",
            "http://10.0.0.5/v1",
            "https://10.0.0.5/v1",
            "http://172.16.0.9:11434/v1",
            "http://127.0.0.2:11434/v1",
            "http://127.1.2.3:11434/v1",
            "http://0.0.0.0:11434/v1",
            "http://[::]:11434/v1",
            "http://[fe80::1]:11434/v1",
            "http://localhost.evil.example/v1",
            "http://evil-localhost.example/v1",
            "http://localhost./v1",
            "http://127.0.0.1@evil.example/v1",
            "http://evil.example@127.0.0.1:11434/v1",
            "http://user:pass@127.0.0.1:11434/v1",
            "http://127.0.0.1:11434/v1#frag",
            "http://127.0.0.1:11434/v1?api_key=x",
            "http://127.0.0.1:11434/v1?key=x",
            "ftp://127.0.0.1/v1",
            "",
            " http://127.0.0.1:11434/v1",
            "http://127.0.0.1:0/v1",
            "not a url",
        ] {
            assert!(!is_keyless_loopback_endpoint(bad), "{bad:?} must not be keyless");
        }
    }

    #[test]
    fn normalize_localhost_to_literal_and_chat_path() {
        assert_eq!(
            normalize_keyless_loopback_url("http://localhost:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert_eq!(
            keyless_chat_completions_url("http://127.0.0.1:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            keyless_chat_completions_url("http://localhost:11434/v1/").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            keyless_chat_completions_url("http://127.0.0.1:11434/v1/chat/completions").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert!(keyless_chat_completions_url("https://api.example.com/v1").is_none());
        assert!(normalize_keyless_loopback_url("https://api.example.com/v1").is_none());
    }

    #[test]
    fn parse_tags_excludes_embedding_only_and_dedups() {
        let body = br#"{"models":[
            {"name":"qwen3:8b","capabilities":["completion","tools"]},
            {"name":"nomic-embed-text:latest","capabilities":["embedding"]},
            {"name":"qwen3:8b","capabilities":["completion"]},
            {"name":" llama3.1:8b "},
            {"name":""}
        ]}"#;
        let (models, embedding) = parse_ollama_tags(body).unwrap();
        assert_eq!(models, vec!["llama3.1:8b", "qwen3:8b"]);
        assert_eq!(embedding, 1);
        assert!(parse_ollama_tags(b"not json").is_none());
        assert!(parse_ollama_tags(br#"{"nope":[]}"#).is_none());
    }

    struct FakeOllama {
        base: String,
        hits: Arc<AtomicUsize>,
        requests: Arc<std::sync::Mutex<Vec<String>>>,
    }

    fn fake_ollama(response: Vec<u8>, delay: Duration) -> FakeOllama {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let hits_bg = Arc::clone(&hits);
        let requests_bg = Arc::clone(&requests);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                requests_bg
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                if !delay.is_zero() {
                    thread::sleep(delay);
                }
                let _ = stream.write_all(&response);
                let _ = stream.flush();
            }
        });
        FakeOllama {
            base: format!("http://127.0.0.1:{port}/v1"),
            hits,
            requests,
        }
    }

    fn http_json(body: &str) -> Vec<u8> {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    #[test]
    fn probe_running_lists_real_chat_models() {
        let fake = fake_ollama(
            http_json(r#"{"models":[{"name":"qwen3:8b","capabilities":["completion"]},{"name":"nomic-embed-text:latest","capabilities":["embedding"]}]}"#),
            Duration::ZERO,
        );
        let probe = probe_local_ollama(Some(&fake.base), Duration::from_secs(2));
        assert_eq!(probe.status, "running");
        assert_eq!(probe.models, vec!["qwen3:8b"]);
        assert_eq!(probe.embedding_only_count, 1);
        let req = fake.requests.lock().unwrap()[0].clone();
        assert!(req.starts_with("GET /api/tags"), "probe path: {req}");
        assert!(!req.to_ascii_lowercase().contains("authorization"));
    }

    #[test]
    fn probe_no_models_and_unexpected_and_redirect() {
        let empty = fake_ollama(http_json(r#"{"models":[]}"#), Duration::ZERO);
        let probe = probe_local_ollama(Some(&empty.base), Duration::from_secs(2));
        assert_eq!(probe.status, "no_models");
        assert!(probe.models.is_empty());
        assert!(probe.guidance.contains("ollama pull"));

        let garbage = fake_ollama(http_json("hello"), Duration::ZERO);
        let probe = probe_local_ollama(Some(&garbage.base), Duration::from_secs(2));
        assert_eq!(probe.status, "unexpected_response");

        let redirect = fake_ollama(
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
            Duration::ZERO,
        );
        let probe = probe_local_ollama(Some(&redirect.base), Duration::from_secs(2));
        assert_eq!(probe.status, "not_running");
        assert_eq!(redirect.hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn probe_not_running_and_timeout_bounded() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let probe = probe_local_ollama(
            Some(&format!("http://127.0.0.1:{port}/v1")),
            Duration::from_millis(500),
        );
        assert_eq!(probe.status, "not_running");
        assert!(probe.guidance.contains("not running"));

        let slow = fake_ollama(http_json(r#"{"models":[]}"#), Duration::from_secs(5));
        let started = Instant::now();
        let probe = probe_local_ollama(Some(&slow.base), Duration::from_millis(300));
        assert_eq!(probe.status, "not_running");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "probe must be timeout-bounded, took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn probe_remote_base_refused_without_network() {
        let counting = fake_ollama(http_json(r#"{"models":[]}"#), Duration::ZERO);
        // A remote-looking base is refused before any dial; the counting
        // server stands in for "somewhere else" and must see zero hits
        // from a probe aimed at a non-loopback URL.
        let probe = probe_local_ollama(
            Some("https://api.ollama.com/v1"),
            Duration::from_millis(300),
        );
        assert_eq!(probe.status, "invalid_endpoint");
        let probe = probe_local_ollama(
            Some("http://192.168.1.9:11434/v1"),
            Duration::from_millis(300),
        );
        assert_eq!(probe.status, "invalid_endpoint");
        assert_eq!(counting.hits.load(Ordering::SeqCst), 0);
    }
}
