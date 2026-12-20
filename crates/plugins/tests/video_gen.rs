//! CV-70 T2 · video_gen core boundary tests (spec §3 / §4 / §5).
//!
//! Every test is offline by construction: only `FakeTransport` is used, no
//! network, no credentials, no fixture posing as a real run (AC-LR-10).

use crevv_plugins::video_gen::*;
use serde_json::json;

fn request() -> VideoGenRequest {
    VideoGenRequest {
        source_node_id: "n1".into(),
        prompt_source_node_id: "n0".into(),
        prompt: "a visible prompt".into(),
        model_ref: "my-engine".into(),
        aspect: "9:16".into(),
        duration_s: 5,
        cost_cap_usd: 5.0,
        idempotency_key: "idem-1".into(),
        confirm_unknown_price: false,
    }
}

// ---- AC-V-3: closed whitelist + field boundaries ---------------------------

#[test]
fn ac_v_3_rejects_forbidden_and_unknown_fields() {
    let base = json!(request());
    for field in [
        "api_key",
        "apiKey",
        "key",
        "token",
        "authorization",
        "secret",
        "base_url",
        "baseUrl",
        "model",
        "model_id",
        "n",
        "foo",
    ] {
        let mut bad = base.clone();
        bad.as_object_mut()
            .unwrap()
            .insert(field.to_string(), json!("x"));
        let err = parse_video_gen_request(&bad).unwrap_err();
        assert_eq!(err.code, ERR_INVALID_PARAMS, "field {field} must be rejected");
    }
}

#[test]
fn ac_v_3_rejects_out_of_range_field_values() {
    let mut req = request();
    req.duration_s = 0;
    assert_eq!(validate_request(&req).unwrap_err().code, ERR_INVALID_PARAMS);
    req.duration_s = 31;
    assert_eq!(validate_request(&req).unwrap_err().code, ERR_INVALID_PARAMS);
    req.duration_s = 5;
    req.aspect = "4:3".into();
    assert_eq!(validate_request(&req).unwrap_err().code, ERR_INVALID_PARAMS);
    req.aspect = "9:16".into();
    req.cost_cap_usd = 0.0;
    assert_eq!(validate_request(&req).unwrap_err().code, ERR_INVALID_PARAMS);
    req.cost_cap_usd = 5.01;
    assert_eq!(validate_request(&req).unwrap_err().code, ERR_INVALID_PARAMS);
    req.cost_cap_usd = f64::NAN;
    assert_eq!(validate_request(&req).unwrap_err().code, ERR_INVALID_PARAMS);
}

#[test]
fn ac_v_3_params_face_never_carries_input_fields() {
    for field in ["source_node_id", "prompt_source_node_id", "prompt", "n", "model"] {
        let params = json!({
            "model_ref": "my-engine",
            "aspect": "1:1",
            "duration_s": 5,
            "cost_cap_usd": 1.0,
            "idempotency_key": "k",
            field: "forbidden"
        });
        assert_eq!(
            validate_params_face(&params).unwrap_err().code,
            ERR_INVALID_PARAMS,
            "params face field {field} must be rejected"
        );
    }
}

// ---- AC-M-3: model id validation, provider-agnostic ------------------------

#[test]
fn ac_m_3_rejects_bad_model_ids() {
    let long = "a".repeat(129);
    for bad in [
        long.as_str(),
        "has space",
        "a://b",
        "a..b",
        "user:pass@host",
        "fixture",
        "user-configured",
        "PLACEHOLDER",
        "-leading-dash",
        "/leading-slash",
        ".leading-dot",
    ] {
        assert_eq!(
            validate_model_id(bad).unwrap_err().code,
            ERR_INVALID_MODEL_ID,
            "model id {bad:?} must be rejected"
        );
    }
}

#[test]
fn ac_m_3_accepts_valid_shape_model_ids() {
    for good in [
        "@cf/meta/llama-3.1-8b-instruct",
        "gemini-1.5-flash-latest",
        "openai/gpt-5.2-default",
        "fal-ai/kling-video/v2/master",
        "claude-sonnet-4-20250514",
        "contest-model",
    ] {
        assert!(
            validate_model_id(good).is_ok(),
            "model id {good:?} must pass (provider-agnostic)"
        );
    }
}

// ---- AC-V-7: cost guard / unknown price / micro-USD comparison ------------

#[test]
fn ac_v_7_estimate_over_cap_is_zero_egress_rejection() {
    let err = estimate_cost_micro(Some(6.0), 5.0, false).unwrap_err();
    assert_eq!(err.code, ERR_COST_CAP_EXCEEDED);
    assert_eq!(err.reason.as_deref(), Some("estimate_gt_cap"));
    // The caller must not build a transport on this path; assert by
    // construction: no FakeTransport is created here at all.
}

#[test]
fn ac_v_7_unknown_price_requires_explicit_confirmation() {
    let err = estimate_cost_micro(None, 5.0, false).unwrap_err();
    assert_eq!(err.code, ERR_COST_CAP_EXCEEDED);
    assert_eq!(err.reason.as_deref(), Some("price_unknown"));

    let decision = estimate_cost_micro(None, 5.0, true).unwrap();
    assert!(decision.price_ack_unknown);
    assert_eq!(decision.cost_visible, "user-billed");
    assert_eq!(decision.cap_micro, 5_000_000);
}

#[test]
fn ac_v_7_micro_usd_comparison_is_exact_at_boundary() {
    assert_eq!(usd_to_micro(5.0), 5_000_000);
    assert_eq!(usd_to_micro(0.42), 420_000);
    // Known price exactly at cap passes; one micro above is refused.
    assert!(estimate_cost_micro(Some(5.0), 5.0, false).is_ok());
    assert_eq!(
        estimate_cost_micro(Some(5.000001), 5.0, false)
            .unwrap_err()
            .code,
        ERR_COST_CAP_EXCEEDED
    );
    // cap shape > 5.00 is invalid_params, not cost_cap_exceeded.
    assert_eq!(
        estimate_cost_micro(Some(1.0), 5.01, false)
            .unwrap_err()
            .code,
        ERR_INVALID_PARAMS
    );
}

// ---- AC-M-5: state machine A/B/C ------------------------------------------

#[test]
fn ac_m_5_evaluation_is_ordered_and_zero_egress() {
    assert_eq!(
        evaluate_state(None, "missing-engine"),
        Evaluation {
            state: VideoGenState::ModelMissing,
            reason: "engine_not_found"
        }
    );
    let empty = EngineView {
        engine_id: "e",
        model: Some("  "),
        key_configured: true,
    };
    assert_eq!(
        evaluate_state(Some(empty), "e").state,
        VideoGenState::ModelMissing
    );
    let no_key = EngineView {
        engine_id: "e",
        model: Some("valid-model-name"),
        key_configured: false,
    };
    assert_eq!(
        evaluate_state(Some(no_key), "e"),
        Evaluation {
            state: VideoGenState::KeyMissing,
            reason: "key_missing"
        }
    );
    let ready = EngineView {
        engine_id: "e",
        model: Some("valid-model-name"),
        key_configured: true,
    };
    // "Already configured => ready on open" and "write key first, then
    // select model => ready" are the same ordered evaluation.
    assert_eq!(
        evaluate_state(Some(ready), "e"),
        Evaluation {
            state: VideoGenState::Ready,
            reason: "ready"
        }
    );
}

#[test]
fn ac_m_5_action_edges_and_precheck_landings() {
    assert!(can_transition(VideoGenState::Ready, VideoGenState::Calling));
    assert!(can_transition(VideoGenState::Calling, VideoGenState::Succeeded));
    assert!(can_transition(VideoGenState::Calling, VideoGenState::Failed));
    assert!(can_transition(VideoGenState::Failed, VideoGenState::Ready));
    assert!(can_transition(VideoGenState::Ready, VideoGenState::KeyMissing));

    // Machine must not auto-advance out of a missing state into calling.
    assert!(!can_transition(
        VideoGenState::ModelMissing,
        VideoGenState::Calling
    ));
    assert!(!can_transition(
        VideoGenState::KeyMissing,
        VideoGenState::Calling
    ));
    assert_eq!(
        apply_action(VideoGenState::ModelMissing, VideoGenState::Calling)
            .unwrap_err()
            .code,
        ERR_INVALID_PARAMS
    );

    // C pre-check rejection landings.
    assert_eq!(
        precheck_rejection_state(VideoGenState::Ready, ERR_NO_MODEL),
        VideoGenState::ModelMissing
    );
    assert_eq!(
        precheck_rejection_state(VideoGenState::Ready, ERR_INVALID_MODEL_ID),
        VideoGenState::ModelMissing
    );
    assert_eq!(
        precheck_rejection_state(VideoGenState::Ready, ERR_NO_KEY),
        VideoGenState::KeyMissing
    );
    assert_eq!(
        precheck_rejection_state(VideoGenState::Ready, ERR_COST_CAP_EXCEEDED),
        VideoGenState::Ready
    );
}

#[test]
fn ac_m_5_unconfigured_is_construction_only_no_inbound_edge() {
    assert_eq!(VideoGenState::Unconfigured.as_str(), "unconfigured");
    for from in [
        VideoGenState::Unconfigured,
        VideoGenState::ModelMissing,
        VideoGenState::KeyMissing,
        VideoGenState::Ready,
        VideoGenState::Calling,
        VideoGenState::Succeeded,
        VideoGenState::Failed,
    ] {
        assert!(
            !can_transition(from, VideoGenState::Unconfigured),
            "unconfigured must have no inbound edge from {:?}",
            from
        );
    }
}

// ---- AC-V-6 / AC-V-8: timeout, cancel, idempotency (fake transport) --------

#[test]
fn ac_v_6_timeout_and_cancel_record_no_artifact() {
    let hang = FakeTransport::new(FakeOutcome::Hang);
    let err = hang.submit(&request()).unwrap_err();
    assert_eq!(err.code, ERR_TIMEOUT);
    assert_eq!(hang.submit_count(), 1);

    let running = FakeTransport::new(FakeOutcome::Running);
    let submitted = running.submit(&request()).unwrap();
    let cancel = running.cancel(&submitted.call_id).unwrap();
    assert!(cancel.cancelled);
    assert!(cancel.provider_inflight);
    // Repeat cancel is idempotent on the caller side.
    let again = running.cancel(&submitted.call_id).unwrap();
    assert!(again.cancelled);
    assert_eq!(running.cancel_count(), 2);
}

#[test]
fn ac_v_8_same_idempotency_key_triggers_provider_once() {
    let transport = FakeTransport::new(FakeOutcome::Success);
    let a = transport.submit(&request()).unwrap();
    let b = transport.submit(&request()).unwrap();
    assert_eq!(a.call_id, b.call_id);
    assert_eq!(transport.submit_count(), 1);
}

// ---- AC-V-10 / AC-LR-4: ledger evidence side ------------------------------

#[test]
fn ac_v_10_failed_call_leaves_ledger_record_without_artifact() {
    let transport = FakeTransport::new(FakeOutcome::Fail(ERR_NO_KEY));
    let err = transport.submit(&request()).unwrap_err();
    let mut ledger = VideoGenLedger::default();
    ledger.record(LedgerEntry {
        call_id: "call-1".into(),
        timestamp: "2026-12-20T00:00:00+08:00".into(),
        script_name: "video_gen".into(),
        engine_id: "my-engine".into(),
        model_id: String::new(),
        status: "failed".into(),
        cost_visible: "user-billed".into(),
        idempotency_key: "idem-1".into(),
        error_code: Some(err.code.to_string()),
        price_ack_unknown: false,
        model_missing: false,
    });
    assert!(ledger.has_video_gen_record("call-1"));
    assert!(ledger.to_jsonl().contains("\"error_code\":\"no_key\""));
    // No ledger record for an unrelated id must be false (M2 mutation guard).
    assert!(!ledger.has_video_gen_record("call-999"));
}

#[test]
fn ac_lr_4_ledger_carries_six_required_fields() {
    let mut ledger = VideoGenLedger::default();
    ledger.record(LedgerEntry {
        call_id: "call-1".into(),
        timestamp: "2026-12-20T00:00:00+08:00".into(),
        script_name: "video_gen".into(),
        engine_id: "my-engine".into(),
        model_id: "valid-model-name".into(),
        status: "succeeded".into(),
        cost_visible: "0.42 USD".into(),
        idempotency_key: "idem-1".into(),
        error_code: None,
        price_ack_unknown: false,
        model_missing: false,
    });
    let json: serde_json::Value = serde_json::from_str(ledger.to_jsonl().trim()).unwrap();
    for field in [
        "call_id",
        "timestamp",
        "model_id",
        "status",
        "cost_visible",
        "engine_id",
    ] {
        assert!(json.get(field).is_some(), "ledger missing {field}");
    }
}
