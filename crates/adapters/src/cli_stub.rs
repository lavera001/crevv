//! Synthetic CLI session.
//!
//! Responsible for starting one in-process stand-in and sending later calls
//! to that same stand-in.
//!
//! Not responsible for launching a user-installed CLI, reading credentials,
//! or talking to the network.
//!
//! The stand-in is a thread, not a shell and not a configured user program.
//! Startup happens in `ensure_started`. `invoke` refuses to run until that
//! has happened, so a caller can time a warm call without including startup.

use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

use crate::{AdapterError, AdapterKind, SessionStats};

enum WorkerCmd {
    Call {
        input: String,
        reply: Sender<WorkerReply>,
    },
    Stop,
}

struct WorkerReply {
    session_id: u64,
    calls: u64,
    output: String,
}

pub struct CliStub {
    session_id: u64,
    establishments: u64,
    calls: u64,
    tx: Option<Sender<WorkerCmd>>,
    join: Option<JoinHandle<()>>,
}

impl CliStub {
    pub fn new() -> Self {
        Self {
            session_id: 0,
            establishments: 0,
            calls: 0,
            tx: None,
            join: None,
        }
    }

    pub fn snapshot(&self) -> SessionStats {
        SessionStats {
            kind: AdapterKind::Cli,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: self.tx.is_some(),
            output: String::new(),
        }
    }

    /// Start the stand-in once. Later calls keep the same thread and id.
    pub fn ensure_started(&mut self) -> Result<(), AdapterError> {
        if self.tx.is_some() {
            return Ok(());
        }
        let session_id = crate::next_session_id();
        let (tx, rx) = mpsc::channel();
        let join = thread::Builder::new()
            .name("crevv-cli-stub".into())
            .spawn(move || cli_worker(session_id, rx))
            .map_err(|_| AdapterError::CliStopped)?;
        self.session_id = session_id;
        self.establishments = 1;
        self.tx = Some(tx);
        self.join = Some(join);
        Ok(())
    }

    /// Send one call to the already-started stand-in.
    ///
    /// Does not start a session. The call count is the worker's own count, so
    /// a restarted thread would show up as a new session id and a reset count.
    pub fn invoke(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        let tx = self.tx.as_ref().ok_or(AdapterError::CliCold)?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WorkerCmd::Call {
            input: input.to_string(),
            reply: reply_tx,
        })
        .map_err(|_| AdapterError::CliStopped)?;
        let reply = reply_rx.recv().map_err(|_| AdapterError::CliStopped)?;
        self.calls = reply.calls;
        Ok(SessionStats {
            kind: AdapterKind::Cli,
            session_id: reply.session_id,
            establishments: self.establishments,
            calls: reply.calls,
            warm: true,
            output: reply.output,
        })
    }
}

impl Default for CliStub {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for CliStub {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(WorkerCmd::Stop);
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn cli_worker(session_id: u64, rx: Receiver<WorkerCmd>) {
    let mut calls = 0u64;
    while let Ok(cmd) = rx.recv() {
        match cmd {
            WorkerCmd::Stop => break,
            WorkerCmd::Call { input, reply } => {
                calls += 1;
                let _ = reply.send(WorkerReply {
                    session_id,
                    calls,
                    output: format!("cli:{input}"),
                });
            }
        }
    }
}
