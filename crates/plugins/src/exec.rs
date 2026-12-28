//! Deterministic host-script execution core.
//!
//! Script binaries (ffmpeg / rembg / render_card / ...) run out of process and
//! are mocked in tests. This module owns the parts that must be deterministic:
//! command construction, structured failures (exit code / timeout / missing
//! artifact / version), artifact checks, and the calendar date engine.

use std::error::Error;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_SCRIPT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptCommand {
    pub script: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub expected_artifact: Option<PathBuf>,
    pub timeout: Duration,
}

impl ScriptCommand {
    pub fn new(
        script: impl Into<String>,
        program: impl Into<PathBuf>,
        args: Vec<String>,
        expected_artifact: Option<PathBuf>,
    ) -> Self {
        Self {
            script: script.into(),
            program: program.into(),
            args,
            expected_artifact,
            timeout: DEFAULT_SCRIPT_TIMEOUT,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Stable argv for logging and tests; no shell interpolation.
    pub fn argv(&self) -> Vec<String> {
        let mut argv = vec![self.program.to_string_lossy().into_owned()];
        argv.extend(self.args.iter().cloned());
        argv
    }

    pub fn display(&self) -> String {
        self.argv().join(" ")
    }
}

/// Build a command with stable argument order (caller-supplied param order).
pub fn build_command(
    script: &str,
    script_dir: &Path,
    input: &Path,
    output: &Path,
    params: &[(&str, &str)],
) -> ScriptCommand {
    let mut args = vec![
        "--input".to_string(),
        input.to_string_lossy().into_owned(),
        "--output".to_string(),
        output.to_string_lossy().into_owned(),
    ];
    for (key, value) in params {
        args.push(format!("--{key}"));
        args.push((*value).to_string());
    }
    ScriptCommand::new(
        script,
        script_dir.join(script),
        args,
        Some(output.to_path_buf()),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecError {
    SpawnFailed {
        script: String,
        detail: String,
    },
    NonZeroExit {
        script: String,
        code: i32,
        stderr: String,
    },
    Timeout {
        script: String,
        timeout_ms: u64,
    },
    MissingArtifact {
        script: String,
        path: String,
    },
    MissingVersion {
        script: String,
    },
    InvalidDate {
        input: String,
    },
}

impl fmt::Display for ExecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SpawnFailed { script, detail } => {
                write!(f, "[{script}] Failed to start host script: {detail}")
            }
            Self::NonZeroExit {
                script,
                code,
                stderr,
            } => {
                write!(f, "[{script}] Host script failed (exit={code}): {stderr}")
            }
            Self::Timeout { script, timeout_ms } => {
                write!(f, "[{script}] Host script timed out ({timeout_ms}ms)")
            }
            Self::MissingArtifact { script, path } => {
                write!(f, "[{script}] Host script did not produce artifact: {path}")
            }
            Self::MissingVersion { script } => {
                write!(f, "[{script}] Host script did not report script_version")
            }
            Self::InvalidDate { input } => write!(f, "Failed to parse date: {input}"),
        }
    }
}

impl Error for ExecError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawOutcome {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

pub trait ScriptRunner {
    fn run(&self, cmd: &ScriptCommand) -> Result<RawOutcome, ExecError>;
}

/// Real local runner. External binaries are only invoked here; tests use mocks.
pub struct StdioScriptRunner;

impl ScriptRunner for StdioScriptRunner {
    fn run(&self, cmd: &ScriptCommand) -> Result<RawOutcome, ExecError> {
        let mut child = Command::new(&cmd.program)
            .args(&cmd.args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| ExecError::SpawnFailed {
                script: cmd.script.clone(),
                detail: error.to_string(),
            })?;

        let started = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let output =
                        child
                            .wait_with_output()
                            .map_err(|error| ExecError::SpawnFailed {
                                script: cmd.script.clone(),
                                detail: error.to_string(),
                            })?;
                    return Ok(RawOutcome {
                        exit_code: status.code().unwrap_or(-1),
                        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                        timed_out: false,
                    });
                }
                Ok(None) => {
                    if started.elapsed() >= cmd.timeout {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Ok(RawOutcome {
                            exit_code: -1,
                            stdout: String::new(),
                            stderr: "timeout".to_string(),
                            timed_out: true,
                        });
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => {
                    return Err(ExecError::SpawnFailed {
                        script: cmd.script.clone(),
                        detail: error.to_string(),
                    });
                }
            }
        }
    }
}

/// Read `script_version=` (or `version=`) from script stdout.
pub fn read_script_version(script: &str, stdout: &str) -> Result<String, ExecError> {
    for line in stdout.lines() {
        let line = line.trim();
        for prefix in ["script_version=", "version="] {
            if let Some(value) = line.strip_prefix(prefix) {
                let value = value.trim();
                if !value.is_empty() {
                    return Ok(value.to_string());
                }
            }
        }
    }
    Err(ExecError::MissingVersion {
        script: script.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptOutcome {
    pub script: String,
    pub artifact: PathBuf,
    pub script_version: String,
    pub stdout: String,
    pub stderr: String,
}

/// Apply all deterministic gates in order: timeout → exit → version → artifact.
pub fn execute_with<R: ScriptRunner>(
    runner: &R,
    cmd: &ScriptCommand,
) -> Result<ScriptOutcome, ExecError> {
    let raw = runner.run(cmd)?;
    if raw.timed_out {
        return Err(ExecError::Timeout {
            script: cmd.script.clone(),
            timeout_ms: cmd.timeout.as_millis() as u64,
        });
    }
    if raw.exit_code != 0 {
        return Err(ExecError::NonZeroExit {
            script: cmd.script.clone(),
            code: raw.exit_code,
            stderr: raw.stderr,
        });
    }
    let script_version = read_script_version(&cmd.script, &raw.stdout)?;
    let artifact = cmd
        .expected_artifact
        .as_ref()
        .ok_or_else(|| ExecError::MissingArtifact {
            script: cmd.script.clone(),
            path: "<not declared>".to_string(),
        })?;
    if !artifact.is_file() {
        return Err(ExecError::MissingArtifact {
            script: cmd.script.clone(),
            path: artifact.display().to_string(),
        });
    }
    Ok(ScriptOutcome {
        script: cmd.script.clone(),
        artifact: artifact.clone(),
        script_version,
        stdout: raw.stdout,
        stderr: raw.stderr,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Weekday {
    Sunday,
    Monday,
    Tuesday,
    Wednesday,
    Thursday,
    Friday,
    Saturday,
}

impl Weekday {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sunday => "Sunday",
            Self::Monday => "Monday",
            Self::Tuesday => "Tuesday",
            Self::Wednesday => "Wednesday",
            Self::Thursday => "Thursday",
            Self::Friday => "Friday",
            Self::Saturday => "Saturday",
        }
    }
}

const WEEKDAYS: [Weekday; 7] = [
    Weekday::Sunday,
    Weekday::Monday,
    Weekday::Tuesday,
    Weekday::Wednesday,
    Weekday::Thursday,
    Weekday::Friday,
    Weekday::Saturday,
];

/// Howard Hinnant days_from_civil: pure integer arithmetic, timezone-free.
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Inverse conversion: rejects 2026-02-30 and other non-existent dates.
fn is_valid_civil_date(year: i32, month: u32, day: u32) -> bool {
    let z = days_from_civil(year, month, day) + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    m == i64::from(month) && d == i64::from(day) && y + i64::from(m <= 2) == i64::from(year)
}

/// Deterministic date engine for event-calendar entries.
pub fn weekday_for_date(year: i32, month: u32, day: u32) -> Result<Weekday, ExecError> {
    let input = format!("{year:04}-{month:02}-{day:02}");
    if month < 1 || month > 12 || day < 1 || day > 31 || !is_valid_civil_date(year, month, day) {
        return Err(ExecError::InvalidDate { input });
    }
    let index = (days_from_civil(year, month, day) + 4).rem_euclid(7) as usize;
    Ok(WEEKDAYS[index])
}

pub fn weekday_for_iso(iso: &str) -> Result<Weekday, ExecError> {
    let parts: Vec<&str> = iso.trim().split('-').collect();
    if parts.len() != 3
        || parts[0].len() != 4
        || parts[1].len() != 2
        || parts[2].len() != 2
        || !parts
            .iter()
            .all(|part| part.chars().all(|c| c.is_ascii_digit()))
    {
        return Err(ExecError::InvalidDate {
            input: iso.to_string(),
        });
    }
    let year: i32 = parts[0].parse().map_err(|_| ExecError::InvalidDate {
        input: iso.to_string(),
    })?;
    let month: u32 = parts[1].parse().map_err(|_| ExecError::InvalidDate {
        input: iso.to_string(),
    })?;
    let day: u32 = parts[2].parse().map_err(|_| ExecError::InvalidDate {
        input: iso.to_string(),
    })?;
    weekday_for_date(year, month, day)
}
