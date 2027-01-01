//! Integration tests for the draft api engine end-to-end over a local
//! loopback mock (SPEC §3.2/§3.7, plan §8.1 security matrix). No real
//! network; canary-key zero-echo asserted on every error surface (B4).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use crevv_core::draft::engine::{run_cli_full_text, run_generation, EngineConfig, FrameSink};
use crevv_core::draft::{DraftError, DraftFrame, FrameKind};

/// The canary: must never appear on any error/echo surface (B4).
const CANARY: &str = "sk-canary-canary-0123456789abcdef";

/// A scripted loopback HTTP server: the handler runs per connection with the
/// raw request text and writes the response.
struct MockServer {
    url: String,
    hits: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<String>>>,
}

impl MockServer {
    fn start(handler: impl Fn(&str, &mut TcpStream) + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let hits_bg = Arc::clone(&hits);
        let requests_bg = Arc::clone(&requests);
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        thread::spawn(move || loop {
            let stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(err) => panic!("accept: {err}"),
            };
            stream.set_nonblocking(false).expect("restore blocking");
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let mut stream = stream;
            let req = read_request(&mut stream);
            requests_bg.lock().unwrap().push(req.clone());
            handler(&req, &mut stream);
            let _ = stream.flush();
        });
        MockServer {
            url: format!("http://127.0.0.1:{port}/v1"),
            hits,
            requests,
        }
    }

    fn url(&self) -> &str {
        &self.url
    }
}

fn read_request(stream: &mut TcpStream) -> String {
    let mut reader = BufReader::new(stream);
    let mut head = String::new();
    let mut content_len = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).expect("read header");
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_len = val.trim().parse().unwrap_or(0);
            }
        }
        head.push_str(&line);
    }
    let mut body = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body).expect("read body");
    }
    format!("{head}{}", String::from_utf8_lossy(&body))
}

fn sse_response(events: &[String]) -> Vec<u8> {
    let mut body = String::new();
    for event in events {
        body.push_str(event);
    }
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn chunk(content: &str) -> String {
    format!(
        "data: {}\n\n",
        serde_json::json!({"choices":[{"delta":{"content":content}}]})
    )
}

fn finish_event(reason: &str) -> String {
    format!(
        "data: {}\n\n",
        serde_json::json!({"choices":[{"delta":{},"finish_reason":reason}]})
    )
}

/// Recording sink: settable cancel flag + captured frames.
struct RecordingSink {
    cancel: Arc<AtomicBool>,
    frames: Mutex<Vec<DraftFrame>>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            frames: Mutex::new(Vec::new()),
        }
    }

    fn text(&self) -> String {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter_map(|f| f.text.clone())
            .collect()
    }
}

impl FrameSink for RecordingSink {
    fn frame(&mut self, frame: DraftFrame) {
        self.frames.lock().unwrap().push(frame);
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn text(&self) -> String {
        RecordingSink::text(self)
    }
}

/// ---- §3.2 引擎② happy path: SSE deltas + finish_reason ----

#[test]
fn api_engine_streams_sse_frames_to_completion() {
    let server = MockServer::start(|_req, stream| {
        let body = sse_response(&[
            chunk("你好"),
            chunk("，"),
            chunk("世界"),
            finish_event("stop"),
            "data: [DONE]\n\n".to_string(),
        ]);
        let _ = stream.write_all(&body);
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "test-model".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    run_generation(&config, "写一封邮件", &mut sink).expect("generation succeeds");
    let frames = sink.frames.lock().unwrap();
    let text: String = frames.iter().filter_map(|f| f.text.clone()).collect();
    assert_eq!(text, "你好，世界");
    assert_eq!(frames.last().unwrap().finish.as_deref(), Some("stop"));
    assert_eq!(server.hits.load(Ordering::SeqCst), 1);
    // The request carried the model and prompt. CV-141: this mock is a
    // loopback endpoint, so the key is never sent to it — no
    // Authorization header and no canary on the wire.
    let req = &server.requests.lock().unwrap()[0];
    assert!(req.contains("test-model"));
    assert!(req.contains("写一封邮件"));
    assert!(!req.contains(CANARY));
    assert!(!req.to_ascii_lowercase().contains("authorization"));
}

/// ---- B4 canary zero-echo: error surfaces never carry the key ----

#[test]
fn canary_never_echoes_on_any_error_surface() {
    let server = MockServer::start(|_req, stream| {
        let _ = stream.write_all(
            b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    let surface = err.to_string();
    assert!(
        !surface.contains(CANARY),
        "canary echoed in error: {surface}"
    );
    assert!(matches!(err, DraftError::AuthFailed));
}

#[test]
fn server_error_text_is_never_echoed() {
    let server = MockServer::start(|_req, stream| {
        let _ = stream.write_all(
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(matches!(err, DraftError::Peer(_)));
    assert!(!err.to_string().contains(CANARY));
}

/// ---- Redirects: the key must never be replayed or echoed ----

#[test]
fn redirect_is_refused_and_key_never_replayed() {
    let server = MockServer::start(|_req, stream| {
        let _ = stream.write_all(
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(matches!(err, DraftError::Peer(ref msg) if msg.contains("redirect")));
    // Exactly one dial: the redirect target was never contacted.
    assert_eq!(server.hits.load(Ordering::SeqCst), 1);
    assert!(!err.to_string().contains(CANARY));
}

/// ---- Non-SSE content type refused ----

#[test]
fn non_sse_content_type_refused() {
    let server = MockServer::start(|_req, stream| {
        let _ = stream.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
        );
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(matches!(err, DraftError::Peer(ref msg) if msg.contains("SSE")));
}

/// ---- Connection refused maps to the network face ----

#[test]
fn unreachable_port_maps_to_network_error() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: format!("http://127.0.0.1:{port}/v1"),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(matches!(err, DraftError::Network), "got: {err:?}");
}

/// ---- Private-network literals refused at dial time (plan §8.1) ----

#[test]
fn private_base_url_refused_at_dial_time() {
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: "https://10.0.0.5/v1".to_string(),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(
        matches!(err, DraftError::Network),
        "private IP must be denied at resolve: {err:?}"
    );
    assert!(!err.to_string().contains(CANARY));
}

/// ---- Cancel mid-stream: the kept prefix stays, cancel wins ----

#[test]
fn cancel_mid_stream_settles_cancelled_with_kept_prefix() {
    let server = MockServer::start(|_req, stream| {
        // Trickle the stream: headers + Content-Length up front, then one
        // chunk per 15ms, so the client is guaranteed to be mid-stream when
        // the test flips the cancel flag.
        let total: Vec<String> = (0..60).map(|i| chunk(&format!("字{i}"))).collect();
        let body_len = total.iter().map(|e| e.len()).sum::<usize>() + "data: [DONE]\n\n".len();
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body_len
        );
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.flush();
        for event in &total {
            let _ = stream.write_all(event.as_bytes());
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(15));
        }
        let _ = stream.write_all(b"data: [DONE]\n\n");
        let _ = stream.flush();
    });
    let mut sink = RecordingSink::new();
    let cancel_flag = Arc::clone(&sink.cancel);
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(150));
        cancel_flag.store(true, Ordering::SeqCst);
    });
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "m".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(matches!(err, DraftError::Cancelled), "got: {err:?}");
    let kept = sink.text();
    assert!(!kept.is_empty(), "kept prefix must survive cancel");
    assert!(kept.contains("字"));
}

/// ---- CLI engine full-text framing (§3.2 引擎①) ----

#[test]
fn cli_full_text_frames_as_one_token_with_finish() {
    let mut sink = RecordingSink::new();
    run_cli_full_text("全文草稿".into(), &mut sink).unwrap();
    let frames = sink.frames.lock().unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].kind, FrameKind::Token);
    assert_eq!(frames[0].text.as_deref(), Some("全文草稿"));
    assert_eq!(frames[0].finish.as_deref(), Some("stop"));
}

#[test]
fn cli_placeholder_frame_is_progress_with_text() {
    let frame = crevv_core::draft::engine::cli_placeholder_frame();
    assert_eq!(frame.kind, FrameKind::Progress);
    assert_eq!(frame.text.as_deref(), Some("Generating"));
}

/// ---- CV-141 keyless local Ollama route ----

#[test]
fn keyless_loopback_generation_posts_chat_completions_without_authorization() {
    let server = MockServer::start(|_req, stream| {
        let body = sse_response(&[chunk("local hello"), finish_event("stop"), "data: [DONE]\n\n".to_string()]);
        let _ = stream.write_all(&body);
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "qwen3:8b".into(),
        key: Vec::new(),
        allow_private: false,
    };
    run_generation(&config, "write a post", &mut sink).expect("keyless local generation succeeds");
    assert_eq!(sink.text(), "local hello");
    let req = &server.requests.lock().unwrap()[0];
    assert!(req.starts_with("POST /v1/chat/completions"), "request line: {}", req.lines().next().unwrap_or(""));
    assert!(!req.to_ascii_lowercase().contains("authorization"), "no Authorization header may be sent keyless: {req}");
    assert!(req.contains("qwen3:8b"));
}

#[test]
fn stored_key_is_never_sent_to_loopback() {
    let server = MockServer::start(|_req, stream| {
        let body = sse_response(&[chunk("ok"), finish_event("stop"), "data: [DONE]\n\n".to_string()]);
        let _ = stream.write_all(&body);
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "qwen3:8b".into(),
        key: CANARY.as_bytes().to_vec(),
        allow_private: false,
    };
    run_generation(&config, "prompt", &mut sink).expect("loopback generation succeeds");
    let req = &server.requests.lock().unwrap()[0];
    assert!(!req.contains(CANARY), "BYOK key must never reach a loopback endpoint");
    assert!(!req.to_ascii_lowercase().contains("authorization"));
}

#[test]
fn keyless_remote_generation_refused_before_dial() {
    let mut sink = RecordingSink::new();
    for base in [
        "https://api.ollama.com/v1",
        "https://api.example.com/v1",
        "http://192.168.1.9:11434/v1",
        "http://127.0.0.2:11434/v1",
    ] {
        let config = EngineConfig::Api {
            base_url: base.to_string(),
            model: "m".into(),
            key: Vec::new(),
            allow_private: true,
        };
        let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
        assert!(
            matches!(err, DraftError::EngineCold(ref msg) if msg.contains("key is not set")),
            "{base} keyless must be refused, got: {err:?}"
        );
    }
}

#[test]
fn keyless_loopback_redirect_refused_and_never_replayed() {
    let server = MockServer::start(|_req, stream| {
        let _ = stream.write_all(
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    });
    let mut sink = RecordingSink::new();
    let config = EngineConfig::Api {
        base_url: server.url().to_string(),
        model: "qwen3:8b".into(),
        key: Vec::new(),
        allow_private: false,
    };
    let err = run_generation(&config, "prompt", &mut sink).unwrap_err();
    assert!(matches!(err, DraftError::Peer(ref msg) if msg.contains("redirect")));
    assert_eq!(server.hits.load(Ordering::SeqCst), 1);
}
