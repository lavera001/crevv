//! CV-130: `crevv` CLI exit codes, output, and no-secret guarantees.
//! Every test uses an isolated temp HOME / data dir / socket.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output};
use std::sync::atomic::{AtomicU32, Ordering};

static COUNTER: AtomicU32 = AtomicU32::new(0);

fn temp_dir(label: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    // /tmp, not env::temp_dir(): macOS unix socket paths cap at ~104 chars and
    // the long /var/folders temp path plus .crevv/crevv-dev/run exceeds it.
    let dir = PathBuf::from("/tmp").join(format!("crevv-cli-{label}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn crevv_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_crevv"))
}

fn core_bin() -> PathBuf {
    if let Ok(path) = std::env::var("CARGO_BIN_EXE_crevv_core") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return path;
        }
    }
    let sibling = crevv_bin().parent().unwrap().join("crevv-core");
    assert!(
        sibling.is_file(),
        "crevv-core not found next to crevv: {}",
        sibling.display()
    );
    sibling
}

fn run(home: &Path, args: &[&str]) -> Output {
    Command::new(crevv_bin())
        .args(args)
        .env("HOME", home)
        .env_remove("CREVV_SOCKET")
        .env_remove("CREVV_DATA_DIR")
        .env_remove("CREVV_CORE_BIN")
        .output()
        .unwrap()
}

fn stdout(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn stderr(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}

fn shutdown_rpc(socket: &Path) {
    if let Ok(mut stream) = UnixStream::connect(socket) {
        let _ = stream
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"shutdown\",\"params\":{}}\n");
        let _ = stream.flush();
    }
    for _ in 0..50 {
        if UnixStream::connect(socket).is_err() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

fn spawn_core(socket: &Path, home: &Path) -> Child {
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let mut child = Command::new(core_bin())
        .arg("--socket")
        .arg(socket)
        .env("HOME", home)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    for _ in 0..100 {
        if UnixStream::connect(socket).is_ok() {
            return child;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
    panic!("core did not start on {}", socket.display());
}

#[test]
fn help_and_usage_exit_codes() {
    let home = temp_dir("help");
    let out = run(&home, &["--help"]);
    assert_eq!(out.status.code(), Some(0));
    for cmd in ["status", "doctor", "scan", "start", "restart"] {
        assert!(stdout(&out).contains(cmd), "help missing {cmd}");
    }
    assert_eq!(run(&home, &[]).status.code(), Some(2));
    assert_eq!(run(&home, &["bogus"]).status.code(), Some(2));
    assert_eq!(run(&home, &["status", "--bogus"]).status.code(), Some(2));
    assert_eq!(run(&home, &["status", "--socket"]).status.code(), Some(2));
    assert_eq!(
        run(&home, &["--json=banana", "status"]).status.code(),
        Some(2)
    );
    // Non-UTF8 argv: usage error, never a panic (exit 101).
    use std::os::unix::ffi::OsStrExt;
    let out = Command::new(crevv_bin())
        .arg(std::ffi::OsStr::from_bytes(&[0xff, 0xfe]))
        .env("HOME", &home)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(!stderr(&out).contains("panic"), "{}", stderr(&out));
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn status_not_running_creates_nothing() {
    let home = temp_dir("status-down");
    let out = run(&home, &["status"]);
    assert_eq!(out.status.code(), Some(1));
    let text = stdout(&out);
    assert!(text.contains("core: not running"), "{text}");
    assert!(text.contains("socket:"), "{text}");
    assert!(text.contains("data dir:"), "{text}");
    assert!(
        !home.join(".crevv").exists(),
        "status must not create the data dir"
    );

    let out = run(&home, &["--json", "status"]);
    assert_eq!(out.status.code(), Some(1));
    let value: serde_json::Value = serde_json::from_str(&stdout(&out)).unwrap();
    assert_eq!(value["core_running"], false);
    assert!(value["socket"]
        .as_str()
        .unwrap()
        .ends_with("run/crevv.sock"));
    assert!(value["data_dir"].as_str().unwrap().contains(".crevv"));
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn status_running_and_stale_socket() {
    let home = temp_dir("status-live");
    let socket = home.join("run").join("crevv.sock");
    let mut child = spawn_core(&socket, &home);
    let out = run(&home, &["status", "--socket", socket.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(0), "{}", stdout(&out));
    assert!(stdout(&out).contains("core: running"));
    shutdown_rpc(&socket);
    let _ = child.wait();

    // Stale socket file: exists, nobody answers.
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    std::fs::write(&socket, b"stale").unwrap();
    let out = run(&home, &["status", "--socket", socket.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1));
    assert!(stdout(&out).contains("stale socket"), "{}", stdout(&out));
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn scan_detects_fake_opencode() {
    let home = temp_dir("scan");
    let bin_dir = home.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let fake = bin_dir.join("opencode");
    std::fs::write(&fake, "#!/bin/sh\necho 'opencode 9.9.9-test'\n").unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:/usr/bin:/bin", bin_dir.display());
    let out = Command::new(crevv_bin())
        .arg("scan")
        .env("HOME", &home)
        .env("PATH", &path)
        .env_remove("CREVV_SOCKET")
        .env_remove("CREVV_DATA_DIR")
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}{}",
        stdout(&out),
        stderr(&out)
    );
    let text = stdout(&out);
    assert!(text.contains("OpenCode (opencode)"), "{text}");
    assert!(text.contains(&fake.display().to_string()), "{text}");
    assert!(text.contains("9.9.9-test"), "{text}");
    assert!(text.contains("detected:"), "{text}");
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn doctor_missing_dir_and_corrupt_config_no_secret_echo() {
    let home = temp_dir("doctor");
    let out = run(&home, &["doctor"]);
    assert_eq!(out.status.code(), Some(1));
    let text = stdout(&out);
    assert!(text.contains("problem:"), "{text}");
    assert!(text.contains("fix:"), "{text}");

    let data = home.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("engines.json"), "{not json SECRET-MARKER-123").unwrap();
    let out = run(&home, &["doctor", "--data-dir", data.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1));
    let all = format!("{}{}", stdout(&out), stderr(&out));
    assert!(all.contains("engines.json"), "{all}");
    assert!(
        !all.contains("SECRET-MARKER-123"),
        "doctor echoed corrupt file content: {all}"
    );
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn no_secrets_in_doctor_scan_status() {
    let home = temp_dir("secrets");
    let data = home.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(
        data.join("engines.json"),
        r#"{"version":1,"active_engine_id":"e1","engines":[{"kind":"api","engine_id":"e1","model":"m1","key_ref":"file:///KEYREF-MARKER","base_url":"https://BASEURL-MARKER.example","args":["ARG-MARKER"]}]}"#,
    )
    .unwrap();
    for args in [
        vec!["doctor", "--data-dir", data.to_str().unwrap()],
        vec!["scan", "--data-dir", data.to_str().unwrap()],
        vec!["--json", "scan", "--data-dir", data.to_str().unwrap()],
        vec!["status", "--data-dir", data.to_str().unwrap()],
    ] {
        let out = run(&home, &args);
        let all = format!("{}{}", stdout(&out), stderr(&out));
        for marker in ["KEYREF-MARKER", "BASEURL-MARKER", "ARG-MARKER"] {
            assert!(!all.contains(marker), "{args:?} leaked {marker}: {all}");
        }
    }
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn start_already_running_restart_cycle() {
    let home = temp_dir("cycle");
    let core = core_bin();
    let run_core = |args: &[&str]| {
        Command::new(crevv_bin())
            .args(args)
            .env("HOME", &home)
            .env("CREVV_CORE_BIN", &core)
            .env_remove("CREVV_SOCKET")
            .env_remove("CREVV_DATA_DIR")
            .output()
            .unwrap()
    };
    let out = run_core(&["start"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}{}",
        stdout(&out),
        stderr(&out)
    );
    assert!(stdout(&out).contains("core: started"), "{}", stdout(&out));

    let out = run_core(&["status"]);
    assert_eq!(out.status.code(), Some(0), "{}", stdout(&out));

    let out = run_core(&["start"]);
    assert_eq!(out.status.code(), Some(0));
    assert!(stdout(&out).contains("already running"), "{}", stdout(&out));

    let out = run_core(&["restart"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}{}",
        stdout(&out),
        stderr(&out)
    );
    assert!(stdout(&out).contains("core: restarted"), "{}", stdout(&out));

    let out = run_core(&["status"]);
    assert_eq!(out.status.code(), Some(0), "core must answer after restart");

    // Cleanup: shut the restarted core down over RPC.
    let socket = home
        .join(".crevv")
        .join("crevv")
        .join("run")
        .join("crevv.sock");
    let socket = if socket.exists() {
        socket
    } else {
        home.join(".crevv")
            .join("crevv-dev")
            .join("run")
            .join("crevv.sock")
    };
    shutdown_rpc(&socket);
    let out = run_core(&["status"]);
    assert_eq!(
        out.status.code(),
        Some(1),
        "core must be down after shutdown"
    );
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn restart_missing_core_binary_fails_plainly() {
    let home = temp_dir("no-core-bin");
    let out = Command::new(crevv_bin())
        .arg("restart")
        .env("HOME", &home)
        .env("CREVV_CORE_BIN", "/nonexistent/crevv-core")
        .env_remove("CREVV_SOCKET")
        .env_remove("CREVV_DATA_DIR")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(stderr(&out).contains("restart failed"), "{}", stderr(&out));
    std::fs::remove_dir_all(home).ok();
}
