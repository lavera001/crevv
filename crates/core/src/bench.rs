//! Records three local measurements without mixing them.
//!
//! Responsible for a socket round trip, the core's overhead on an already-warm
//! CLI or MCP session, and an external process cold start.
//!
//! Not responsible for serving the core, and not responsible for folding the
//! external cold start into either of the other two figures.
//!
//! The warm-session figure is the `core_overhead_ns` value produced inside the
//! core around a call that already has a session. It is not the client's wait
//! for the socket, and it is not the external process start.

use std::path::Path;
use std::process::Stdio;
use std::time::Instant;

use crevv_ipc::JsonRpcRequest;
use crevv_store::{DataLayout, DataRoots};

use crate::{socket_path, CoreError, ResidentCore};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BenchReport {
    pub local_socket_roundtrip_ns: u128,
    pub core_warm_cli_overhead_ns: u128,
    pub core_warm_mcp_overhead_ns: u128,
    pub external_cold_start_ns: u128,
}

pub fn format_bench_report(report: &BenchReport) -> String {
    format!(
        "measurement=local_socket_roundtrip ns={local}\n\
         measurement=core_warm_session_overhead cli_ns={cli} mcp_ns={mcp}\n\
         measurement=external_cold_start ns={external} label=external\n",
        local = report.local_socket_roundtrip_ns,
        cli = report.core_warm_cli_overhead_ns,
        mcp = report.core_warm_mcp_overhead_ns,
        external = report.external_cold_start_ns,
    )
}

/// Run the three measurements against a resident core under `base`.
///
/// `base` is a parent directory for this run. The socket is placed in the
/// data directory selected at compile time.
pub fn run_bench(base: &Path) -> Result<BenchReport, CoreError> {
    run_bench_building(base, ResidentCore::spawn)
}

/// Same run, with adapters configured up front. Test-only: the production
/// entry point above still starts a plain `Core::new()`.
#[cfg(test)]
pub(crate) fn run_bench_with(
    base: &Path,
    cli: Option<crevv_adapters::LaunchSpec>,
    mcp: Option<crevv_adapters::LaunchSpec>,
) -> Result<BenchReport, CoreError> {
    run_bench_building(base, move |socket| {
        ResidentCore::spawn_with_adapters(
            socket,
            crevv_adapters::AdapterSupervisor::new_with_launchers(cli, mcp),
        )
    })
}

fn run_bench_building<F>(base: &Path, spawn: F) -> Result<BenchReport, CoreError>
where
    F: FnOnce(std::path::PathBuf) -> Result<ResidentCore, CoreError>,
{
    let layout = DataLayout::open(&DataRoots::under(base));
    let socket = socket_path(&layout);
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let core = spawn(socket.clone())?;
    let result = collect(&core, &socket);
    let shutdown = core.shutdown();
    let report = result?;
    shutdown?;
    Ok(report)
}

fn collect(core: &ResidentCore, socket: &Path) -> Result<BenchReport, CoreError> {
    let local_socket_roundtrip_ns = core.measure_ping_ns()?;
    // A second ping must succeed while the process is still up. Its time is
    // not a separate measurement; it only checks that the listener stayed.
    let _ = core.measure_ping_ns()?;
    let core_warm_cli_overhead_ns = warm_overhead(
        socket,
        "adapter.cli.ensure",
        "adapter.cli.call",
        serde_json::json!({ "input": "warm-up" }),
        serde_json::json!({ "input": "timed" }),
        2,
    )?;
    // The MCP figure is a warm listing. Listing is not a business call, so the
    // session's call counter must stay at zero; what is measured is the core's
    // own work around one exchange on an already-negotiated session.
    let core_warm_mcp_overhead_ns = warm_overhead(
        socket,
        "adapter.mcp.ensure",
        "adapter.mcp.tools",
        serde_json::json!({}),
        serde_json::json!({}),
        0,
    )?;
    let external_cold_start_ns = measure_external_cold_start_ns()?;
    Ok(BenchReport {
        local_socket_roundtrip_ns,
        core_warm_cli_overhead_ns,
        core_warm_mcp_overhead_ns,
        external_cold_start_ns,
    })
}

/// Ensure the session, then send two calls. The reported overhead is the
/// second call, which reuses the established session. Neither `ensure` nor
/// the first call enters the reported figure, and the core's number has to
/// fit inside the client's wait for that same second call.
///
/// `expected_calls` is what the session's call counter must read after the two
/// calls: a CLI call counts, a listing does not.
fn warm_overhead(
    socket: &Path,
    ensure_method: &str,
    call_method: &str,
    first_params: serde_json::Value,
    second_params: serde_json::Value,
    expected_calls: u64,
) -> Result<u128, CoreError> {
    let ensured_session_id = ensure_adapter(socket, ensure_method, 10)?;
    let first = call_adapter(socket, call_method, 11, first_params)?;
    let started = Instant::now();
    let second = call_adapter(socket, call_method, 12, second_params)?;
    let client_ns = started.elapsed().as_nanos();
    if ensured_session_id != first.session_id
        || first.session_id != second.session_id
        || second.establishments != 1
        || second.calls != expected_calls
    {
        return Err(CoreError::Ipc(crevv_ipc::IpcError::Protocol(
            "warm session was not reused".into(),
        )));
    }
    if second.core_overhead_ns > client_ns {
        return Err(CoreError::Ipc(crevv_ipc::IpcError::Protocol(
            "core overhead included time outside the warm call".into(),
        )));
    }
    Ok(second.core_overhead_ns)
}

fn ensure_adapter(socket: &Path, method: &str, id: u64) -> Result<u64, CoreError> {
    let response = crate::roundtrip(
        socket,
        &JsonRpcRequest::new(id, method, serde_json::json!({})),
    )?;
    let result = response.result.ok_or_else(|| {
        CoreError::Ipc(crevv_ipc::IpcError::Protocol(
            "adapter ensure failed".into(),
        ))
    })?;
    let establishments = result["establishments"].as_u64().ok_or_else(|| {
        CoreError::Ipc(crevv_ipc::IpcError::Protocol(
            "missing establishments".into(),
        ))
    })?;
    if establishments != 1 {
        return Err(CoreError::Ipc(crevv_ipc::IpcError::Protocol(
            "adapter ensure did not establish one session".into(),
        )));
    }
    result["session_id"]
        .as_u64()
        .ok_or_else(|| CoreError::Ipc(crevv_ipc::IpcError::Protocol("missing session_id".into())))
}

struct WarmSample {
    session_id: u64,
    establishments: u64,
    calls: u64,
    core_overhead_ns: u128,
}

fn call_adapter(
    socket: &Path,
    method: &str,
    id: u64,
    params: serde_json::Value,
) -> Result<WarmSample, CoreError> {
    let response = crate::roundtrip(socket, &JsonRpcRequest::new(id, method, params))?;
    let result = response.result.ok_or_else(|| {
        CoreError::Ipc(crevv_ipc::IpcError::Protocol("adapter call failed".into()))
    })?;
    Ok(WarmSample {
        session_id: result["session_id"].as_u64().ok_or_else(|| {
            CoreError::Ipc(crevv_ipc::IpcError::Protocol("missing session_id".into()))
        })?,
        establishments: result["establishments"].as_u64().ok_or_else(|| {
            CoreError::Ipc(crevv_ipc::IpcError::Protocol(
                "missing establishments".into(),
            ))
        })?,
        calls: result["calls"]
            .as_u64()
            .ok_or_else(|| CoreError::Ipc(crevv_ipc::IpcError::Protocol("missing calls".into())))?,
        core_overhead_ns: result["core_overhead_ns"].as_u64().ok_or_else(|| {
            CoreError::Ipc(crevv_ipc::IpcError::Protocol(
                "missing core_overhead_ns".into(),
            ))
        })? as u128,
    })
}

/// Time an external program from spawn to exit.
///
/// This is not core work. Callers must store it on its own and must not add
/// it to socket or warm-session figures. `true` is used because it exits
/// without doing product work.
pub fn measure_external_cold_start_ns() -> Result<u128, CoreError> {
    match time_program("/bin/true") {
        Ok(ns) => Ok(ns),
        Err(_) => time_program("true"),
    }
}

fn time_program(program: &str) -> Result<u128, CoreError> {
    let started = Instant::now();
    let status = std::process::Command::new(program)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    let elapsed = started.elapsed().as_nanos();
    if !status.success() {
        return Err(CoreError::Io(std::io::Error::other(format!(
            "external command failed: {program}"
        ))));
    }
    Ok(elapsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn report_keeps_the_three_measurements_apart() {
        let tmp = tempdir().unwrap();
        let report = run_bench_with(
            tmp.path(),
            Some(crate::test_support::cli_spec()),
            Some(crate::test_support::mcp_spec("modern")),
        )
        .unwrap();
        assert!(report.local_socket_roundtrip_ns > 0);
        assert!(report.external_cold_start_ns > 0);
        let text = format_bench_report(&report);
        let measurements: Vec<_> = text
            .lines()
            .filter(|line| line.starts_with("measurement="))
            .collect();
        assert_eq!(measurements.len(), 3);
        assert!(measurements[0].contains("local_socket_roundtrip"));
        assert!(measurements[1].contains("core_warm_session_overhead"));
        assert!(!measurements[1].contains("label=external"));
        assert!(measurements[2].contains("external_cold_start"));
        assert!(measurements[2].contains("label=external"));
        assert_eq!(
            text.matches("label=external").count(),
            1,
            "external label belongs only on the external measurement"
        );
        assert!(!text.contains("total"));
        let roots = crate::DataRoots::under(tmp.path());
        let other = match crate::build_data_profile() {
            crate::DataProfile::Dev => crate::DataProfile::User,
            crate::DataProfile::User => crate::DataProfile::Dev,
        };
        assert!(
            !roots.path_for(other).exists(),
            "benchmark opened the data directory this build cannot use"
        );
    }

    #[test]
    fn bench_overhead_stays_inside_client_wait() {
        let tmp = tempdir().unwrap();
        let report = run_bench_with(
            tmp.path(),
            Some(crate::test_support::cli_spec()),
            Some(crate::test_support::mcp_spec("modern")),
        )
        .unwrap();
        // `warm_overhead` already fails when the core's figure exceeds the
        // client's wait for the same call; a zero figure would mean no warm
        // call was measured at all.
        assert!(
            report.core_warm_cli_overhead_ns > 0,
            "cli warm overhead must be measured"
        );
        assert!(
            report.core_warm_mcp_overhead_ns > 0,
            "mcp warm overhead must be measured"
        );
    }

    #[test]
    fn bench_mcp_resources_list_does_not_count_calls() {
        let tmp = tempdir().unwrap();
        let layout = crate::DataLayout::open(&crate::DataRoots::under(tmp.path()));
        let socket = crate::socket_path(&layout);
        if let Some(parent) = socket.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let _core = crate::ResidentCore::spawn_with_adapters(
            socket.clone(),
            crevv_adapters::AdapterSupervisor::new_with_launchers(
                Some(crate::test_support::cli_spec()),
                Some(crate::test_support::mcp_spec("modern")),
            ),
        )
        .unwrap();

        // Ensure MCP session
        let ensure_resp = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(1, "adapter.mcp.ensure", serde_json::json!({})),
        )
        .unwrap();
        assert!(ensure_resp.result.is_some());

        // First resources/list
        let list1 = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(2, "adapter.mcp.resources", serde_json::json!({})),
        )
        .unwrap();
        let list1 = list1.result.expect("first list");
        assert_eq!(list1["calls"].as_u64().unwrap(), 0);
        assert_eq!(list1["establishments"].as_u64().unwrap(), 1);

        // Second resources/list
        let list2 = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(3, "adapter.mcp.resources", serde_json::json!({})),
        )
        .unwrap();
        let list2 = list2.result.expect("second list");
        assert_eq!(
            list2["calls"].as_u64().unwrap(),
            0,
            "resources/list must not increment calls"
        );
        assert_eq!(list2["establishments"].as_u64().unwrap(), 1);

        let status = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(4, "adapter.status", serde_json::json!({})),
        )
        .unwrap();
        let status = status.result.expect("status");
        assert_eq!(status["mcp"]["calls"].as_u64().unwrap(), 0);

        let shutdown = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(5, "shutdown", serde_json::json!({})),
        )
        .unwrap();
        assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    }

    #[test]
    fn bench_mcp_prompts_list_does_not_count_calls() {
        let tmp = tempdir().unwrap();
        let layout = crate::DataLayout::open(&crate::DataRoots::under(tmp.path()));
        let socket = crate::socket_path(&layout);
        if let Some(parent) = socket.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let _core = crate::ResidentCore::spawn_with_adapters(
            socket.clone(),
            crevv_adapters::AdapterSupervisor::new_with_launchers(
                Some(crate::test_support::cli_spec()),
                Some(crate::test_support::mcp_spec("modern")),
            ),
        )
        .unwrap();

        // Ensure MCP session
        let ensure_resp = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(1, "adapter.mcp.ensure", serde_json::json!({})),
        )
        .unwrap();
        assert!(ensure_resp.result.is_some());

        // First prompts/list
        let list1 = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(2, "adapter.mcp.prompts", serde_json::json!({})),
        )
        .unwrap();
        let list1 = list1.result.expect("first list");
        assert_eq!(list1["calls"].as_u64().unwrap(), 0);
        assert_eq!(list1["establishments"].as_u64().unwrap(), 1);

        // Second prompts/list
        let list2 = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(3, "adapter.mcp.prompts", serde_json::json!({})),
        )
        .unwrap();
        let list2 = list2.result.expect("second list");
        assert_eq!(
            list2["calls"].as_u64().unwrap(),
            0,
            "prompts/list must not increment calls"
        );
        assert_eq!(list2["establishments"].as_u64().unwrap(), 1);

        let status = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(4, "adapter.status", serde_json::json!({})),
        )
        .unwrap();
        let status = status.result.expect("status");
        assert_eq!(status["mcp"]["calls"].as_u64().unwrap(), 0);

        let shutdown = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(5, "shutdown", serde_json::json!({})),
        )
        .unwrap();
        assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    }

    #[test]
    fn bench_mcp_roots_list_does_not_count_calls() {
        let tmp = tempdir().unwrap();
        let layout = crate::DataLayout::open(&crate::DataRoots::under(tmp.path()));
        let socket = crate::socket_path(&layout);
        if let Some(parent) = socket.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let _core = crate::ResidentCore::spawn_with_adapters(
            socket.clone(),
            crevv_adapters::AdapterSupervisor::new_with_launchers(
                Some(crate::test_support::cli_spec()),
                Some(crate::test_support::mcp_spec("roots")),
            ),
        )
        .unwrap();

        // Ensure MCP session
        let ensure_resp = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(1, "adapter.mcp.ensure", serde_json::json!({})),
        )
        .unwrap();
        assert!(ensure_resp.result.is_some());

        // First roots/list
        let list1 = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(2, "adapter.mcp.roots", serde_json::json!({})),
        )
        .unwrap();
        let list1 = list1.result.expect("first list");
        assert_eq!(list1["calls"].as_u64().unwrap(), 0);
        assert_eq!(list1["establishments"].as_u64().unwrap(), 1);

        // Second roots/list
        let list2 = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(3, "adapter.mcp.roots", serde_json::json!({})),
        )
        .unwrap();
        let list2 = list2.result.expect("second list");
        assert_eq!(
            list2["calls"].as_u64().unwrap(),
            0,
            "roots/list must not increment calls"
        );
        assert_eq!(list2["establishments"].as_u64().unwrap(), 1);

        let status = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(4, "adapter.status", serde_json::json!({})),
        )
        .unwrap();
        let status = status.result.expect("status");
        assert_eq!(status["mcp"]["calls"].as_u64().unwrap(), 0);

        let shutdown = crate::roundtrip(
            &socket,
            &crevv_ipc::JsonRpcRequest::new(5, "shutdown", serde_json::json!({})),
        )
        .unwrap();
        assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    }

    #[test]
    fn formatter_does_not_mix_labels() {
        let report = BenchReport {
            local_socket_roundtrip_ns: 10,
            core_warm_cli_overhead_ns: 20,
            core_warm_mcp_overhead_ns: 30,
            external_cold_start_ns: 40,
        };
        let text = format_bench_report(&report);
        assert_eq!(
            text,
            "measurement=local_socket_roundtrip ns=10\n\
             measurement=core_warm_session_overhead cli_ns=20 mcp_ns=30\n\
             measurement=external_cold_start ns=40 label=external\n"
        );
    }
}
