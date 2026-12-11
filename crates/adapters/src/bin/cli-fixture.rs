//! Test-only peer for the CLI session line protocol.
//!
//! Not a product entry point: this binary exists so the adapter tests can
//! talk to a real child process. It is never installed or documented.
//!
//! One request line in, at most one response line out:
//!
//! ```text
//! {"jsonrpc":"2.0","id":1,"method":"call","params":{"input":"hi"}}
//! {"jsonrpc":"2.0","id":1,"result":{"output":"cli:hi"}}
//! ```
//!
//! Special inputs:
//!
//! - `slow`  read the request and never answer (lets a test exercise the call timeout).
//! - `die`   exit without answering (lets a test exercise recovery after a child exit).
//! - `noisy` write one mebibyte to stderr, then answer normally (lets a test prove
//!           the session keeps draining stderr, since a full pipe would block us).
//!
//! `CLI_FIXTURE_PID_FILE`, if set, receives this process id at startup.

use std::io::{BufRead, Write};

fn main() {
    if let Some(path) = std::env::var_os("CLI_FIXTURE_PID_FILE") {
        if !path.is_empty() {
            let _ = std::fs::write(path, std::process::id().to_string());
        }
    }

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(request) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let id = request.get("id").cloned();
        let input = request
            .get("params")
            .and_then(|params| params.get("input"))
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_string();

        match input.as_str() {
            "slow" => continue,
            "die" => std::process::exit(1),
            "noisy" => {
                let mut stderr = std::io::stderr();
                let chunk = vec![b'x'; 1024];
                for _ in 0..1024 {
                    if stderr.write_all(&chunk).is_err() {
                        break;
                    }
                }
                let _ = stderr.flush();
            }
            _ => {}
        }

        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "output": format!("cli:{input}") },
        });
        if writeln!(stdout, "{response}")
            .and_then(|()| stdout.flush())
            .is_err()
        {
            break;
        }
    }
}
