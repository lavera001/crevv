//! One reusable child-process session shared by the CLI and MCP adapters.
//!
//! Responsible for starting a child with piped stdio, writing one JSON line
//! per message with a trailing newline and a flush, reading replies from a
//! dedicated stdout thread while a second thread drains stderr, applying a
//! deadline to each read, and one close path (`finish`) used by shutdown,
//! failure reclamation and `Drop`.
//!
//! Not responsible for what a message means, which version an MCP peer
//! speaks, or where the child program comes from. It never interprets the
//! `env` entries it passes through.
//!
//! A single session is single-flight: one request in, one reply out. Both
//! pipes need a reader thread — a full pipe blocks the child, and a child
//! that blocks would never answer.

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// How long a protocol-era probe may take before it counts as "not modern".
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long one ordinary call may take.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a closing child gets to exit on stdin EOF before it is killed.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

/// How to start a session's child process.
///
/// Passed in by the caller; this crate never invents a default program name.
/// `env` is additive: the child still inherits the parent environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Extra environment entries for the child. Passed through unread.
    pub env: Vec<(String, String)>,
}

/// Deadlines for one session. Production uses the defaults; tests narrow them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionLimits {
    pub probe: Duration,
    pub call: Duration,
    pub shutdown: Duration,
}

impl Default for SessionLimits {
    fn default() -> Self {
        Self {
            probe: PROBE_TIMEOUT,
            call: CALL_TIMEOUT,
            shutdown: SHUTDOWN_GRACE,
        }
    }
}

/// Why a session operation failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionFailure {
    /// The child could not be started at all.
    Spawn,
    /// The child went away: stdout closed, or stdin could not be written.
    Eof,
    /// No reply arrived inside the deadline.
    Timeout,
    /// A reply line was not a single legal JSON object with the expected id.
    Protocol,
}

pub(crate) enum LineEvent {
    Line(String),
    Eof,
}

/// A running child plus its line channels.
pub(crate) struct Session {
    child: Option<Child>,
    pid: u32,
    stdin: Option<ChildStdin>,
    lines: Receiver<LineEvent>,
    stdout_join: Option<JoinHandle<()>>,
    stderr_join: Option<JoinHandle<()>>,
    /// Request ids whose late replies are to be dropped rather than treated
    /// as a protocol break (CV-22, F1(i) authorized change).
    ///
    /// An id lands here when its call was cancelled; its late reply, if the
    /// peer sends one anyway, is discarded and removed on the way through.
    /// The set lives in the transport on purpose: the frame never reaches the
    /// caller as anything but a protocol error, so the discard decision has
    /// to be made where the frame is read. It is cleared only when the
    /// session is reclaimed, never between calls.
    discard_reply_ids: std::collections::HashSet<u64>,
    /// Lines read by a drain that did not belong to a cancelled request.
    ///
    /// Replayed before anything new is read from the channel, so a drain
    /// never loses or reorders input.
    holdback: std::collections::VecDeque<String>,
}

impl Session {
    #[cfg(test)]
    pub(crate) fn for_test_channel(
        pid: u32,
        holdback: std::collections::VecDeque<String>,
        discard_reply_ids: std::collections::HashSet<u64>,
    ) -> (mpsc::Sender<LineEvent>, Self) {
        let (tx, lines) = mpsc::channel();
        (
            tx,
            Self {
                child: None,
                pid,
                stdin: None,
                lines,
                stdout_join: None,
                stderr_join: None,
                discard_reply_ids,
                holdback,
            },
        )
    }

    pub(crate) fn spawn(spec: &LaunchSpec) -> Result<Self, SessionFailure> {
        let mut command = Command::new(&spec.program);
        command
            .args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (key, value) in &spec.env {
            command.env(key, value);
        }
        let mut child = command.spawn().map_err(|_| SessionFailure::Spawn)?;
        let pid = child.id();
        let stdin = child.stdin.take().ok_or(SessionFailure::Spawn)?;
        let stdout = child.stdout.take().ok_or(SessionFailure::Spawn)?;
        let stderr = child.stderr.take().ok_or(SessionFailure::Spawn)?;

        let (tx, lines) = mpsc::channel();
        let stdout_join = thread::Builder::new()
            .name("crevv-adapter-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => {
                            let _ = tx.send(LineEvent::Eof);
                            return;
                        }
                        Ok(_) => {
                            if tx.send(LineEvent::Line(line.clone())).is_err() {
                                return;
                            }
                        }
                        Err(_) => {
                            let _ = tx.send(LineEvent::Eof);
                            return;
                        }
                    }
                }
            })
            .map_err(|_| SessionFailure::Spawn)?;
        let stderr_join = thread::Builder::new()
            .name("crevv-adapter-stderr".into())
            .spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut scratch = Vec::new();
                loop {
                    scratch.clear();
                    match reader.read_until(b'\n', &mut scratch) {
                        Ok(0) | Err(_) => return,
                        Ok(_) => {}
                    }
                }
            })
            .map_err(|_| SessionFailure::Spawn)?;

        Ok(Self {
            child: Some(child),
            pid,
            stdin: Some(stdin),
            lines,
            stdout_join: Some(stdout_join),
            stderr_join: Some(stderr_join),
            discard_reply_ids: std::collections::HashSet::new(),
            holdback: std::collections::VecDeque::new(),
        })
    }

    /// Operating-system process id of the child.
    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    /// Non-blockingly consume already-buffered lines that carry a registered
    /// discard id, dropping each registration as it is consumed.
    ///
    /// This is the drain the session layer runs before its next exchange so a
    /// straggler that arrived after a cancelled call cannot be mistaken for
    /// that call's reply. Lines carrying any other id are kept in a small
    /// holdback list and replayed first by the next read, so nothing is lost
    /// and nothing is guessed at here.
    pub(crate) fn drain_discardable(&mut self) -> usize {
        let mut consumed = 0usize;
        // Buffered holdback lines first: a straggler read during the previous
        // exchange's drain is still here, and it is consumed exactly like a
        // freshly read one.
        while let Some(line) = self.holdback.pop_front() {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                continue;
            };
            let wanted = value.get("id").and_then(|id| id.as_u64());
            if let Some(w) = wanted {
                if self.discard_reply_ids.remove(&w) {
                    consumed += 1;
                    continue;
                }
            }
            self.holdback.push_front(line);
            break;
        }
        while !self.discard_reply_ids.is_empty() {
            // The straggler may still be in flight: wait briefly for it rather
            // than concluding there is none. Bounded by the set itself — each
            // registered id is either consumed or the channel goes quiet.
            match self
                .lines
                .recv_timeout(std::time::Duration::from_millis(200))
            {
                Ok(LineEvent::Line(line)) => {
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                        continue;
                    };
                    let wanted = value.get("id").and_then(|id| id.as_u64());
                    if let Some(w) = wanted {
                        if self.discard_reply_ids.remove(&w) {
                            consumed += 1;
                            continue;
                        }
                    }
                    // Not a registered straggler: keep it for the next read.
                    self.holdback.push_back(line);
                }
                _ => break,
            }
        }
        consumed
    }

    /// Remember that a late reply carrying this id is to be dropped, not
    /// treated as a protocol break (CV-22). One-shot: consuming the frame
    /// removes the registration; reclaiming the session clears the whole set.
    pub(crate) fn discard_late_reply(&mut self, id: u64) {
        self.discard_reply_ids.insert(id);
    }

    /// Non-blockingly drain any notification frames already sitting in
    /// `holdback` or the stdout receiver (CV-25).
    ///
    /// Unlike `drain_discardable`, malformed JSON or unexpected `id`-carrying
    /// frames are never skipped: they return `SessionFailure::Protocol` (and
    /// closed pipes return `SessionFailure::Eof`) so the caller reaps the broken
    /// session immediately. Registered late replies in `discard_reply_ids` are
    /// consumed and removed as elsewhere.
    pub(crate) fn drain_buffered_notifications(
        &mut self,
    ) -> Result<Vec<serde_json::Value>, SessionFailure> {
        let mut notifications = Vec::new();
        while let Some(line) = self.holdback.pop_front() {
            classify_buffered_line(&line, &mut self.discard_reply_ids, &mut notifications)?;
        }
        loop {
            match self.lines.try_recv() {
                Ok(LineEvent::Line(line)) => {
                    classify_buffered_line(&line, &mut self.discard_reply_ids, &mut notifications)?;
                }
                Ok(LineEvent::Eof) | Err(TryRecvError::Disconnected) => {
                    return Err(SessionFailure::Eof);
                }
                Err(TryRecvError::Empty) => break,
            }
        }
        Ok(notifications)
    }

    /// Write one message as a single line followed by `\n`, then flush.
    pub(crate) fn write_message(
        &mut self,
        message: &serde_json::Value,
    ) -> Result<(), SessionFailure> {
        let mut text = serde_json::to_string(message).map_err(|_| SessionFailure::Protocol)?;
        text.push('\n');
        let stdin = self.stdin.as_mut().ok_or(SessionFailure::Eof)?;
        stdin
            .write_all(text.as_bytes())
            .and_then(|()| stdin.flush())
            .map_err(|_| SessionFailure::Eof)
    }

    /// Wait for the reply carrying `expected_id`.
    ///
    /// Lines without an `id` are notifications and are skipped. Any other
    /// line that is not a JSON object, or that carries a different id, is a
    /// protocol error: stdout is reserved for protocol frames.
    pub(crate) fn read_reply(
        &mut self,
        expected_id: u64,
        limit: Duration,
    ) -> Result<serde_json::Value, SessionFailure> {
        let mut ignored = Vec::new();
        self.read_reply_with_notifications(expected_id, limit, &mut ignored)
    }

    /// One step of the wait for the reply carrying `expected_id`, collecting
    /// incoming notification frames (JSON lines without an `id`) into
    /// `notifications`.
    ///
    /// The caller drives the loop and owns the deadline, so it can check its
    /// own conditions (cancellation, side-channel progress) between steps
    /// without resetting the total budget: pass the *remaining* time each
    /// step, never a fresh limit. `Timeout` here means "this step's slice
    /// elapsed with no reply yet", not that the call's deadline has passed.
    ///
    /// Any line that is not valid JSON, or that carries a different `id`
    /// (other than one registered for discarding), is a protocol error:
    /// stdout is reserved for protocol frames.
    pub(crate) fn read_reply_step(
        &mut self,
        expected_id: u64,
        limit: Duration,
        notifications: &mut Vec<serde_json::Value>,
    ) -> Result<serde_json::Value, SessionFailure> {
        // One step only: wait for at most one line (or the slice deadline).
        // The caller owns the overall deadline and re-derives the remaining
        // time each step, so stepping never extends the call's budget.
        let remaining = limit;
        if remaining.is_zero() {
            return Err(SessionFailure::Timeout);
        }
        // Exactly one line per step (or the slice elapses): notifications are
        // collected, the expected reply returns, a registered late reply is
        // dropped, and anything else is still a protocol break.
        let next_line = match self.holdback.pop_front() {
            Some(held) => Some(held),
            None => match self.lines.recv_timeout(remaining) {
                Ok(LineEvent::Line(line)) => Some(line),
                Ok(LineEvent::Eof) => return Err(SessionFailure::Eof),
                Err(RecvTimeoutError::Timeout) => return Err(SessionFailure::Timeout),
                Err(RecvTimeoutError::Disconnected) => return Err(SessionFailure::Eof),
            },
        };
        let Some(line) = next_line else {
            return Err(SessionFailure::Timeout);
        };
        let value = serde_json::from_str::<serde_json::Value>(line.trim())
            .map_err(|_| SessionFailure::Protocol)?;
        let Some(id) = value.get("id") else {
            notifications.push(value);
            return Err(SessionFailure::Timeout);
        };
        if id.as_u64() != Some(expected_id) {
            if let Some(wanted) = id.as_u64() {
                if self.discard_reply_ids.remove(&wanted) {
                    // A registered late reply, wherever it was buffered:
                    // consume it and keep stepping inside this same call, so
                    // a buffered straggler can never masquerade as the
                    // answer to a later exchange.
                    return self.read_reply_step(expected_id, remaining, notifications);
                }
            }
            return Err(SessionFailure::Protocol);
        }
        Ok(value)
    }

    /// Wait for the reply carrying `expected_id` under one overall deadline,
    /// collecting incoming notification frames into `notifications`.
    pub(crate) fn read_reply_with_notifications(
        &mut self,
        expected_id: u64,
        limit: Duration,
        notifications: &mut Vec<serde_json::Value>,
    ) -> Result<serde_json::Value, SessionFailure> {
        let deadline = Instant::now() + limit;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(SessionFailure::Timeout);
            }
            match self.read_reply_step(expected_id, remaining, notifications) {
                Ok(reply) => return Ok(reply),
                Err(SessionFailure::Timeout) => continue,
                Err(other) => return Err(other),
            }
        }
    }

    /// The one close path.
    ///
    /// Closing stdin first lets a well-behaved child exit on EOF. Whatever is
    /// still running after `grace` is killed, then waited for, then the two
    /// reader threads are joined so no thread outlives the session. Passing a
    /// zero grace skips the polite wait, which is what the failure paths do.
    pub(crate) fn finish(&mut self, grace: Duration) {
        self.stdin.take();
        if let Some(mut child) = self.child.take() {
            if !grace.is_zero() && wait_until_exit(&mut child, grace) {
                // exited on its own after stdin closed
            } else if matches!(child.try_wait(), Ok(None)) {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
        if let Some(join) = self.stdout_join.take() {
            let _ = join.join();
        }
        if let Some(join) = self.stderr_join.take() {
            let _ = join.join();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.finish(SHUTDOWN_GRACE);
    }
}

fn classify_buffered_line(
    line: &str,
    discard_reply_ids: &mut std::collections::HashSet<u64>,
    notifications: &mut Vec<serde_json::Value>,
) -> Result<(), SessionFailure> {
    let value = serde_json::from_str::<serde_json::Value>(line.trim())
        .map_err(|_| SessionFailure::Protocol)?;
    let Some(id) = value.get("id") else {
        notifications.push(value);
        return Ok(());
    };
    if let Some(wanted) = id.as_u64() {
        if discard_reply_ids.remove(&wanted) {
            return Ok(());
        }
    }
    Err(SessionFailure::Protocol)
}

/// Wait up to `grace` for the child to exit. Returns true when it exited.
fn wait_until_exit(child: &mut Child, grace: Duration) -> bool {
    let deadline = Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {}
            Err(_) => return false,
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        thread::sleep(remaining.min(Duration::from_millis(10)));
    }
}

/// Is a process still there?
///
/// `kill -0` is the only probe. This card only ever probes children it spawned
/// itself, so `EPERM` cannot occur and exit code 1 has exactly one realistic
/// source: `ESRCH`, the pid no longer exists. A zombie still answers `kill -0`,
/// so "probe says alive" means "not reaped by `wait` yet", which is precisely
/// the semantics the orphan checks assert.
///
/// A probe that cannot run must be loud: an `Err` from launching `/bin/kill`,
/// or any exit code other than 0 or 1 (126/127 when execution is denied), is a
/// panic. Treating "cannot probe" as "gone" is what let every orphan assertion
/// pass on a host without `ps`.
#[cfg(test)]
pub(crate) fn process_is_alive(pid: u32) -> bool {
    let status = Command::new("/bin/kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match status {
        Ok(status) => match status.code() {
            Some(0) => true,
            Some(1) => false,
            other => panic!("cannot probe pid {pid}: kill -0 exited with {other:?}"),
        },
        Err(err) => panic!("cannot probe pid {pid}: {err}"),
    }
}

#[cfg(test)]
pub(crate) fn wait_until_dead(pid: u32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if !process_is_alive(pid) {
            return true;
        }
        if Instant::now() > deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::cli_spec;

    fn call(id: u64, input: &str) -> serde_json::Value {
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "call",
            "params": { "input": input },
        })
    }

    #[test]
    fn session_round_trips_one_line() {
        let mut session = Session::spawn(&cli_spec()).expect("spawn cli-fixture");
        let pid = session.pid();
        assert_ne!(pid, std::process::id(), "session must be a child process");
        session.write_message(&call(1, "hi")).expect("write");
        let reply = session
            .read_reply(1, CALL_TIMEOUT)
            .expect("one reply for id 1");
        assert_eq!(reply["id"], 1);
        assert_eq!(reply["result"]["output"], "cli:hi");
        session.finish(SHUTDOWN_GRACE);
    }

    #[test]
    fn session_drains_large_stderr() {
        let mut session = Session::spawn(&cli_spec()).expect("spawn cli-fixture");
        // One mebibyte on stderr would block the child on a full pipe if the
        // session did not drain stderr on its own thread.
        session.write_message(&call(2, "noisy")).expect("write");
        let reply = session
            .read_reply(2, CALL_TIMEOUT)
            .expect("reply after noisy");
        assert_eq!(reply["result"]["output"], "cli:noisy");
        session.finish(SHUTDOWN_GRACE);
    }

    #[test]
    fn session_reaps_child_after_call_timeout() {
        let mut session = Session::spawn(&cli_spec()).expect("spawn cli-fixture");
        let pid = session.pid();
        session.write_message(&call(3, "slow")).expect("write");
        let failure = session
            .read_reply(3, Duration::from_millis(100))
            .expect_err("slow must time out");
        assert_eq!(failure, SessionFailure::Timeout);
        session.finish(Duration::ZERO);
        assert!(wait_until_dead(pid), "pid {pid} survived a timed-out call");
    }

    #[test]
    fn session_closes_child_without_orphan() {
        let mut session = Session::spawn(&cli_spec()).expect("spawn cli-fixture");
        let pid = session.pid();
        session.finish(SHUTDOWN_GRACE);
        assert!(wait_until_dead(pid), "pid {pid} survived finish");
    }

    #[test]
    fn drop_kills_child() {
        let pid = {
            let session = Session::spawn(&cli_spec()).expect("spawn cli-fixture");
            session.pid()
        };
        assert!(wait_until_dead(pid), "pid {pid} survived drop");
    }

    #[test]
    fn drain_buffered_notifications_collects_holdback_and_lines_and_drops_discard_id() {
        let (tx, lines) = mpsc::channel();
        let mut session = Session {
            child: None,
            pid: 0,
            stdin: None,
            lines,
            stdout_join: None,
            stderr_join: None,
            discard_reply_ids: std::collections::HashSet::from([42]),
            holdback: std::collections::VecDeque::from([
                r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#.to_string(),
                r#"{"jsonrpc":"2.0","id":42,"result":{}}"#.to_string(),
            ]),
        };
        tx.send(LineEvent::Line(
            r#"{"jsonrpc":"2.0","method":"notifications/prompts/list_changed","params":{}}"#
                .to_string(),
        ))
        .unwrap();

        let drained = session
            .drain_buffered_notifications()
            .expect("valid buffered notifications");
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0]["method"], "notifications/tools/list_changed");
        assert_eq!(drained[1]["method"], "notifications/prompts/list_changed");
        assert!(!session.discard_reply_ids.contains(&42));
        assert!(session.holdback.is_empty());
    }

    #[test]
    fn drain_buffered_notifications_reports_eof_and_protocol_errors_without_skipping() {
        // 1. Malformed JSON in holdback or lines is a protocol break (not skipped).
        let (_tx1, lines1) = mpsc::channel();
        let mut bad_json = Session {
            child: None,
            pid: 0,
            stdin: None,
            lines: lines1,
            stdout_join: None,
            stderr_join: None,
            discard_reply_ids: std::collections::HashSet::new(),
            holdback: std::collections::VecDeque::from(["not-json".to_string()]),
        };
        assert_eq!(
            bad_json.drain_buffered_notifications(),
            Err(SessionFailure::Protocol)
        );

        // 2. Unregistered id-carrying frame is also a protocol break.
        let (tx2, lines2) = mpsc::channel();
        let mut unexpected_id = Session {
            child: None,
            pid: 0,
            stdin: None,
            lines: lines2,
            stdout_join: None,
            stderr_join: None,
            discard_reply_ids: std::collections::HashSet::new(),
            holdback: std::collections::VecDeque::new(),
        };
        tx2.send(LineEvent::Line(
            r#"{"jsonrpc":"2.0","id":99,"result":{}}"#.to_string(),
        ))
        .unwrap();
        assert_eq!(
            unexpected_id.drain_buffered_notifications(),
            Err(SessionFailure::Protocol)
        );

        // 3. Eof on channel surfaces as SessionFailure::Eof.
        let (tx3, lines3) = mpsc::channel();
        let mut eof_session = Session {
            child: None,
            pid: 0,
            stdin: None,
            lines: lines3,
            stdout_join: None,
            stderr_join: None,
            discard_reply_ids: std::collections::HashSet::new(),
            holdback: std::collections::VecDeque::new(),
        };
        tx3.send(LineEvent::Eof).unwrap();
        assert_eq!(
            eof_session.drain_buffered_notifications(),
            Err(SessionFailure::Eof)
        );
    }
}
