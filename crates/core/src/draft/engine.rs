//! Generation engine abstraction (SPEC-CREATE-DRAFT-001 §3.2).
//!
//! Responsible for:
//! - the api engine: secure-transport POST + SSE parse, with cancel checked
//!   at every readable line interval via the SSE sink;
//! - the CLI engine full-text framing path (placeholder + full text), shared
//!   terminal semantics with the api engine.
//!
//! The accumulated text lives in the sink (and behind it the attempt's
//! shared accumulator), not in the job's return value: the worker reads
//! `AttemptShared::text` after the job settles. Not responsible for the
//! worker thread (mod.rs owns `spawn_worker`), route registration (T2b owns
//! `dispatch.rs`), or persistence.

use std::sync::Arc;

use super::secure_transport::{validate_draft_endpoint, DraftEndpoint, DraftHttpClient};
use super::sse::{read_sse_stream, SseSink};
use super::{DraftError, DraftFrame, FrameKind, DRAFT_SSE_TIMEOUT};

/// Engine config needed to run one generation.
#[derive(Debug, Clone)]
pub enum EngineConfig {
    /// CLI engine: launch spec resolved from `adapter.config` / engine config.
    /// Draft generation runs one `tools/call`-shaped full-text exchange
    /// through the warm CLI session (R1, non-streaming).
    Cli { program: String, args: Vec<String> },
    /// API engine: OpenAI-compatible chat-completions endpoint + key.
    Api {
        base_url: String,
        model: String,
        key: Vec<u8>,
        allow_private: bool,
    },
}

/// Destination for stream frames, the cancel poll, and the accumulated text.
pub trait FrameSink {
    fn frame(&mut self, frame: DraftFrame);
    fn cancelled(&self) -> bool;
    /// Text accumulated so far (kept prefix on cancel/failure, full text on
    /// success).
    fn text(&self) -> String;
}

/// Sink writing into an [`AttemptShared`] (queue + text + cancel flag).
pub(crate) struct AttemptSink {
    shared: Arc<super::AttemptShared>,
}

impl AttemptSink {
    pub(crate) fn new(shared: Arc<super::AttemptShared>) -> Self {
        Self { shared }
    }
}

impl FrameSink for AttemptSink {
    fn frame(&mut self, frame: DraftFrame) {
        if frame.kind == FrameKind::Token {
            if let Some(text) = &frame.text {
                self.shared
                    .text
                    .lock()
                    .expect("text poisoned")
                    .push_str(text);
            }
        }
        self.shared.queue.push(frame);
    }

    fn cancelled(&self) -> bool {
        self.shared.cancel.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn text(&self) -> String {
        self.shared.text.lock().expect("text poisoned").clone()
    }
}

/// Adapter from a [`FrameSink`] to the SSE layer's [`SseSink`] (one `&mut`
/// borrow, no aliasing closures).
struct SseToFrameSink<'a> {
    inner: &'a mut dyn FrameSink,
}

impl SseSink for SseToFrameSink<'_> {
    fn frame(&mut self, frame: DraftFrame) {
        self.inner.frame(frame);
    }

    fn should_stop(&mut self) -> bool {
        self.inner.cancelled()
    }
}

/// Run one generation attempt against the configured engine, streaming
/// frames into `sink`. The full text is readable via `sink.text()`.
pub fn run_generation(
    config: &EngineConfig,
    prompt: &str,
    sink: &mut dyn FrameSink,
) -> Result<(), DraftError> {
    match config {
        EngineConfig::Api {
            base_url,
            model,
            key,
            allow_private,
        } => run_api_generation(base_url, model, key, *allow_private, prompt, sink),
        EngineConfig::Cli { .. } => {
            // The CLI engine runs through the adapter supervisor behind the
            // dispatch layer (T2b wiring); the worker receives the full text
            // through `run_cli_full_text`.
            Err(DraftError::EngineCold(
                "CLI engine must be invoked through the dispatch session layer".into(),
            ))
        }
    }
}

/// API engine: one SSE POST through the SSRF-gated transport. Frames (token /
/// thinking / progress with `finish_reason`) flow into the sink as parsed.
fn run_api_generation(
    base_url: &str,
    model: &str,
    key: &[u8],
    allow_private: bool,
    prompt: &str,
    sink: &mut dyn FrameSink,
) -> Result<(), DraftError> {
    // CV-141 keyless local route: an empty key is allowed only for a
    // loopback endpoint, and a stored key is never sent to loopback
    // (forced empty here as defence in depth, whatever the caller
    // passed). Remote endpoints keep requiring a key exactly as before.
    let keyless = crate::engine::ollama_local::is_keyless_loopback_endpoint(base_url);
    if key.is_empty() && !keyless {
        return Err(DraftError::EngineCold("Engine key is not set".into()));
    }
    let effective_key: &[u8] = if keyless { &[] } else { key };
    let request_url = if keyless {
        crate::engine::ollama_local::keyless_chat_completions_url(base_url)
            .unwrap_or_else(|| base_url.to_string())
    } else {
        base_url.to_string()
    };
    let endpoint: DraftEndpoint =
        validate_draft_endpoint(&request_url, allow_private).map_err(DraftError::InvalidParam)?;
    let client = DraftHttpClient::new(endpoint);
    let key_str = String::from_utf8_lossy(effective_key).to_string();
    let body = serde_json::json!({
        "model": model,
        "stream": true,
        "messages": [{ "role": "user", "content": prompt }],
    });

    client.post_sse(&body, &key_str, DRAFT_SSE_TIMEOUT, &mut |reader| {
        let mut sse = SseToFrameSink { inner: sink };
        read_sse_stream(reader, &mut sse).map_err(|err| DraftError::Peer(err.to_string()))
    })?;

    if sink.cancelled() {
        return Err(DraftError::Cancelled);
    }
    if sink.text().is_empty() {
        return Err(DraftError::Peer("Engine returned no content".into()));
    }
    Ok(())
}

/// CLI engine full-text path: the caller (dispatch wiring, T2b) invokes the
/// warm CLI session and hands the complete output here; this function only
/// frames it so both engines share one terminal state machine. Cancellation
/// before/after the full-text frame settles as cancelled with the kept chars.
pub fn run_cli_full_text(full_text: String, sink: &mut dyn FrameSink) -> Result<(), DraftError> {
    if sink.cancelled() {
        return Err(DraftError::Cancelled);
    }
    sink.frame(DraftFrame {
        kind: FrameKind::Token,
        text: Some(full_text),
        finish: Some("stop".into()),
    });
    if sink.cancelled() {
        return Err(DraftError::Cancelled);
    }
    Ok(())
}

/// Emit the CLI "生成中" placeholder frame (§3.6: ≤1s first progress for the
/// non-streaming engine). The caller enqueues it before the blocking call.
pub fn cli_placeholder_frame() -> DraftFrame {
    DraftFrame {
        kind: FrameKind::Progress,
        text: Some("Generating".into()),
        finish: None,
    }
}
