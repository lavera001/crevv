//! Local IPC for Crevv.
//!
//! Responsible for newline-delimited JSON-RPC frames on a Unix domain socket,
//! including a listener that stays up across many requests.
//!
//! Not responsible for adapter sessions, data directories, or request
//! meanings. It does not bind a network port and does not speak any other
//! transport.
//!
//! Exists so the core process can accept local clients without leaving the
//! machine.

use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::net::Shutdown;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::time::{Duration, Instant};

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

impl JsonRpcErrorObject {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(code: i64, message: impl Into<String>, data: serde_json::Value) -> Self {
        Self {
            code,
            message: message.into(),
            data: Some(data),
        }
    }
}

/// What the server should do after a response has been written.
///
/// `Shutdown` stops the process after the response is sent. Any other
/// request leaves the listener in place for the next one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AfterResponse {
    Continue,
    Shutdown,
}

impl JsonRpcRequest {
    pub fn new(id: u64, method: impl Into<String>, params: serde_json::Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            method: method.into(),
            params,
        }
    }

    pub fn ping(id: u64) -> Self {
        Self::new(id, "ping", serde_json::json!({}))
    }
}

/// Bind a Unix listener at `socket_path`.
///
/// The parent directory must exist. An old socket file at the same path is
/// removed so a restarted process can bind again. This function does not bind
/// a TCP address.
pub fn bind_local(socket_path: &Path) -> Result<UnixListener, IpcError> {
    if socket_path.exists() {
        std::fs::remove_file(socket_path)?;
    }
    Ok(UnixListener::bind(socket_path)?)
}

/// Accept connections until `on_request` asks the process to stop.
///
/// Each connection may carry several newline-delimited requests. After a
/// response, the listener looks for another frame only when one is already
/// buffered. A client that sent a single request does not keep the process
/// from accepting the next client. A failure on one connection does not stop
/// the listener.
pub fn serve<F>(listener: UnixListener, mut on_request: F) -> Result<(), IpcError>
where
    F: FnMut(&JsonRpcRequest) -> (JsonRpcResponse, AfterResponse),
{
    loop {
        let (stream, _) = match listener.accept() {
            Ok(pair) => pair,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) => return Err(err.into()),
        };
        match serve_connection(stream, &mut on_request) {
            Ok(AfterResponse::Continue) => {}
            Ok(AfterResponse::Shutdown) => return Ok(()),
            Err(IpcError::Io(err)) if is_connection_closed(&err) || is_no_more_data(&err) => {}
            Err(err) => return Err(err),
        }
    }
}

fn serve_connection<F>(stream: UnixStream, on_request: &mut F) -> Result<AfterResponse, IpcError>
where
    F: FnMut(&JsonRpcRequest) -> (JsonRpcResponse, AfterResponse),
{
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut writer = stream;
    // The first frame is a blocking read. Later frames must already be
    // buffered, or this connection would sit in `read` and the next client
    // could not be accepted.
    let mut more_must_be_ready = false;
    loop {
        if more_must_be_ready {
            writer.set_nonblocking(true)?;
        }
        let line = match read_line(&mut reader) {
            Ok(Some(line)) => {
                if more_must_be_ready {
                    writer.set_nonblocking(false)?;
                }
                line
            }
            Ok(None) => return Ok(AfterResponse::Continue),
            Err(err) if more_must_be_ready && is_no_more_data(&err) => {
                return Ok(AfterResponse::Continue);
            }
            Err(err) if is_connection_closed(&err) => return Ok(AfterResponse::Continue),
            Err(err) => return Err(err.into()),
        };
        if line.trim().is_empty() {
            continue;
        }
        let request = match serde_json::from_str::<JsonRpcRequest>(line.trim()) {
            Ok(request) => request,
            Err(_) => {
                write_frame(&mut writer, &parse_error_response())?;
                more_must_be_ready = true;
                continue;
            }
        };
        let (response, after) = on_request(&request);
        write_frame(&mut writer, &response)?;
        if after == AfterResponse::Shutdown {
            return Ok(AfterResponse::Shutdown);
        }
        more_must_be_ready = true;
    }
}

fn read_line(reader: &mut BufReader<UnixStream>) -> Result<Option<String>, std::io::Error> {
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) => Ok(None),
        Ok(_) => Ok(Some(line)),
        Err(err) => Err(err),
    }
}

fn parse_error_response() -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0".into(),
        id: 0,
        result: None,
        error: Some(JsonRpcErrorObject::new(-32700, "parse error")),
    }
}

fn write_frame(writer: &mut UnixStream, response: &JsonRpcResponse) -> Result<(), IpcError> {
    let mut payload = serde_json::to_string(response)?;
    payload.push('\n');
    match writer
        .write_all(payload.as_bytes())
        .and_then(|_| writer.flush())
    {
        Ok(()) => Ok(()),
        Err(err) if is_connection_closed(&err) => Ok(()),
        Err(err) => Err(err.into()),
    }
}

fn is_connection_closed(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::UnexpectedEof
            | ErrorKind::BrokenPipe
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionAborted
    )
}

fn is_no_more_data(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
    )
}

/// Half-close the write side of a request socket.
///
/// The frame is already written and newline-framed, so the shutdown is a
/// hint to the peer, not a delivery requirement. Under load the peer can
/// answer and close the whole connection before this shutdown runs; on
/// macOS that fails with "Socket is not connected" (ENOTCONN,
/// `ErrorKind::NotConnected`, raw code 57) while the response is still
/// buffered and readable. Losing the hint is not losing the response, so
/// that one case is tolerated and the read proceeds. Every other error is
/// still fatal.
fn half_close_for_peer(stream: &UnixStream) -> Result<(), IpcError> {
    match stream.shutdown(Shutdown::Write) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotConnected => Ok(()),
        Err(err) => Err(err.into()),
    }
}

/// Connect, retrying only the transient "listener not parked yet" error.
///
/// `bind_local` publishes the socket file before the accept loop owns it, so a
/// client that connects in that window can observe ENOTCONN rather than the
/// queued connection. That is a handshake race, not a dead peer: retry within a
/// short bound so genuine failures still surface at the end of it instead of
/// being hidden. No user-visible latency is added on the success path.
fn connect_ready(socket_path: &Path) -> Result<UnixStream, IpcError> {
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        match UnixStream::connect(socket_path) {
            Ok(stream) => return Ok(stream),
            Err(err) if err.kind() == ErrorKind::NotConnected && Instant::now() < deadline => {
                // A bounded read of the kernel's own clock: only used while the
                // peer's accept loop is still coming up.
                std::thread::sleep(Duration::from_micros(50));
            }
            Err(err) => return Err(err.into()),
        }
    }
}

/// Connect, send one request, and read one response.
///
/// A socket file can be visible before a fresh peer's accept loop is parked in
/// `accept()`. On Unix that window surfaces as ENOTCONN (macOS `NotConnected` /
/// Linux `NotConnected`), which is a transport handshake result rather than a
/// dead endpoint, so a short bounded retry closes it. Every other error still
/// fails immediately.
pub fn roundtrip(
    socket_path: &Path,
    request: &JsonRpcRequest,
) -> Result<JsonRpcResponse, IpcError> {
    let mut stream = connect_ready(socket_path)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut payload = serde_json::to_string(request)?;
    payload.push('\n');
    stream.write_all(payload.as_bytes())?;
    stream.flush()?;
    // Half-close so the server can see the end of this request without
    // waiting for the response read to finish and drop the socket.
    half_close_for_peer(&stream)?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    if line.trim().is_empty() {
        return Err(IpcError::Protocol("empty response".into()));
    }
    Ok(serde_json::from_str(line.trim())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::FileTypeExt;
    use std::thread;
    use tempfile::tempdir;

    fn spawn_ping(socket: std::path::PathBuf) -> thread::JoinHandle<Result<(), IpcError>> {
        let listener = bind_local(&socket).unwrap();
        thread::spawn(move || {
            serve(listener, |req| {
                if req.method == "shutdown" {
                    return (
                        JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(serde_json::json!({ "ok": true })),
                            error: None,
                        },
                        AfterResponse::Shutdown,
                    );
                }
                let response = if req.method == "ping" {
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
                        error: Some(JsonRpcErrorObject::new(
                            -32601,
                            format!("method not found: {}", req.method),
                        )),
                    }
                };
                (response, AfterResponse::Continue)
            })
        })
    }

    #[test]
    fn listener_answers_many_requests_then_stops() {
        let tmp = tempdir().unwrap();
        let sock = tmp.path().join("crevv.sock");
        let server = spawn_ping(sock.clone());

        let meta = std::fs::metadata(&sock).unwrap();
        assert!(meta.file_type().is_socket());

        let first = roundtrip(&sock, &JsonRpcRequest::ping(1)).unwrap();
        let second = roundtrip(&sock, &JsonRpcRequest::ping(2)).unwrap();
        assert!(!server.is_finished());
        assert_eq!(first.id, 1);
        assert_eq!(second.id, 2);
        assert_eq!(first.result, Some(serde_json::json!({ "ok": true })));
        assert_eq!(second.result, Some(serde_json::json!({ "ok": true })));

        let done = roundtrip(
            &sock,
            &JsonRpcRequest::new(3, "shutdown", serde_json::json!({})),
        )
        .unwrap();
        assert_eq!(done.id, 3);
        server.join().unwrap().unwrap();
    }

    #[test]
    fn one_connection_can_carry_several_frames() {
        let tmp = tempdir().unwrap();
        let sock = tmp.path().join("crevv.sock");
        let server = spawn_ping(sock.clone());

        let mut stream = UnixStream::connect(&sock).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let body = format!(
            "{}\n{}\n",
            serde_json::to_string(&JsonRpcRequest::ping(7)).unwrap(),
            serde_json::to_string(&JsonRpcRequest::ping(8)).unwrap(),
        );
        stream.write_all(body.as_bytes()).unwrap();
        stream.flush().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut first = String::new();
        let mut second = String::new();
        reader.read_line(&mut first).unwrap();
        reader.read_line(&mut second).unwrap();
        let first: JsonRpcResponse = serde_json::from_str(first.trim()).unwrap();
        let second: JsonRpcResponse = serde_json::from_str(second.trim()).unwrap();
        assert_eq!(first.id, 7);
        assert_eq!(second.id, 8);
        drop(reader);
        drop(stream);

        assert!(!server.is_finished());
        roundtrip(
            &sock,
            &JsonRpcRequest::new(9, "shutdown", serde_json::json!({})),
        )
        .unwrap();
        server.join().unwrap().unwrap();
    }

    #[test]
    fn peer_closed_before_half_close_does_not_fail_the_request() {
        // CV-35: under load the server can answer and close the whole
        // connection before this client reaches its half-close. On macOS
        // the shutdown then reports "Socket is not connected" (ENOTCONN,
        // `ErrorKind::NotConnected`, raw code 57) although the response
        // is already delivered and readable. The half-close is a hint,
        // so a lost hint must not fail the request.
        let (mut client, mut server) = UnixStream::pair().unwrap();
        let request = serde_json::to_string(&JsonRpcRequest::ping(1)).unwrap();
        client.write_all(request.as_bytes()).unwrap();
        client.write_all(b"\n").unwrap();
        client.flush().unwrap();

        let response = JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id: 1,
            result: Some(serde_json::json!({ "ok": true })),
            error: None,
        };
        let mut frame = serde_json::to_string(&response).unwrap();
        frame.push('\n');
        server.write_all(frame.as_bytes()).unwrap();
        server.flush().unwrap();
        // Close the whole socket before the client half-closes its write
        // side, the shape of a server that answered under load. The
        // pause is scenario ordering — it lets the close land in the
        // kernel first, it is not a tolerated race.
        server.shutdown(Shutdown::Both).unwrap();
        thread::sleep(Duration::from_millis(50));
        drop(server);

        half_close_for_peer(&client).expect("half-close tolerates an already-closed peer");

        let mut reader = BufReader::new(client);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let parsed: JsonRpcResponse = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(parsed.id, 1);
        assert_eq!(parsed.result, Some(serde_json::json!({ "ok": true })));
    }

    #[test]
    fn bad_frame_does_not_stop_the_listener() {
        let tmp = tempdir().unwrap();
        let sock = tmp.path().join("crevv.sock");
        let server = spawn_ping(sock.clone());

        let mut stream = UnixStream::connect(&sock).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(b"not-json\n").unwrap();
        stream.flush().unwrap();
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let parsed: JsonRpcResponse = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(parsed.error.unwrap().code, -32700);
        drop(reader);

        let ping = roundtrip(&sock, &JsonRpcRequest::ping(4)).unwrap();
        assert_eq!(ping.result, Some(serde_json::json!({ "ok": true })));
        assert!(!server.is_finished());
        roundtrip(
            &sock,
            &JsonRpcRequest::new(5, "shutdown", serde_json::json!({})),
        )
        .unwrap();
        server.join().unwrap().unwrap();
    }

    #[test]
    fn error_object_omits_absent_data_and_serializes_present_data() {
        let plain = JsonRpcErrorObject::new(-32601, "method not found");
        let plain_json = serde_json::to_value(&plain).unwrap();
        assert_eq!(
            plain_json,
            serde_json::json!({ "code": -32601, "message": "method not found" })
        );
        assert!(plain_json.get("data").is_none());

        let with_data = JsonRpcErrorObject::with_data(
            -32001,
            "cli session is not started",
            serde_json::json!({ "reason": "cli_not_ready" }),
        );
        let with_data_json = serde_json::to_value(&with_data).unwrap();
        assert_eq!(
            with_data_json,
            serde_json::json!({
                "code": -32001,
                "message": "cli session is not started",
                "data": { "reason": "cli_not_ready" }
            })
        );
    }
}

/// CV-140: THE single standard-toolchain directory table.
///
/// Core `discovery_path_dirs()` (crates/core cli_catalog) consumes this
/// as its standard tier, and the desktop bridge uses it when spawning
/// core so detection and execution see the same dirs even under a GUI
/// minimal PATH. No other literal install-dir list may exist in scan /
/// engine.list / exec / login / install code paths (grep-tested in
/// core). Existence-checked, duplicates removed, order preserved.
/// Version-manager version dirs are newest-first within each manager
/// (semver-ish compare, mtime fallback), expanded by reading the
/// directory in core — never by shell glob.
pub fn standard_toolchain_dirs(
    home: &std::path::Path,
    user: Option<&str>,
) -> Vec<std::path::PathBuf> {
    use std::path::PathBuf;
    let mut dirs: Vec<PathBuf> = Vec::new();
    let push = |d: PathBuf, dirs: &mut Vec<PathBuf>| {
        if d.is_dir() && !dirs.contains(&d) {
            dirs.push(d);
        }
    };
    // User bins (spec 4.2 order).
    for rel in [
        ".local/bin",
        "bin",
        ".cargo/bin",
        "go/bin",
        ".bun/bin",
        ".deno/bin",
        "Library/pnpm",
        ".pnpm-global/bin",
        ".local/share/pnpm",
        ".yarn/bin",
        ".config/yarn/global/node_modules/.bin",
        ".npm-global/bin",
        ".npm-packages/bin",
        ".volta/bin",
        // Vendor bins (existence-checked only).
        ".opencode/bin",
        ".cursor/bin",
        ".local/share/cursor/bin",
        ".antigravity/bin",
        ".kimi/bin",
        ".grok/bin",
        // Version-manager shims.
        ".nodenv/shims",
        ".pyenv/shims",
        ".rbenv/shims",
        ".asdf/shims",
        ".local/share/mise/shims",
        ".proto/shims",
        ".proto/bin",
        ".fnm/aliases/default/bin",
    ] {
        push(home.join(rel), &mut dirs);
    }
    if let Ok(prefix) = std::env::var("NPM_CONFIG_PREFIX") {
        if !prefix.is_empty() {
            push(PathBuf::from(prefix).join("bin"), &mut dirs);
        }
    }
    // Version-manager installs, newest version first within each.
    // (parent dir, bin subpath candidates in preference order)
    for (parent, subs) in [
        (".nvm/versions/node", &["bin"][..]),
        (".local/share/fnm/node-versions", &["installation/bin", "bin"][..]),
        ("Library/Application Support/fnm/node-versions", &["installation/bin", "bin"][..]),
        (".fnm/node-versions", &["installation/bin", "bin"][..]),
        (".nodenv/versions", &["bin"][..]),
        (".pyenv/versions", &["bin"][..]),
        (".rbenv/versions", &["bin"][..]),
        (".workbuddy/binaries/node/versions", &["bin"][..]),
        (".local/share/mise/installs/node", &["bin"][..]),
        (".asdf/installs/nodejs", &["bin"][..]),
        (".local/share/crevv-toolchain", &["bin"][..]),
    ] {
        for version_dir in version_dirs_newest_first(&home.join(parent)) {
            // crevv-toolchain holds node-<ver> dirs only.
            if parent.ends_with("crevv-toolchain") {
                let name = version_dir
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                if !name.starts_with("node-") {
                    continue;
                }
            }
            for sub in subs {
                push(version_dir.join(sub), &mut dirs);
            }
        }
    }
    push(home.join(".local/share/crevv-toolchain/pi-node/bin"), &mut dirs);
    // System / package managers.
    #[cfg(not(windows))]
    {
        for abs in [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/local/sbin",
            "/opt/local/bin",
        ] {
            push(PathBuf::from(abs), &mut dirs);
        }
        push(home.join(".nix-profile/bin"), &mut dirs);
        if let Some(user) = user.map(str::trim).filter(|u| !u.is_empty()) {
            push(
                PathBuf::from(format!("/etc/profiles/per-user/{user}/bin")),
                &mut dirs,
            );
        }
        for abs in ["/run/current-system/sw/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            push(PathBuf::from(abs), &mut dirs);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.is_empty() {
                push(PathBuf::from(appdata).join("npm"), &mut dirs);
            }
        }
    }
    dirs
}

/// Subdirectories of `parent`, newest version first. Version compare is
/// semver-ish (numeric components of the directory name, leading `v`
/// ignored); ties and unparseable names fall back to mtime, then name.
fn version_dirs_newest_first(parent: &std::path::Path) -> Vec<std::path::PathBuf> {
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut subs: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    subs.sort_by(|a, b| {
        let ka = version_key(a);
        let kb = version_key(b);
        kb.cmp(&ka)
            .then_with(|| mtime_of(b).cmp(&mtime_of(a)))
            .then_with(|| b.cmp(a))
    });
    subs
}

fn version_key(path: &std::path::Path) -> Vec<u64> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let trimmed = name.trim_start_matches('v').trim_start_matches("node-");
    trimmed
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

fn mtime_of(path: &std::path::Path) -> std::time::SystemTime {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
}

/// Backwards-compatible name for the desktop bridge spawn PATH.
/// Same single table as core discovery's standard tier (CV-140).
pub fn well_known_toolchain_bins(home: &std::path::Path) -> Vec<std::path::PathBuf> {
    standard_toolchain_dirs(home, std::env::var("USER").ok().as_deref())
}
