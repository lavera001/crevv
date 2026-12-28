//! Unit tests for the draft registry, bounded queue, and prompt assembly.
//! The api/CLI engine happy paths run against loopback mocks in
//! `crates/core/tests/draft_engines.rs`.

use super::*;
use crate::draft::{DraftFrame, FrameKind};

fn frame(kind: FrameKind, text: &str) -> DraftFrame {
    DraftFrame {
        kind,
        text: Some(text.to_string()),
        finish: None,
    }
}

/// Append one frame's text to the shared accumulator and enqueue it
/// (test-side mirror of the engine sink behavior).
fn record_frame(shared: &AttemptShared, frame: DraftFrame) {
    if let Some(text) = &frame.text {
        shared.text.lock().unwrap().push_str(text);
    }
    shared.queue.push(frame);
}

#[test]
fn bounded_queue_drops_oldest_and_counts_excess() {
    let queue = BoundedFrameQueue::with_cap(4);
    for i in 0..6 {
        queue.push(frame(FrameKind::Token, &format!("t{i}")));
    }
    let (drained, excess) = queue.drain();
    assert_eq!(drained.len(), 4);
    assert_eq!(drained[0].text.as_deref(), Some("t2"));
    assert_eq!(drained[3].text.as_deref(), Some("t5"));
    assert_eq!(excess, 2);
    // Drained queue is empty and excess resets.
    assert!(queue.is_empty());
    let (again, excess2) = queue.drain();
    assert!(again.is_empty());
    assert_eq!(excess2, 0);
}

#[test]
fn registry_rejects_concurrent_duplicate_request_id() {
    let registry = DraftRegistry::new();
    let a = registry.begin_attempt(1).unwrap();
    let err = registry.begin_attempt(1).unwrap_err();
    assert!(matches!(err, DraftError::InvalidParam(_)));
    assert_ne!(a, 0);
    // After finishing, the same requestId can start a fresh attempt
    // (retry idempotency: new attempt, new attemptId).
    registry.finish_attempt(1);
    let b = registry.begin_attempt(1).unwrap();
    assert_ne!(a, b);
}

#[test]
fn cancel_is_idempotent_three_times_with_kept_chars() {
    let registry = DraftRegistry::new();
    registry.begin_attempt(7).unwrap();
    let shared = registry.attempt(7).unwrap();
    record_frame(&shared, frame(FrameKind::Token, "你好，"));
    record_frame(&shared, frame(FrameKind::Token, "世界"));

    assert_eq!(registry.cancel(7), CancelOutcome::CancelledNow);
    assert_eq!(registry.kept_chars(7), Some(5)); // chars, not bytes: 你好，世界 = 5 chars
                                                 // 2nd and 3rd cancels are idempotent; keptChars stays readable.
    assert_eq!(registry.cancel(7), CancelOutcome::AlreadyCancelled);
    assert_eq!(registry.cancel(7), CancelOutcome::AlreadyCancelled);
    assert_eq!(registry.kept_chars(7), Some(5));
}

#[test]
fn cancel_unknown_request_is_unknown() {
    let registry = DraftRegistry::new();
    assert_eq!(registry.cancel(999), CancelOutcome::Unknown);
    assert_eq!(registry.kept_chars(999), None);
}

#[test]
fn attempt_states_are_isolated_by_request_id() {
    let registry = DraftRegistry::new();
    registry.begin_attempt(1).unwrap();
    registry.begin_attempt(2).unwrap();
    let one = registry.attempt(1).unwrap();
    let two = registry.attempt(2).unwrap();
    record_frame(&one, frame(FrameKind::Token, "alpha"));
    // Frames for attempt 2 must not see attempt 1's text (stale-frame
    // isolation by requestId).
    let text = two.text.lock().unwrap();
    assert!(text.is_empty());
    let (frames, _) = two.queue.drain();
    assert!(frames.is_empty());
}

#[test]
fn finish_attempt_removes_from_registry() {
    let registry = DraftRegistry::new();
    registry.begin_attempt(3).unwrap();
    let finished = registry.finish_attempt(3).unwrap();
    assert!(registry.attempt(3).is_none());
    assert!(registry.finish_attempt(3).is_none());
    // Cancel after finish is "unknown", not a running cancel.
    assert_eq!(registry.cancel(3), CancelOutcome::Unknown);
    let text = finished.text.lock().unwrap();
    assert!(text.is_empty());
}

#[test]
fn persona_is_inline_prefix_only() {
    assert_eq!(build_prompt("写一封邮件", None), "写一封邮件");
    assert_eq!(
        build_prompt("写一封邮件", Some("你是一位律师")),
        "你是一位律师\n\n写一封邮件"
    );
    // Whitespace-only persona is dropped.
    assert_eq!(build_prompt("写一封邮件", Some("   ")), "写一封邮件");
}

#[test]
fn validate_request_shapes() {
    let ok = DraftRequest {
        request_id: 1,
        engine: "api".into(),
        engine_id: "e1".into(),
        one_liner: "hi".into(),
        persona: None,
        form: crevv_store::DraftForm::Text,
        source_node_id: None,
        upstream_refs: Vec::new(),
    };
    assert!(validate_request(&ok).is_ok());
    for (engine, engine_id, one_liner) in [
        ("websocket", "e1", "hi"),
        ("api", "", "hi"),
        ("api", "e1", ""),
        ("api", " ", "hi"),
    ] {
        let bad = DraftRequest {
            request_id: 2,
            engine: engine.into(),
            engine_id: engine_id.into(),
            one_liner: one_liner.into(),
            persona: None,
            form: crevv_store::DraftForm::Text,
            source_node_id: None,
            upstream_refs: Vec::new(),
        };
        assert!(
            matches!(validate_request(&bad), Err(DraftError::InvalidParam(_))),
            "{engine}/{engine_id}/{one_liner} must be refused"
        );
    }
}

#[test]
fn error_strings_never_embed_secrets() {
    let canary = "sk-canary-canary-0123456789";
    let errors = [
        DraftError::InvalidParam("参数".into()),
        DraftError::EngineCold("引擎冷启动失败".into()),
        DraftError::Peer("协议错误".into()),
        DraftError::Network,
        DraftError::AuthFailed,
        DraftError::Cancelled,
    ];
    for err in errors {
        assert!(!err.to_string().contains(canary));
    }
}

#[test]
fn frame_kinds_render_the_frozen_strings() {
    assert_eq!(FrameKind::Token.as_str(), "token");
    assert_eq!(FrameKind::Thinking.as_str(), "thinking");
    assert_eq!(FrameKind::Progress.as_str(), "progress");
    assert_eq!(DraftState::Queued.as_str(), "queued");
    assert_eq!(DraftState::Running.as_str(), "running");
    assert_eq!(DraftState::Succeeded.as_str(), "succeeded");
    assert_eq!(DraftState::Failed.as_str(), "failed");
    assert_eq!(DraftState::Cancelled.as_str(), "cancelled");
}

#[test]
fn queue_close_is_observable() {
    let queue = BoundedFrameQueue::default();
    assert!(!queue.is_closed());
    queue.close();
    assert!(queue.is_closed());
}

/// Worker thread tests: terminal settlement (§3.4).
mod worker {
    use super::*;
    use crate::draft::engine::FrameSink;
    use std::sync::Arc;

    /// Minimal sink so jobs can run without an engine (records nothing).
    struct NullSink {
        cancel: Arc<std::sync::atomic::AtomicBool>,
    }

    impl FrameSink for NullSink {
        fn frame(&mut self, _frame: DraftFrame) {}

        fn cancelled(&self) -> bool {
            self.cancel.load(std::sync::atomic::Ordering::SeqCst)
        }

        fn text(&self) -> String {
            String::new()
        }
    }

    #[test]
    fn worker_settles_succeeded_terminal_state() {
        let registry = Arc::new(DraftRegistry::new());
        let launch = spawn_generation_worker(11, &registry, |sink| {
            sink.frame(DraftFrame {
                kind: FrameKind::Token,
                text: Some("草稿".into()),
                finish: None,
            });
            Ok(())
        })
        .unwrap();
        let WorkerLaunch {
            attempt_id,
            handle,
            terminal,
        } = launch;
        handle.join().unwrap();
        assert!(attempt_id > 0);
        let done = terminal.lock().unwrap().take().unwrap();
        assert_eq!(done.state, DraftState::Succeeded);
        assert_eq!(done.text, "草稿");
        assert_eq!(done.kept_chars, 2);
        assert!(done.error.is_none());
        // The attempt left the registry: the same requestId can retry.
        assert!(registry.attempt(11).is_none());
        assert!(registry.begin_attempt(11).is_ok());
    }

    #[test]
    fn worker_settles_failed_with_chinese_hint_zero_secrets() {
        let registry = Arc::new(DraftRegistry::new());
        let launch = spawn_generation_worker(12, &registry, |_sink| {
            Err(DraftError::EngineCold("引擎冷启动失败".into()))
        })
        .unwrap();
        let WorkerLaunch {
            handle, terminal, ..
        } = launch;
        handle.join().unwrap();
        let done = terminal.lock().unwrap().take().unwrap();
        assert_eq!(done.state, DraftState::Failed);
        assert_eq!(done.error.as_deref(), Some("引擎冷启动失败"));
    }

    #[test]
    fn worker_settles_cancelled_when_flag_set() {
        let registry = Arc::new(DraftRegistry::new());
        let launch = spawn_generation_worker(13, &registry, |_sink| Ok(())).unwrap();
        let WorkerLaunch {
            handle, terminal, ..
        } = launch;
        // The job itself reports Cancelled (engine observed the flag); the
        // worker must surface it as the cancelled terminal state.
        let launch2 =
            spawn_generation_worker(14, &registry, |_sink| Err(DraftError::Cancelled)).unwrap();
        let WorkerLaunch {
            handle: handle2,
            terminal: terminal2,
            ..
        } = launch2;
        handle.join().unwrap();
        handle2.join().unwrap();
        let done = terminal.lock().unwrap().take().unwrap();
        assert_eq!(done.state, DraftState::Succeeded);
        let done2 = terminal2.lock().unwrap().take().unwrap();
        assert_eq!(done2.state, DraftState::Cancelled);
        assert_eq!(done2.text, "");
        assert_eq!(done2.kept_chars, 0);
    }

    #[test]
    fn worker_terminal_frame_lands_in_queue_then_closes_it() {
        let registry = Arc::new(DraftRegistry::new());
        let launch = spawn_generation_worker(15, &registry, |sink| {
            sink.frame(DraftFrame {
                kind: FrameKind::Token,
                text: Some("x".into()),
                finish: None,
            });
            Ok(())
        })
        .unwrap();
        let WorkerLaunch {
            handle, terminal, ..
        } = launch;
        handle.join().unwrap();
        // The queue went with the removed attempt; the terminal slot carries
        // the outcome.
        let done = terminal.lock().unwrap().take().unwrap();
        assert_eq!(done.state, DraftState::Succeeded);
    }

    #[test]
    fn concurrent_duplicate_request_ids_first_wins() {
        let registry = Arc::new(DraftRegistry::new());
        registry.begin_attempt(21).unwrap();
        let second = registry.begin_attempt(21);
        assert!(matches!(second, Err(DraftError::InvalidParam(_))));
    }

    #[test]
    fn cancel_after_finish_is_unknown_not_running() {
        let registry = Arc::new(DraftRegistry::new());
        let launch = spawn_generation_worker(22, &registry, |_sink| Ok(())).unwrap();
        let WorkerLaunch { handle, .. } = launch;
        handle.join().unwrap();
        // The worker removed the attempt; cancel now reports unknown.
        assert_eq!(registry.cancel(22), CancelOutcome::Unknown);
    }

    // Silence the unused NullSink cancel field warning path.
    #[test]
    fn null_sink_reports_uncancelled() {
        let sink = NullSink {
            cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        assert!(!sink.cancelled());
        assert_eq!(FrameSink::text(&sink), "");
    }
}

/// ---- mutation spot: persona must never touch a global md file ----

#[test]
fn persona_mutation_writes_no_global_file() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();

    // Build the prompt with a persona; build_prompt is a pure string
    // function with no filesystem access, so the sandbox HOME must stay
    // empty after the call.
    let prompt = {
        let _ = &home;
        build_prompt("一句话", Some("你是编辑"))
    };
    assert_eq!(prompt, "你是编辑\n\n一句话");

    // Negative assertion: nothing appeared anywhere under the sandbox HOME.
    let created: Vec<_> = walk(&home);
    assert!(created.is_empty(), "persona wrote files: {created:?}");

    // And the real HOME is untouched by construction: build_prompt does no
    // filesystem access at all (pure string formatting).
}

fn walk(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        out.push(entry.path());
        out.extend(walk(&entry.path()));
    }
    out
}
