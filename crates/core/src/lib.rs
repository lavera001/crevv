//! Crevv local core: task scheduling entry point (first-slice skeleton).
//!
//! The core listens on a local socket and answers small JSON-RPC frames.
//! It does not bind network interfaces.

use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use crevv_ipc::{
    accept_one, bind_local, roundtrip, spawn_ping_server, IpcError, JsonRpcRequest, JsonRpcResponse,
};

pub use crevv_store::{DataLayout, DataProfile, DataRoots, RuntimeKind, StoreError};

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Ipc(#[from] IpcError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Default dispatch for the first-slice core: `ping` → `{ ok: true }`.
pub fn default_dispatch(req: &JsonRpcRequest) -> JsonRpcResponse {
    match req.method.as_str() {
        "ping" => JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id: req.id,
            result: Some(serde_json::json!({ "ok": true })),
            error: None,
        },
        other => JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id: req.id,
            result: None,
            error: Some(crevv_ipc::JsonRpcErrorObject {
                code: -32601,
                message: format!("method not found: {other}"),
            }),
        },
    }
}

/// Open a data layout for this process. Development runtimes refuse user data.
pub fn open_layout(
    runtime: RuntimeKind,
    profile: DataProfile,
    roots: &DataRoots,
) -> Result<DataLayout, StoreError> {
    DataLayout::open(runtime, profile, roots)
}

/// Socket path inside a data root.
pub fn socket_path(layout: &DataLayout) -> PathBuf {
    layout.root().join("run").join("crevv.sock")
}

/// Serve one JSON-RPC request on `socket` then return.
pub fn serve_one(socket: &Path) -> Result<(), CoreError> {
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let listener = bind_local(socket)?;
    accept_one(&listener, default_dispatch)?;
    Ok(())
}

/// Start a one-shot ping server (for tests and the local bench).
pub fn start_oneshot_server(
    socket: PathBuf,
) -> Result<thread::JoinHandle<Result<(), IpcError>>, CoreError> {
    Ok(spawn_ping_server(socket)?)
}

/// Measure one local JSON-RPC roundtrip in nanoseconds.
pub fn measure_local_roundtrip_ns(socket: &Path) -> Result<u128, CoreError> {
    let start = Instant::now();
    let resp = roundtrip(socket, &JsonRpcRequest::ping(42))?;
    let elapsed = start.elapsed().as_nanos();
    if resp.result != Some(serde_json::json!({ "ok": true })) {
        return Err(CoreError::Ipc(IpcError::Protocol(
            "unexpected ping result".into(),
        )));
    }
    Ok(elapsed)
}

/// Measure an external process cold start (not counted as core overhead).
pub fn measure_external_cold_start_ns(program: &str, args: &[&str]) -> Result<u128, CoreError> {
    let start = Instant::now();
    let status = std::process::Command::new(program).args(args).status()?;
    let elapsed = start.elapsed().as_nanos();
    if !status.success() {
        return Err(CoreError::Io(std::io::Error::other(format!(
            "external command failed: {program}"
        ))));
    }
    Ok(elapsed)
}

/// Tiny helper so adapters/plugins stay linked in the first slice.
pub fn linked_skeletons() -> bool {
    crevv_adapters::skeleton_ready() && crevv_plugins::skeleton_ready()
}

/// Warm up a local server and return (socket path, join handle).
pub fn warm_local_server(
    roots: &DataRoots,
) -> Result<(PathBuf, thread::JoinHandle<Result<(), IpcError>>), CoreError> {
    let layout = open_layout(RuntimeKind::Dev, DataProfile::Dev, roots)?;
    std::fs::create_dir_all(layout.root().join("run"))?;
    let sock = socket_path(&layout);
    let handle = start_oneshot_server(sock.clone())?;
    thread::sleep(Duration::from_millis(5));
    Ok((sock, handle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn core_local_roundtrip() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let (sock, handle) = warm_local_server(&roots).unwrap();
        let ns = measure_local_roundtrip_ns(&sock).unwrap();
        assert!(ns > 0);
        handle.join().unwrap().unwrap();
    }

    #[test]
    fn dev_core_refuses_user_data() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = open_layout(RuntimeKind::Dev, DataProfile::User, &roots).unwrap_err();
        assert_eq!(err, StoreError::DevBuildRefusesUserData);
    }

    #[test]
    fn skeletons_link() {
        assert!(linked_skeletons());
    }
}
