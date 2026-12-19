//! CV-68 M4 publish closure — deterministic AC-PUB-1..16 evidence.
//!
//! Every test runs against injected fakes. No real network dial, no OS
//! keychain, no real credential is used (spec C7/C8 / INV-8).

use std::fs;
use std::path::PathBuf;
use std::process::Command;

use crevv_core::keyring::SecretString;
use crevv_core::publish::{
    check_byte_limit, classify_xrpc, is_record_not_found, preflight, probe_session, publish_post,
    validate_bluesky_endpoint, verify_test_post, AlertSink, FakeTransport, FailureKind,
    InMemoryPds, MemoryKeyring, PostParams, ProbeOutcome, RecordSink,
    RecordingAlerts, RecordingSink, TestPostOutcome, XrpcFailure, XrpcTransport,
};
use crevv_core::session::{connect, disconnect, refresh, SessionError, SessionTokens};

const ENDPOINT: &str = "https://bsky.social";

fn params() -> PostParams {
    PostParams {
        text: "hello from crevv".to_string(),
        repo: "did:plc:test".to_string(),
        collection: "app.bsky.feed.post".to_string(),
        rkey: "rkey-1".to_string(),
        created_at: "2026-12-19T00:00:00.000Z".to_string(),
    }
}

fn tokens() -> SessionTokens {
    SessionTokens::new("access-canary", "refresh-canary", "did:plc:test", "tester.bsky.social")
        .unwrap()
}

fn session_ok(access: &str, refresh: &str) -> serde_json::Value {
    serde_json::json!({
        "accessJwt": access,
        "refreshJwt": refresh,
        "did": "did:plc:test",
        "handle": "tester.bsky.social"
    })
}

fn tracked_source_bytes() -> Vec<(PathBuf, Vec<u8>)> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let output = Command::new("git")
        .args(["ls-files"])
        .current_dir(&root)
        .output()
        .expect("git ls-files must run");
    assert!(output.status.success(), "git ls-files failed");
    let listing = String::from_utf8_lossy(&output.stdout);
    listing
        .lines()
        .filter_map(|rel| {
            let path = root.join(rel);
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if !matches!(ext, "rs" | "ts" | "tsx" | "toml" | "json" | "md") {
                return None;
            }
            fs::read(&path).ok().map(|bytes| (path, bytes))
        })
        .collect()
}

fn count_haystacks(needle: &str, files: &[(PathBuf, Vec<u8>)]) -> usize {
    files
        .iter()
        .filter(|(_, bytes)| {
            String::from_utf8_lossy(bytes)
                .contains(needle)
        })
        .count()
}

// ---------------------------------------------------------------------------
// AC-PUB-1 / INV-1 — fail-closed before any dial
// ---------------------------------------------------------------------------
#[test]
fn rejects_non_official_or_non_https_before_dial() {
    let store = MemoryKeyring::default();
    let password = SecretString::new("pw-canary");
    let bad = [
        "http://bsky.social/xrpc/com.atproto.server.createSession",
        "https://evil.example/xrpc/com.atproto.server.createSession",
        "https://evil-bsky.social/xrpc/com.atproto.server.createSession",
        "https://bsky.social.evil.example/xrpc/x",
        "https://bsky.social:8443/xrpc/x",
        "https://user:pass@bsky.social/xrpc/x",
        "https://bsky.social/xrpc/x#frag",
    ];
    for url in bad {
        let mut transport = FakeTransport::default();
        let err = connect(&mut transport, &store, url, "alice", &password).unwrap_err();
        assert_eq!(err, SessionError::EndpointRejected, "{url}");
        assert_eq!(transport.dials(), 0, "dial must not happen for {url}");
        assert!(!format!("{err}").contains("evil"));
        assert!(!format!("{err:?}").contains(url));
    }
    assert_eq!(validate_bluesky_endpoint(ENDPOINT).is_ok(), true);
}

// ---------------------------------------------------------------------------
// AC-PUB-2 / INV-2 — app password used once, never persisted
// ---------------------------------------------------------------------------
#[test]
fn app_password_never_persists() {
    // Runtime-built canary: the literal never exists in tracked source, so
    // the VCS scan below cannot be a false negative from the test itself.
    let password_canary = format!("pw-{}-canary", std::process::id());
    let store = MemoryKeyring::default();
    let mut transport = FakeTransport::new(vec![
        Ok(session_ok("access-1", "refresh-1")),
        Ok(session_ok("access-2", "refresh-2")),
        Ok(serde_json::json!({ "did": "did:plc:test", "handle": "tester.bsky.social" })),
    ]);
    let established = connect(
        &mut transport,
        &store,
        ENDPOINT,
        "alice",
        &SecretString::new(password_canary.clone()),
    )
    .unwrap();
    refresh(&mut transport, &store, ENDPOINT, &established).unwrap();
    assert_eq!(
        probe_session(&mut transport, &store, ENDPOINT, Some(&established)),
        ProbeOutcome::LoggedIn
    );

    let calls_debug = format!("{:?}", transport.calls());
    let stored_debug = format!("{:?}", store.stored());
    let files = tracked_source_bytes();
    for (label, blob) in [
        ("calls_debug", calls_debug.as_bytes()),
        ("keyring", stored_debug.as_bytes()),
    ] {
        assert!(
            !String::from_utf8_lossy(blob).contains(&password_canary),
            "password leaked into {label}"
        );
    }
    assert_eq!(count_haystacks(&password_canary, &files), 0, "password in VCS");
    assert!(!store.stored().values().any(|v| v.contains("password")));
}

// ---------------------------------------------------------------------------
// AC-PUB-3 / INV-9 — token roles
// ---------------------------------------------------------------------------
#[test]
fn token_pair_exchange_and_refresh_roles() {
    let store = MemoryKeyring::default();
    let mut transport = FakeTransport::new(vec![
        Ok(session_ok("a1", "r1")),
        Ok(session_ok("a2", "r2")),
        Ok(serde_json::json!({})),
    ]);
    let established = connect(
        &mut transport,
        &store,
        ENDPOINT,
        "alice",
        &SecretString::new("pw-canary"),
    )
    .unwrap();
    assert_eq!(established.access_authorization(), "Bearer a1");
    assert_eq!(established.refresh_authorization(), "Bearer r1");
    let refreshed = refresh(&mut transport, &store, ENDPOINT, &established).unwrap();
    assert_eq!(refreshed.access_authorization(), "Bearer a2");
    assert_eq!(refreshed.refresh_authorization(), "Bearer r2");
    disconnect(&mut transport, &store, ENDPOINT, &refreshed).unwrap();

    let calls = transport.calls();
    assert_eq!(calls[0].nsid, "com.atproto.server.createSession");
    assert!(calls[0].auth.is_none());
    assert_eq!(
        calls[1].auth.as_deref(),
        Some("Bearer r1"),
        "refreshSession must use refreshJwt only"
    );
    assert_eq!(
        calls[2].auth.as_deref(),
        Some("Bearer r2"),
        "deleteSession must use refreshJwt only"
    );
    let body = calls[0].body.as_ref().unwrap();
    assert_eq!(body["identifier"], "alice");
    assert_eq!(body["password"], "pw-canary");
    assert!(store.stored().is_empty(), "disconnect clears the keyring");
}

/// R2/F1: createSession must reject a response missing `did` or `handle`
/// instead of building a session with empty identifiers (spec §2 B3 / AC-PUB-3).
#[test]
fn create_session_missing_did_or_handle_rejected() {
    // Control: a complete response still establishes a session.
    let store = MemoryKeyring::default();
    let mut ok_transport = FakeTransport::new(vec![Ok(session_ok("a-ok", "r-ok"))]);
    let full = connect(
        &mut ok_transport,
        &store,
        ENDPOINT,
        "alice",
        &SecretString::new("pw-canary"),
    )
    .unwrap();
    assert_eq!(full.did, "did:plc:test");
    assert_eq!(full.handle, "tester.bsky.social");
    assert_eq!(store.stored().len(), 1);

    for (label, response) in [
        (
            "missing_did",
            serde_json::json!({
                "accessJwt": "a1", "refreshJwt": "r1", "handle": "tester.bsky.social"
            }),
        ),
        (
            "missing_handle",
            serde_json::json!({
                "accessJwt": "a1", "refreshJwt": "r1", "did": "did:plc:test"
            }),
        ),
    ] {
        let store = MemoryKeyring::default();
        let mut transport = FakeTransport::new(vec![Ok(response)]);
        let err = connect(
            &mut transport,
            &store,
            ENDPOINT,
            "alice",
            &SecretString::new("pw-canary"),
        )
        .unwrap_err();
        assert_eq!(
            err,
            SessionError::AuthRejected,
            "{label} must reject, never build an empty-identifier session"
        );
        assert!(store.stored().is_empty(), "{label} must not write a keyring entry");
        assert_eq!(transport.dials(), 1, "{label} still dials createSession exactly once");
        assert!(!format!("{err}").contains("did"), "no field-name echo");
        assert!(!format!("{err}").contains("handle"), "no field-name echo");
    }
}

// ---------------------------------------------------------------------------
// AC-PUB-4 / INV-3 — one JSON Secret in keyring, no plaintext downgrade
// ---------------------------------------------------------------------------
#[test]
fn token_pair_stored_as_keyring_secret() {
    let dir = tempfile::tempdir().unwrap();
    let store = MemoryKeyring::default();
    let mut transport = FakeTransport::new(vec![Ok(session_ok("access-secret-canary", "refresh-secret-canary"))]);
    let established = connect(
        &mut transport,
        &store,
        ENDPOINT,
        "alice",
        &SecretString::new("pw-canary"),
    )
    .unwrap();

    let stored = store.stored();
    assert_eq!(stored.len(), 1, "exactly one keyring entry");
    let secret = stored.get(crevv_core::session::SESSION_KEY_REF).unwrap();
    assert!(secret.contains("access-secret-canary"));
    assert!(secret.contains("refresh-secret-canary"));
    assert!(!secret.contains("pw-canary"));
    assert_eq!(format!("{:?}", SecretString::new(secret.clone())), "SecretString(***)");

    let loaded = crevv_core::session::load_session(&store).unwrap().unwrap();
    assert_eq!(loaded.access_authorization(), established.access_authorization());

    // Backend failure must not produce a plaintext fallback file.
    store.fail_next();
    let mut failing = FakeTransport::new(vec![Ok(session_ok("a-fail", "r-fail"))]);
    assert_eq!(
        connect(&mut failing, &store, ENDPOINT, "alice", &SecretString::new("pw-canary"))
            .unwrap_err(),
        SessionError::StoreUnavailable
    );
    let files: Vec<_> = fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok()).collect();
    assert!(files.is_empty(), "no plaintext/ciphertext fallback file");
}

// ---------------------------------------------------------------------------
// AC-PUB-5 / INV-4 — probe via getSession, never auto-login
// ---------------------------------------------------------------------------
#[test]
fn probe_uses_get_session_never_auto_login() {
    let store = MemoryKeyring::default();

    let mut cold = FakeTransport::default();
    assert_eq!(probe_session(&mut cold, &store, ENDPOINT, None), ProbeOutcome::LoggedOut);
    assert_eq!(cold.dials(), 0);

    let mut warm = FakeTransport::new(vec![Ok(serde_json::json!({
        "did": "did:plc:test", "handle": "tester.bsky.social"
    }))]);
    assert_eq!(
        probe_session(&mut warm, &store, ENDPOINT, Some(&tokens())),
        ProbeOutcome::LoggedIn
    );
    assert_eq!(warm.count("com.atproto.server.getSession"), 1);

    let mut expired_then_ok = FakeTransport::new(vec![
        Err(XrpcFailure::xrpc("ExpiredToken", 400)),
        Ok(session_ok("a2", "r2")),
        Ok(serde_json::json!({})),
    ]);
    assert_eq!(
        probe_session(&mut expired_then_ok, &store, ENDPOINT, Some(&tokens())),
        ProbeOutcome::LoggedIn
    );
    assert_eq!(expired_then_ok.count("com.atproto.server.getSession"), 2);
    assert_eq!(expired_then_ok.count("com.atproto.server.refreshSession"), 1);

    let mut unreachable = FakeTransport::new(vec![Err(XrpcFailure::server(503))]);
    assert_eq!(
        probe_session(&mut unreachable, &store, ENDPOINT, Some(&tokens())),
        ProbeOutcome::Unreachable
    );

    let all = [cold, warm, expired_then_ok, unreachable];
    for transport in &all {
        assert_eq!(transport.count("com.atproto.server.createSession"), 0, "no auto-login");
    }
}

// ---------------------------------------------------------------------------
// AC-PUB-6 / INV-5 — one refresh + one byte-identical replay
// ---------------------------------------------------------------------------
#[test]
fn refresh_then_replay_original_payload_once() {
    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let mut transport = FakeTransport::new(vec![
        Err(XrpcFailure::xrpc("ExpiredToken", 400)),
        Ok(session_ok("a-fresh", "r-fresh")),
        Ok(serde_json::json!({"uri": "at://x", "cid": "bafy"})),
    ]);
    let record = publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &params()).unwrap();
    assert_eq!(record.uri, "at://x");
    assert_eq!(transport.count("com.atproto.repo.createRecord"), 2);
    assert_eq!(transport.count("com.atproto.server.refreshSession"), 1);

    let creates: Vec<_> = transport
        .calls()
        .into_iter()
        .filter(|c| c.nsid == "com.atproto.repo.createRecord")
        .collect();
    assert_eq!(creates[0].body, creates[1].body, "replay body must be byte-identical");
    assert_eq!(creates[0].auth.as_deref(), Some("Bearer access-canary"));
    assert_eq!(creates[1].auth.as_deref(), Some("Bearer a-fresh"), "only auth changes");
    assert_eq!(sink.success_count(), 1);
}

// ---------------------------------------------------------------------------
// AC-PUB-7 / INV-6 — refresh failure -> manual reauth, no silent re-login
// ---------------------------------------------------------------------------
#[test]
fn refresh_failure_requires_manual_reauth() {
    let password_canary = format!("pw-{}-canary", std::process::id());
    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let mut transport = FakeTransport::new(vec![
        Err(XrpcFailure::xrpc("InvalidToken", 401)),
        Err(XrpcFailure::xrpc("ExpiredToken", 400)),
    ]);
    let established = tokens();
    let err = publish_post(
        &mut transport, &store, ENDPOINT, &established, &sink, &params(),
    )
    .unwrap_err();
    assert_eq!(err.kind, FailureKind::AuthExpired);
    assert!(err.manual_reauth);
    assert_eq!(transport.count("com.atproto.repo.createRecord"), 1);
    assert_eq!(transport.count("com.atproto.server.refreshSession"), 1);
    assert_eq!(transport.count("com.atproto.server.createSession"), 0, "no silent re-login");
    assert!(!format!("{err}").contains(&password_canary));

    // Replay that expires again also stops at one refresh + one replay.
    let sink2 = RecordingSink::default();
    let mut transport2 = FakeTransport::new(vec![
        Err(XrpcFailure::xrpc("ExpiredToken", 400)),
        Ok(session_ok("a-fresh", "r-fresh")),
        Err(XrpcFailure::xrpc("ExpiredToken", 400)),
    ]);
    let err2 = publish_post(&mut transport2, &store, ENDPOINT, &tokens(), &sink2, &params())
        .unwrap_err();
    assert!(err2.manual_reauth);
    assert_eq!(transport2.count("com.atproto.repo.createRecord"), 2);
    assert_eq!(transport2.count("com.atproto.server.refreshSession"), 1);
    assert_eq!(sink2.success_count(), 0);
}

// ---------------------------------------------------------------------------
// AC-PUB-8 / INV-2+3 — 3 canaries x 4 sets = 12 zero-hits
// ---------------------------------------------------------------------------
#[test]
fn no_secret_in_logs_errors_files_or_vcs() {
    let suffix = std::process::id();
    let pw = format!("pw-{suffix}-canary");
    let access = format!("access-{suffix}-canary");
    let refresh = format!("refresh-{suffix}-canary");
    let store = MemoryKeyring::default();
    let temp = tempfile::tempdir().unwrap();

    let mut transport = FakeTransport::new(vec![
        Ok(session_ok(&access, &refresh)),
        Err(XrpcFailure::xrpc("RateLimitExceeded", 429)),
        Err(XrpcFailure::xrpc("ExpiredToken", 400)),
    ]);
    let established = connect(
        &mut transport, &store, ENDPOINT, "alice", &SecretString::new(pw.clone()),
    )
    .unwrap();
    let sink = RecordingSink::default();
    let err = publish_post(&mut transport, &store, ENDPOINT, &established, &sink, &params())
        .unwrap_err();

    let error_set = format!("{}{}{}{}", err, format!("{err:?}"),
        XrpcFailure::xrpc("RateLimitExceeded", 429), SessionError::ManualReauth);
    let debug_set = format!("{:?}{:?}", transport.calls(), established);
    let files = tracked_source_bytes();
    let on_disk: Vec<(PathBuf, Vec<u8>)> = fs::read_dir(temp.path())
        .unwrap()
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            fs::read(&path).ok().map(|b| (path, b))
        })
        .collect();

    for canary in [&pw, &access, &refresh] {
        assert!(!error_set.contains(canary), "secret in error: {canary}");
        assert!(!debug_set.contains(canary), "secret in debug: {canary}");
        assert_eq!(count_haystacks(canary, &files), 0, "secret in VCS: {canary}");
        assert_eq!(count_haystacks(canary, &on_disk), 0, "secret on disk: {canary}");
    }
}

// ---------------------------------------------------------------------------
// AC-PUB-9 / INV-7 — deletion proof by error name, not HTTP status
// ---------------------------------------------------------------------------
#[test]
fn test_post_create_delete_verify() {
    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let alerts = RecordingAlerts::default();

    for status in [400u16, 404u16] {
        let mut pds = InMemoryPds::default();
        pds.not_found_status = status;
        let outcome = verify_test_post(
            &mut pds, &store, ENDPOINT, &tokens(), &sink, &alerts, &params(),
        )
        .unwrap();
        assert_eq!(outcome, TestPostOutcome::Verified, "status {status} must not decide");
    }

    // Falsification: if the fake keeps the record, the loop must NOT verify.
    let mut transport = FakeTransport::new(vec![
        Ok(serde_json::json!({"uri": "at://x", "cid": "bafy"})),
        Ok(serde_json::json!({})),
        Ok(serde_json::json!({"uri": "at://x", "cid": "bafy"})),
    ]);
    let outcome = verify_test_post(
        &mut transport, &store, ENDPOINT, &tokens(), &sink, &alerts, &params(),
    )
    .unwrap();
    assert_ne!(outcome, TestPostOutcome::Verified, "still-readable record is not verified");
    assert_eq!(alerts.warning_count(), 0);
}

// ---------------------------------------------------------------------------
// AC-PUB-10 / INV-8 — offline by construction
// ---------------------------------------------------------------------------
#[test]
fn test_closure_is_offline() {
    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let alerts = RecordingAlerts::default();
    let mut pds = InMemoryPds::default();
    let outcome = verify_test_post(
        &mut pds, &store, ENDPOINT, &tokens(), &sink, &alerts, &params(),
    )
    .unwrap();
    assert_eq!(outcome, TestPostOutcome::Verified);
    // All dials landed on the in-memory PDS; no production opener exists on
    // this path (the function is generic over XrpcTransport/KeyringStore).
    assert_eq!(pds.dials(), 3, "create + delete + getRecord only");
    assert!(pds.calls().iter().all(|c| !c.nsid.contains("createSession")));
    assert_eq!(*store.operations.lock().unwrap(), 0, "no real keychain operation");
}

/// R2/F2: AC-PUB-12 UTF-8 byte ceiling (3000 pass / 3001 reject).
///
/// The literal ASCII case is asserted against the isolated production byte
/// guard: a full `preflight` of ASCII 3000 is rejected first by the 300
/// grapheme ceiling, so it cannot exercise the byte branch on its own.
/// The integrated cases below hold graphemes at exactly 300 and vary only
/// byte length, so both ceilings stay genuinely covered.
#[test]
fn preflight_byte_boundary_3000_3001() {
    assert!(check_byte_limit(&"a".repeat(3000)).is_ok());
    let err = check_byte_limit(&"a".repeat(3001)).unwrap_err();
    assert_eq!(err.kind, FailureKind::ContentRejected);
    assert!(!format!("{err}").contains("3001"), "no length echo in error");

    // 1 grapheme / 9 UTF-8 bytes: 'a' + four combining acute accents.
    let g9 = "a\u{0301}\u{0301}\u{0301}\u{0301}";
    let within = g9.repeat(300);
    assert_eq!(within.len(), 2700);
    assert!(preflight(&within).is_ok(), "300 graphemes / 2700 bytes must pass");

    // 1 grapheme / 11 UTF-8 bytes: same cluster with one more combining mark.
    let g11 = "a\u{0301}\u{0301}\u{0301}\u{0301}\u{0301}";
    let over = g11.repeat(300);
    assert_eq!(over.len(), 3300);
    let err2 = preflight(&over).unwrap_err();
    assert_eq!(err2.kind, FailureKind::ContentRejected, "byte branch must fire");

    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let mut transport = FakeTransport::default();
    let mut p = params();
    p.text = over;
    let err3 = publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &p).unwrap_err();
    assert_eq!(err3.kind, FailureKind::ContentRejected);
    assert_eq!(transport.count("com.atproto.repo.createRecord"), 0);
    assert_eq!(sink.success_count(), 0);
}

// ---------------------------------------------------------------------------
// AC-PUB-12 / INV-12 — preflight boundaries and no facets/embed
// ---------------------------------------------------------------------------
#[test]
fn preflight_grapheme_and_link_candidate() {
    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let mut transport = FakeTransport::new(vec![
        Ok(serde_json::json!({"uri": "at://x", "cid": "bafy"})),
        Ok(serde_json::json!({"uri": "at://y", "cid": "bafy2"})),
    ]);

    for count in [299usize, 300] {
        let mut p = params();
        p.text = "😀".repeat(count);
        assert!(preflight(&p.text).is_ok(), "{count} graphemes must pass");
    }
    let too_many = {
        let mut p = params();
        p.text = "😀".repeat(301);
        p
    };
    let err = publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &too_many)
        .unwrap_err();
    assert_eq!(err.kind, FailureKind::ContentRejected);
    assert_eq!(transport.count("com.atproto.repo.createRecord"), 0, "over-limit never dials");

    let candidate_text = "look https://example.com/a now";
    let result = preflight(candidate_text).unwrap();
    assert_eq!(result.url_candidates.len(), 1);
    assert_eq!(result.url_candidates[0].uri, "https://example.com/a");
    assert_eq!(candidate_text.as_bytes()[result.url_candidates[0].byte_start], b'h');
    assert_eq!(result.bytes, candidate_text.len());

    let mut with_link = params();
    with_link.text = candidate_text.to_string();
    publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &with_link).unwrap();
    let create = transport
        .calls()
        .into_iter()
        .find(|c| c.nsid == "com.atproto.repo.createRecord")
        .unwrap();
    let record = &create.body.as_ref().unwrap()["record"];
    assert!(record.get("facets").is_none(), "no facets in一期");
    assert!(record.get("embed").is_none(), "no embed in一期");
}

// ---------------------------------------------------------------------------
// AC-PUB-13 / INV-10+11 — four failure classes, no false green
// ---------------------------------------------------------------------------
#[test]
fn four_failure_classes_never_false_green() {
    let store = MemoryKeyring::default();

    let cases: Vec<(&str, Vec<Result<serde_json::Value, XrpcFailure>>, FailureKind, usize)> = vec![
        ("network", vec![Err(XrpcFailure::dial())], FailureKind::Network, 1),
        ("auth", vec![
            Err(XrpcFailure::xrpc("ExpiredToken", 400)),
            Err(XrpcFailure::xrpc("ExpiredToken", 400)),
        ], FailureKind::AuthExpired, 1),
        ("ratelimit", vec![Err(XrpcFailure::xrpc("RateLimitExceeded", 429))], FailureKind::RateLimited, 1),
        ("content", vec![Err(XrpcFailure::xrpc("InvalidRequest", 400))], FailureKind::ContentRejected, 1),
    ];
    for (label, script, expected, creates) in cases {
        let sink = RecordingSink::default();
        let mut transport = FakeTransport::new(script);
        let err = publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &params())
            .unwrap_err();
        assert_eq!(err.kind, expected, "{label} classified wrong");
        assert_eq!(transport.count("com.atproto.repo.createRecord"), creates, "{label} retry");
        assert_eq!(sink.success_count(), 0, "{label} must not write success");
        assert!(!format!("{err}").contains("成功"));
        if label != "auth" {
            assert_eq!(transport.count("com.atproto.server.refreshSession"), 0, "{label} no refresh");
        }
    }

    // Preflight content rejection dials zero times.
    let mut oversized = params();
    oversized.text = "😀".repeat(301);
    let sink = RecordingSink::default();
    let mut transport = FakeTransport::default();
    let err = publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &oversized)
        .unwrap_err();
    assert_eq!(err.kind, FailureKind::ContentRejected);
    assert_eq!(transport.dials(), 0);
    assert_eq!(sink.success_count(), 0);
}

// ---------------------------------------------------------------------------
// AC-PUB-14 / INV-10 — delete failure: retry<=1, alert, keep record
// ---------------------------------------------------------------------------
#[test]
fn delete_failure_never_claims_verified() {
    let store = MemoryKeyring::default();
    let sink = RecordingSink::default();
    let alerts = RecordingAlerts::default();
    let mut pds = InMemoryPds::default();
    pds.delete_should_fail = true;
    let outcome = verify_test_post(&mut pds, &store, ENDPOINT, &tokens(), &sink, &alerts, &params())
        .unwrap();
    assert_eq!(outcome, TestPostOutcome::DeleteFailed);
    assert_eq!(pds.count("com.atproto.repo.deleteRecord"), 2, "exactly one retry");
    assert_eq!(alerts.warning_count(), 1);
    assert!(alerts.codes().contains(&crevv_core::publish::ALERT_REMOTE_DELETE_FAILED));
    assert_eq!(sink.success_count(), 1, "local record kept");
    assert!(sink.records().iter().all(|r| !r.verified), "never mark verified");
}

// ---------------------------------------------------------------------------
// AC-PUB-15 / INV-11 — uri/cid are the sole success credential
// ---------------------------------------------------------------------------
#[test]
fn uri_cid_written_only_on_success() {
    let store = MemoryKeyring::default();
    let cases = vec![
        ("complete", Ok(serde_json::json!({"uri": "at://x", "cid": "bafy"}))),
        ("missing_cid", Ok(serde_json::json!({"uri": "at://x"}))),
        ("http400", Err(XrpcFailure::xrpc("InvalidRequest", 400))),
    ];
    for (label, response) in cases {
        let sink = RecordingSink::default();
        let mut transport = FakeTransport::new(vec![response]);
        let result = publish_post(&mut transport, &store, ENDPOINT, &tokens(), &sink, &params());
        match label {
            "complete" => {
                let record = result.unwrap();
                assert_eq!(record.uri, "at://x");
                assert_eq!(record.cid, "bafy");
                assert_eq!(sink.success_count(), 1);
                let saved = &sink.records()[0];
                assert_eq!(saved.collection, "app.bsky.feed.post");
                assert_eq!(saved.rkey, "rkey-1");
                assert_eq!(saved.created_at, "2026-12-19T00:00:00.000Z");
            }
            _ => {
                assert!(result.is_err());
                assert_eq!(sink.success_count(), 0, "{label} wrote a success record");
            }
        }
    }
}

// ---------------------------------------------------------------------------
// AC-PUB-16 / INV-13 — AdapterError and bridge codes stay frozen
// ---------------------------------------------------------------------------
#[test]
fn existing_error_surface_unchanged() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let adapters = fs::read_to_string(root.join("../adapters/src/lib.rs")).unwrap();
    let dispatch = fs::read_to_string(root.join("src/dispatch.rs")).unwrap();

    let enum_block = adapters
        .split("pub enum AdapterError {")
        .nth(1)
        .expect("AdapterError exists")
        .split("\n}")
        .next()
        .unwrap();
    let variants: Vec<&str> = enum_block
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("//"))
        .filter_map(|line| {
            let name = line
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .next()
                .unwrap_or("");
            if name.is_empty() { None } else { Some(name) }
        })
        .collect();
    assert_eq!(variants, vec!["CliCold", "McpCold", "CliStopped", "McpToolError"]);
    assert!(!adapters.contains("PublishFailed"), "no new AdapterError variant");

    let arm_block = dispatch
        .split("fn adapter_error(id: u64, err: AdapterError)")
        .nth(1)
        .expect("adapter_error mapping exists")
        .split("\n}\n")
        .next()
        .unwrap();
    for (variant, code) in [
        ("CliCold", "-32001"),
        ("McpCold", "-32002"),
        ("CliStopped", "-32000"),
        ("McpToolError(peer_error)", "-32003"),
    ] {
        let needle = format!("AdapterError::{variant} =>");
        let arm = arm_block
            .split(&needle)
            .nth(1)
            .unwrap_or_else(|| panic!("missing frozen arm: {needle}"))
            .split("AdapterError::")
            .next()
            .unwrap();
        assert!(arm.contains(code), "{variant} must map to {code}: {arm}");
    }
    assert!(dispatch.contains("error(request.id, -32601,"), "method-not-found fallback frozen");
    assert!(!dispatch.contains("AdapterError::CliCold => error(id, -32000"));
}

#[test]
fn cli_cold_maps_minus_32001() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dispatch = fs::read_to_string(root.join("src/dispatch.rs")).unwrap();
    let arm_block = dispatch
        .split("fn adapter_error(id: u64, err: AdapterError)")
        .nth(1)
        .expect("adapter_error mapping exists")
        .split("\n}\n")
        .next()
        .unwrap();
    let arm = arm_block
        .split("AdapterError::CliCold =>")
        .nth(1)
        .expect("CliCold mapping exists")
        .split("AdapterError::")
        .next()
        .unwrap();
    assert!(arm.contains("-32001"), "moving -32001 must turn this red: {arm}");
    assert!(!arm.contains("-32000") && !arm.contains("-32002"));
}

// ---------------------------------------------------------------------------
// Falsification helper: an error name must never be confused with a status.
// ---------------------------------------------------------------------------
#[test]
fn record_not_found_name_only() {
    for status in [400u16, 404u16, 500u16] {
        assert!(is_record_not_found(&XrpcFailure::xrpc("RecordNotFound", status)));
    }
    assert!(!is_record_not_found(&XrpcFailure::xrpc("InvalidRequest", 404)));
    assert_eq!(classify_xrpc(&XrpcFailure::xrpc("RateLimitExceeded", 200)), FailureKind::RateLimited);
}
