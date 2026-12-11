//! Small benchmark that reports local IPC and external cold-start separately.
//!
//! External time is never folded into core overhead.

use std::thread;
use std::time::Duration;

use crevv_core::{
    measure_external_cold_start_ns, measure_local_roundtrip_ns, start_oneshot_server,
};
use crevv_store::{DataLayout, DataProfile, DataRoots, RuntimeKind};
use std::path::PathBuf;

fn main() {
    let base = std::env::temp_dir().join(format!(
        "crevv-bench-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).expect("create bench base");
    let roots = DataRoots::under(&base);
    let layout = DataLayout::open(RuntimeKind::Dev, DataProfile::Dev, &roots)
        .expect("open dev layout");
    std::fs::create_dir_all(layout.root().join("run")).expect("run dir");
    let sock: PathBuf = layout.root().join("run").join("crevv.sock");

    // One roundtrip sample (server handles a single request).
    let server = start_oneshot_server(sock.clone()).expect("start server");
    thread::sleep(Duration::from_millis(10));
    let local_ns = measure_local_roundtrip_ns(&sock).expect("local roundtrip");
    server.join().expect("join").expect("server ok");

    // External cold start: spawn `/bin/true` (or `true` on PATH). Marked EXTERNAL.
    let external_ns = measure_external_cold_start_ns("true", &[]).unwrap_or_else(|_| {
        measure_external_cold_start_ns("/bin/true", &[]).expect("external true")
    });

    println!("crevv-bench (separate metrics; external is NOT core overhead)");
    println!("local_ipc_roundtrip_ns={local_ns}");
    println!(
        "local_ipc_roundtrip_ms={:.3}",
        local_ns as f64 / 1_000_000.0
    );
    println!("external_cold_start_ns={external_ns}  # label=EXTERNAL program=true");
    println!(
        "external_cold_start_ms={:.3}  # label=EXTERNAL",
        external_ns as f64 / 1_000_000.0
    );

    let _ = std::fs::remove_dir_all(&base);
}
