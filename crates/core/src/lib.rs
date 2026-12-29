//! Local core process.
//!
//! Responsible for staying up on a local socket, dispatching JSON-RPC, and
//! opening only the data directory selected when this crate was compiled.
//!
//! Not responsible for frame encoding, for how an adapter keeps its child
//! process, or for binding a network port.
//!
//! Exists so many local requests can share one process and the warm adapter
//! sessions that process already holds.

mod adapter_config;
mod backup;
mod bench;
pub mod deai;
mod dispatch;
pub mod draft;
pub mod draft_lint;
pub mod engine;
pub mod external_url;
pub mod html_sanitize;
pub mod keyring;
pub mod platform_registry;
pub mod publish;
pub mod publish_x;
pub mod social;
mod probe;
pub mod session;
pub mod x_auth;
pub mod x_cost;
mod x_crypto;

#[cfg(test)]
mod test_support;

use std::path::{Path, PathBuf};
use std::thread::JoinHandle;

pub use adapter_config::{
    config_path as adapter_config_path, load as load_adapter_config, save as save_adapter_config,
    AdapterConfig, CliEngineEntry, ConfigError, McpServerEntry, CONFIG_FILE, CONFIG_VERSION,
};
pub use bench::{format_bench_report, measure_external_cold_start_ns, run_bench, BenchReport};
pub use crevv_ipc::{roundtrip, JsonRpcRequest, JsonRpcResponse};
pub use crevv_store::{
    build_data_profile, DataLayout, DataProfile, DataRoots, LockedLayout, StoreError,
};
use dispatch::Core;
pub use probe::{ProbeStatus, PROBE_TIMEOUT_SECS};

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
        Self::spawn_building(socket, Core::new)
    }

    /// Same accept loop, but the core thread starts with adapters already
    /// configured. Test-only: not a constructor, and it does not change the
    /// production path, which still reaches `Core::new()`.
    #[cfg(test)]
    pub(crate) fn spawn_with_adapters(
        socket: PathBuf,
        adapters: crevv_adapters::AdapterSupervisor,
    ) -> Result<Self, CoreError> {
        Self::spawn_building(socket, move || {
            let mut core = Core::new();
            dispatch::install_adapters(&mut core, adapters);
            core
        })
    }

    fn spawn_building<F>(socket: PathBuf, build: F) -> Result<Self, CoreError>
    where
        F: FnOnce() -> Core + Send + 'static,
    {
        if let Some(parent) = socket.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let listener = crevv_ipc::bind_local(&socket)?;
        let cleanup = socket.clone();
        let handle = std::thread::spawn(move || {
            let mut core = build();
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

/// Recover orphaned `running`/`queued` drafts in the store under `root`.
pub fn recover_orphaned_drafts(root: &Path) -> Result<usize, StoreError> {
    let store = crevv_store::DraftStore::open(root)?;
    store.recover_orphaned(&adapter_config::rfc3339_now())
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
