//! Integration tests for draft media generation, security boundaries,
//! encrypted media provider secrets, artifact registry containment, and
//! streaming download protections.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crevv_core::draft::media::{
    auth_header_for_media_provider, delete_media_provider, download_media_to_temp,
    execute_media_job, is_key_shaped_string, list_media_providers, mime_matches_form,
    resolve_artifact_path, resolve_media_endpoint_url, store_media_secret,
    store_verified_artifact, unlock_media_secret, upsert_media_provider,
    validate_draft_generate_raw_json, validate_upstream_refs, verify_artifact_file,
    MediaJobSpec, MediaProviderConfig, UpstreamRef, AUDIO_MAX_BYTES, IMAGE_MAX_BYTES,
    VIDEO_MAX_BYTES,
};
use crevv_core::draft::DraftError;
use crevv_core::engine::secret::KeyRoot;
use crevv_store::{DraftArtifact, DraftForm, DraftRecord, DraftStatus, DraftStore};

fn sample_legacy_draft_json() -> &'static str {
    r#"{
        "draft_id": "d-legacy-1",
        "one_liner": "write a post",
        "engine": "cli",
        "engine_id": "cli-local",
        "status": "succeeded",
        "text": "hello legacy",
        "created_at": "2026-12-01T00:00:00Z",
        "updated_at": "2026-12-01T00:00:00Z"
    }"#
}

#[test]
fn legacy_draft_record_defaults_to_text_form_with_empty_artifacts() {
    let rec: DraftRecord = serde_json::from_str(sample_legacy_draft_json()).unwrap();
    assert_eq!(rec.form, None);
    assert_eq!(rec.effective_form(), DraftForm::Text);
    assert!(rec.artifacts.is_empty());
}

#[test]
fn draft_store_finalize_preserves_sanitized_error_and_artifacts_and_save_keeps_them() {
    let tmp = tempfile::tempdir().unwrap();
    let store = DraftStore::open(tmp.path()).unwrap();

    // Failed draft preserves error message across reopen.
    store
        .insert(DraftRecord {
            draft_id: "d-fail".into(),
            one_liner: "make image".into(),
            engine: "api".into(),
            engine_id: "prov-img".into(),
            persona: None,
            status: DraftStatus::Running,
            text: "make image".into(),
            created_at: "2026-12-28T00:00:00Z".into(),
            updated_at: "2026-12-28T00:00:00Z".into(),
            error: None,
            interrupted: None,
            form: Some(DraftForm::Image),
            artifacts: Vec::new(),
        })
        .unwrap();
    store
        .finalize_with_outcome(
            "d-fail",
            DraftStatus::Failed,
            "make image",
            "2026-12-28T00:00:05Z",
            Some("MIME mismatch: expected image/*"),
            Some(&[]),
        )
        .unwrap();
    drop(store);

    let reopened = DraftStore::open(tmp.path()).unwrap();
    let failed = reopened.read("d-fail").unwrap();
    assert_eq!(failed.status, DraftStatus::Failed);
    assert_eq!(failed.error.as_deref(), Some("MIME mismatch: expected image/*"));
    assert!(failed.artifacts.is_empty());

    // Succeeded media draft persists form + artifacts; save_text never wipes them.
    let art = DraftArtifact {
        artifact_id: "art-1".into(),
        form: DraftForm::Image,
        mime: "image/png".into(),
        file_ref: "crevv-artifact://localhost/art-1".into(),
        bytes: 42,
        width: Some(100),
        height: Some(100),
        duration_ms: None,
        provider: "prov-img".into(),
        model: "img-v1".into(),
        created_at: "2026-12-28T00:00:06Z".into(),
    };
    reopened
        .insert(DraftRecord {
            draft_id: "d-img".into(),
            one_liner: "sunset".into(),
            engine: "api".into(),
            engine_id: "prov-img".into(),
            persona: None,
            status: DraftStatus::Running,
            text: "sunset".into(),
            created_at: "2026-12-28T00:00:06Z".into(),
            updated_at: "2026-12-28T00:00:06Z".into(),
            error: None,
            interrupted: None,
            form: Some(DraftForm::Image),
            artifacts: Vec::new(),
        })
        .unwrap();
    reopened
        .finalize_with_outcome(
            "d-img",
            DraftStatus::Succeeded,
            "sunset",
            "2026-12-28T00:00:07Z",
            None,
            Some(std::slice::from_ref(&art)),
        )
        .unwrap();

    let saved = reopened
        .save_text("d-img", "sunset updated prompt", "2026-12-28T00:00:07Z", "2026-12-28T00:00:08Z")
        .unwrap();
    assert_eq!(saved.form, Some(DraftForm::Image));
    assert_eq!(saved.artifacts.len(), 1);
    assert_eq!(saved.artifacts[0].artifact_id, "art-1");
}

#[test]
fn raw_json_validator_rejects_forbidden_keys_and_key_shaped_values() {
    for field in ["api_key", "apiKey", "key", "token", "authorization", "secret", "base_url", "baseUrl"] {
        let payload = serde_json::json!({
            "engine": "api",
            "engine_id": "e1",
            "one_liner": "hello",
            "request_id": 1,
            field: "dummy",
        });
        assert!(
            validate_draft_generate_raw_json(&payload).is_err(),
            "forbidden field {field} must be rejected before deserialization"
        );
    }

    let key_value = serde_json::json!({
        "engine": "api",
        "engine_id": "e1",
        "one_liner": "sk-test-fake-secret-value-123456",
        "request_id": 2,
    });
    assert!(validate_draft_generate_raw_json(&key_value).is_err());
    assert!(is_key_shaped_string("AIzaFakeKey12345"));
    assert!(is_key_shaped_string("Bearer fake-token"));

    let unknown_upstream = serde_json::json!({
        "engine": "api",
        "engine_id": "e1",
        "one_liner": "hello",
        "request_id": 3,
        "upstream_refs": [{ "source_type": "text", "text": "ok", "file_path": "/etc/passwd" }],
    });
    assert!(validate_draft_generate_raw_json(&unknown_upstream).is_err());

    let valid = serde_json::json!({
        "engine": "api",
        "engine_id": "e1",
        "one_liner": "generate a calm poster",
        "request_id": 4,
        "form": "image",
        "upstream_refs": [{ "source_type": "text", "text": "brand palette is warm" }],
    });
    assert!(validate_draft_generate_raw_json(&valid).is_ok());
}

#[test]
fn media_provider_config_and_encrypted_secret_are_isolated_per_provider() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg_root = tmp.path().join("cfg");
    let key_root = KeyRoot::under(tmp.path().join("keys"));
    std::fs::create_dir_all(&cfg_root).unwrap();

    upsert_media_provider(
        &cfg_root,
        &key_root,
        MediaProviderConfig {
            provider_id: "img-prov".into(),
            form: DraftForm::Image,
            name: "Img".into(),
            base_url: "https://api.example.com/v1/images".into(),
            model: "img-model".into(),
            key_mask: String::new(),
            allow_private: false,
            price_per_call_usd: None,
        },
    )
    .unwrap();
    upsert_media_provider(
        &cfg_root,
        &key_root,
        MediaProviderConfig {
            provider_id: "music-prov".into(),
            form: DraftForm::Music,
            name: "Music".into(),
            base_url: "https://api.example.com/v1/music".into(),
            model: "music-model".into(),
            key_mask: String::new(),
            allow_private: false,
            price_per_call_usd: None,
        },
    )
    .unwrap();

    let mask_img = store_media_secret(&cfg_root, &key_root, "img-prov", "pass-1", b"fake-img-9999").unwrap();
    let mask_mus = store_media_secret(&cfg_root, &key_root, "music-prov", "pass-2", b"fake-mus-8888").unwrap();
    assert_eq!(mask_img, "••••9999");
    assert_eq!(mask_mus, "••••8888");

    let list = list_media_providers(&cfg_root, &key_root).unwrap();
    assert_eq!(list.len(), 2);
    assert!(list.iter().all(|p| p.key_configured));
    // Plaintext keys never appear in provider JSON on disk.
    let raw_cfg = std::fs::read_to_string(cfg_root.join("media_providers.json")).unwrap();
    assert!(!raw_cfg.contains("fake-img-9999"));
    assert!(!raw_cfg.contains("fake-mus-8888"));

    assert_eq!(
        unlock_media_secret(&key_root, "img-prov", "pass-1").unwrap(),
        b"fake-img-9999"
    );
    assert!(unlock_media_secret(&key_root, "img-prov", "wrong").is_err());

    let (deleted, secret_deleted) = delete_media_provider(&cfg_root, &key_root, "img-prov").unwrap();
    assert!(deleted && secret_deleted);
    assert_eq!(list_media_providers(&cfg_root, &key_root).unwrap().len(), 1);
}

#[test]
fn artifact_registry_blocks_traversal_and_escaping_symlinks_and_checks_mime() {
    let tmp = tempfile::tempdir().unwrap();
    let data_root = tmp.path().join("data");
    std::fs::create_dir_all(&data_root).unwrap();

    let art = store_verified_artifact(
        &data_root,
        "art-img-1",
        DraftForm::Image,
        "image/png",
        b"\x89PNG\r\n\x1a\nfake",
        "img-prov",
        "img-m",
        Some(1),
        Some(1),
        None,
    )
    .unwrap();
    assert_eq!(art.form, DraftForm::Image);
    assert!(resolve_artifact_path(&data_root, "art-img-1").is_ok());

    for bad in ["../secret", "a/b", "a\\b", "..", "", "nonexistent"] {
        assert!(resolve_artifact_path(&data_root, bad).is_err(), "{bad} must be rejected");
    }

    // Symlink pointing outside artifacts root must be rejected.
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside.png");
        std::fs::write(&outside, b"secret").unwrap();
        let link = data_root.join("artifacts").join("escape.png");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let mut entries = crevv_core::draft::media::load_artifact_registry(&data_root).unwrap();
        entries.push(crevv_core::draft::media::ArtifactRegistryEntry {
            artifact_id: "art-escape".into(),
            rel_path: "escape.png".into(),
            form: DraftForm::Image,
            mime: "image/png".into(),
            bytes: 6,
            width: None,
            height: None,
            duration_ms: None,
            provider: "p".into(),
            model: "m".into(),
            created_at: "2026-12-28T00:00:00Z".into(),
        });
        let json = serde_json::to_vec_pretty(&entries).unwrap();
        std::fs::write(data_root.join("artifacts").join("artifacts.json"), json).unwrap();
        assert!(resolve_artifact_path(&data_root, "art-escape").is_err());
    }

    // Empty file and MIME mismatch must fail verification.
    let empty_path = tmp.path().join("empty.png");
    std::fs::write(&empty_path, b"").unwrap();
    assert!(verify_artifact_file(&empty_path, DraftForm::Image, "image/png").is_err());
    assert!(verify_artifact_file(Path::new("/definitely/missing.png"), DraftForm::Image, "image/png").is_err());
    assert!(!mime_matches_form("text/plain", DraftForm::Image));
    assert!(!mime_matches_form("image/png", DraftForm::Video));
    assert!(mime_matches_form("audio/mpeg", DraftForm::Audio));
    assert!(mime_matches_form("audio/wav", DraftForm::Music));

    // Verify upstream_refs validates registered artifact and rejects traversal.
    let ok_refs = validate_upstream_refs(
        &data_root,
        &[
            UpstreamRef {
                source_type: "text".into(),
                source_node_id: Some("n1".into()),
                text: Some("context text".into()),
                artifact_id: None,
                form: Some(DraftForm::Text),
                mime: None,
            },
            UpstreamRef {
                source_type: "artifact".into(),
                source_node_id: Some("n2".into()),
                text: None,
                artifact_id: Some("art-img-1".into()),
                form: Some(DraftForm::Image),
                mime: Some("image/png".into()),
            },
        ],
        "",
    );
    assert!(ok_refs.is_ok());

    let bad_refs = validate_upstream_refs(
        &data_root,
        &[UpstreamRef {
            source_type: "artifact".into(),
            source_node_id: Some("n2".into()),
            text: None,
            artifact_id: Some("../outside".into()),
            form: Some(DraftForm::Image),
            mime: Some("image/png".into()),
        }],
        "",
    );
    assert!(bad_refs.is_err());
}

#[test]
fn streaming_download_strips_credentials_on_redirect_and_enforces_byte_cap() {
    assert!(IMAGE_MAX_BYTES > 8 * 1024 * 1024);
    assert!(VIDEO_MAX_BYTES > IMAGE_MAX_BYTES);
    assert!(AUDIO_MAX_BYTES > 8 * 1024 * 1024);

    // Local CDN target server: records whether Authorization header was leaked.
    let saw_auth_on_redirect = Arc::new(AtomicBool::new(false));
    let saw_flag = Arc::clone(&saw_auth_on_redirect);
    let cdn_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let cdn_addr = cdn_listener.local_addr().unwrap();
    let cdn_thread = thread::spawn(move || {
        if let Ok((mut stream, _)) = cdn_listener.accept() {
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            if req.contains("authorization:") {
                saw_flag.store(true, Ordering::SeqCst);
            }
            let body = b"fake-media-payload-bytes";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.write_all(body);
        }
    });

    // Origin server returns 302 redirect to CDN server.
    let origin_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin_addr = origin_listener.local_addr().unwrap();
    let origin_thread = thread::spawn(move || {
        if let Ok((mut stream, _)) = origin_listener.accept() {
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{cdn_addr}/asset.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let dest = tmp.path().join("dl.png");
    let (mime, bytes) = download_media_to_temp(
        &format!("http://{origin_addr}/start"),
        Some("Bearer test-canary-token"),
        false,
        1024,
        Duration::from_secs(5),
        &dest,
        &|| false,
    )
    .unwrap();
    origin_thread.join().unwrap();
    cdn_thread.join().unwrap();

    assert_eq!(mime, "image/png");
    assert_eq!(bytes, b"fake-media-payload-bytes".len() as u64);
    assert!(
        !saw_auth_on_redirect.load(Ordering::SeqCst),
        "redirect hop must never forward Authorization header"
    );

    // Byte cap exceeded deletes temp file and returns error.
    let cap_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let cap_addr = cap_listener.local_addr().unwrap();
    let cap_thread = thread::spawn(move || {
        if let Ok((mut stream, _)) = cap_listener.accept() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let body = vec![b'x'; 2048];
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.write_all(&body);
        }
    });
    let too_big = tmp.path().join("too-big.png");
    let err = download_media_to_temp(
        &format!("http://{cap_addr}/big.png"),
        None,
        false,
        512,
        Duration::from_secs(5),
        &too_big,
        &|| false,
    )
    .unwrap_err();
    cap_thread.join().unwrap();
    assert!(matches!(err, DraftError::Peer(_)));
    assert!(!too_big.exists(), "temp file must be removed when byte cap exceeded");
}

#[test]
fn video_job_polls_to_completion_and_cancel_writes_no_artifact() {
    let tmp = tempfile::tempdir().unwrap();
    let data_root = tmp.path().join("data");
    std::fs::create_dir_all(&data_root).unwrap();

    let polls = Arc::new(AtomicUsize::new(0));
    let polls_srv = Arc::clone(&polls);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = thread::spawn(move || {
        for _ in 0..3 {
            let Ok((mut stream, _)) = listener.accept() else { break };
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            if req.starts_with("POST /v1/video") {
                let body = format!(
                    r#"{{"id":"v1","status":"running","status_url":"http://{addr}/v1/video/v1"}}"#
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            } else if req.starts_with("GET /v1/video/v1 ") {
                polls_srv.fetch_add(1, Ordering::SeqCst);
                let body = format!(
                    r#"{{"id":"v1","status":"succeeded","video_url":"http://{addr}/v1/video/v1.mp4"}}"#
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            } else {
                let bytes = b"fake-mp4-data";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(bytes);
            }
        }
    });

    let spec = MediaJobSpec {
        data_root: data_root.clone(),
        artifact_id: "art-vid-1".into(),
        form: DraftForm::Video,
        prompt: "slow pan over forest".into(),
        provider: MediaProviderConfig {
            provider_id: "vid-local".into(),
            form: DraftForm::Video,
            name: "Local Video".into(),
            base_url: format!("http://{addr}/v1/video"),
            model: "vid-model-1".into(),
            key_mask: "••••1234".into(),
            allow_private: false,
            price_per_call_usd: Some(0.25),
        },
        api_key: b"test-video-key-1234".to_vec(),
        media_params: serde_json::json!({ "aspect": "16:9", "duration_s": 5, "cost_cap_usd": 1.0 }),
        upstream_refs: Vec::new(),
    };
    let mut frames = Vec::new();
    let artifact = execute_media_job(&spec, &mut |f| frames.push(f), &|| false).unwrap();
    srv.join().unwrap();

    assert_eq!(artifact.form, DraftForm::Video);
    assert_eq!(artifact.mime, "video/mp4");
    assert!(artifact.bytes > 0);
    assert_eq!(polls.load(Ordering::SeqCst), 1);
    assert!(!frames.is_empty());

    // Pre-cancelled job returns Cancelled and leaves no artifact.
    let cancel_spec = MediaJobSpec {
        artifact_id: "art-vid-cancelled".into(),
        ..spec
    };
    let err = execute_media_job(&cancel_spec, &mut |_| {}, &|| true).unwrap_err();
    assert_eq!(err, DraftError::Cancelled);
    assert!(resolve_artifact_path(&data_root, "art-vid-cancelled").is_err());
}

#[test]
fn endpoint_resolution_and_auth_headers_match_provider_protocols() {
    assert_eq!(
        resolve_media_endpoint_url("https://api.openai.com/v1", DraftForm::Image, "openai", None).unwrap(),
        "https://api.openai.com/v1/images/generations"
    );
    assert_eq!(
        resolve_media_endpoint_url("https://api.openai.com/v1", DraftForm::Audio, "openai-audio", Some("nova")).unwrap(),
        "https://api.openai.com/v1/audio/speech"
    );
    assert_eq!(
        resolve_media_endpoint_url("https://aihubmix.com/v1/", DraftForm::Audio, "aihubmix-audio", None).unwrap(),
        "https://aihubmix.com/v1/audio/speech"
    );
    assert_eq!(
        resolve_media_endpoint_url("https://api.elevenlabs.io/v1", DraftForm::Audio, "elevenlabs", Some("voice123")).unwrap(),
        "https://api.elevenlabs.io/v1/text-to-speech/voice123"
    );
    assert_eq!(
        resolve_media_endpoint_url("https://api.fish.audio/v1", DraftForm::Audio, "fishaudio", None).unwrap(),
        "https://api.fish.audio/v1/tts"
    );
    // Already-specific custom URLs are preserved verbatim.
    assert_eq!(
        resolve_media_endpoint_url("https://gateway.example/custom/gen", DraftForm::Music, "suno", None).unwrap(),
        "https://gateway.example/custom/gen"
    );
    // Path traversal inside ElevenLabs voice parameter is rejected.
    assert!(
        resolve_media_endpoint_url("https://api.elevenlabs.io/v1", DraftForm::Audio, "elevenlabs", Some("../bad")).is_err()
    );
    assert_eq!(
        auth_header_for_media_provider("elevenlabs", "https://api.elevenlabs.io/v1", "k-1"),
        ("xi-api-key", "k-1".to_string())
    );
    assert_eq!(
        auth_header_for_media_provider("openai-audio", "https://api.openai.com/v1", "k-2"),
        ("Authorization", "Bearer k-2".to_string())
    );

    // Verify real local HTTP requests hit resolved paths with expected auth headers & JSON payloads.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let cap_srv = Arc::clone(&captured);
    let srv = thread::spawn(move || {
        for i in 0..3 {
            let Ok((mut stream, _)) = listener.accept() else { break };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut data = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        data.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&data);
                        if let Some(hdr_end) = text.find("\r\n\r\n") {
                            let hdr = &text[..hdr_end];
                            let content_len = hdr
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        v.trim().parse::<usize>().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            if data.len() >= hdr_end + 4 + content_len {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let req = String::from_utf8_lossy(&data).to_string();
            cap_srv.lock().unwrap().push(req);
            if i == 0 {
                // Image response (base64 PNG)
                let body = r#"{"data":[{"b64_json":"iVBORw0KGgo="}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            } else {
                let bytes = b"ID3fake-audio";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(bytes);
            }
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let data_root = tmp.path().join("data");
    std::fs::create_dir_all(&data_root).unwrap();

    // 1. OpenAI image root URL -> POST /v1/images/generations
    let img_art = execute_media_job(
        &MediaJobSpec {
            data_root: data_root.clone(),
            artifact_id: "art-ep-img".into(),
            form: DraftForm::Image,
            prompt: "sunset".into(),
            provider: MediaProviderConfig {
                provider_id: "openai".into(),
                form: DraftForm::Image,
                name: "OpenAI".into(),
                base_url: format!("http://{addr}/v1"),
                model: "gpt-image-1".into(),
                key_mask: "••••1111".into(),
                allow_private: false,
                price_per_call_usd: None,
            },
            api_key: b"test-openai-1111".to_vec(),
            media_params: serde_json::json!({}),
            upstream_refs: Vec::new(),
        },
        &mut |_| {},
        &|| false,
    )
    .unwrap();
    assert_eq!(img_art.form, DraftForm::Image);

    // 2. OpenAI secondary audio slot root URL -> POST /v1/audio/speech
    let aud_art = execute_media_job(
        &MediaJobSpec {
            data_root: data_root.clone(),
            artifact_id: "art-ep-aud".into(),
            form: DraftForm::Audio,
            prompt: "hello voice".into(),
            provider: MediaProviderConfig {
                provider_id: "openai-audio".into(),
                form: DraftForm::Audio,
                name: "OpenAI".into(),
                base_url: format!("http://{addr}/v1"),
                model: "tts-1-hd".into(),
                key_mask: "••••2222".into(),
                allow_private: false,
                price_per_call_usd: None,
            },
            api_key: b"test-openai-2222".to_vec(),
            media_params: serde_json::json!({ "voice": "nova" }),
            upstream_refs: Vec::new(),
        },
        &mut |_| {},
        &|| false,
    )
    .unwrap();
    assert_eq!(aud_art.form, DraftForm::Audio);

    // 3. ElevenLabs root URL -> POST /v1/text-to-speech/voice42 with xi-api-key header
    let el_art = execute_media_job(
        &MediaJobSpec {
            data_root: data_root.clone(),
            artifact_id: "art-ep-el".into(),
            form: DraftForm::Audio,
            prompt: "eleven hello".into(),
            provider: MediaProviderConfig {
                provider_id: "elevenlabs".into(),
                form: DraftForm::Audio,
                name: "ElevenLabs".into(),
                base_url: format!("http://{addr}/v1"),
                model: "eleven_multilingual_v2".into(),
                key_mask: "••••3333".into(),
                allow_private: false,
                price_per_call_usd: None,
            },
            api_key: b"test-el-3333".to_vec(),
            media_params: serde_json::json!({ "voice": "voice42" }),
            upstream_refs: Vec::new(),
        },
        &mut |_| {},
        &|| false,
    )
    .unwrap();
    assert_eq!(el_art.form, DraftForm::Audio);

    srv.join().unwrap();
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert!(reqs[0].starts_with("POST /v1/images/generations "));
    assert!(reqs[0].to_ascii_lowercase().contains("authorization: bearer test-openai-1111"));
    assert!(reqs[1].starts_with("POST /v1/audio/speech "));
    assert!(reqs[1].to_ascii_lowercase().contains("authorization: bearer test-openai-2222"));
    assert!(reqs[1].contains("\"voice\":\"nova\""));
    assert!(reqs[2].starts_with("POST /v1/text-to-speech/voice42 "));
    assert!(reqs[2].to_ascii_lowercase().contains("xi-api-key: test-el-3333"));
    assert!(!reqs[2].to_ascii_lowercase().contains("authorization:"));
    assert!(reqs[2].contains("\"model_id\":\"eleven_multilingual_v2\""));
    assert!(reqs[2].contains("\"text\":\"eleven hello\""));
}
