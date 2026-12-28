//! SSE line parsing for api-engine draft generation (SPEC-CREATE-DRAFT-001
//! §3.2 引擎②).
//!
//! Responsible for turning one OpenAI-compatible `text/event-stream` body
//! into [`DraftFrame`]s: `data:` payload accumulation, blank-line flush,
//! `event:`/`id:`/`retry:` control fields recognized but never surfaced,
//! `[DONE]` sentinel, and the 8 MiB cumulative body cap.
//!
//! Not responsible for transport (the api engine owns the ureq response) or
//! for state transitions (the worker owns those).

use std::io::BufRead;

use super::{DraftFrame, FrameKind};

/// Why SSE parsing stopped. Network/peer failures map to the `-32003` face;
/// size violations likewise (the peer sent too much).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SseError {
    #[error("Engine connection closed")]
    ConnectionClosed,
    #[error("Engine response exceeded size limit")]
    TooLarge,
    #[error("Malformed engine response")]
    Malformed,
}

/// Cumulative SSE body cap (SPEC §3.2: 8 MiB, same as the MCP transport).
pub const SSE_MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Incremental SSE parser. Feed lines as read; frames come out per event.
#[derive(Debug, Default)]
pub(crate) struct SseParser {
    data_lines: Vec<String>,
    total_bytes: usize,
    done: bool,
}

impl SseParser {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Whether the parser has seen the `[DONE]` sentinel.
    pub(crate) fn done(&self) -> bool {
        self.done
    }

    /// Account one raw line (before interpretation) against the body cap.
    fn account(&mut self, line: &str) -> Result<(), SseError> {
        self.total_bytes += line.len() + 1;
        if self.total_bytes > SSE_MAX_BODY_BYTES {
            return Err(SseError::TooLarge);
        }
        Ok(())
    }

    /// Feed one raw line (without trailing newline). Returns the completed
    /// event's frames on a blank-line flush, else an empty vec.
    pub(crate) fn feed_line(&mut self, raw: &str) -> Result<Vec<DraftFrame>, SseError> {
        self.account(raw)?;
        let trimmed = raw.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            return self.flush_event();
        }
        // Comment / keep-alive heartbeats.
        if trimmed.starts_with(':') {
            return Ok(Vec::new());
        }
        if let Some(rest) = trimmed.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            self.data_lines.push(payload.to_string());
        }
        // `event:`, `id:`, `retry:` control framing only; never surfaced.
        Ok(Vec::new())
    }

    /// Flush the accumulated `data:` lines as one event.
    fn flush_event(&mut self) -> Result<Vec<DraftFrame>, SseError> {
        let payload = self.data_lines.join("\n");
        self.data_lines.clear();
        if payload.trim().is_empty() {
            return Ok(Vec::new());
        }
        if payload.trim() == "[DONE]" {
            self.done = true;
            return Ok(Vec::new());
        }
        let value: serde_json::Value =
            serde_json::from_str(&payload).map_err(|_| SseError::Malformed)?;
        Ok(frames_from_chunk(&value))
    }
}

/// Extract frames from one OpenAI-compatible `chat.completion.chunk` JSON.
/// `content` deltas become token frames; `reasoning_content` deltas (the
/// de-facto reasoning extension) become thinking frames; `finish_reason`
/// attaches to the last frame of the event. Unknown shapes are ignored
/// (progress-carrying extensions may interleave) rather than fatal.
pub(crate) fn frames_from_chunk(value: &serde_json::Value) -> Vec<DraftFrame> {
    let mut frames = Vec::new();
    let Some(choices) = value.get("choices").and_then(|c| c.as_array()) else {
        return frames;
    };
    let finish = choices
        .first()
        .and_then(|c| c.get("finish_reason"))
        .and_then(|f| f.as_str())
        .map(str::to_string);
    let Some(delta) = choices.first().and_then(|c| c.get("delta")) else {
        if let Some(finish) = finish {
            frames.push(DraftFrame {
                kind: FrameKind::Progress,
                text: None,
                finish: Some(finish),
            });
        }
        return frames;
    };
    if let Some(reasoning) = delta.get("reasoning_content").and_then(|r| r.as_str()) {
        if !reasoning.is_empty() {
            frames.push(DraftFrame {
                kind: FrameKind::Thinking,
                text: Some(reasoning.to_string()),
                finish: None,
            });
        }
    }
    if let Some(content) = delta.get("content").and_then(|c| c.as_str()) {
        if !content.is_empty() {
            frames.push(DraftFrame {
                kind: FrameKind::Token,
                text: Some(content.to_string()),
                finish: None,
            });
        }
    }
    if let Some(finish) = finish {
        match frames.last_mut() {
            Some(last) => last.finish = Some(finish),
            None => frames.push(DraftFrame {
                kind: FrameKind::Progress,
                text: None,
                finish: Some(finish),
            }),
        }
    }
    frames
}

/// Destination for parsed frames plus the cancel poll, as one object so a
/// single `&mut` borrow covers both (no aliasing closures).
pub(crate) trait SseSink {
    fn frame(&mut self, frame: DraftFrame);
    /// Poll between lines; `true` stops the stream (cancel).
    fn should_stop(&mut self) -> bool;
}

/// Read a whole SSE body to frames, invoking `sink.frame` per frame. Stops on
/// `[DONE]`, stream end, cap violation, malformed data, or cancel. The
/// cancel poll runs after each line is processed.
pub(crate) fn read_sse_stream(
    reader: &mut dyn BufRead,
    sink: &mut dyn SseSink,
) -> Result<(), SseError> {
    let mut parser = SseParser::new();
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|_| SseError::ConnectionClosed)?;
        if read == 0 {
            // Stream ended without [DONE]; flush a trailing event if any.
            let frames = parser.flush_event()?;
            for frame in frames {
                sink.frame(frame);
            }
            return Ok(());
        }
        let frames = parser.feed_line(&line)?;
        for frame in frames {
            sink.frame(frame);
        }
        if parser.done() {
            return Ok(());
        }
        // Cancel check at every readable line interval: after each line is
        // processed, so an in-flight event is never silently dropped.
        if sink.should_stop() {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;

    struct Collect {
        frames: Vec<DraftFrame>,
        stop_after: Option<usize>,
        polls: usize,
    }

    impl Collect {
        fn new() -> Self {
            Self {
                frames: Vec::new(),
                stop_after: None,
                polls: 0,
            }
        }
    }

    impl SseSink for Collect {
        fn frame(&mut self, frame: DraftFrame) {
            self.frames.push(frame);
        }

        fn should_stop(&mut self) -> bool {
            self.polls += 1;
            match self.stop_after {
                Some(n) => self.polls >= n,
                None => false,
            }
        }
    }

    fn parse(body: &str) -> Vec<DraftFrame> {
        let mut sink = Collect::new();
        let mut reader = BufReader::new(body.as_bytes());
        read_sse_stream(&mut reader, &mut sink).unwrap();
        sink.frames
    }

    #[test]
    fn parses_content_deltas_and_finish_reason() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"世界\"},\"finish_reason\":\"stop\"}]}\n\n\
                    data: [DONE]\n\n";
        let frames = parse(body);
        assert_eq!(frames.len(), 2);
        assert_eq!(
            frames[0],
            DraftFrame {
                kind: FrameKind::Token,
                text: Some("你好".into()),
                finish: None
            }
        );
        assert_eq!(frames[1].finish.as_deref(), Some("stop"));
    }

    #[test]
    fn parses_reasoning_as_thinking_frames() {
        let body = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思考中\"}}]}\n\n";
        let frames = parse(body);
        assert_eq!(frames[0].kind, FrameKind::Thinking);
        assert_eq!(frames[0].text.as_deref(), Some("思考中"));
    }

    #[test]
    fn multi_line_data_joins_and_control_fields_are_ignored() {
        // `event:`/`id:`/`retry:`/`:` lines never surface; two `data:` lines
        // join into one event. Two bare JSON objects joined are not valid
        // JSON, so the event is malformed — raw-SSE multi-data framing is not
        // an OpenAI shape and must fail loudly, not silently pass.
        let body = "event: delta\n\
                    id: 7\n\
                    retry: 500\n\
                    : keep-alive\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\
                    data: {\"more\":true}\n\n";
        let mut sink = Collect::new();
        let mut reader = BufReader::new(body.as_bytes());
        let err = read_sse_stream(&mut reader, &mut sink).unwrap_err();
        assert_eq!(err, SseError::Malformed);
        assert!(sink.frames.is_empty());
    }

    #[test]
    fn done_sentinel_stops_the_stream() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\ndata: {\"late\":1}\n\n";
        let frames = parse(body);
        assert_eq!(frames.len(), 1);
    }

    #[test]
    fn cumulative_body_cap_enforced() {
        let chunk = format!(
            "data: {}\n\n",
            serde_json::json!({"choices":[{"delta":{"content":"x"}}]})
        );
        let big = chunk.repeat(600_000);
        let mut sink = Collect::new();
        let mut reader = BufReader::new(big.as_bytes());
        let err = read_sse_stream(&mut reader, &mut sink).unwrap_err();
        assert_eq!(err, SseError::TooLarge);
    }

    #[test]
    fn malformed_json_is_malformed_error() {
        let body = "data: {not json}\n\n";
        let mut sink = Collect::new();
        let mut reader = BufReader::new(body.as_bytes());
        let err = read_sse_stream(&mut reader, &mut sink).unwrap_err();
        assert_eq!(err, SseError::Malformed);
    }

    #[test]
    fn stream_end_without_done_flushes_trailing_event() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"tail\"}}]}\n\n";
        let frames = parse(body);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].text.as_deref(), Some("tail"));
    }

    #[test]
    fn empty_deltas_produce_no_frames() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"\"}}]}\n\n";
        assert!(parse(body).is_empty());
    }

    #[test]
    fn finish_only_event_becomes_progress_frame() {
        let body = "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n";
        let frames = parse(body);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].kind, FrameKind::Progress);
        assert_eq!(frames[0].finish.as_deref(), Some("length"));
    }

    #[test]
    fn crlf_line_endings_handled() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"w\"}}]}\r\n\r\n";
        assert_eq!(parse(body).len(), 1);
    }

    #[test]
    fn cancel_check_runs_between_lines() {
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}\n\n";
        let mut sink = Collect {
            frames: Vec::new(),
            stop_after: Some(2),
            polls: 0,
        };
        let mut reader = BufReader::new(body.as_bytes());
        read_sse_stream(&mut reader, &mut sink).unwrap();
        // The stop poll fires after the first event line, before the second
        // data line is consumed.
        assert_eq!(sink.frames.len(), 1);
    }
}
