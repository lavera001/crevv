//! First-slice core binary: serve one local JSON-RPC ping then exit.
//!
//! Usage:
//!   crevv-core --socket /tmp/crevv-demo.sock
//!
//! Binds a Unix domain socket only. Never binds a TCP address.

use std::env;
use std::path::PathBuf;
use std::process;

fn main() {
    let mut socket = PathBuf::from("/tmp/crevv-core-demo.sock");
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--socket" => {
                if let Some(p) = args.next() {
                    socket = PathBuf::from(p);
                } else {
                    eprintln!("missing value for --socket");
                    process::exit(2);
                }
            }
            "--help" | "-h" => {
                eprintln!("Usage: crevv-core [--socket PATH]");
                process::exit(0);
            }
            other => {
                eprintln!("unknown argument: {other}");
                process::exit(2);
            }
        }
    }

    if let Err(err) = crevv_core::serve_one(&socket) {
        eprintln!("crevv-core error: {err}");
        process::exit(1);
    }
}
