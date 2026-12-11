//! Local core process.
//!
//! Responsible for staying up on a local socket, dispatching JSON-RPC, and
//! opening only the data directory selected when this crate was compiled.
//!
//! Not responsible for frame encoding, for how a CLI or MCP stub keeps its
//! session, or for binding a network port.
//!
//! Exists so many local requests can share one process and the warm adapter
//! sessions that process already holds.

mod bench;
mod dispatch;

use std::path::{Path, PathBuf};
use std::thread::JoinHandle;

pub use bench::{format_bench_report, measure_external_cold_start_ns, run_bench, BenchReport};
pub use crevv_ipc::{roundtrip, JsonRpcRequest, JsonRpcResponse};
pub use crevv_store::{
    build_data_profile, DataLayout, DataProfile, DataRoots, LockedLayout, StoreError,
};
use dispatch::Core;

pub use crevv_ipc::IpcError;

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Ipc(#[from] IpcError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("core thread panicked")]
    ThreadPanicked,
}

/// Open the data directory locked in at compile time.
pub fn open_layout(roots: &DataRoots) -> DataLayout {
    DataLayout::open(roots)
}

/// Socket path inside a data root.
pub fn socket_path(layout: &DataLayout) -> PathBuf {
    layout.root().join("run").join("crevv.sock")
}

/// A core thread that accepts requests until a shutdown request arrives.
pub struct ResidentCore {
    socket: PathBuf,
    handle: Option<JoinHandle<Result<(), CoreError>>>,
}

impl ResidentCore {
    /// Bind `socket` and start the accept loop.
    ///
    /// The socket exists before this returns, so a client does not have to
    /// wait for the thread to reach `bind`.
    pub fn spawn(socket: PathBuf) -> Result<Self, CoreError> {
        if let Some(parent) = socket.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let listener = crevv_ipc::bind_local(&socket)?;
        let cleanup = socket.clone();
        let handle = std::thread::spawn(move || {
            let mut core = Core::new();
            let result = crevv_ipc::serve(listener, |request| core.dispatch(request));
            let _ = std::fs::remove_file(&cleanup);
            result.map_err(CoreError::from)
        });
        Ok(Self {
            socket,
            handle: Some(handle),
        })
    }

    pub fn socket(&self) -> &Path {
        &self.socket
    }

    pub fn is_running(&self) -> bool {
        self.handle
            .as_ref()
            .is_some_and(|handle| !handle.is_finished())
    }

    pub fn call(&self, request: &JsonRpcRequest) -> Result<JsonRpcResponse, CoreError> {
        Ok(roundtrip(&self.socket, request)?)
    }

    pub fn measure_ping_ns(&self) -> Result<u128, CoreError> {
        let started = std::time::Instant::now();
        let response = self.call(&JsonRpcRequest::ping(1))?;
        let elapsed = started.elapsed().as_nanos();
        if response.result != Some(serde_json::json!({ "ok": true })) {
            return Err(CoreError::Ipc(IpcError::Protocol(
                "unexpected ping result".into(),
            )));
        }
        Ok(elapsed)
    }

    /// Block until a client sends `shutdown`. Dropping the handle would stop
    /// the process, so callers that want it to stay up use this instead.
    pub fn run_until_shutdown(mut self) -> Result<(), CoreError> {
        self.join_handle()
    }

    pub fn shutdown(mut self) -> Result<(), CoreError> {
        let rpc = self.call(&JsonRpcRequest::new(0, "shutdown", serde_json::json!({})));
        let joined = self.join_handle();
        rpc?;
        joined
    }

    fn join_handle(&mut self) -> Result<(), CoreError> {
        match self.handle.take() {
            Some(handle) => match handle.join() {
                Ok(result) => result,
                Err(_) => Err(CoreError::ThreadPanicked),
            },
            None => Ok(()),
        }
    }
}

impl Drop for ResidentCore {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            if !handle.is_finished() {
                let _ = roundtrip(
                    &self.socket,
                    &JsonRpcRequest::new(0, "shutdown", serde_json::json!({})),
                );
            }
            let _ = handle.join();
        }
    }
}

/// Serve until a client sends `shutdown`.
pub fn serve_resident(socket: &Path) -> Result<(), CoreError> {
    ResidentCore::spawn(socket.to_path_buf())?.run_until_shutdown()
}

/// True when the adapter supervisor and the plugin host are linked.
pub fn core_components_ready() -> bool {
    let supervisor = crevv_adapters::AdapterSupervisor::new();
    !supervisor.cli_snapshot().warm
        && !supervisor.mcp_snapshot().warm
        && crevv_plugins::skeleton_ready()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn resident_core_serves_many_requests_and_reuses_sessions() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = open_layout(&roots);
        let socket = socket_path(&layout);
        let core = ResidentCore::spawn(socket).unwrap();

        let first = core.call(&JsonRpcRequest::ping(1)).unwrap();
        let second = core.call(&JsonRpcRequest::ping(2)).unwrap();
        assert!(core.is_running());
        assert_eq!(first.result, Some(serde_json::json!({ "ok": true })));
        assert_eq!(second.id, 2);

        let cli_ensure = core
            .call(&JsonRpcRequest::new(
                3,
                "adapter.cli.ensure",
                serde_json::json!({}),
            ))
            .unwrap()
            .result
            .unwrap();
        assert_eq!(cli_ensure["establishments"], 1);
        assert_eq!(cli_ensure["warm"], true);

        let cli_a = core
            .call(&JsonRpcRequest::new(
                4,
                "adapter.cli.call",
                serde_json::json!({ "input": "one" }),
            ))
            .unwrap()
            .result
            .unwrap();
        let cli_b = core
            .call(&JsonRpcRequest::new(
                5,
                "adapter.cli.call",
                serde_json::json!({ "input": "two" }),
            ))
            .unwrap()
            .result
            .unwrap();
        assert_eq!(cli_ensure["session_id"], cli_a["session_id"]);
        assert_eq!(cli_a["session_id"], cli_b["session_id"]);
        assert_eq!(cli_b["establishments"], 1);
        assert_eq!(cli_b["calls"], 2);
        assert!(core.is_running());

        let mcp_ensure = core
            .call(&JsonRpcRequest::new(
                6,
                "adapter.mcp.ensure",
                serde_json::json!({}),
            ))
            .unwrap()
            .result
            .unwrap();
        assert_eq!(mcp_ensure["establishments"], 1);
        assert_eq!(mcp_ensure["warm"], true);

        let mcp_a = core
            .call(&JsonRpcRequest::new(
                7,
                "adapter.mcp.call",
                serde_json::json!({ "input": "one" }),
            ))
            .unwrap()
            .result
            .unwrap();
        let mcp_b = core
            .call(&JsonRpcRequest::new(
                8,
                "adapter.mcp.call",
                serde_json::json!({ "input": "two" }),
            ))
            .unwrap()
            .result
            .unwrap();
        assert_eq!(mcp_ensure["session_id"], mcp_a["session_id"]);
        assert_eq!(mcp_a["session_id"], mcp_b["session_id"]);
        assert_eq!(mcp_b["establishments"], 1);
        assert_eq!(mcp_b["calls"], 2);
        assert_ne!(mcp_b["session_id"], cli_b["session_id"]);

        let status = core
            .call(&JsonRpcRequest::new(
                9,
                "adapter.status",
                serde_json::json!({}),
            ))
            .unwrap()
            .result
            .unwrap();
        assert_eq!(status["cli"]["calls"], 2);
        assert_eq!(status["mcp"]["establishments"], 1);
        assert!(core.is_running());

        let bound = core.socket().to_path_buf();
        core.shutdown().unwrap();
        assert!(!bound.exists());
    }

    #[test]
    fn this_build_refuses_the_other_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let profile = build_data_profile();
        let layout = open_layout(&roots);
        assert_eq!(layout.profile(), profile);
        let other = match profile {
            DataProfile::Dev => DataProfile::User,
            DataProfile::User => DataProfile::Dev,
        };
        let err = DataLayout::open_profile(other, &roots).unwrap_err();
        match profile {
            DataProfile::Dev => assert_eq!(err, StoreError::DevBuildRefusesUserData),
            DataProfile::User => assert_eq!(err, StoreError::UserBuildRefusesDevData),
        }
        assert!(!roots.path_for(other).exists());
    }

    #[test]
    fn dev_configuration_cannot_open_everyday_data() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = LockedLayout::<true>::open_profile(DataProfile::User, &roots).unwrap_err();
        assert_eq!(err, StoreError::DevBuildRefusesUserData);
    }

    #[test]
    fn components_link() {
        assert!(core_components_ready());
    }
}
