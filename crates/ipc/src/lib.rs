//! Local IPC for Crevv: JSON-RPC frames over a Unix domain socket
//! (Windows named pipes will share the same frame format later).
//!
//! Listeners bind only to a filesystem socket path. They never bind to
//! `0.0.0.0` or any network interface.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum IpcError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("protocol error: {0}")]
    Protocol(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcErrorObject>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonRpcErrorObject {
    pub code: i64,
    pub message: String,
}

impl JsonRpcRequest {
    pub fn ping(id: u64) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            method: "ping".into(),
            params: serde_json::json!({}),
        }
    }
}

/// Serve one connection: read a newline-delimited JSON-RPC request, respond immediately.
pub fn handle_connection<F>(stream: UnixStream, mut dispatch: F) -> Result<(), IpcError>
where
    F: FnMut(&JsonRpcRequest) -> JsonRpcResponse,
{
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut writer = stream;
    let mut line = String::new();
    reader.read_line(&mut line)?;
    if line.trim().is_empty() {
        return Err(IpcError::Protocol("empty request".into()));
    }
    let req: JsonRpcRequest = serde_json::from_str(line.trim())?;
    let resp = dispatch(&req);
    let mut out = serde_json::to_string(&resp)?;
    out.push('\n');
    writer.write_all(out.as_bytes())?;
    writer.flush()?;
    Ok(())
}

/// Bind a Unix listener at `socket_path`. Parent directory must exist.
/// Does not bind any TCP address.
pub fn bind_local(socket_path: &Path) -> Result<UnixListener, IpcError> {
    if socket_path.exists() {
        std::fs::remove_file(socket_path)?;
    }
    let listener = UnixListener::bind(socket_path)?;
    Ok(listener)
}

/// Accept one connection and handle it with `dispatch`.
pub fn accept_one<F>(listener: &UnixListener, dispatch: F) -> Result<(), IpcError>
where
    F: FnMut(&JsonRpcRequest) -> JsonRpcResponse,
{
    let (stream, _addr) = listener.accept()?;
    handle_connection(stream, dispatch)
}

/// Client: connect, send one request, read one response.
pub fn roundtrip(socket_path: &Path, request: &JsonRpcRequest) -> Result<JsonRpcResponse, IpcError> {
    let mut stream = UnixStream::connect(socket_path)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut payload = serde_json::to_string(request)?;
    payload.push('\n');
    stream.write_all(payload.as_bytes())?;
    stream.flush()?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    if line.trim().is_empty() {
        return Err(IpcError::Protocol("empty response".into()));
    }
    let resp: JsonRpcResponse = serde_json::from_str(line.trim())?;
    Ok(resp)
}

/// Spawn a one-shot ping server on a background thread. Returns the socket path.
pub fn spawn_ping_server(socket_path: PathBuf) -> Result<thread::JoinHandle<Result<(), IpcError>>, IpcError> {
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let listener = bind_local(&socket_path)?;
    // Ready signal: path exists as a socket after bind.
    let handle = thread::spawn(move || {
        accept_one(&listener, |req| {
            if req.method == "ping" {
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(serde_json::json!({ "ok": true })),
                    error: None,
                }
            } else {
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: None,
                    error: Some(JsonRpcErrorObject {
                        code: -32601,
                        message: format!("method not found: {}", req.method),
                    }),
                }
            }
        })
    });
    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn local_socket_jsonrpc_ping_roundtrip() {
        let tmp = tempdir().unwrap();
        let sock = tmp.path().join("crevv-test.sock");
        let server = spawn_ping_server(sock.clone()).unwrap();

        // Brief wait for listener thread; bind already completed before spawn returns.
        let resp = roundtrip(&sock, &JsonRpcRequest::ping(1)).expect("roundtrip");
        assert_eq!(resp.id, 1);
        assert_eq!(resp.result, Some(serde_json::json!({ "ok": true })));
        assert!(resp.error.is_none());

        server.join().unwrap().unwrap();
    }
}
