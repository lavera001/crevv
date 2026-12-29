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

// ---------------------------------------------------------------------------
// M3 (SPEC-CREATE-DRAFT-001): the 11 new methods against the real core.
//
// Everything runs under a temp HOME (no real ~/.crevv) with a canary fake
// key + passphrase; the api-engine SSE path is never exercised (no network),
// the generate→progress→cancel chain uses a throwaway CLI stub script whose
// line protocol matches the session layer (one JSON request line in, one
// JSON reply line out).
// ---------------------------------------------------------------------------

/// Canary values: obviously fake, never a real credential.
const CANARY_KEY: &str = "sk-canary-not-a-real-key-000";
const CANARY_PASSPHRASE: &str = "canary-passphrase-not-a-real-secret";

/// Spawn the real core (same command the bridge uses), wait for the socket.
fn spawn_core_for_m3(binary: &Path, socket: &Path) -> std::process::Child {
    let child = std::process::Command::new(binary)
        .arg("--socket")
        .arg(socket)
        .spawn()
        .expect("spawn real core");
    assert!(
        wait_for_socket(socket, Duration::from_secs(15)),
        "core did not bind its socket in time"
    );
    child
}

/// A CLI stub script speaking the session line protocol: one JSON request
/// line in, one JSON reply line out (`result.output`). Written into the temp
/// HOME's bin dir, so nothing outside the temp dir is touched. The stub
/// sleeps briefly so a cancel issued right after the ack lands mid-run.
/// The base64 body of the stub shell script. Kept encoded so the Rust
/// source carries exactly one quoting layer: the script itself replies to
/// the session's request id (a process-wide counter, never fixed) with
/// `{"result":{"output":"canary draft text"}}` after a short sleep.
const STUB_SCRIPT_B64: &str = "IyEvYmluL3NoCnNsZWVwIDAuOApyZWFkIGxpbmUKaWQ9JChwcmludGYgJyVzJyAiJGxpbmUiIHwgc2VkICdzLy4qImlkIjpcKFswLTldKlwpLiovXDEvJykKcHJpbnRmICclc1xuJyAneyJqc29ucnBjIjoiMi4wIiwiaWQiOl9fSURfXywicmVzdWx0Ijp7Im91dHB1dCI6ImNhbmFyeSBkcmFmdCB0ZXh0In19JyB8IHNlZCAicy9fX0lEX18vJGlkLyIK";

fn decode_base64_stub_script() -> String {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new("base64")
        .arg("-d")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn base64");
    child
        .stdin
        .as_mut()
        .expect("base64 stdin")
        .write_all(STUB_SCRIPT_B64.as_bytes())
        .expect("write base64 input");
    let out = child.wait_with_output().expect("base64 output");
    String::from_utf8(out.stdout).expect("stub script is utf-8")
}

fn write_cli_stub(home: &Path, name: &str) -> PathBuf {
    let dir = home.join("bin");
    std::fs::create_dir_all(&dir).expect("stub bin dir");
    let path = dir.join(name);
    // Reply shape the adapter layer parses: {"result":{"output":"..."}}.
    // The session's request id comes from a process-wide counter, so the
    // stub must echo the incoming id, not a fixed one (a mismatched id is a
    // protocol error → CliStopped). Sleep first: the 生成中 placeholder frame
    // is already queued, and the delay gives the test a window to observe
    // running state / cancel.
    // The stub script is stored base64-encoded (see decode_base64_stub_script)
    // so no shell/Rust quoting layer can mangle the JSON reply line.
    std::fs::write(&path, decode_base64_stub_script()).expect("write stub");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod stub");
    }
    path
}

/// Panic-time cleanup so a failing assertion never leaves an orphan core
/// holding the test process's pipes open (that hangs `cargo test`).
struct M3OrphanGuard<'a>(&'a Path);
impl Drop for M3OrphanGuard<'_> {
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

fn m3_call(
    client: &mut BridgeClient,
    method: &str,
    params: serde_json::Value,
) -> serde_json::Value {
    let response = client
        .call(method, params)
        .unwrap_or_else(|err| panic!("{method} must round-trip: {err}"));
    if let Some(error) = response.error {
        panic!("{method} failed: {} {}", error.code, error.message);
    }
    response.result.expect("result body")
}

fn m3_error(client: &mut BridgeClient, method: &str, params: serde_json::Value) -> (i64, String) {
    let response = client
        .call(method, params)
        .unwrap_or_else(|err| panic!("{method} must round-trip: {err}"));
    let error = response
        .error
        .unwrap_or_else(|| panic!("{method} was expected to fail"));
    (error.code, error.message)
}

#[test]
fn m3_engine_config_list_and_secret_round_trip_with_zero_echo() {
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
    let mut child = spawn_core_for_m3(&binary, &socket);
    let mut client = BridgeClient::connect(&socket).expect("connect");
    let _guard = M3OrphanGuard(&socket);

    // engine.list on a fresh home: empty but valid, zero key material.
    let listed = m3_call(&mut client, "engine.list", serde_json::json!({}));
    assert_eq!(listed["engines"].as_array().map(|a| a.len()), Some(0));

    // engine.config.save: api engine with a localhost baseURL (no network
    // is ever made; validation + persistence only).
    let saved = m3_call(
        &mut client,
        "engine.config.save",
        serde_json::json!({
            "kind": "api",
            "engine_id": "canary-api",
            "base_url": "http://127.0.0.1:9/v1",
            "model": "canary-model"
        }),
    );
    assert_eq!(saved["saved"], true);
    assert_eq!(saved["engine"]["engine_id"], "canary-api");
    assert_eq!(saved["engine"]["key_ref"], serde_json::Value::Null);

    // engine.list now shows the api row with key_configured = false.
    let listed = m3_call(&mut client, "engine.list", serde_json::json!({}));
    let engines = listed["engines"].as_array().expect("engines");
    assert_eq!(engines.len(), 1);
    assert_eq!(engines[0]["kind"], "api");
    assert_eq!(engines[0]["key_configured"], false);

    // engine.secret.set with the canary key + passphrase: response must be
    // exactly {"stored": true} — zero key/passphrase echo, extra fields too.
    let stored = m3_call(
        &mut client,
        "engine.secret.set",
        serde_json::json!({
            "engine_id": "canary-api",
            "key": CANARY_KEY,
            "passphrase": CANARY_PASSPHRASE
        }),
    );
    assert_eq!(stored, serde_json::json!({ "stored": true }));

    // The whole response serialization carries none of the canary material.
    let response_text = serde_json::to_string(&stored).unwrap();
    assert!(!response_text.contains(CANARY_KEY));
    assert!(!response_text.contains(CANARY_PASSPHRASE));

    // key_configured flips to true without exposing anything.
    let listed = m3_call(&mut client, "engine.list", serde_json::json!({}));
    let engines = listed["engines"].as_array().expect("engines");
    assert_eq!(engines[0]["key_configured"], true);
    let response_text = serde_json::to_string(&listed).unwrap();
    assert!(!response_text.contains(CANARY_KEY));
    assert!(!response_text.contains(CANARY_PASSPHRASE));

    // Empty passphrase is a -32602, and the message names no key material.
    let (code, message) = m3_error(
        &mut client,
        "engine.secret.set",
        serde_json::json!({
            "engine_id": "canary-api",
            "key": CANARY_KEY,
            "passphrase": ""
        }),
    );
    assert_eq!(code, -32602);
    assert!(!message.contains(CANARY_KEY));

    // secret.set on an unconfigured engine is the method-aware -32001.
    let (code, message) = m3_error(
        &mut client,
        "engine.secret.set",
        serde_json::json!({
            "engine_id": "absent-engine",
            "key": CANARY_KEY,
            "passphrase": CANARY_PASSPHRASE
        }),
    );
    assert_eq!(code, -32001);
    // The wire message carries the engine_id; the 「请先配置引擎」 wording is
    // the UI hint (HINT_32001_BY_METHOD), not part of the raw error.
    assert!(message.contains("absent-engine"), "got: {message}");

    // The core must never answer a list with the plaintext key anywhere.
    let mut raw = client.call("engine.list", serde_json::json!({})).expect("list");
    let raw_text = serde_json::to_string(&raw).unwrap();
    assert!(!raw_text.contains(CANARY_KEY));
    raw = client.call("ping", serde_json::json!({})).expect("ping");
    assert!(raw.error.is_none());

    client
        .call("shutdown", serde_json::json!({}))
        .expect("shutdown");
    assert!(
        wait_for_socket_gone(&socket, Duration::from_secs(10)),
        "core did not exit (orphan?)"
    );
    let _ = child.wait();
}

#[test]
fn m3_draft_store_crud_over_the_real_core() {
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
    let mut child = spawn_core_for_m3(&binary, &socket);
    let mut client = BridgeClient::connect(&socket).expect("connect");
    let _guard = M3OrphanGuard(&socket);

    // Fresh store: list is an empty page, not an error.
    let page = m3_call(&mut client, "draft.list", serde_json::json!({}));
    assert_eq!(page["drafts"].as_array().map(|a| a.len()), Some(0));
    assert!(page["next_cursor"].is_null());

    // draft.read on an absent id: -32001 草稿未找到.
    let (code, message) = m3_error(
        &mut client,
        "draft.read",
        serde_json::json!({ "draft_id": "d_absent" }),
    );
    assert_eq!(code, -32001);
    assert_eq!(message, "Draft not found");

    // draft.delete on an absent id: same method-aware face.
    let (code, _) = m3_error(
        &mut client,
        "draft.delete",
        serde_json::json!({ "draft_id": "d_absent" }),
    );
    assert_eq!(code, -32001);

    // Empty draft_id is a shape error (-32602), not a not-found.
    for method in ["draft.read", "draft.save", "draft.delete"] {
        let (code, _) = m3_error(
            &mut client,
            method,
            serde_json::json!({ "draft_id": "  " }),
        );
        assert_eq!(code, -32602, "{method} empty id must be -32602");
    }

    client
        .call("shutdown", serde_json::json!({}))
        .expect("shutdown");
    assert!(
        wait_for_socket_gone(&socket, Duration::from_secs(10)),
        "core did not exit (orphan?)"
    );
    let _ = child.wait();
}

#[test]
fn m3_draft_generate_progress_status_cancel_chain_over_the_real_core() {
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

    // The stub CLI lives in the temp HOME's bin dir; the core resolves the
    // saved command via PATH, so prepend that dir for the child process.
    let stub = write_cli_stub(
        std::env::var("HOME")
            .map(PathBuf::from)
            .expect("temp HOME")
            .as_path(),
        "crevv-canary-cli",
    );
    let mut child = std::process::Command::new(&binary)
        .arg("--socket")
        .arg(&socket)
        .env(
            "PATH",
            format!(
                "{}:{}",
                stub.parent().expect("stub dir").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        .spawn()
        .expect("spawn real core");
    assert!(
        wait_for_socket(&socket, Duration::from_secs(15)),
        "core did not bind its socket in time"
    );
    let mut client = BridgeClient::connect(&socket).expect("connect");
    let _guard = M3OrphanGuard(&socket);

    // Configure a CLI engine pointing at the stub.
    let saved = m3_call(
        &mut client,
        "engine.config.save",
        serde_json::json!({
            "kind": "cli",
            "engine_id": "canary-cli",
            "command": "crevv-canary-cli"
        }),
    );
    assert_eq!(saved["saved"], true);

    // draft.generate acks immediately with the three-id shape.
    let ack = m3_call(
        &mut client,
        "draft.generate",
        serde_json::json!({
            "engine": "cli",
            "engine_id": "canary-cli",
            "one_liner": "canary one liner",
            "request_id": 1001
        }),
    );
    assert_eq!(ack["request_id"], 1001);
    let draft_id = ack["draft_id"].as_str().expect("draft_id").to_string();
    let attempt_id = ack["attempt_id"].as_u64().expect("attempt_id");
    assert!(!draft_id.is_empty());
    assert!(attempt_id >= 1);

    // draft.status on the in-flight attempt reports running/queued state and
    // the placeholder progress frame (CLI non-streaming emits 生成中 first).
    let status = m3_call(
        &mut client,
        "draft.status",
        serde_json::json!({ "request_id": 1001 }),
    );
    assert_eq!(status["request_id"], 1001);
    assert_eq!(status["attempt_id"], attempt_id);
    assert_eq!(status["draft_id"], draft_id.as_str());
    assert_eq!(status["done"], false);
    assert!(
        status["queued_frames"].as_u64().unwrap_or(0) >= 1,
        "CLI placeholder frame must be queued: {status}"
    );

    // draft.progress drains the placeholder; the generation settles while
    // the stub sleeps, so pull until the terminal finish frame appears.
    let mut saw_placeholder = false;
    let mut saw_terminal = false;
    let mut last_progress = serde_json::Value::Null;
    for _ in 0..200 {
        let progress = m3_call(
            &mut client,
            "draft.progress",
            serde_json::json!({ "request_id": 1001 }),
        );
        for frame in progress["frames"].as_array().expect("frames") {
            match frame["kind"].as_str() {
                Some("progress") => {
                    if frame["text"] == "Generating" {
                        saw_placeholder = true;
                    }
                }
                Some("token") => {
                    assert_eq!(frame["text"], "canary draft text");
                    assert_eq!(frame["finish"], "stop");
                }
                _ => {}
            }
            if frame["finish"] == "succeeded" {
                saw_terminal = true;
            }
        }
        if progress["terminal"] == "succeeded" {
            saw_terminal = true;
        }
        if saw_terminal {
            break;
        }
        last_progress = progress.clone();
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(saw_placeholder, "the Generating placeholder frame must arrive");
    assert!(
        saw_terminal,
        "the generation must settle to succeeded; last drain: {last_progress}"
    );

    // Terminal status through the status face.
    let status = m3_call(
        &mut client,
        "draft.status",
        serde_json::json!({ "request_id": 1001, "attempt_id": attempt_id }),
    );
    assert_eq!(status["done"], true);
    assert_eq!(status["status"], "succeeded");
    assert_eq!(status["text"], "canary draft text");

    // The settled draft is readable from the store face.
    let record = m3_call(
        &mut client,
        "draft.read",
        serde_json::json!({ "draft_id": draft_id }),
    );
    assert_eq!(record["status"], "succeeded");
    assert_eq!(record["text"], "canary draft text");
    assert_eq!(record["engine_id"], "canary-cli");

    // draft.list now has one row; cursor paging accepts the row id.
    let page = m3_call(&mut client, "draft.list", serde_json::json!({}));
    assert_eq!(page["drafts"].as_array().map(|a| a.len()), Some(1));
    m3_call(
        &mut client,
        "draft.list",
        serde_json::json!({ "cursor": draft_id }),
    );

    // draft.save overwrites with CAS using the row's updated_at.
    let updated_at = record["updated_at"].as_str().expect("updated_at");
    let saved = m3_call(
        &mut client,
        "draft.save",
        serde_json::json!({
            "draft_id": draft_id,
            "text": "edited canary text",
            "updated_at": updated_at
        }),
    );
    assert_eq!(saved["text"], "edited canary text");
    let (code, _) = m3_error(
        &mut client,
        "draft.save",
        serde_json::json!({
            "draft_id": draft_id,
            "text": "stale write",
            "updated_at": "2000-01-01T00:00:00Z"
        }),
    );
    assert_eq!(code, -32000, "stale CAS write must fail");

    // draft.delete removes the row physically.
    let deleted = m3_call(
        &mut client,
        "draft.delete",
        serde_json::json!({ "draft_id": draft_id }),
    );
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["draft_id"], draft_id.as_str());
    let (code, _) = m3_error(
        &mut client,
        "draft.read",
        serde_json::json!({ "draft_id": draft_id }),
    );
    assert_eq!(code, -32001);

    // Cancel chain: a second generate against the stub, cancelled mid-run.
    let ack = m3_call(
        &mut client,
        "draft.generate",
        serde_json::json!({
            "engine": "cli",
            "engine_id": "canary-cli",
            "one_liner": "second canary",
            "request_id": 1002
        }),
    );
    assert_eq!(ack["request_id"], 1002);
    let cancelled = m3_call(
        &mut client,
        "draft.cancel",
        serde_json::json!({ "request_id": 1002 }),
    );
    assert_eq!(cancelled["cancelled"], true);
    // Idempotent: an unknown/finished request_id still answers success.
    let again = m3_call(
        &mut client,
        "draft.cancel",
        serde_json::json!({ "request_id": 999999 }),
    );
    assert_eq!(again["cancelled"], true);

    // Unknown requestId on the status/progress faces is -32001.
    for method in ["draft.status", "draft.progress"] {
        let (code, _) = m3_error(
            &mut client,
            method,
            serde_json::json!({ "request_id": 888888 }),
        );
        assert_eq!(code, -32001, "{method} unknown id must be -32001");
    }

    // draft.list stays error-free for unknown cursors is NOT true — the
    // store validates the cursor as a param — but an absent-draft cursor is
    // -32602, not -32001 (no -32001 semantics on the list face).
    let (code, _) = m3_error(
        &mut client,
        "draft.list",
        serde_json::json!({ "cursor": "d_absent_cursor" }),
    );
    assert_eq!(code, -32602, "bad cursor is a param error on the list face");

    client
        .call("shutdown", serde_json::json!({}))
        .expect("shutdown");
    assert!(
        wait_for_socket_gone(&socket, Duration::from_secs(10)),
        "core did not exit (orphan?)"
    );
    let _ = child.wait();
}

#[test]
fn bridge_forwards_engine_cli_scan_and_config_delete_and_maps_errors() {
    let _home = TempHome::new();
    let socket = bridge_socket_path();
    std::fs::create_dir_all(socket.parent().unwrap()).expect("socket parent dir");

    let listener = crevv_ipc::bind_local(&socket).expect("stub bind");
    let handle = std::thread::spawn(move || {
        let _ = crevv_ipc::serve(listener, |req| match req.method.as_str() {
            "engine.cli.scan" => {
                if req
                    .params
                    .get("custom_paths")
                    .and_then(|v| v.get("claude"))
                    .and_then(|v| v.as_str())
                    .is_some_and(|p| !p.starts_with('/'))
                {
                    return (
                        crevv_ipc::JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: None,
                            error: Some(crevv_ipc::JsonRpcErrorObject::new(
                                -32602,
                                "custom path must be absolute",
                            )),
                        },
                        crevv_ipc::AfterResponse::Continue,
                    );
                }
                (
                    stub_ok(
                        req.id,
                        serde_json::json!({
                            "scanned_at": "2026-12-26T00:00:00Z",
                            "clis": [{
                                "cli_id": "claude",
                                "name": "Claude Code",
                                "status": "installed",
                                "version": "1.2.3"
                            }]
                        }),
                    ),
                    crevv_ipc::AfterResponse::Continue,
                )
            }
            "engine.config.delete" => (
                stub_ok(
                    req.id,
                    serde_json::json!({ "deleted": true, "secret_deleted": true }),
                ),
                crevv_ipc::AfterResponse::Continue,
            ),
            _ => (
                crevv_ipc::JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: None,
                    error: Some(crevv_ipc::JsonRpcErrorObject::new(-32601, "not found")),
                },
                crevv_ipc::AfterResponse::Continue,
            ),
        });
    });

    let scan = crevv_desktop_bridge::engine_cli_scan(serde_json::json!({}));
    match scan {
        crevv_desktop_bridge::BridgeResponse::Ok { ok, result } => {
            assert!(ok);
            assert_eq!(result.unwrap()["clis"][0]["cli_id"], "claude");
        }
        _ => panic!("expected Ok from engine_cli_scan"),
    }

    let bad = crevv_desktop_bridge::engine_cli_scan(
        serde_json::json!({ "custom_paths": { "claude": "relative/path" } }),
    );
    match bad {
        crevv_desktop_bridge::BridgeResponse::Err { ok, code, .. } => {
            assert!(!ok);
            assert_eq!(code, -32602);
        }
        _ => panic!("expected -32602 from relative custom path"),
    }

    let del = crevv_desktop_bridge::engine_config_delete(serde_json::json!({ "engine_id": "e1" }));
    match del {
        crevv_desktop_bridge::BridgeResponse::Ok { ok, result } => {
            assert!(ok);
            assert_eq!(
                result,
                Some(serde_json::json!({ "deleted": true, "secret_deleted": true }))
            );
        }
        _ => panic!("expected Ok from engine_config_delete"),
    }

    let _ = std::fs::remove_file(&socket);
    let _ = std::os::unix::net::UnixStream::connect(&socket);
    let deadline = Instant::now() + Duration::from_secs(2);
    while !handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn serve_artifact_request_maps_error_kinds_to_403_and_404_with_english_messages() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    let traversal = crevv_desktop_bridge::serve_artifact_request(root, "../secret", None);
    assert_eq!(traversal.status, 403);
    let traversal_body = String::from_utf8(traversal.body).unwrap();
    assert!(traversal_body.is_ascii(), "expected English body: {traversal_body}");

    let missing = crevv_desktop_bridge::serve_artifact_request(root, "art-missing", None);
    assert_eq!(missing.status, 404);
    let missing_body = String::from_utf8(missing.body).unwrap();
    assert!(missing_body.is_ascii(), "expected English body: {missing_body}");

    #[cfg(unix)]
    {
        let artifacts_dir = root.join("artifacts");
        std::fs::create_dir_all(&artifacts_dir).unwrap();
        let outside = root.join("outside.png");
        std::fs::write(&outside, b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, artifacts_dir.join("escape.png")).unwrap();
        let index = serde_json::json!([{
            "artifact_id": "art-escape",
            "rel_path": "escape.png",
            "form": "image",
            "mime": "image/png",
            "bytes": 6,
            "provider": "openai",
            "model": "gpt-image-1",
            "created_at": "2026-12-28T00:00:00Z"
        }]);
        std::fs::write(artifacts_dir.join("artifacts.json"), serde_json::to_vec(&index).unwrap()).unwrap();

        let escaped = crevv_desktop_bridge::serve_artifact_request(root, "art-escape", None);
        assert_eq!(escaped.status, 403);
        let escaped_body = String::from_utf8(escaped.body).unwrap();
        assert!(escaped_body.contains("out of bounds"), "{escaped_body}");
    }
}

#[test]
fn external_url_allowlist_is_reexported_and_enforced_in_bridge() {
    assert_eq!(
        crevv_desktop_bridge::validate_external_url(
            crevv_desktop_bridge::BLUESKY_APP_PASSWORDS_URL
        )
        .unwrap(),
        "https://bsky.app/settings/app-passwords"
    );
    assert_eq!(
        crevv_desktop_bridge::validate_external_url(
            crevv_desktop_bridge::X_DEVELOPER_CONSOLE_URL
        )
        .unwrap(),
        "https://developer.x.com/en/portal/dashboard"
    );
    let ok_auth = "https://x.com/i/oauth2/authorize?response_type=code&client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope=tweet.read+tweet.write+users.read+offline.access&state=st1&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256";
    assert!(crevv_desktop_bridge::validate_external_url(ok_auth).is_ok());

    for bad in [
        "https://evil.example/",
        "https://bsky.app/settings/app-passwords?extra=1",
        "https://developer.x.com/en/portal/dashboard/",
        "http://x.com/i/oauth2/authorize",
        "https://user:pass@x.com/i/oauth2/authorize",
    ] {
        assert!(crevv_desktop_bridge::validate_external_url(bad).is_err(), "{bad}");
    }
}

#[test]
fn bridge_forwards_x_oauth2_and_resolve_unknown_methods() {
    let home = TempHome::new();
    let socket = bridge_socket_path();
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    let _ = std::fs::remove_file(&socket);
    let (tx, rx) = mpsc::channel();
    let listener = crevv_ipc::bind_local(&socket).expect("stub bind");
    let handle = std::thread::spawn(move || {
        let _ = crevv_ipc::serve(listener, |req| {
            let _ = tx.send((req.method.clone(), req.params.clone()));
            let payload = match req.method.as_str() {
                "social.x.oauth2.start" => serde_json::json!({
                    "authorize_url": "https://x.com/i/oauth2/authorize",
                    "flow_id": "xflow_1",
                    "expires_at": 1700000300
                }),
                "social.x.oauth2.poll" => serde_json::json!({ "status": "pending" }),
                "social.x.oauth2.cancel" => serde_json::json!({ "cancelled": true }),
                "publish.resolve_unknown" => serde_json::json!({
                    "status": "published",
                    "record_id": "r1",
                    "platform": "x",
                    "uri": serde_json::Value::Null,
                    "cid": serde_json::Value::Null,
                    "url": serde_json::Value::Null,
                }),
                _ => serde_json::json!({}),
            };
            (stub_ok(req.id, payload), crevv_ipc::AfterResponse::Continue)
        });
    });

    let _ = &home;
    let r1 = crevv_desktop_bridge::social_x_oauth2_start(serde_json::json!({ "client_id": "cid" }));
    assert!(matches!(r1, crevv_desktop_bridge::BridgeResponse::Ok { ok: true, .. }));
    let r2 = crevv_desktop_bridge::social_x_oauth2_poll(serde_json::json!({ "flow_id": "xflow_1" }));
    assert!(matches!(r2, crevv_desktop_bridge::BridgeResponse::Ok { ok: true, .. }));
    let r3 = crevv_desktop_bridge::social_x_oauth2_cancel(serde_json::json!({ "flow_id": "xflow_1" }));
    assert!(matches!(r3, crevv_desktop_bridge::BridgeResponse::Ok { ok: true, .. }));
    let r4 = crevv_desktop_bridge::publish_resolve_unknown(
        serde_json::json!({ "record_id": "r1", "resolution": "mark_published" }),
    );
    assert!(matches!(r4, crevv_desktop_bridge::BridgeResponse::Ok { ok: true, .. }));

    let seen: Vec<String> = (0..4).map(|_| rx.recv_timeout(Duration::from_secs(2)).unwrap().0).collect();
    assert_eq!(
        seen,
        vec![
            "social.x.oauth2.start",
            "social.x.oauth2.poll",
            "social.x.oauth2.cancel",
            "publish.resolve_unknown",
        ]
    );

    let _ = std::fs::remove_file(&socket);
    let _ = std::os::unix::net::UnixStream::connect(&socket);
    let deadline = Instant::now() + Duration::from_secs(2);
    while !handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
}
