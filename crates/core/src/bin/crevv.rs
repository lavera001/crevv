//! `crevv` — plain diagnostic CLI for the local Crevv core (CV-130).
//!
//! Usage:
//!   crevv [--json] [--socket PATH] [--data-dir PATH] <status|doctor|scan|start|restart>
//!
//! Exit codes: 0 = ok, 1 = problem found / core not running / action failed,
//! 2 = usage error. Never prints API keys, key references, engine args, or
//! base URLs. `restart` only ever asks the core on the resolved socket to
//! shut down over RPC; it never kills processes.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crevv_core::engine::cli_catalog::{
    scan_clis_with_budget, CliScanParams, CliScanRow, CliScanStatus,
};
use crevv_core::engine::secret::KeyRoot;
use crevv_core::engine::{engine_config_path, load_engine_config, EngineKind};
use crevv_core::{
    build_data_profile, open_layout, roundtrip, socket_path, DataRoots, JsonRpcRequest,
    JsonRpcResponse,
};

/// Hard wall-clock budgets for diagnostic commands (CV-148).
const SCAN_BUDGET: Duration = Duration::from_secs(12);
const DOCTOR_BUDGET: Duration = Duration::from_secs(15);
const DOCTOR_PING_TIMEOUT: Duration = Duration::from_secs(2);

const USAGE: &str = "\
crevv — check and restart the local Crevv core

Usage:
  crevv [--json] [--socket PATH] [--data-dir PATH] <command>

Commands:
  status    Is the core running? Shows socket and data folder.
  doctor    Check data folder, core, engine settings, and detected CLIs.
            Prints a plain fix for every problem. Changes nothing.
  scan      List the AI CLIs detected on this machine.
  start     Start the core if it is not running.
  restart   Ask the core to shut down, then start it again. Never kills
            processes; if the core does not stop, nothing is started.
  help      Show this help.

Options:
  --json          Print one JSON object instead of plain text.
  --socket PATH   Core socket path (default: <data folder>/run/crevv.sock).
  --data-dir PATH Data folder (default: ~/.crevv/<profile>).

Environment: CREVV_SOCKET, CREVV_DATA_DIR, CREVV_CORE_BIN (flags win).

Exit codes: 0 ok, 1 problem found or core not running, 2 usage error.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cmd {
    Status,
    Doctor,
    Scan,
    Start,
    Restart,
}

#[derive(Debug)]
struct Opts {
    cmd: Cmd,
    json: bool,
    socket: Option<PathBuf>,
    data_dir: Option<PathBuf>,
}

fn parse_args(args: &[String]) -> Result<Opts, String> {
    let mut json = false;
    let mut socket = None;
    let mut data_dir = None;
    let mut cmd: Option<Cmd> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let (flag, inline_value) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };
        match flag.as_str() {
            "--json" if inline_value.is_none() => json = true,
            "--help" | "-h" if inline_value.is_none() => return Err("help".into()),
            "--socket" | "--data-dir" => {
                let value = match inline_value {
                    Some(v) if !v.is_empty() => v,
                    _ => {
                        i += 1;
                        match args.get(i) {
                            Some(v) if !v.is_empty() => v.clone(),
                            _ => return Err(format!("missing value for {flag}")),
                        }
                    }
                };
                if flag == "--socket" {
                    socket = Some(PathBuf::from(value));
                } else {
                    data_dir = Some(PathBuf::from(value));
                }
            }
            "help" if cmd.is_none() => return Err("help".into()),
            "status" | "doctor" | "scan" | "start" | "restart" if cmd.is_none() => {
                cmd = Some(match flag.as_str() {
                    "status" => Cmd::Status,
                    "doctor" => Cmd::Doctor,
                    "scan" => Cmd::Scan,
                    "start" => Cmd::Start,
                    _ => Cmd::Restart,
                });
            }
            other => return Err(format!("unknown argument: {other}")),
        }
        i += 1;
    }
    match cmd {
        Some(cmd) => Ok(Opts {
            cmd,
            json,
            socket,
            data_dir,
        }),
        None => Err("missing command".into()),
    }
}

struct Ctx {
    json: bool,
    data_dir: PathBuf,
    socket: PathBuf,
    profile: &'static str,
}

impl Ctx {
    fn resolve(opts: &Opts) -> Self {
        let profile = build_data_profile().dir_name();
        let data_dir = opts
            .data_dir
            .clone()
            .or_else(|| std::env::var_os("CREVV_DATA_DIR").map(PathBuf::from))
            .unwrap_or_else(|| {
                let base = std::env::var_os("HOME")
                    .map(|h| PathBuf::from(h).join(".crevv"))
                    .unwrap_or_else(|| PathBuf::from(".crevv"));
                open_layout(&DataRoots::under(base)).root().to_path_buf()
            });
        let socket = opts
            .socket
            .clone()
            .or_else(|| std::env::var_os("CREVV_SOCKET").map(PathBuf::from))
            .unwrap_or_else(|| {
                // Same convention as the desktop bridge: <root>/run/crevv.sock.
                let layout = open_layout(&DataRoots::under(
                    data_dir.parent().map(Path::to_path_buf).unwrap_or_default(),
                ));
                if layout.root() == data_dir {
                    socket_path(&layout)
                } else {
                    data_dir.join("run").join("crevv.sock")
                }
            });
        Ctx {
            json: opts.json,
            data_dir,
            socket,
            profile,
        }
    }
}

fn ping(socket: &Path) -> bool {
    match roundtrip(socket, &JsonRpcRequest::ping(1)) {
        Ok(resp) => resp.result == Some(serde_json::json!({ "ok": true })),
        Err(_) => false,
    }
}

fn ping_with_timeout(socket: &Path, timeout: Duration) -> bool {
    #[cfg(unix)]
    {
        use std::net::Shutdown;
        use std::os::unix::net::UnixStream;
        let Ok(mut stream) = UnixStream::connect(socket) else {
            return false;
        };
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let Ok(mut payload) = serde_json::to_string(&JsonRpcRequest::ping(1)) else {
            return false;
        };
        payload.push('\n');
        if stream.write_all(payload.as_bytes()).is_err() || stream.flush().is_err() {
            return false;
        }
        let _ = stream.shutdown(Shutdown::Write);
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
            return false;
        }
        serde_json::from_str::<JsonRpcResponse>(line.trim())
            .ok()
            .is_some_and(|resp| resp.result == Some(serde_json::json!({ "ok": true })))
    }
    #[cfg(not(unix))]
    {
        let _ = timeout;
        ping(socket)
    }
}

fn print_json(value: serde_json::Value) {
    println!(
        "{}",
        serde_json::to_string(&value).unwrap_or_else(|_| "{}".into())
    );
}

fn cmd_status(ctx: &Ctx) -> i32 {
    let running = ping(&ctx.socket);
    let stale = !running && ctx.socket.exists();
    if ctx.json {
        print_json(serde_json::json!({
            "command": "status",
            "core_running": running,
            "stale_socket": stale,
            "socket": ctx.socket.display().to_string(),
            "data_dir": ctx.data_dir.display().to_string(),
            "profile": ctx.profile,
        }));
    } else {
        if running {
            println!("core: running");
        } else if stale {
            println!("core: not running (stale socket file)");
            println!("fix: run `crevv restart` to start the core again");
        } else {
            println!("core: not running");
            println!("fix: run `crevv start`, or open the Crevv app");
        }
        println!("socket: {}", ctx.socket.display());
        println!("data dir: {}", ctx.data_dir.display());
        println!("profile: {}", ctx.profile);
    }
    if running {
        0
    } else {
        1
    }
}

enum ScanFailure {
    ConfigUnreadable,
    TimedOut {
        stage: &'static str,
        timeout_ms: u64,
        stalled_clis: Vec<String>,
    },
}

fn run_scan_with_budget(ctx: &Ctx, budget: Duration) -> Result<Vec<CliScanRow>, ScanFailure> {
    let timeout_ms = budget.as_millis() as u64;
    if budget.is_zero() {
        return Err(ScanFailure::TimedOut {
            stage: "scan_watchdog",
            timeout_ms,
            stalled_clis: Vec::new(),
        });
    }
    let data_dir = ctx.data_dir.clone();
    let key_root = ctx
        .data_dir
        .parent()
        .map(|p| KeyRoot::under(p.join("keys")))
        .unwrap_or_else(KeyRoot::home);
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let params = CliScanParams {
            custom_paths: HashMap::new(),
            include_version: true,
            force: false,
        };
        let res = scan_clis_with_budget(&data_dir, &key_root, &params, budget, false)
            .map(|r| r.clis)
            .map_err(|_| ());
        let _ = tx.send(res);
    });
    match rx.recv_timeout(budget) {
        Ok(Ok(rows)) => Ok(rows),
        Ok(Err(())) => Err(ScanFailure::ConfigUnreadable),
        Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err(ScanFailure::TimedOut {
                stage: "scan_watchdog",
                timeout_ms,
                stalled_clis: Vec::new(),
            })
        }
    }
}

fn status_label(status: &CliScanStatus) -> &'static str {
    match status {
        CliScanStatus::Installed => "installed",
        CliScanStatus::NotFound => "not_found",
        CliScanStatus::FoundNotLaunchable => "found_not_launchable",
        CliScanStatus::Error => "error",
    }
}

fn cmd_scan(ctx: &Ctx) -> i32 {
    let rows = match run_scan_with_budget(ctx, SCAN_BUDGET) {
        Ok(rows) => rows,
        Err(ScanFailure::TimedOut {
            stage,
            timeout_ms,
            stalled_clis,
        }) => {
            let err_msg = format!(
                "CLI scan timed out during {stage} after {}ms",
                timeout_ms
            );
            let fix_msg = "check for a hanging CLI binary (e.g. a daemon spawned by --version) or slow shell startup rc files, then retry `crevv scan`";
            if ctx.json {
                print_json(serde_json::json!({
                    "command": "scan",
                    "ok": false,
                    "timed_out": true,
                    "stage": stage,
                    "timeout_ms": timeout_ms,
                    "stalled_clis": stalled_clis,
                    "error": err_msg,
                    "fix": fix_msg,
                }));
            } else {
                eprintln!("scan failed: {err_msg}");
                eprintln!("fix: {fix_msg}");
            }
            return 1;
        }
        Err(ScanFailure::ConfigUnreadable) => {
            if ctx.json {
                print_json(serde_json::json!({
                    "command": "scan", "ok": false,
                    "error": "CLI scan failed",
                    "fix": format!("check {} is readable and valid, then retry", engine_config_path(&ctx.data_dir).display()),
                }));
            } else {
                eprintln!("scan failed: engine settings could not be read");
                eprintln!(
                    "fix: check {} is readable and valid, then retry",
                    engine_config_path(&ctx.data_dir).display()
                );
            }
            return 1;
        }
    };
    let installed: Vec<&CliScanRow> = rows
        .iter()
        .filter(|r| r.status == CliScanStatus::Installed)
        .collect();
    if ctx.json {
        // Explicit projection only: never serialize the raw row (custom_args).
        let clis: Vec<_> = rows
            .iter()
            .map(|r| {
                serde_json::json!({
                    "cli_id": r.cli_id,
                    "name": r.name,
                    "status": status_label(&r.status),
                    "path": r.path,
                    "version": r.version,
                    "supported": r.supported,
                    "generation_supported": r.generation_supported,
                    "install_capability": r.install_capability,
                    "active": r.active,
                    "model": r.model,
                })
            })
            .collect();
        print_json(serde_json::json!({
            "command": "scan",
            "ok": !installed.is_empty(),
            "detected": installed.len(),
            "total": rows.len(),
            "clis": clis,
        }));
    } else {
        for row in &rows {
            match row.status {
                CliScanStatus::Installed => {
                    let mut line = format!(
                        "{} ({}): {}",
                        row.name,
                        row.cli_id,
                        row.path.as_deref().unwrap_or("?")
                    );
                    if let Some(v) = &row.version {
                        line.push_str(&format!(" [{v}]"));
                    }
                    if row.active {
                        line.push_str(" (active)");
                    }
                    println!("{line}");
                }
                CliScanStatus::FoundNotLaunchable => {
                    println!(
                        "{} ({}): found but not launchable at {}",
                        row.name,
                        row.cli_id,
                        row.path.as_deref().unwrap_or("?")
                    );
                    if let Some(reason) = &row.reason {
                        println!("  reason: {reason}");
                    }
                    println!("  fix: {}", row.install_hint);
                }
                CliScanStatus::Error => {
                    println!(
                        "{} ({}): error inspecting {}",
                        row.name,
                        row.cli_id,
                        row.path.as_deref().unwrap_or("?")
                    );
                    if let Some(reason) = &row.reason {
                        println!("  reason: {reason}");
                    }
                    println!("  fix: check permissions and retry `crevv scan`");
                }
                CliScanStatus::NotFound => {}
            }
        }
        println!("detected: {} of {}", installed.len(), rows.len());
        if installed.is_empty() {
            println!("fix: install a supported CLI (Antigravity, OpenCode, or Pi), then run `crevv scan` again");
        }
    }
    if installed.is_empty() {
        1
    } else {
        0
    }
}

struct Check {
    ok: bool,
    message: String,
    fix: Option<String>,
}

fn cmd_doctor(ctx: &Ctx) -> i32 {
    let deadline = Instant::now() + DOCTOR_BUDGET;
    let mut checks: Vec<Check> = Vec::new();
    let mut push = |ok: bool, message: String, fix: Option<String>| {
        checks.push(Check { ok, message, fix });
    };

    // 1. Data dir.
    if ctx.data_dir.is_dir() {
        let probe = ctx
            .data_dir
            .join(format!(".crevv-doctor-probe-{}", std::process::id()));
        let writable = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .map(|_| {
                let _ = std::fs::remove_file(&probe);
            })
            .is_ok();
        if writable {
            push(
                true,
                format!(
                    "data dir exists and is writable: {}",
                    ctx.data_dir.display()
                ),
                None,
            );
        } else {
            push(
                false,
                format!("data dir is not writable: {}", ctx.data_dir.display()),
                Some("check the folder permissions, then retry".into()),
            );
        }
    } else if ctx.data_dir.exists() {
        push(
            false,
            format!("data dir is not a folder: {}", ctx.data_dir.display()),
            Some("move that file aside, then open Crevv or run `crevv start`".into()),
        );
    } else {
        push(
            false,
            format!("data dir does not exist yet: {}", ctx.data_dir.display()),
            Some("open the Crevv app once, or run `crevv start`".into()),
        );
    }

    // 2. Core (bounded ping so doctor stays inside DOCTOR_BUDGET).
    let ping_budget = deadline
        .saturating_duration_since(Instant::now())
        .min(DOCTOR_PING_TIMEOUT);
    let running = !ping_budget.is_zero() && ping_with_timeout(&ctx.socket, ping_budget);
    if running {
        push(
            true,
            format!("core is running (socket {})", ctx.socket.display()),
            None,
        );
    } else if ctx.socket.exists() {
        push(
            false,
            format!(
                "core is not running; stale socket file at {}",
                ctx.socket.display()
            ),
            Some("run `crevv restart`".into()),
        );
    } else {
        push(
            false,
            "core is not running".into(),
            Some("run `crevv start`, or open the Crevv app".into()),
        );
    }

    // Scan once; reused by checks 4 and 5. Error detail is never echoed:
    // a corrupt engines.json must not leak its contents into output.
    let scan_budget = deadline
        .saturating_duration_since(Instant::now())
        .min(SCAN_BUDGET);
    let scan = run_scan_with_budget(ctx, scan_budget);

    // 3 + 4. Engine config and active engine.
    match load_engine_config(&ctx.data_dir) {
        Ok(config) => {
            push(true, "engine settings load".into(), None);
            match config.active_engine_id.as_deref() {
                None => push(
                    false,
                    "no active engine is selected".into(),
                    Some("open Crevv Settings and pick a CLI or API engine".into()),
                ),
                Some(active_id) => match config.engines.iter().find(|e| e.engine_id == active_id) {
                    None => push(
                        false,
                        format!("active engine '{active_id}' has no saved entry"),
                        Some("open Crevv Settings and pick an engine again".into()),
                    ),
                    Some(entry) => {
                        let mut msg = format!(
                            "active engine: {} ({})",
                            entry.engine_id,
                            entry.kind.as_str()
                        );
                        if let Some(cli_id) = &entry.cli_id {
                            msg.push_str(&format!(", cli {cli_id}"));
                        }
                        if let Some(model) = &entry.model {
                            msg.push_str(&format!(", model {model}"));
                        }
                        push(true, msg, None);
                        if entry.kind == EngineKind::Cli {
                            if let (Some(cli_id), Ok(rows)) = (&entry.cli_id, &scan) {
                                match rows.iter().find(|r| &r.cli_id == cli_id) {
                                    Some(r) if r.status == CliScanStatus::Installed => {}
                                    Some(r) if r.status == CliScanStatus::FoundNotLaunchable => {
                                        let reason = r
                                            .reason
                                            .as_deref()
                                            .unwrap_or("not launchable");
                                        push(
                                            false,
                                            format!("active CLI '{cli_id}' could not be launched: {reason}"),
                                            Some(r.install_hint.clone()),
                                        );
                                    }
                                    _ => {
                                        push(false, format!("active CLI '{cli_id}' was not detected on this machine"),
                                            Some("install it or fix your PATH, then run `crevv scan`".into()));
                                    }
                                }
                            }
                        }
                    }
                },
            }
        }
        Err(_) => {
            push(
                false,
                format!(
                    "engine settings could not be read: {}",
                    engine_config_path(&ctx.data_dir).display()
                ),
                Some(
                    "fix that file, or move it aside and pick your engine again in Settings".into(),
                ),
            );
        }
    }

    // 5. CLI scan summary.
    match &scan {
        Ok(rows) => {
            let installed: Vec<&CliScanRow> = rows
                .iter()
                .filter(|r| r.status == CliScanStatus::Installed)
                .collect();
            let supported = installed.iter().filter(|r| r.supported).count();
            if installed.is_empty() {
                push(false, "no AI CLI detected".into(),
                    Some("install a supported CLI (Antigravity, OpenCode, or Pi), then run `crevv scan`".into()));
            } else {
                push(
                    true,
                    format!(
                        "{} AI CLI(s) detected, {} supported for generation",
                        installed.len(),
                        supported
                    ),
                    None,
                );
                if supported == 0 {
                    push(
                        false,
                        "none of the detected CLIs is supported for generation yet".into(),
                        Some("install Antigravity, OpenCode, or Pi".into()),
                    );
                }
            }
        }
        Err(ScanFailure::TimedOut {
            stage,
            timeout_ms,
            ..
        }) => push(
            false,
            format!("CLI scan timed out during {stage} after {timeout_ms}ms"),
            Some("check for a hanging CLI binary (e.g. a daemon spawned by --version) or slow shell startup rc files, then retry `crevv doctor`".into()),
        ),
        Err(ScanFailure::ConfigUnreadable) => push(
            false,
            "CLI scan failed".into(),
            Some(format!(
                "check {} is readable and valid, then retry",
                engine_config_path(&ctx.data_dir).display()
            )),
        ),
    }

    let ok = checks.iter().all(|c| c.ok);
    if ctx.json {
        let mut payload = serde_json::json!({
            "command": "doctor",
            "ok": ok,
            "socket": ctx.socket.display().to_string(),
            "data_dir": ctx.data_dir.display().to_string(),
            "checks": checks.iter().map(|c| serde_json::json!({
                "ok": c.ok, "message": c.message, "fix": c.fix,
            })).collect::<Vec<_>>(),
        });
        if let Err(ScanFailure::TimedOut {
            stage,
            timeout_ms,
            stalled_clis,
        }) = &scan
        {
            payload["timed_out"] = serde_json::json!(true);
            payload["stage"] = serde_json::json!(stage);
            payload["timeout_ms"] = serde_json::json!(timeout_ms);
            payload["stalled_clis"] = serde_json::json!(stalled_clis);
        }
        print_json(payload);
    } else {
        for check in &checks {
            if check.ok {
                println!("ok: {}", check.message);
            } else {
                println!("problem: {}", check.message);
                if let Some(fix) = &check.fix {
                    println!("  fix: {fix}");
                }
            }
        }
        println!(
            "{}",
            if ok {
                "doctor: all checks passed"
            } else {
                "doctor: problems found (see fixes above)"
            }
        );
    }
    if ok {
        0
    } else {
        1
    }
}

fn locate_core_binary() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("CREVV_CORE_BIN").map(PathBuf::from) {
        return if path.is_file() { Some(path) } else { None };
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("crevv-core");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join("crevv-core"))
        .find(|candidate| candidate.is_file())
}

fn wait_for_ping(socket: &Path, want: bool, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if ping(socket) == want {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn spawn_core(ctx: &Ctx) -> Result<(), String> {
    // macOS unix socket paths cap at ~104 bytes; fail plainly instead of
    // spawning a core that can never bind and waiting out the timeout.
    if ctx.socket.as_os_str().len() > 100 {
        return Err(format!(
            "socket path is too long for this system: {}; use --socket with a shorter path",
            ctx.socket.display()
        ));
    }
    let binary = locate_core_binary().ok_or_else(|| {
        "could not find the crevv-core program next to crevv or on PATH; \
         reinstall Crevv, or set CREVV_CORE_BIN to its path"
            .to_string()
    })?;
    if let Some(parent) = ctx.socket.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("could not create socket folder {}: {e}", parent.display()))?;
        }
    }
    Command::new(&binary)
        .arg("--socket")
        .arg(&ctx.socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("could not start {}: {e}", binary.display()))?;
    // Detached on purpose: the core must outlive this command. On timeout we
    // do not kill it; it may still come up, and killing could race a retry.
    if wait_for_ping(&ctx.socket, true, Duration::from_secs(10)) {
        Ok(())
    } else {
        Err(
            "core did not answer within 10 seconds; run `crevv status` to check, \
             then `crevv doctor` for fixes"
                .into(),
        )
    }
}

fn report_action(ctx: &Ctx, command: &str, action: &str) -> i32 {
    if ctx.json {
        print_json(serde_json::json!({
            "command": command, "ok": true, "action": action, "core_running": true,
            "socket": ctx.socket.display().to_string(),
            "data_dir": ctx.data_dir.display().to_string(),
        }));
    } else {
        println!("core: {}", action.replace('_', " "));
        println!("socket: {}", ctx.socket.display());
    }
    0
}

fn report_failure(ctx: &Ctx, command: &str, error: &str) -> i32 {
    if ctx.json {
        print_json(serde_json::json!({
            "command": command, "ok": false, "error": error,
            "socket": ctx.socket.display().to_string(),
            "data_dir": ctx.data_dir.display().to_string(),
        }));
    } else {
        eprintln!("{command} failed: {error}");
    }
    1
}

fn cmd_start(ctx: &Ctx) -> i32 {
    if ping(&ctx.socket) {
        return report_action(ctx, "start", "already_running");
    }
    match spawn_core(ctx) {
        Ok(()) => report_action(ctx, "start", "started"),
        Err(e) => report_failure(ctx, "start", &e),
    }
}

fn cmd_restart(ctx: &Ctx) -> i32 {
    if !ping(&ctx.socket) {
        return match spawn_core(ctx) {
            Ok(()) => report_action(ctx, "restart", "started (was not running)"),
            Err(e) => report_failure(ctx, "restart", &e),
        };
    }
    // Ask politely over RPC; never kill. If it does not stop, start nothing.
    let shutdown = roundtrip(
        &ctx.socket,
        &JsonRpcRequest::new(2, "shutdown", serde_json::json!({})),
    );
    if shutdown.is_err() || !wait_for_ping(&ctx.socket, false, Duration::from_secs(5)) {
        return report_failure(
            ctx,
            "restart",
            "the running core did not shut down when asked, so nothing was started; \
             close the Crevv app and try again",
        );
    }
    match spawn_core(ctx) {
        Ok(()) => report_action(ctx, "restart", "restarted"),
        Err(e) => report_failure(ctx, "restart", &e),
    }
}

fn main() {
    // args_os + lossy: non-UTF8 argv must be a usage error (exit 2), never a panic.
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    let opts = match parse_args(&args) {
        Ok(opts) => opts,
        Err(e) if e == "help" => {
            println!("{USAGE}");
            std::process::exit(0);
        }
        Err(e) => {
            eprintln!("{e}\n\n{USAGE}");
            std::process::exit(2);
        }
    };
    let ctx = Ctx::resolve(&opts);
    let code = match opts.cmd {
        Cmd::Status => cmd_status(&ctx),
        Cmd::Doctor => cmd_doctor(&ctx),
        Cmd::Scan => cmd_scan(&ctx),
        Cmd::Start => cmd_start(&ctx),
        Cmd::Restart => cmd_restart(&ctx),
    };
    std::process::exit(code);
}
