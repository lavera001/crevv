//! Crevv CLI (CV-130): status / doctor / scan / restart.
//! Plain output, no secrets ever printed.
use std::env;
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{self, Command, Stdio};
use std::time::{Duration, Instant};

use crevv_core::engine::cli_catalog::{scan_clis, CliScanParams, CliScanStatus};
use crevv_core::engine::{load_engine_config, secret};

fn main() {
    let mut args: Vec<String> = env::args().skip(1).collect();
    let cmd = if args.is_empty() {
        "status".into()
    } else {
        args.remove(0)
    };
    let mut json = false;
    let mut base: Option<PathBuf> = None;
    let mut socket: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => json = true,
            "--data-dir" => {
                i += 1;
                base = args.get(i).map(PathBuf::from);
            }
            "--socket" => {
                i += 1;
                socket = args.get(i).map(PathBuf::from);
            }
            "--help" | "-h" => {
                println!("Usage: crevv <status|doctor|scan|restart> [--data-dir PATH] [--socket PATH] [--json]");
                return;
            }
            other => {
                eprintln!("unknown argument: {other}");
                process::exit(2);
            }
        }
        i += 1;
    }
    let base = base.unwrap_or_else(|| {
        env::var_os("HOME")
            .map(|h| PathBuf::from(h).join(".crevv"))
            .unwrap_or_else(|| PathBuf::from(".crevv"))
    });
    let layout = crevv_core::open_layout(&crevv_core::DataRoots::under(base.clone()));
    let root = layout.root().to_path_buf();
    let socket = socket.unwrap_or_else(|| root.join("run").join("crevv.sock"));
    let alive = UnixStream::connect(&socket).is_ok();
    let config = load_engine_config(&root).unwrap_or_default();
    let key_root = secret::KeyRoot::under(root.join("keys"));

    match cmd.as_str() {
        "status" => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({"core_alive":alive,"socket":socket.display().to_string(),"data_dir":root.display().to_string(),"active_engine_id":config.active_engine_id,"engines":config.engines.iter().map(|e| serde_json::json!({"engine_id":e.engine_id,"kind":e.kind.as_str(),"cli_id":e.cli_id,"model":e.model,"key_configured":secret::has_key(&key_root,&e.engine_id)})).collect::<Vec<_>>()})
                );
            } else {
                println!("core: {}", if alive { "running" } else { "not running" });
                println!("socket: {}", socket.display());
                println!("data: {}", root.display());
                println!(
                    "active CLI: {}",
                    config.active_engine_id.as_deref().unwrap_or("(none)")
                );
                for e in &config.engines {
                    println!(
                        "- {} [{}] model={} key={}",
                        e.engine_id,
                        e.kind.as_str(),
                        e.model.as_deref().unwrap_or("-"),
                        if secret::has_key(&key_root, &e.engine_id) {
                            "configured"
                        } else {
                            "none"
                        }
                    );
                }
            }
            if !alive {
                process::exit(2);
            }
        }
        "scan" | "doctor" => {
            let scan = scan_clis(
                &root,
                &CliScanParams {
                    custom_paths: Default::default(),
                    include_version: false,
                },
            );
            match scan {
                Ok(result) => {
                    let installed: Vec<_> = result
                        .clis
                        .iter()
                        .filter(|r| r.status == CliScanStatus::Installed)
                        .collect();
                    if json {
                        println!(
                            "{}",
                            serde_json::json!({"core_alive":alive,"installed":installed.iter().map(|r| serde_json::json!({"cli_id":r.cli_id,"name":r.name,"path":r.path,"supported":r.supported})).collect::<Vec<_>>()})
                        );
                    } else {
                        if cmd == "doctor" {
                            println!(
                                "core: {}",
                                if alive {
                                    "running"
                                } else {
                                    "not running — run: crevv restart"
                                }
                            );
                            println!("data: {}", root.display());
                        }
                        println!("CLI installed: {}", installed.len());
                        for r in &installed {
                            println!(
                                "- {} ({}) {} generation={}",
                                r.name,
                                r.cli_id,
                                r.path.as_deref().unwrap_or("-"),
                                if r.supported { "yes" } else { "not yet" }
                            );
                        }
                        if installed.is_empty() {
                            println!("fix: install a CLI (e.g. OpenCode) or add an API key in Crevv Settings.");
                        }
                    }
                }
                Err(err) => {
                    eprintln!("scan failed: {err}");
                    process::exit(1);
                }
            }
        }
        "restart" => {
            if alive {
                println!("core already running ({})", socket.display());
                return;
            }
            if let Some(parent) = socket.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::remove_file(&socket);
            let exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("crevv"));
            let core_bin = exe.with_file_name("crevv-core");
            let mut command = Command::new(&core_bin);
            command
                .arg("--socket")
                .arg(&socket)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // crevv-core derives data base from $HOME/.crevv
            if base.file_name().is_some_and(|n| n == ".crevv") {
                if let Some(home) = base.parent() {
                    command.env("HOME", home);
                }
            }
            match command.spawn() {
                Ok(child) => {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while Instant::now() < deadline {
                        if UnixStream::connect(&socket).is_ok() {
                            println!(
                                "core started pid={} socket={}",
                                child.id(),
                                socket.display()
                            );
                            let _ = std::io::stdout().flush();
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    eprintln!("core did not become ready; pid={}", child.id());
                    process::exit(1);
                }
                Err(err) => {
                    eprintln!("could not start {}: {err}", core_bin.display());
                    process::exit(1);
                }
            }
        }
        other => {
            eprintln!("unknown command: {other}\nUsage: crevv <status|doctor|scan|restart>");
            process::exit(2);
        }
    }
}
