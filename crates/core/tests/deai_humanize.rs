//! Integration tests for the humanize flow (I17 phase 1): prompt building,
//! levels, the loopback-engine rewrite, diff, added-number/name flags, and
//! the explicit Accept/Discard contract. No network beyond loopback; no
//! external AI detectors; no keys read from disk or environment.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;

use crevv_core::deai::{
    apply_decision, build_preview, run_humanize, HumanizeLevel, HumanizeRequest, PreviewDecision,
};
use crevv_core::draft::engine::EngineConfig;

/// Loopback SSE mock serving one fixed rewrite, mirroring the draft engine
/// tests' mock shape.
struct LoopbackEngine {
    base_url: String,
}

impl LoopbackEngine {
    fn start(rewrite: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).expect("nonblocking");
        std::thread::spawn(move || loop {
            let Ok((mut stream, _)) = listener.accept() else {
                continue;
            };
            stream.set_nonblocking(false).expect("blocking");
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
            }
            let mut body = String::new();
            body.push_str(&format!(
                "data: {}\n\n",
                serde_json::json!({"choices":[{"delta":{"content":rewrite}}]})
            ));
            body.push_str(&format!(
                "data: {}\n\n",
                serde_json::json!({"choices":[{"delta":{},"finish_reason":"stop"}]})
            ));
            body.push_str("data: [DONE]\n\n");
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let raw = reader.into_inner();
            let _ = raw.write_all(response.as_bytes());
            let _ = raw.flush();
        });
        LoopbackEngine {
            base_url: format!("http://127.0.0.1:{port}/v1"),
        }
    }

    fn config(&self) -> EngineConfig {
        EngineConfig::Api {
            base_url: self.base_url.clone(),
            model: "loopback-test".into(),
            key: b"loopback-test-key".to_vec(),
            allow_private: false,
        }
    }
}

fn request_with(engine: EngineConfig) -> HumanizeRequest {
    let mut request = HumanizeRequest::new(
        "In today's world, we delve into things.".into(),
        None,
        engine,
    );
    request.persona_banned = vec!["synergy".into()];
    request.style_samples = vec!["I tried it once and the toast burned. Never again.".into()];
    request
}

#[test]
fn default_level_is_standard() {
    assert_eq!(HumanizeLevel::default(), HumanizeLevel::Standard);
}

#[test]
fn levels_have_stable_keys() {
    assert_eq!(HumanizeLevel::Light.as_str(), "light");
    assert_eq!(HumanizeLevel::Standard.as_str(), "standard");
    assert_eq!(HumanizeLevel::Strong.as_str(), "strong");
}

#[test]
fn prompt_contains_level_task_anchors_and_constraints() {
    let engine = LoopbackEngine::start("");
    let request = request_with(engine.config());
    let prompt = crevv_core::deai::build_prompt_for(&request);
    assert!(prompt.contains("Task: standard rewrite"));
    assert!(prompt.contains("synergy"));
    assert!(prompt.contains("the toast burned"));
    assert!(prompt.contains("Preserve every fact, number, name"));
    assert!(prompt.contains("In today's world, we delve into things."));
}

#[test]
fn prompt_includes_level_specific_instruction_per_level() {
    let engine = LoopbackEngine::start("");
    let light = request_with(engine.config());
    let mut light = light;
    light.level = HumanizeLevel::Light;
    assert!(crevv_core::deai::build_prompt_for(&light).contains("Task: light touch-up"));

    let strong = request_with(engine.config());
    let mut strong = strong;
    strong.level = HumanizeLevel::Strong;
    assert!(crevv_core::deai::build_prompt_for(&strong).contains("Task: strong rewrite"));
}

#[test]
fn banned_evasion_terms_never_appear_in_built_prompts() {
    let engine = LoopbackEngine::start("");
    let request = request_with(engine.config());
    for level in [
        HumanizeLevel::Light,
        HumanizeLevel::Standard,
        HumanizeLevel::Strong,
    ] {
        let mut leveled = request_with(engine.config());
        leveled.level = level;
        let prompt = crevv_core::deai::build_prompt_for(&leveled);
        let _ = &request; // keep binding used
        let lower = prompt.to_lowercase();
        for term in [
            "bypass",
            "evade",
            "undetectable",
            "detector",
            "detection score",
            "watermark",
            "c2pa",
        ] {
            assert!(
                !lower.contains(term),
                "level {level:?} prompt contains {term}"
            );
        }
    }
}

#[test]
fn run_humanize_returns_rewrite_from_engine() {
    let engine = LoopbackEngine::start("We looked into things today.");
    let request = request_with(engine.config());
    let output = run_humanize(&request).expect("rewrite succeeds");
    assert_eq!(output.rewritten, "We looked into things today.");
    assert!(output.prompt.contains("Preserve every fact"));
}

#[test]
fn run_humanize_surfaces_engine_errors() {
    let engine = LoopbackEngine::start("");
    let mut request = request_with(engine.config());
    request.engine = EngineConfig::Api {
        base_url: "https://10.0.0.9/v1".into(),
        model: "m".into(),
        key: b"k".to_vec(),
        allow_private: false,
    };
    let err = run_humanize(&request).expect_err("private endpoint refused");
    assert!(matches!(
        err,
        crevv_core::draft::DraftError::Network | crevv_core::draft::DraftError::InvalidParam(_)
    ));
}

#[test]
fn preview_flags_added_numbers_and_names_and_decides() {
    let engine =
        LoopbackEngine::start("We shipped 3 builds for NASA in May. The release held together.");
    let mut request = request_with(engine.config());
    request.text = "We shipped in May. The release held together.".into();
    let output = run_humanize(&request).expect("rewrite succeeds");
    let preview = build_preview(&request.text, &output.rewritten);

    assert!(preview.added_numbers.iter().any(|f| f.excerpt == "3"));
    assert!(preview.added_names.iter().any(|f| f.excerpt == "NASA"));

    // Discard returns the original untouched.
    assert_eq!(
        apply_decision(&preview, PreviewDecision::Discard),
        request.text
    );
    // Accept returns the rewrite.
    assert_eq!(
        apply_decision(&preview, PreviewDecision::Accept),
        output.rewritten
    );
}

#[test]
fn preview_carries_marker_hints_before_and_after() {
    let engine = LoopbackEngine::start("We looked into the terrain on Tuesday.");
    let mut request = request_with(engine.config());
    request.text = "In today's world, we delve into the landscape.".into();
    let output = run_humanize(&request).expect("rewrite succeeds");
    let preview = build_preview(&request.text, &output.rewritten);
    assert!(!preview.markers_before.is_empty(), "original has hints");
    assert!(
        preview.markers_after.len() < preview.markers_before.len(),
        "rewrite should reduce surface markers: {:?} vs {:?}",
        preview.markers_before,
        preview.markers_after
    );
    for hint in preview
        .markers_before
        .iter()
        .chain(preview.markers_after.iter())
    {
        assert!(
            !hint.reason.is_empty() && !hint.suggestion.is_empty(),
            "hints stay editorial"
        );
    }
}

#[test]
fn rewrite_of_fixture_sample_reduces_marker_hints() {
    // Fixed fixture + fixed loopback rewrite (an offline stand-in, not a
    // model output): the standard-level rewrite reduces marker-hint count.
    let original = include_str!("fixtures/deai/en/sample-01.txt");
    let rewritten = "Remote work changed how teams operate day to day. Flexibility lets people do their best work on their own schedule. It lifts both output and how people feel about their jobs. Modern work keeps shifting, and remote setups are one workable answer to it.";
    let preview = build_preview(original, rewritten);
    assert!(
        preview.markers_after.len() < preview.markers_before.len(),
        "before: {:?}, after: {:?}",
        preview.markers_before,
        preview.markers_after
    );
    // No invented numbers or names in this fixed rewrite.
    assert!(preview.added_numbers.is_empty());
    assert!(preview.added_names.is_empty());
}
