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

fn pid_alive(pid: &str) -> bool {
    let Ok(n) = pid.trim().parse::<u32>() else {
        return false;
    };
    Command::new("kill")
        .args(["-0", &n.to_string()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn scan_and_doctor_bound_hanging_cli_and_keep_healthy_sibling() {
    let home = temp_dir("hang-cli");
    let bin_dir = home.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let pidfile = home.join("grandchild.pid");

    // Hanging fake CLI spawns a same-group grandchild and sleeps past the probe cap.
    let hanging = bin_dir.join("opencode");
    std::fs::write(
        &hanging,
        format!(
            "#!/bin/sh\nsleep 30 &\necho $! > '{}'\nwait\n",
            pidfile.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&hanging, std::fs::Permissions::from_mode(0o755)).unwrap();

    // Healthy sibling CLI must still be reported as installed.
    let healthy = bin_dir.join("pi");
    std::fs::write(&healthy, "#!/bin/sh\necho 'pi 1.2.3-test'\n").unwrap();
    std::fs::set_permissions(&healthy, std::fs::Permissions::from_mode(0o755)).unwrap();

    let path = format!("{}:/usr/bin:/bin", bin_dir.display());
    let start = std::time::Instant::now();
    let scan_out = Command::new(crevv_bin())
        .args(["--json", "scan"])
        .env("HOME", &home)
        .env("PATH", &path)
        .env("SHELL", "/bin/sh")
        .env_remove("CREVV_SOCKET")
        .env_remove("CREVV_DATA_DIR")
        .output()
        .unwrap();
    let scan_elapsed = start.elapsed();
    assert!(
        scan_elapsed < std::time::Duration::from_secs(12),
        "crevv scan exceeded 12s budget: {scan_elapsed:?}"
    );
    assert_eq!(scan_out.status.code(), Some(0), "{}", stdout(&scan_out));
    let scan_json: serde_json::Value = serde_json::from_str(&stdout(&scan_out)).unwrap();
    let clis = scan_json["clis"].as_array().unwrap();
    let opencode = clis.iter().find(|c| c["cli_id"] == "opencode").unwrap();
    assert_eq!(opencode["status"], "found_not_launchable", "{opencode}");
    let pi = clis.iter().find(|c| c["cli_id"] == "pi").unwrap();
    assert_eq!(pi["status"], "installed", "{pi}");
    assert_eq!(pi["version"], "pi 1.2.3-test", "{pi}");

    // Same-group grandchild spawned by hanging probe must be dead.
    std::thread::sleep(std::time::Duration::from_millis(100));
    if let Ok(pid) = std::fs::read_to_string(&pidfile) {
        assert!(!pid_alive(&pid), "orphan grandchild pid {pid} still alive");
    }

    // Active hanging CLI in doctor must return within 15s and report timeout reason.
    let data = home.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(
        data.join("engines.json"),
        r#"{"version":1,"active_engine_id":"cli-opencode","engines":[{"kind":"cli","engine_id":"cli-opencode","cli_id":"opencode","command":"opencode"}]}"#,
    )
    .unwrap();
    let doc_start = std::time::Instant::now();
    let doc_out = Command::new(crevv_bin())
        .args(["--json", "doctor", "--data-dir", data.to_str().unwrap()])
        .env("HOME", &home)
        .env("PATH", &path)
        .env("SHELL", "/bin/sh")
        .env_remove("CREVV_SOCKET")
        .output()
        .unwrap();
    let doc_elapsed = doc_start.elapsed();
    assert!(
        doc_elapsed < std::time::Duration::from_secs(15),
        "crevv doctor exceeded 15s budget: {doc_elapsed:?}"
    );
    assert_eq!(doc_out.status.code(), Some(1), "{}", stdout(&doc_out));
    let doc_text = stdout(&doc_out);
    assert!(doc_text.contains("opencode"), "{doc_text}");
    assert!(doc_text.contains("timed out"), "{doc_text}");
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn scan_bounds_hanging_login_shell() {
    let home = temp_dir("hang-shell");
    let fake_shell = home.join("zsh");
    std::fs::write(&fake_shell, "#!/bin/sh\nsleep 30\n").unwrap();
    std::fs::set_permissions(&fake_shell, std::fs::Permissions::from_mode(0o755)).unwrap();

    let start = std::time::Instant::now();
    let out = Command::new(crevv_bin())
        .args(["--json", "scan"])
        .env("HOME", &home)
        .env("PATH", "/usr/bin:/bin")
        .env("SHELL", &fake_shell)
        .env_remove("CREVV_SOCKET")
        .env_remove("CREVV_DATA_DIR")
        .output()
        .unwrap();
    let elapsed = start.elapsed();
    assert!(
        elapsed < std::time::Duration::from_secs(12),
        "crevv scan with hanging SHELL exceeded 12s: {elapsed:?}"
    );
    let _: serde_json::Value = serde_json::from_str(&stdout(&out)).unwrap();
    std::fs::remove_dir_all(home).ok();
}
