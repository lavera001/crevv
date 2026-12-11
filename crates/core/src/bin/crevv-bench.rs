//! Print three measurements from a short local run.
//!
//! The lines are separate on purpose. External cold-start time is labeled
//! `external` and is not added to the socket round trip or the warm-session
//! overhead.

use std::process;

fn main() {
    let base = std::env::temp_dir().join(format!("crevv-bench-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let result = crevv_core::run_bench(&base);
    let _ = std::fs::remove_dir_all(&base);
    match result {
        Ok(report) => {
            print!("{}", crevv_core::format_bench_report(&report));
        }
        Err(err) => {
            eprintln!("crevv-bench error: {err}");
            process::exit(1);
        }
    }
}
