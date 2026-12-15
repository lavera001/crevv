//! Newline JSON-RPC client over a local Unix domain socket.
//!
//! Responsible for one connect → one request → one response round trip with
//! an injectable read timeout. The core may legitimately stay busy well past
//! five seconds (a long MCP tool call behind the 30s call queue), so the
//! default read timeout must comfortably cover that.
//!
//! Not responsible for method meanings, session state, or spawning the core.
//! It deliberately does not reuse `crevv_ipc::roundtrip`, whose 5s timeout is
//! fixed and too short for the desktop shell.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

/// Default read timeout for bridge calls. Must cover the core's 30s
/// `CALL_TIMEOUT` queue plus headroom for long MCP tool calls.
pub const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(60);

/// Errors the bridge surfaces to the host, each with a JSON-RPC error code so
/// the UI can render one stable message per code.
#[derive(Debug, thiserror::Error)]
pub enum BridgeError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("core unreachable at {socket}: {source}")]
    Unreachable {
        socket: PathBuf,
        source: std::io::Error,
    },
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("core did not answer within the read timeout ({timeout_secs}s)")]
    ReadTimeout { timeout_secs: u64 },
    #[error("crevv-core binary not found")]
    CoreBinaryNotFound,
    #[error("failed to spawn crevv-core at {binary}: {source}")]
    SpawnFailed {
        binary: PathBuf,
        source: std::io::Error,
    },
    #[error("spawned core did not become ready in time: {detail}")]
    CoreDidNotStart { detail: String },
}

impl BridgeError {
    /// JSON-RPC error code carried to the UI for this failure kind.
    pub fn code(&self) -> i64 {
        match self {
            BridgeError::ReadTimeout { .. } => -32000,
            BridgeError::CoreBinaryNotFound
            | BridgeError::SpawnFailed { .. }
            | BridgeError::Unreachable { .. } => -32004,
            BridgeError::CoreDidNotStart { .. } => -32004,
            _ => -32000,
        }
    }
}

use std::path::PathBuf;

/// A client bound to one socket path. Each `call` opens a fresh connection,
/// writes one newline JSON-RPC frame, and reads one frame back.
pub struct BridgeClient {
    socket_path: PathBuf,
    read_timeout: Duration,
}

impl std::fmt::Debug for BridgeClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BridgeClient")
            .field("socket_path", &self.socket_path)
            .field("read_timeout", &self.read_timeout)
            .finish()
    }
}

impl BridgeClient {
    /// Connect with [`DEFAULT_READ_TIMEOUT`].
    pub fn connect(socket_path: impl Into<PathBuf>) -> Result<Self, BridgeError> {
        Self::connect_with_timeout(socket_path, DEFAULT_READ_TIMEOUT)
    }

    /// Connect with an injected read timeout (used by tests for millisecond
    /// behavior checks; production always uses the default).
    pub fn connect_with_timeout(
        socket_path: impl Into<PathBuf>,
        read_timeout: Duration,
    ) -> Result<Self, BridgeError> {
        let socket_path = socket_path.into();
        Ok(Self {
            socket_path,
            read_timeout,
        })
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub fn read_timeout(&self) -> Duration {
        self.read_timeout
    }

    /// Send one request and read one response. One connection per call keeps
    /// the client stateless and matches the core's serial per-connection
    /// serving.
    pub fn call(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<crevv_ipc::JsonRpcResponse, BridgeError> {
        let request = crevv_ipc::JsonRpcRequest::new(next_id(), method, params);
        // A failed connect means no core is listening (first launch, core
        // still starting, stale socket): that is -32004 核心不可达, the
        // signal the UI retries on while the shell spawns the core. Other
        // io failures mid-call stay -32000.
        let mut stream = UnixStream::connect(&self.socket_path).map_err(|source| {
            BridgeError::Unreachable {
                socket: self.socket_path.clone(),
                source,
            }
        })?;
        stream.set_read_timeout(Some(self.read_timeout))?;
        stream.set_write_timeout(Some(self.read_timeout))?;

        let mut payload = serde_json::to_string(&request)?;
        payload.push('\n');
        stream.write_all(payload.as_bytes())?;
        stream.flush()?;

        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Err(BridgeError::Protocol("empty response".into()));
        }
        let response: crevv_ipc::JsonRpcResponse = serde_json::from_str(line.trim())?;
        if response.id != request.id {
            return Err(BridgeError::Protocol(format!(
                "response id {} does not match request id {}",
                response.id, request.id
            )));
        }
        Ok(response)
    }
}

fn next_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crevv_ipc::{AfterResponse, JsonRpcResponse};

    fn ok_response(id: u64) -> JsonRpcResponse {
        JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id,
            result: Some(serde_json::json!({ "ok": true })),
            error: None,
        }
    }

    /// Spawn a tiny newline JSON-RPC server that answers `ping` after a fixed
    /// delay. Returns the socket path and a handle whose `is_finished` says
    /// whether the server has stopped.
    fn spawn_slow_ping_server(socket: &Path, delay: Duration) -> std::thread::JoinHandle<()> {
        let listener = crevv_ipc::bind_local(socket).unwrap();
        std::thread::spawn(move || {
            let _ = crevv_ipc::serve(listener, |req| {
                if req.method == "ping" {
                    std::thread::sleep(delay);
                    let response = ok_response(req.id);
                    return (response, AfterResponse::Continue);
                }
                (
                    JsonRpcResponse {
                        jsonrpc: "2.0".into(),
                        id: req.id,
                        result: None,
                        error: Some(crevv_ipc::JsonRpcErrorObject::new(
                            -32601,
                            format!("method not found: {}", req.method),
                        )),
                    },
                    AfterResponse::Continue,
                )
            });
        })
    }

    #[test]
    fn default_read_timeout_is_at_least_sixty_seconds() {
        assert!(DEFAULT_READ_TIMEOUT >= Duration::from_secs(60));
    }

    #[test]
    fn slow_answer_within_injected_timeout_succeeds() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("slow-ok.sock");
        let server = spawn_slow_ping_server(&sock, Duration::from_millis(300));
        let mut client = BridgeClient::connect_with_timeout(&sock, Duration::from_secs(5)).unwrap();
        let response = client.call("ping", serde_json::json!({})).unwrap();
        assert_eq!(response.result, Some(serde_json::json!({ "ok": true })));
        assert!(!server.is_finished());
        drop(client);
    }

    #[test]
    fn slow_answer_beyond_injected_timeout_fails_fast() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("slow-err.sock");
        let server = spawn_slow_ping_server(&sock, Duration::from_millis(300));
        let mut client =
            BridgeClient::connect_with_timeout(&sock, Duration::from_millis(200)).unwrap();
        let started = std::time::Instant::now();
        let result = client.call("ping", serde_json::json!({}));
        assert!(result.is_err(), "expected timeout error");
        // Fails around the 200ms timeout, not after the 300ms server delay.
        assert!(started.elapsed() < Duration::from_millis(2800));
        assert!(!server.is_finished());
    }

    #[test]
    fn response_id_mismatch_is_a_protocol_error() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("id-mismatch.sock");
        let listener = crevv_ipc::bind_local(&sock).unwrap();
        std::thread::spawn(move || {
            let _ = crevv_ipc::serve(listener, |req| {
                let mut response = ok_response(req.id);
                response.id = req.id + 100;
                (response, AfterResponse::Continue)
            });
        });
        let mut client = BridgeClient::connect_with_timeout(&sock, Duration::from_secs(5)).unwrap();
        let err = client.call("ping", serde_json::json!({})).unwrap_err();
        assert!(matches!(err, BridgeError::Protocol(_)));
    }
}
