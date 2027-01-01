//! Draft generation: engine abstraction, worker, bounded queue, cancel
//! (SPEC-CREATE-DRAFT-001 §3.2/§3.4).
//!
//! Responsible for:
//! - the per-attempt [`DraftRequest`] → [`DraftOutcome`] state machine with
//!   exactly one terminal state per attempt (§3.4);
//! - one bounded `std::thread` worker per in-flight generate (0 tokio);
//! - the 256-cap bounded FIFO frame queue (CV-16: drop oldest + `excess`);
//! - cancel via `AtomicBool` checked at every readable point (SSE line
//!   interval / CLI poll), isolated per `requestId + attemptId`;
//! - retry idempotency: same `requestId` re-sent = new attempt; concurrent
//!   duplicate `requestId` = first wins, others `-32602`;
//! - persona inline prefix (AC-DRG-7: prompt-only, never a global md write).
//!
//! Not responsible for route registration (T2b owns `dispatch.rs`) or draft
//! persistence (the store crate owns the table; callers wire records in).

pub mod engine;
pub mod media;
pub mod output_contract;
pub mod secure_transport;
pub mod sse;

use crevv_store::{DraftArtifact, DraftForm};

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Frame queue capacity (CV-16 discipline). Above this, oldest frames drop.
pub const QUEUE_CAP: usize = 256;
/// Single CLI attempt budget (matches API timeout for real non-interactive CLIs).
pub const DRAFT_CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// Single api SSE attempt budget.
pub const DRAFT_SSE_TIMEOUT: Duration = Duration::from_secs(120);

/// Why a generation attempt failed. Error strings are Chinese UI hints; none
/// ever embed key material or URL credentials (AC-DRG-3 canary surface).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DraftError {
    /// Malformed params (`-32602` face).
    #[error("{0}")]
    InvalidParam(String),
    /// Engine cold start / local failure (`-32000` face).
    #[error("{0}")]
    EngineCold(String),
    /// Peer protocol / network failure (`-32003` face).
    #[error("{0}")]
    Peer(String),
    /// Network-level failure (`-32003` face; distinct from protocol text).
    #[error("Engine network error")]
    Network,
    /// The configured key was rejected by the peer (401/403; `-32003` face,
    /// message carries zero key material).
    #[error("Engine rejected the API key (401/403). Check engine.secret.set")]
    AuthFailed,
    /// The attempt was cancelled by the user.
    #[error("Generation cancelled")]
    Cancelled,
}

/// Stream frame kinds surfaced to the UI (`crevv://draft` payload contract).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    Token,
    Thinking,
    Progress,
}

impl FrameKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FrameKind::Token => "token",
            FrameKind::Thinking => "thinking",
            FrameKind::Progress => "progress",
        }
    }
}

/// One queued progress frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftFrame {
    pub kind: FrameKind,
    pub text: Option<String>,
    pub finish: Option<String>,
}

/// Generation terminal states (§3.4; `finish` extends with `cancelled`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DraftState {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl DraftState {
    pub fn as_str(self) -> &'static str {
        match self {
            DraftState::Queued => "queued",
            DraftState::Running => "running",
            DraftState::Succeeded => "succeeded",
            DraftState::Failed => "failed",
            DraftState::Cancelled => "cancelled",
        }
    }
}

/// One generation request, validated before any thread spawns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftRequest {
    pub request_id: u64,
    /// `"cli"` or `"api"`.
    pub engine: String,
    pub engine_id: String,
    pub one_liner: String,
    pub persona: Option<String>,
    pub form: DraftForm,
    pub source_node_id: Option<String>,
    pub upstream_refs: Vec<media::UpstreamRef>,
}

/// Terminal result of one attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftOutcome {
    pub state: DraftState,
    /// Accumulated generated text (kept on failure/cancel per B5).
    pub text: String,
    /// On cancel: the kept prefix length (`keptChars`).
    pub kept_chars: usize,
    /// On failure: the Chinese UI hint (zero credentials).
    pub error: Option<String>,
    pub form: DraftForm,
    pub artifacts: Vec<DraftArtifact>,
}

/// The bounded FIFO: 256 cap, drop-oldest with an `excess` counter (CV-16).
#[derive(Debug)]
pub struct BoundedFrameQueue {
    cap: usize,
    frames: Mutex<Vec<DraftFrame>>,
    excess: AtomicU64,
    closed: AtomicBool,
}

impl Default for BoundedFrameQueue {
    fn default() -> Self {
        Self::with_cap(QUEUE_CAP)
    }
}

impl BoundedFrameQueue {
    pub fn with_cap(cap: usize) -> Self {
        Self {
            cap,
            frames: Mutex::new(Vec::with_capacity(cap)),
            excess: AtomicU64::new(0),
            closed: AtomicBool::new(false),
        }
    }

    /// Push one frame; when at capacity, drop the oldest and count `excess`.
    pub fn push(&self, frame: DraftFrame) {
        let mut frames = self.frames.lock().expect("queue poisoned");
        if frames.len() >= self.cap {
            frames.remove(0);
            self.excess.fetch_add(1, Ordering::SeqCst);
        }
        frames.push(frame);
    }

    /// Drain all buffered frames (pull-drain shape of `draft.progress`).
    pub fn drain(&self) -> (Vec<DraftFrame>, u64) {
        let mut frames = self.frames.lock().expect("queue poisoned");
        let drained = std::mem::take(&mut *frames);
        let excess = self.excess.swap(0, Ordering::SeqCst);
        (drained, excess)
    }

    pub fn len(&self) -> usize {
        self.frames.lock().expect("queue poisoned").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

/// Cancel flag + shared per-attempt state, handed to the worker thread.
/// Opaque outside this module: access goes through `DraftRegistry` and the
/// engine's `AttemptSink`.
#[derive(Debug)]
pub(crate) struct AttemptShared {
    cancel: AtomicBool,
    queue: Arc<BoundedFrameQueue>,
    text: Mutex<String>,
    form: DraftForm,
    artifacts: Mutex<Vec<DraftArtifact>>,
}

impl AttemptShared {
    pub(crate) fn with_form(form: DraftForm) -> Self {
        Self {
            cancel: AtomicBool::new(false),
            queue: Arc::new(BoundedFrameQueue::default()),
            text: Mutex::new(String::new()),
            form,
            artifacts: Mutex::new(Vec::new()),
        }
    }

    pub(crate) fn form(&self) -> DraftForm {
        self.form
    }

    pub(crate) fn set_artifacts(&self, items: Vec<DraftArtifact>) {
        *self.artifacts.lock().expect("artifacts poisoned") = items;
    }

    pub(crate) fn artifacts_snapshot(&self) -> Vec<DraftArtifact> {
        self.artifacts.lock().expect("artifacts poisoned").clone()
    }

    /// The bounded frame queue arc, kept by the dispatch layer so progress
    /// stays readable after the registry removes a finished attempt.
    pub(crate) fn queue(&self) -> Arc<BoundedFrameQueue> {
        Arc::clone(&self.queue)
    }

    /// Enqueue a frame without accumulating its text as generated content.
    /// Used for the CLI "生成中" placeholder, which is UI status only.
    pub(crate) fn push_queue_frame(&self, frame: DraftFrame) {
        self.queue.push(frame);
    }

    pub(crate) fn text_snapshot(&self) -> String {
        self.text.lock().expect("text poisoned").clone()
    }

    pub(crate) fn text_chars(&self) -> usize {
        self.text.lock().expect("text poisoned").chars().count()
    }

    pub(crate) fn request_cancel(&self) -> bool {
        !self.cancel.swap(true, Ordering::SeqCst)
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

/// Outcome of a cancel call on a registered attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelOutcome {
    /// The flag flipped on this call (first cancel).
    CancelledNow,
    /// Already cancelled before (idempotent repeat).
    AlreadyCancelled,
    /// No in-flight attempt with this requestId.
    Unknown,
}

/// Registry of in-flight and finished attempts, keyed by `requestId`.
/// Enforces retry idempotency (§3.4): concurrent duplicate `requestId` →
/// first wins; re-sent after a terminal state = a fresh attempt.
#[derive(Debug, Default)]
pub struct DraftRegistry {
    inner: Mutex<HashMap<u64, Arc<AttemptShared>>>,
    next_attempt: AtomicU64,
}

impl DraftRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a new attempt for `request_id`. Errors `-32602` when the same
    /// `requestId` is already running (concurrent duplicate).
    pub fn begin_attempt(&self, request_id: u64) -> Result<u64, DraftError> {
        self.begin_attempt_with_form(request_id, DraftForm::Text)
    }

    pub fn begin_attempt_with_form(
        &self,
        request_id: u64,
        form: DraftForm,
    ) -> Result<u64, DraftError> {
        let mut inner = self.inner.lock().expect("registry poisoned");
        if inner.contains_key(&request_id) {
            return Err(DraftError::InvalidParam(format!(
                "requestId {request_id} is already generating; do not submit a duplicate"
            )));
        }
        let attempt_id = self.next_attempt.fetch_add(1, Ordering::SeqCst) + 1;
        inner.insert(request_id, Arc::new(AttemptShared::with_form(form)));
        Ok(attempt_id)
    }

    /// The shared state of an in-flight attempt, if any.
    pub(crate) fn attempt(&self, request_id: u64) -> Option<Arc<AttemptShared>> {
        self.inner
            .lock()
            .expect("registry poisoned")
            .get(&request_id)
            .cloned()
    }

    /// Set the cancel flag for an in-flight attempt. Idempotent: repeating a
    /// cancel reports `AlreadyCancelled`; unknown requestIds report
    /// `Unknown` (never an error face).
    pub fn cancel(&self, request_id: u64) -> CancelOutcome {
        let attempt = {
            let inner = self.inner.lock().expect("registry poisoned");
            inner.get(&request_id).cloned()
        };
        let Some(attempt) = attempt else {
            return CancelOutcome::Unknown;
        };
        if attempt.cancel.swap(true, Ordering::SeqCst) {
            CancelOutcome::AlreadyCancelled
        } else {
            CancelOutcome::CancelledNow
        }
    }

    /// The kept-chars count of an in-flight attempt's accumulated text
    /// (`keptChars` for `draft.cancel`).
    pub fn kept_chars(&self, request_id: u64) -> Option<usize> {
        let attempt = {
            let inner = self.inner.lock().expect("registry poisoned");
            inner.get(&request_id).cloned()
        }?;
        let text = attempt.text.lock().expect("text poisoned");
        Some(text.chars().count())
    }

    /// Finish an attempt: remove it from the in-flight map and return its
    /// shared state for the terminal record.
    pub(crate) fn finish_attempt(&self, request_id: u64) -> Option<Arc<AttemptShared>> {
        self.inner
            .lock()
            .expect("registry poisoned")
            .remove(&request_id)
    }

    /// Whether any draft generation attempt is currently registered in flight.
    pub fn has_in_flight(&self) -> bool {
        !self.inner.lock().expect("registry poisoned").is_empty()
    }
}

/// Build the user prompt from the one-liner and optional persona. The
/// persona is an *inline prefix* on the prompt itself (AC-DRG-7): no global
/// md file is read or written, ever.
pub fn build_prompt(one_liner: &str, persona: Option<&str>) -> String {
    match persona {
        Some(p) if !p.trim().is_empty() => format!("{}\n\n{}", p.trim(), one_liner),
        _ => one_liner.to_string(),
    }
}

/// Validate a [`DraftRequest`] shape before spawning anything.
pub fn validate_request(request: &DraftRequest) -> Result<(), DraftError> {
    if request.engine != "cli" && request.engine != "api" {
        return Err(DraftError::InvalidParam(format!(
            "engine must be cli or api, got `{}`",
            request.engine
        )));
    }
    if request.engine_id.trim().is_empty() {
        return Err(DraftError::InvalidParam("engineId cannot be empty".into()));
    }
    if request.one_liner.trim().is_empty() {
        return Err(DraftError::InvalidParam("oneLiner cannot be empty".into()));
    }
    Ok(())
}

/// Terminal record of a finished attempt, read by the dispatch layer (T2b)
/// to persist the draft row and answer `draft.status`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptTerminal {
    pub request_id: u64,
    pub attempt_id: u64,
    pub state: DraftState,
    pub text: String,
    pub kept_chars: usize,
    pub error: Option<String>,
    pub form: DraftForm,
    pub artifacts: Vec<DraftArtifact>,
}

/// Spawn the worker thread for one attempt (§3.2: one bounded `std::thread`
/// per in-flight generate; 0 tokio). The thread runs `job`, streams frames
/// into the attempt's bounded queue, and settles exactly one terminal state
/// into `terminal_out`. Cancel is honored between the job's readable points;
/// the job itself must return promptly once its sink reports cancelled.
pub(crate) fn spawn_worker(
    registry: Arc<DraftRegistry>,
    request_id: u64,
    attempt_id: u64,
    shared: Arc<AttemptShared>,
    terminal_out: Arc<Mutex<Option<AttemptTerminal>>>,
    job: impl FnOnce(&mut dyn crate::draft::engine::FrameSink) -> Result<(), DraftError>
        + Send
        + 'static,
) -> std::thread::JoinHandle<()> {
    spawn_worker_with_settle(
        registry,
        request_id,
        attempt_id,
        shared,
        terminal_out,
        job,
        |_terminal| {},
    )
}

/// Same worker, with a settle hook the dispatch layer uses to persist the
/// draft row before the terminal becomes observable. The hook runs on the
/// worker thread after the job returns and before the terminal frame/slot
/// are published, so `draft.progress`/`draft.status` never expose a settled
/// attempt before its draft row is final.
pub(crate) fn spawn_worker_with_settle(
    registry: Arc<DraftRegistry>,
    request_id: u64,
    attempt_id: u64,
    shared: Arc<AttemptShared>,
    terminal_out: Arc<Mutex<Option<AttemptTerminal>>>,
    job: impl FnOnce(&mut dyn crate::draft::engine::FrameSink) -> Result<(), DraftError>
        + Send
        + 'static,
    on_settle: impl FnOnce(&AttemptTerminal) + Send + 'static,
) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name(format!("draft-{request_id}-{attempt_id}"))
        .spawn(move || {
            let mut sink = crate::draft::engine::AttemptSink::new(Arc::clone(&shared));
            let result = job(&mut sink);
            let raw_text = crate::draft::engine::FrameSink::text(&sink);
            let cancelled = shared.cancel.load(Ordering::SeqCst);
            let (state, error) = match result {
                Err(DraftError::Cancelled) => (DraftState::Cancelled, None),
                Ok(()) if cancelled => (DraftState::Cancelled, None),
                Ok(()) => (DraftState::Succeeded, None),
                Err(_err) if cancelled => (DraftState::Cancelled, None),
                Err(err) => (DraftState::Failed, Some(err.to_string())),
            };
            // Re-check cancellation right before committing terminal artifacts:
            // cancelled or failed attempts never carry persisted artifacts.
            let artifacts = if state == DraftState::Succeeded && !shared.is_cancelled() {
                shared.artifacts_snapshot()
            } else {
                shared.set_artifacts(Vec::new());
                Vec::new()
            };
            // CV-133 single-point clean: succeeded text-form copy is cleaned
            // once here, before on_settle persists it and before the terminal
            // is published, so terminal text == stored text == UI final text.
            // Media forms and failed/cancelled partials are untouched.
            let text = if state == DraftState::Succeeded && !shared.form().is_media() {
                output_contract::clean_generated_output(&raw_text)
            } else {
                raw_text
            };
            let kept_chars = text.chars().count();
            let terminal = AttemptTerminal {
                request_id,
                attempt_id,
                state,
                text,
                kept_chars,
                error,
                form: shared.form(),
                artifacts,
            };
            // Persist the draft row before any reader can observe settle.
            on_settle(&terminal);
            // Terminal frame into the queue so the drain sees the settle, and
            // remove the attempt from the registry so a retry of the same
            // requestId starts a fresh attempt.
            shared.queue.push(DraftFrame {
                kind: crate::draft::FrameKind::Progress,
                text: None,
                finish: Some(state.as_str().to_string()),
            });
            shared.queue.close();
            registry.finish_attempt(request_id);
            *terminal_out.lock().expect("terminal poisoned") = Some(terminal);
        })
        .expect("spawn draft worker")
}

/// A finished attempt's shared terminal slot (read by tests and T2b wiring).
pub type TerminalSlot = Arc<Mutex<Option<AttemptTerminal>>>;

/// What `spawn_generation_worker` hands back on success.
pub struct WorkerLaunch {
    pub attempt_id: u64,
    pub handle: std::thread::JoinHandle<()>,
    pub terminal: TerminalSlot,
}

/// Public re-entry for tests and T2b wiring: register an attempt and spawn
/// its worker.
pub fn spawn_generation_worker(
    request_id: u64,
    registry: &Arc<DraftRegistry>,
    job: impl FnOnce(&mut dyn crate::draft::engine::FrameSink) -> Result<(), DraftError>
        + Send
        + 'static,
) -> Result<WorkerLaunch, DraftError> {
    let attempt_id = registry.begin_attempt(request_id)?;
    let shared = registry
        .attempt(request_id)
        .expect("attempt must be present right after begin_attempt");
    let terminal: TerminalSlot = Arc::new(Mutex::new(None));
    let handle = spawn_worker(
        Arc::clone(registry),
        request_id,
        attempt_id,
        shared,
        Arc::clone(&terminal),
        job,
    );
    Ok(WorkerLaunch {
        attempt_id,
        handle,
        terminal,
    })
}

#[cfg(test)]
mod tests;
