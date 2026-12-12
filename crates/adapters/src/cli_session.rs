//! CLI session: one child process, one request line in, one reply line out.
//!
//! Responsible for starting the configured program once, reusing the same
//! child for every later call, counting establishments and calls, exposing
//! the child's pid, and reclaiming the child when a call times out, breaks
//! protocol or hits end of file.
//!
//! Not responsible for which program to run (the caller supplies a
//! `LaunchSpec`), for any third-party CLI's private call format, or for
//! deciding when the process should exit.
//!
//! The wire format is this product's own line protocol:
//!
//! ```text
//! {"jsonrpc":"2.0","id":1,"method":"call","params":{"input":"hi"}}
//! {"jsonrpc":"2.0","id":1,"result":{"output":"cli:hi"}}
//! ```

use std::time::Duration;

use crate::session::{LaunchSpec, Session, SessionLimits};
use crate::{AdapterError, AdapterKind, SessionStats};

pub(crate) struct CliSession {
    launch: Option<LaunchSpec>,
    limits: SessionLimits,
    session_id: u64,
    establishments: u64,
    calls: u64,
    pid: Option<u32>,
    session: Option<Session>,
}

impl CliSession {
    pub(crate) fn new(launch: Option<LaunchSpec>, limits: SessionLimits) -> Self {
        Self {
            launch,
            limits,
            session_id: 0,
            establishments: 0,
            calls: 0,
            pid: None,
            session: None,
        }
    }

    pub(crate) fn snapshot(&self) -> SessionStats {
        SessionStats {
            kind: AdapterKind::Cli,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: self.session.is_some(),
            output: String::new(),
            pid: self.pid,
            era: None,
            protocol_version: None,
        }
    }

    /// Start the configured program once. Later calls keep the same child.
    ///
    /// Without a configured launcher nothing is spawned: the caller is told
    /// the session is cold and no counter moves.
    pub(crate) fn ensure_started(&mut self) -> Result<(), AdapterError> {
        if self.session.is_some() {
            return Ok(());
        }
        let Some(spec) = self.launch.clone() else {
            return Err(AdapterError::CliCold);
        };
        match Session::spawn(&spec) {
            Ok(session) => {
                self.session_id = crate::next_session_id();
                self.establishments += 1;
                self.pid = Some(session.pid());
                self.session = Some(session);
                Ok(())
            }
            Err(_) => Err(AdapterError::CliCold),
        }
    }

    /// Send one call to the already-started child.
    pub(crate) fn invoke(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        let Some(session) = self.session.as_mut() else {
            return Err(AdapterError::CliCold);
        };
        let id = crate::next_session_id();
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "call",
            "params": { "input": input },
        });
        let reply = match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => reply,
            Err(_) => {
                self.reap();
                return Err(AdapterError::CliStopped);
            }
        };
        self.calls += 1;
        Ok(SessionStats {
            kind: AdapterKind::Cli,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: true,
            output: output_of(&reply),
            pid: self.pid,
            era: None,
            protocol_version: None,
        })
    }

    /// Close the session: the child is closed, killed if it lingers, and
    /// joined. The old session id stays visible; the next ensure rebuilds.
    pub(crate) fn close(&mut self) {
        if let Some(mut session) = self.session.take() {
            session.finish(self.limits.shutdown);
        }
        self.pid = None;
    }

    fn reap(&mut self) {
        if let Some(mut session) = self.session.take() {
            session.finish(Duration::ZERO);
        }
        self.pid = None;
    }
}

impl Drop for CliSession {
    fn drop(&mut self) {
        self.close();
    }
}

fn output_of(reply: &serde_json::Value) -> String {
    reply
        .get("result")
        .and_then(|result| result.get("output"))
        .and_then(|value| value.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| serde_json::to_string(reply).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{cli_spec_with, unique_pid_path, wait_for_pid_file};

    fn spec(tag: &str) -> (LaunchSpec, std::path::PathBuf) {
        let path = unique_pid_path(tag);
        let spec = cli_spec_with(&[("CLI_FIXTURE_PID_FILE", path.to_str().unwrap())]);
        (spec, path)
    }

    fn limits(call: Duration) -> SessionLimits {
        SessionLimits {
            probe: Duration::from_millis(200),
            call,
            shutdown: Duration::from_secs(2),
        }
    }

    #[test]
    fn cli_reuses_same_child_pid() {
        let (launch, pid_file) = spec("reuse");
        let mut cli = CliSession::new(Some(launch), SessionLimits::default());
        assert!(!cli.snapshot().warm);
        cli.ensure_started().unwrap();
        cli.ensure_started().unwrap();
        let first = cli.invoke("one").unwrap();
        let second = cli.invoke("two").unwrap();

        let reported = wait_for_pid_file(&pid_file);
        assert_ne!(reported, 0);
        assert_eq!(first.pid, Some(reported));
        assert_eq!(second.pid, Some(reported));
        assert_ne!(reported, std::process::id(), "not an in-process thread");
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(second.establishments, 1);
        assert_eq!(first.calls, 1);
        assert_eq!(second.calls, 2);
        assert_eq!(second.output, "cli:two");
        assert!(second.warm);
        assert_eq!(cli.snapshot().calls, 2);
        assert_eq!(cli.snapshot().establishments, 1);
    }

    #[test]
    fn cli_rejects_cold_call() {
        let (launch, _pid_file) = spec("cold");
        let mut cli = CliSession::new(Some(launch), SessionLimits::default());
        let cold = cli.invoke("nope").unwrap_err();
        assert_eq!(cold, AdapterError::CliCold);
        let snapshot = cli.snapshot();
        assert_eq!(snapshot.establishments, 0);
        assert_eq!(snapshot.calls, 0);
        assert_eq!(snapshot.pid, None);
        assert!(!snapshot.warm);
    }

    #[test]
    fn cli_reports_cold_without_a_launcher() {
        let mut cli = CliSession::new(None, SessionLimits::default());
        assert_eq!(cli.ensure_started().unwrap_err(), AdapterError::CliCold);
        assert_eq!(cli.invoke("nope").unwrap_err(), AdapterError::CliCold);
        assert_eq!(cli.snapshot().establishments, 0);
        assert_eq!(cli.snapshot().pid, None);
    }

    #[test]
    fn cli_recovers_after_child_exit() {
        let (launch, _pid_file) = spec("exit");
        let mut cli = CliSession::new(Some(launch), SessionLimits::default());
        cli.ensure_started().unwrap();
        let first = cli.invoke("one").unwrap();

        let stopped = cli.invoke("die").unwrap_err();
        assert_eq!(stopped, AdapterError::CliStopped);
        assert!(!cli.snapshot().warm);

        cli.ensure_started().unwrap();
        let rebuilt = cli.invoke("again").unwrap();
        assert_eq!(cli.snapshot().establishments, 2);
        assert_eq!(rebuilt.establishments, 2);
        assert_ne!(rebuilt.session_id, first.session_id);
        assert_eq!(rebuilt.output, "cli:again");
        assert!(rebuilt.warm);
    }

    #[test]
    fn cli_recovers_after_call_timeout() {
        let (launch, _pid_file) = spec("timeout");
        // The one second budget below exists to force the timeout, and a call
        // that is expected to fail does not care how quickly the child gets
        // scheduled. The rebuilt session then runs on the product call budget:
        // what this case proves is that a timed-out session can be replaced,
        // not how fast a fresh child reaches its first reply.
        let mut cli = CliSession::new(Some(launch), limits(Duration::from_millis(1000)));
        cli.ensure_started().unwrap();
        let stuck_pid = cli.snapshot().pid.expect("pid after ensure");

        let stopped = cli.invoke("slow").unwrap_err();
        assert_eq!(stopped, AdapterError::CliStopped);
        assert!(crate::session::wait_until_dead(stuck_pid));
        assert_eq!(cli.snapshot().pid, None);

        cli.limits.call = crate::session::CALL_TIMEOUT;
        cli.ensure_started().unwrap();
        let rebuilt = cli.invoke("again").unwrap();
        assert_eq!(cli.snapshot().establishments, 2);
        assert_eq!(rebuilt.output, "cli:again");
        assert!(rebuilt.warm);
    }

    #[test]
    fn cli_close_kills_the_child() {
        let (launch, _pid_file) = spec("close");
        let mut cli = CliSession::new(Some(launch), SessionLimits::default());
        cli.ensure_started().unwrap();
        let pid = cli.snapshot().pid.expect("pid after ensure");
        cli.close();
        assert!(crate::session::wait_until_dead(pid));
        assert!(!cli.snapshot().warm);
        assert_eq!(cli.snapshot().pid, None);
    }
}
