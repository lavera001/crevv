//! Resident local core.
//!
//! Usage:
//!   crevv-core [--socket PATH]
//!
//! Listens on a Unix domain socket and answers newline-delimited JSON-RPC
//! until a client sends `shutdown`. Does not bind a network port.

use std::env;
use std::path::PathBuf;
use std::process;

fn main() {
    let mut socket = std::env::temp_dir().join(format!("crevv-core-{}.sock", process::id()));
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--socket" => match args.next() {
                Some(path) => socket = PathBuf::from(path),
                None => {
                    eprintln!("missing value for --socket");
                    process::exit(2);
                }
            },
            "--help" | "-h" => {
                eprintln!(
                    "Usage: crevv-core [--socket PATH]\n\
                     \n\
                     Listen on a local Unix socket and serve JSON-RPC requests\n\
                     until a shutdown request arrives."
                );
                process::exit(0);
            }
            other => {
                eprintln!("unknown argument: {other}");
                process::exit(2);
            }
        }
    }

    let home_base = std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join(".crevv"))
        .unwrap_or_else(|| PathBuf::from(".crevv"));
    let layout = crevv_core::open_layout(&crevv_core::DataRoots::under(home_base));
    let _ = crevv_core::recover_orphaned_drafts(layout.root());

    let core = match crevv_core::ResidentCore::spawn(socket) {
        Ok(core) => core,
        Err(err) => {
            eprintln!("crevv-core error: {err}");
            process::exit(1);
        }
    };
    eprintln!(
        "crevv-core profile={}",
        crevv_core::build_data_profile().dir_name()
    );
    eprintln!("crevv-core listening {}", core.socket().display());
    if let Err(err) = core.run_until_shutdown() {
        eprintln!("crevv-core error: {err}");
        process::exit(1);
    }
}
