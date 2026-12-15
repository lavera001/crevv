//! Headless integration tests for the desktop-shell bridge.
//!
//! Three behaviors that unit tests cannot prove:
//! 1. U1 — an already-running core is probed with `ping` first and reused;
//!    the bridge must not spawn a second core (a stale-socket rebinding
//!    would silently clobber the live one, because `bind_local` removes an
//!    existing socket file).
//! 2. The real `crevv-core` binary answers the full shell method set over
//!    the bridge client, and the spawned process is shut down on request
//!    (no orphan).
//! 3. The data layout ends in the profile directory this build was compiled
//!    for (`crevv` vs `crevv-dev`), matching a core build of the same
//!    feature configuration.
//!
//! The real binary is located via `CREVV_CORE_BIN`; when it is absent the
//! real-core tests skip with a printed reason instead of silently passing.
//! Everything runs under a temporary HOME and temporary sockets; the real
//! `~/.crevv` is never touched.

use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crevv_desktop_bridge::{bridge_socket_path, BridgeClient, SpawnReport, DEFAULT_READ_TIMEOUT};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// HOME is process-global and `bridge_socket_path()` reads it, so tests that
/// redirect HOME must not run concurrently. Every test takes this lock.
static HOME_LOCK: Mutex<()> = Mutex::new(());

/// Isolate this test process from the real `$HOME/.crevv`: point HOME at a
/// temp dir so `bridge_socket_path()` lands somewhere disposable. Holds the
/// global lock for the test's lifetime.
struct TempHome {
    _guard: MutexGuard<'static, ()>,
    _dir: tempfile::TempDir,
}

impl TempHome {
    fn new() -> Self {
        let guard = HOME_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = tempfile::tempdir().expect("temp home");
        std::env::set_var("HOME", dir.path());
        Self {
            _guard: guard,
            _dir: dir,
        }
    }
}

/// Path to the real `crevv-core` binary, injected via `CREVV_CORE_BIN`.
fn core_binary() -> Option<PathBuf> {
    let path = std::env::var_os("CREVV_CORE_BIN")?;
    let path = PathBuf::from(path);
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

fn skip_reason() -> String {
    "skipping real-core test: CREVV_CORE_BIN is not set to an existing \
     binary (set it to e.g. apps/desktop/src-tauri/target/debug/crevv-core; \
     build with `cargo build -p crevv-core --bin crevv-core` in \
     apps/desktop/src-tauri)"
        .to_string()
}

/// The distinctive tools payload the stub answers `adapter.mcp.tools` with.
/// A bridge that short-circuits with a fixed empty list can never return it.
fn stub_tools_payload() -> serde_json::Value {
    serde_json::json!({ "output": [ { "name": "stub-tool" } ] })
}

fn stub_ok(id: u64, result: serde_json::Value) -> crevv_ipc::JsonRpcResponse {
    crevv_ipc::JsonRpcResponse {
        jsonrpc: "2.0".into(),
        id,
        result: Some(result),
        error: None,
    }
}

/// A stub newline JSON-RPC server that records the methods it receives and
/// answers `ping`/`adapter.mcp.tools`/`shutdown`. Everything else gets
/// -32601.
struct StubCore {
    socket: PathBuf,
    methods: mpsc::Receiver<String>,
    handle: std::thread::JoinHandle<()>,
}

impl StubCore {
    /// Bind the socket and start serving on a background thread. Binding
    /// first is what makes the U1 scenario real: the stub occupies the path
    /// the bridge would want to hand to a spawned core.
    fn start(socket: PathBuf) -> Self {
        let (tx, rx) = mpsc::channel();
        let listener = crevv_ipc::bind_local(&socket).expect("stub bind");
        let handle = std::thread::spawn(move || {
            let _ = crevv_ipc::serve(listener, |req| {
                let _ = tx.send(req.method.clone());
                if req.method == "ping" {
                    return (
                        stub_ok(req.id, serde_json::json!({ "ok": true })),
                        crevv_ipc::AfterResponse::Continue,
                    );
                }
                if req.method == "adapter.mcp.tools" {
                    return (
                        stub_ok(req.id, stub_tools_payload()),
                        crevv_ipc::AfterResponse::Continue,
                    );
                }
                if req.method == "shutdown" {
                    return (
                        stub_ok(req.id, serde_json::json!({ "ok": true })),
                        crevv_ipc::AfterResponse::Continue,
                    );
                }
                (
                    crevv_ipc::JsonRpcResponse {
                        jsonrpc: "2.0".into(),
                        id: req.id,
                        result: None,
                        error: Some(crevv_ipc::JsonRpcErrorObject::new(
                            -32601,
                            format!("method not found: {}", req.method),
                        )),
                    },
                    crevv_ipc::AfterResponse::Continue,
                )
            });
        });
        Self {
            socket,
            methods: rx,
            handle,
        }
    }

    fn received_method(&self, method: &str, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        while Instant::now() < deadline {
            match self.methods.try_recv() {
                Ok(received) => {
                    if received == method {
                        return true;
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => return false,
                Err(mpsc::TryRecvError::Empty) => {}
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    fn received_ping(&self, within: Duration) -> bool {
        self.received_method("ping", within)
    }
}

impl Drop for StubCore {
    fn drop(&mut self) {
        // Close the listener by removing the socket file; the serve loop
        // ends when the accept errors out after unlink (best effort).
        let _ = std::fs::remove_file(&self.socket);
        // Connect once to wake accept, then give the thread a moment.
        if let Ok(_stream) = std::os::unix::net::UnixStream::connect(&self.socket) {
            // Socket file already removed; connect may fail, which is fine.
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while !self.handle.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// Locator that never finds a binary — proves the bridge did not spawn.
struct NoBinaryLocator;

impl crevv_desktop_bridge::CoreBinaryLocator for NoBinaryLocator {
    fn core_binary_path(&self) -> Option<PathBuf> {
        None
    }
}

/// Locator returning the injected real binary path.
struct FixedLocator(PathBuf);

impl crevv_desktop_bridge::CoreBinaryLocator for FixedLocator {
    fn core_binary_path(&self) -> Option<PathBuf> {
        Some(self.0.clone())
    }
}

/// Wait until the socket file exists (the spawned core binds it quickly).
fn wait_for_socket(socket: &Path, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if socket.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// Poll until the core process exits (or the deadline passes).
fn wait_for_exit(child: &mut std::process::Child, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    loop {
        match child.try_wait().expect("try_wait") {
            Some(_status) => return true,
            None => {
                if Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// M1/M3 guards: the bridge must forward, not fabricate
// ---------------------------------------------------------------------------

/// The UI entry points must reach the resident core over the wire instead of
/// inventing answers. A bridge that returns a fixed empty tools list (M1) or
/// drops the `shutdown` send (M3) fails these — they call the bridge's own
/// entry points against a stub that gives distinctive answers.
#[test]
fn bridge_entry_points_forward_tools_and_shutdown_to_the_core() {
    let _home = TempHome::new();
    let socket = bridge_socket_path();
    std::fs::create_dir_all(socket.parent().unwrap()).expect("socket parent dir");
    let stub = StubCore::start(socket.clone());

    // M1: the tools query must be forwarded; the stub's distinctive payload
    // proves the answer came over the wire, not from a hardcoded empty list.
    let tools = crevv_desktop_bridge::adapter_mcp_tools(None);
    match tools {
        crevv_desktop_bridge::BridgeResponse::Ok { ok, result } => {
            assert!(ok);
            assert_eq!(result, Some(stub_tools_payload()));
        }
        crevv_desktop_bridge::BridgeResponse::Err { ok, code, .. } => {
            panic!("tools must be forwarded, got Err ok={ok} code={code}");
        }
    }
    assert!(
        stub.received_method("adapter.mcp.tools", Duration::from_secs(5)),
        "stub must have received the forwarded tools query"
    );

    // Ownership (F1): this stub core pre-existed the shell (never spawned
    // by ensure), so shutdown must NOT reach it — closing the shell leaves
    // someone else's core running. Self-spawned shutdown is covered by
    // real_core_answers_full_surface_then_shuts_down, which shuts down
    // through the bridge entry point.
    let shutdown = crevv_desktop_bridge::shutdown();
    match shutdown {
        crevv_desktop_bridge::BridgeResponse::Ok { ok, result } => {
            assert!(ok);
            assert_eq!(
                result,
                Some(serde_json::json!({ "shutdown": "skipped-reused-core" }))
            );
        }
        crevv_desktop_bridge::BridgeResponse::Err { ok, code, .. } => {
            panic!("shutdown skip must be ok, got Err ok={ok} code={code}");
        }
    }
    assert!(
        !stub.received_method("shutdown", Duration::from_millis(300)),
        "pre-existing core must not receive shutdown from the shell"
    );
}

// ---------------------------------------------------------------------------
// U1: ping first, never clobber a running core
// ---------------------------------------------------------------------------

#[test]
fn u1_existing_core_answers_ping_and_nothing_is_spawned() {
    let _home = TempHome::new();
    // Compute the exact socket path the bridge would use.
    let socket = bridge_socket_path();
    std::fs::create_dir_all(socket.parent().unwrap()).expect("socket parent dir");

    // A stub occupies the socket before the bridge runs.
    let stub = StubCore::start(socket.clone());

    // ensure with a locator that cannot spawn: if the bridge tried to
    // spawn, this returns CoreBinaryNotFound and the test fails.
    let report = crevv_desktop_bridge::ensure_core_responding_with(&NoBinaryLocator)
        .expect("existing core must be reused, not spawned");

    assert_eq!(
        report,
        SpawnReport {
            socket_path: socket.clone(),
            spawned: false,
            binary_path: None
        }
    );
    assert!(
        stub.received_ping(Duration::from_secs(5)),
        "stub must have received the probe ping"
    );
    // The stub is still the listener; a fresh client talks to it, not to a
    // second process.
    let mut client = BridgeClient::connect(&socket).expect("connect to stub");
    let response = client
        .call("ping", serde_json::json!({}))
        .expect("stub ping");
    assert_eq!(response.result, Some(serde_json::json!({ "ok": true })));
    assert!(!stub.handle.is_finished());
}

#[test]
fn ping_with_no_core_listening_is_minus_32004_unreachable() {
    let _home = TempHome::new();
    // No stub, no socket file: the first-launch state. The UI retries ping
    // only on -32004 核心不可达 while the shell spawns the core, so a
    // connect failure must carry that code, not generic -32000.
    match crevv_desktop_bridge::ping() {
        crevv_desktop_bridge::BridgeResponse::Err { ok, code, .. } => {
            assert!(!ok);
            assert_eq!(code, -32004, "connect failure must be unreachable");
        }
        crevv_desktop_bridge::BridgeResponse::Ok { .. } => {
            panic!("ping with no core listening must error");
        }
    }
}

#[test]
fn ensure_falls_through_to_spawn_when_no_core_answers() {
    let _home = TempHome::new();
    // No stub, no socket file: connect fails. ensure must fall through to
    // the spawn path (here: locator finds nothing) instead of returning
    // the connect error — the packaged shell's first-launch path (F1).
    let err = crevv_desktop_bridge::ensure_core_responding_with(&NoBinaryLocator)
        .expect_err("no core and no binary must error");
    assert!(
        matches!(err, crevv_desktop_bridge::BridgeError::CoreBinaryNotFound),
        "expected CoreBinaryNotFound fallthrough, got {err:?}"
    );
}

// ---------------------------------------------------------------------------
// Real core: full method surface + shutdown (no orphan)
// ---------------------------------------------------------------------------

#[test]
fn real_core_answers_full_surface_then_shuts_down() {
    let binary = match core_binary() {
        Some(binary) => binary,
        None => {
            println!("{}", skip_reason());
            return;
        }
    };
    let _home = TempHome::new();
    let socket = bridge_socket_path();
    std::fs::create_dir_all(socket.parent().unwrap()).expect("socket parent dir");

    // Spawn through the bridge's own spawn path (explicit --socket).
    let locator = FixedLocator(binary);
    let report = match crevv_desktop_bridge::ensure_core_responding_with(&locator) {
        Ok(report) => report,
        Err(err) => panic!("bridge must spawn and reach the real core: {err}"),
    };
    assert!(
        report.spawned,
        "no core was listening; bridge must have spawned one"
    );
    assert_eq!(report.socket_path, socket);

    // If any assertion below fails, the spawned core must still be stopped —
    // a leftover core holds the parent's pipes open (it inherits stdout) and
    // hangs the whole `cargo test` pipeline. Best-effort shutdown + wait.
    struct OrphanGuard<'a>(&'a Path);
    impl Drop for OrphanGuard<'_> {
        fn drop(&mut self) {
            if !std::thread::panicking() {
                return;
            }
            if let Ok(mut client) = BridgeClient::connect(self.0) {
                let _ = client.call("shutdown", serde_json::json!({}));
            }
            let _ = wait_for_socket_gone(self.0, Duration::from_secs(5));
        }
    }
    let _guard = OrphanGuard(&socket);

    // Full fixed method surface against the real core. A fresh core has a
    // cold MCP session: the frozen core contract (baseline test
    // `mcp_list_changed_rejects_cold_session_with_32002`) answers
    // `-32002 { reason: "mcp_not_ready" }` for the MCP queries until the
    // UI completes the ensure/handshake flow. The bridge must relay that
    // structured error verbatim, not swallow or rewrap it.
    let mut client = BridgeClient::connect(&socket).expect("connect");
    let ping = client.call("ping", serde_json::json!({})).expect("ping");
    assert!(ping.error.is_none(), "ping must succeed");
    let status = client
        .call("adapter.status", serde_json::json!({}))
        .expect("adapter.status");
    assert!(status.error.is_none(), "adapter.status must succeed");

    // M2 (SPEC-TOOL-ACCESS-001): the fresh core must answer the new config
    // and probe methods over the real UDS bridge without warming a session.
    // Under a temp HOME there is no config file, so list is an empty (valid)
    // config and probing an unconfigured tool is `unreachable`.
    let config_list = client
        .call("adapter.config.list", serde_json::json!({}))
        .expect("adapter.config.list");
    assert!(config_list.error.is_none(), "adapter.config.list must succeed");
    let list = config_list.result.expect("config list result");
    assert_eq!(list["engines"].as_array().map(|a| a.len()), Some(0));
    assert_eq!(list["servers"].as_array().map(|a| a.len()), Some(0));
    assert!(list["error"].is_null(), "absent config is not an error");
    let probe = client
        .call("adapter.probe", serde_json::json!({ "tool_id": "mcp:absent" }))
        .expect("adapter.probe");
    assert!(probe.error.is_none(), "adapter.probe must not raise for a valid id");
    assert_eq!(probe.result.expect("probe result")["status"], "unreachable");

    for method in ["adapter.mcp.tools", "adapter.mcp.list_changed"] {
        let response = client
            .call(method, serde_json::json!({}))
            .unwrap_or_else(|err| panic!("{method} must round-trip: {err}"));
        let error = response
            .error
            .unwrap_or_else(|| panic!("{method} must report the cold-session error"));
        assert_eq!(error.code, -32002, "{method} cold-session code");
        assert_eq!(
            error.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" })),
            "{method} cold-session data"
        );
    }
    // Shut down through the bridge entry point: this core was spawned by
    // ensure, so ownership must forward the shutdown (not skip it) and the
    // process exits afterwards (no orphan). Deleting the ownership
    // store(true) in ensure makes this fail.
    match crevv_desktop_bridge::shutdown() {
        crevv_desktop_bridge::BridgeResponse::Ok { ok, result } => {
            assert!(ok);
            assert_ne!(
                result,
                Some(serde_json::json!({ "shutdown": "skipped-reused-core" })),
                "self-spawned core must receive shutdown, not the skip"
            );
        }
        crevv_desktop_bridge::BridgeResponse::Err { ok, code, .. } => {
            panic!("self-spawned shutdown must be ok, got Err ok={ok} code={code}");
        }
    }

    // The process must now exit. We spawned it through the bridge, so find
    // the child handle via the report: instead of holding it, poll the
    // socket file disappearing (the core removes it on clean exit).
    let gone = wait_for_socket_gone(&socket, Duration::from_secs(10));
    assert!(
        gone,
        "core did not remove its socket after shutdown (orphan?)"
    );
}

fn wait_for_socket_gone(socket: &Path, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if !socket.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[test]
fn shutdown_stops_a_spawned_core_process() {
    let binary = match core_binary() {
        Some(binary) => binary,
        None => {
            println!("{}", skip_reason());
            return;
        }
    };
    let _home = TempHome::new();
    let socket = bridge_socket_path();
    std::fs::create_dir_all(socket.parent().unwrap()).expect("socket parent dir");

    // Spawn the real core directly (the same command the bridge uses) so we
    // hold the Child handle for exit polling.
    let mut child = std::process::Command::new(&binary)
        .arg("--socket")
        .arg(&socket)
        .spawn()
        .expect("spawn real core");
    assert!(
        wait_for_socket(&socket, Duration::from_secs(15)),
        "core did not bind its socket in time"
    );

    // Bridge client reaches it, then shutdown stops it.
    let mut client = BridgeClient::connect(&socket).expect("connect");
    let pong = client.call("ping", serde_json::json!({})).expect("ping");
    assert!(pong.error.is_none());
    let ack = client
        .call("shutdown", serde_json::json!({}))
        .expect("shutdown");
    assert!(ack.error.is_none());

    let exited = wait_for_exit(&mut child, Duration::from_secs(10));
    let _ = child.kill(); // teardown: never leave an orphan even on failure
    let _ = child.wait();
    assert!(
        exited,
        "core ignored shutdown and had to be killed (orphan)"
    );

    // The socket file is gone after a clean exit.
    let _ = std::fs::remove_file(&socket);
}

// ---------------------------------------------------------------------------
// Data profile: layout root follows the compiled feature
// ---------------------------------------------------------------------------

#[test]
fn layout_root_ends_with_this_builds_profile_dir() {
    let _home = TempHome::new();
    let socket = bridge_socket_path();
    let root = socket
        .ancestors()
        .find(|ancestor| ancestor.ends_with("crevv") || ancestor.ends_with("crevv-dev"))
        .expect("socket must live under a profile data root")
        .to_path_buf();
    if cfg!(feature = "dev-data") {
        assert!(
            root.ends_with("crevv-dev"),
            "dev-data build must end in crevv-dev, got {}",
            root.display()
        );
    } else {
        assert!(
            root.ends_with("crevv") && !root.ends_with("crevv-dev"),
            "user build must end in crevv, got {}",
            root.display()
        );
    }
    // And the client default timeout stays on the >=60s contract.
    assert!(DEFAULT_READ_TIMEOUT >= Duration::from_secs(60));
}

// Keep unused-import warnings away on non-unix test runs of shared helpers.
#[allow(unused_imports)]
use std::os::unix::net::UnixStream as _UnusedUnixStream;
