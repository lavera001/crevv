use crevv_plugins::exec::{
    build_command, execute_with, read_script_version, weekday_for_date, weekday_for_iso, ExecError,
    RawOutcome, ScriptCommand, ScriptRunner, StdioScriptRunner, Weekday, DEFAULT_SCRIPT_TIMEOUT,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct MockRunner {
    outcome: RawOutcome,
}

impl ScriptRunner for MockRunner {
    fn run(&self, _cmd: &ScriptCommand) -> Result<RawOutcome, ExecError> {
        Ok(self.outcome.clone())
    }
}

fn tmp_path(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "crevv-plugin-exec-{tag}-{}-{nanos}",
        std::process::id()
    ))
}

fn success_outcome() -> RawOutcome {
    RawOutcome {
        exit_code: 0,
        stdout: "script_version=render_card-1.2.3\nrendered ok\n".to_string(),
        stderr: String::new(),
        timed_out: false,
    }
}

#[test]
fn build_command_is_deterministic_and_never_uses_a_shell() {
    let cmd = build_command(
        "render_card",
        Path::new("/plugins"),
        Path::new("/in/node.html"),
        Path::new("/out/card.png"),
        &[("aspect", "4:5"), ("font", "system")],
    );
    assert_eq!(cmd.script, "render_card");
    assert_eq!(cmd.program, PathBuf::from("/plugins/render_card"));
    assert_eq!(
        cmd.args,
        vec![
            "--input",
            "/in/node.html",
            "--output",
            "/out/card.png",
            "--aspect",
            "4:5",
            "--font",
            "system"
        ]
    );
    assert_eq!(cmd.argv().len(), 9);
    assert_eq!(cmd.expected_artifact, Some(PathBuf::from("/out/card.png")));
    assert_eq!(cmd.timeout, DEFAULT_SCRIPT_TIMEOUT);
    assert!(cmd.display().contains("render_card"));
}

#[test]
fn non_zero_exit_is_structured_with_script_name_and_code() {
    let cmd = build_command(
        "ffmpeg",
        Path::new("/plugins"),
        Path::new("/in.mp4"),
        Path::new("/out.mp4"),
        &[],
    );
    let runner = MockRunner {
        outcome: RawOutcome {
            exit_code: 2,
            stdout: String::new(),
            stderr: "unsupported codec".to_string(),
            timed_out: false,
        },
    };
    match execute_with(&runner, &cmd) {
        Err(ExecError::NonZeroExit {
            script,
            code,
            stderr,
        }) => {
            assert_eq!(script, "ffmpeg");
            assert_eq!(code, 2);
            assert_eq!(stderr, "unsupported codec");
        }
        other => panic!("expected NonZeroExit, got {other:?}"),
    }
}

#[test]
fn timeout_is_structured_and_reports_configured_duration() {
    let cmd = build_command(
        "ffmpeg",
        Path::new("/plugins"),
        Path::new("/in.mp4"),
        Path::new("/out.mp4"),
        &[],
    )
    .with_timeout(Duration::from_millis(25));
    let runner = MockRunner {
        outcome: RawOutcome {
            exit_code: -1,
            stdout: String::new(),
            stderr: "timeout".to_string(),
            timed_out: true,
        },
    };
    match execute_with(&runner, &cmd) {
        Err(ExecError::Timeout { script, timeout_ms }) => {
            assert_eq!(script, "ffmpeg");
            assert_eq!(timeout_ms, 25);
        }
        other => panic!("expected Timeout, got {other:?}"),
    }
}

#[test]
fn missing_artifact_is_structured_and_no_node_is_returned() {
    let artifact = tmp_path("missing");
    assert!(!artifact.exists());
    let cmd = build_command(
        "remove_bg.py",
        Path::new("/plugins"),
        Path::new("/in.png"),
        &artifact,
        &[],
    );
    let runner = MockRunner {
        outcome: success_outcome(),
    };
    match execute_with(&runner, &cmd) {
        Err(ExecError::MissingArtifact { script, path }) => {
            assert_eq!(script, "remove_bg.py");
            assert!(path.contains("crevv-plugin-exec-missing"));
        }
        other => panic!("expected MissingArtifact, got {other:?}"),
    }
}

#[test]
fn successful_execution_reads_script_version_and_returns_artifact() {
    let artifact = tmp_path("artifact");
    fs::write(&artifact, b"fake png").expect("write temp artifact");
    let cmd = build_command(
        "render_card",
        Path::new("/plugins"),
        Path::new("/in.html"),
        &artifact,
        &[],
    );
    let runner = MockRunner {
        outcome: success_outcome(),
    };
    let outcome = execute_with(&runner, &cmd).expect("execute");
    assert_eq!(outcome.script, "render_card");
    assert_eq!(outcome.script_version, "render_card-1.2.3");
    assert_eq!(outcome.artifact, artifact);
    fs::remove_file(&artifact).expect("remove temp artifact");
}

#[test]
fn missing_version_is_structured() {
    let artifact = tmp_path("no-version");
    fs::write(&artifact, b"fake").expect("write temp artifact");
    let cmd = build_command(
        "card_audit",
        Path::new("/plugins"),
        Path::new("/in.html"),
        &artifact,
        &[],
    );
    let runner = MockRunner {
        outcome: RawOutcome {
            exit_code: 0,
            stdout: "no version here".to_string(),
            stderr: String::new(),
            timed_out: false,
        },
    };
    match execute_with(&runner, &cmd) {
        Err(ExecError::MissingVersion { script }) => assert_eq!(script, "card_audit"),
        other => panic!("expected MissingVersion, got {other:?}"),
    }
    fs::remove_file(&artifact).expect("remove temp artifact");
}

#[test]
fn version_parsing_accepts_both_keys_and_rejects_empty() {
    assert_eq!(
        read_script_version("x", "noise\nscript_version=1.4.0\n").unwrap(),
        "1.4.0"
    );
    assert_eq!(read_script_version("x", "version=2.0").unwrap(), "2.0");
    assert!(matches!(
        read_script_version("x", ""),
        Err(ExecError::MissingVersion { .. })
    ));
}

#[test]
fn deterministic_date_engine_passes_weekday_regression() {
    assert_eq!(weekday_for_date(2026, 12, 22).unwrap(), Weekday::Tuesday);
    assert_eq!(weekday_for_date(2026, 12, 22).unwrap().as_str(), "Tuesday");
    assert_eq!(weekday_for_iso("2026-12-22").unwrap(), Weekday::Tuesday);
    assert_eq!(weekday_for_iso("1970-01-01").unwrap(), Weekday::Thursday);
    assert_eq!(weekday_for_iso("2000-02-29").unwrap(), Weekday::Tuesday);
    assert_eq!(weekday_for_iso("2026-12-25").unwrap(), Weekday::Friday);
}

#[test]
fn invalid_dates_are_rejected_instead_of_guessed() {
    assert!(matches!(
        weekday_for_iso("2026-02-30"),
        Err(ExecError::InvalidDate { .. })
    ));
    assert!(matches!(
        weekday_for_iso("not-a-date"),
        Err(ExecError::InvalidDate { .. })
    ));
    assert!(matches!(
        weekday_for_date(2026, 13, 1),
        Err(ExecError::InvalidDate { .. })
    ));
}

#[test]
fn real_stdio_runner_implements_the_same_interface() {
    let runner: &dyn ScriptRunner = &StdioScriptRunner;
    let cmd = ScriptCommand::new(
        "stub",
        "/bin/sh",
        vec!["-c".to_string(), "echo script_version=stub-1.0".to_string()],
        None,
    );
    let outcome = runner.run(&cmd).expect("spawn /bin/sh");
    assert_eq!(outcome.exit_code, 0);
    assert!(outcome.stdout.contains("script_version=stub-1.0"));
    assert!(!outcome.timed_out);
}
