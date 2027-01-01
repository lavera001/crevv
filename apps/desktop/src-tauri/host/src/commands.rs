//! Tauri invoke commands: thin forwards into the bridge library.
//!
//! Every command maps one UI call onto one bridge call and nothing else. No
//! business logic lives here, so the bridge stays independently testable in
//! headless environments.

use tauri::Manager;
use crevv_desktop_bridge::{
    adapter_config_list, adapter_config_save, adapter_mcp_ensure, adapter_mcp_list_changed,
    adapter_mcp_tools, adapter_probe, adapter_status, artifact_read, backup_export, backup_import,
    backup_reset, bridge_socket_path, draft_cancel, draft_create, draft_delete, draft_generate,
    draft_list, draft_progress, draft_read, draft_save, draft_status, engine_cli_models,
    engine_ollama_local_probe,
    engine_cli_scan, engine_config_delete, engine_config_save, engine_list, engine_secret_set,
    engine_cli_login_cancel, engine_cli_login_input, engine_cli_login_poll,
    engine_cli_login_probe, engine_cli_login_start, engine_secret_delete, engine_secret_unlock,
    engine_set_active, engine_test_cli, marketing_calendar_list, media_provider_delete,
    media_provider_list, media_provider_save,
    engine_cli_install_cancel, engine_cli_install_current,
    engine_cli_install_poll, engine_cli_install_start, engine_cli_scan, engine_config_delete, engine_config_save, engine_list, engine_secret_set,
    engine_secret_delete, engine_secret_unlock, engine_set_active, engine_test_cli, marketing_calendar_list, media_provider_delete, media_provider_list, media_provider_save,
    media_secret_set, media_secret_unlock, ping, plugin_host_script_run, plugin_video_gen,
    plugin_video_gen_cancel, plugin_video_gen_status, publish_history, publish_post,
    publish_preflight, publish_resolve_unknown, publish_test_post, shutdown, social_connect,
    social_disconnect, social_status, social_x_oauth2_cancel, social_x_oauth2_poll,
    social_x_oauth2_start, validate_external_url, BridgeClient, BridgeError, BridgeResponse,
};

#[tauri::command]
pub fn bridge_ping() -> BridgeResponse {
    ping()
}

#[tauri::command]
pub fn bridge_adapter_status() -> BridgeResponse {
    adapter_status()
}

#[tauri::command]
pub fn bridge_adapter_mcp_ensure() -> BridgeResponse {
    adapter_mcp_ensure()
}

#[tauri::command]
pub fn bridge_adapter_mcp_tools(cursor: Option<String>) -> BridgeResponse {
    adapter_mcp_tools(cursor)
}

#[tauri::command]
pub fn bridge_adapter_mcp_list_changed() -> BridgeResponse {
    adapter_mcp_list_changed()
}

#[tauri::command]
pub fn bridge_adapter_probe(tool_id: String) -> BridgeResponse {
    adapter_probe(&tool_id)
}

#[tauri::command]
pub fn bridge_adapter_config_list() -> BridgeResponse {
    adapter_config_list()
}

#[tauri::command]
pub fn bridge_adapter_config_save(config: serde_json::Value) -> BridgeResponse {
    adapter_config_save(config)
}

#[tauri::command]
pub fn bridge_shutdown() -> BridgeResponse {
    shutdown()
}

// M3 draft/engine surface: thin forwards, params pass through verbatim.

#[tauri::command]
pub fn bridge_draft_generate(params: serde_json::Value) -> BridgeResponse {
    draft_generate(params)
}

#[tauri::command]
pub fn bridge_draft_cancel(params: serde_json::Value) -> BridgeResponse {
    draft_cancel(params)
}

#[tauri::command]
pub fn bridge_draft_status(params: serde_json::Value) -> BridgeResponse {
    draft_status(params)
}

#[tauri::command]
pub fn bridge_draft_progress(params: serde_json::Value) -> BridgeResponse {
    draft_progress(params)
}

#[tauri::command]
pub fn bridge_draft_list(params: serde_json::Value) -> BridgeResponse {
    draft_list(params)
}

#[tauri::command]
pub fn bridge_draft_read(params: serde_json::Value) -> BridgeResponse {
    draft_read(params)
}

#[tauri::command]
pub fn bridge_draft_save(params: serde_json::Value) -> BridgeResponse {
    draft_save(params)
}

#[tauri::command]
pub fn bridge_draft_create(params: serde_json::Value) -> BridgeResponse {
    draft_create(params)
}

#[tauri::command]
pub fn bridge_draft_delete(params: serde_json::Value) -> BridgeResponse {
    draft_delete(params)
}

#[tauri::command]
pub fn bridge_engine_list() -> BridgeResponse {
    engine_list()
}

#[tauri::command]
pub fn bridge_engine_cli_scan(params: serde_json::Value) -> BridgeResponse {
    engine_cli_scan(params)
}

#[tauri::command]
pub fn bridge_engine_cli_install_start(params: serde_json::Value) -> BridgeResponse {
    engine_cli_install_start(params)
}

#[tauri::command]
pub fn bridge_engine_cli_install_poll(params: serde_json::Value) -> BridgeResponse {
    engine_cli_install_poll(params)
}

#[tauri::command]
pub fn bridge_engine_cli_install_cancel(params: serde_json::Value) -> BridgeResponse {
    engine_cli_install_cancel(params)
}

#[tauri::command]
pub fn bridge_engine_cli_install_current(params: serde_json::Value) -> BridgeResponse {
    engine_cli_install_current(params)
}

#[tauri::command]
pub fn bridge_engine_cli_models(params: serde_json::Value) -> BridgeResponse {
    engine_cli_models(params)
}

#[tauri::command]
pub fn bridge_engine_ollama_local_probe(params: serde_json::Value) -> BridgeResponse {
    engine_ollama_local_probe(params)
}

#[tauri::command]
pub fn bridge_engine_test_cli(params: serde_json::Value) -> BridgeResponse {
    engine_test_cli(params)
}

#[tauri::command]
pub fn bridge_engine_cli_login_start(params: serde_json::Value) -> BridgeResponse {
    engine_cli_login_start(params)
}

#[tauri::command]
pub fn bridge_engine_cli_login_poll(params: serde_json::Value) -> BridgeResponse {
    engine_cli_login_poll(params)
}

#[tauri::command]
pub fn bridge_engine_cli_login_input(params: serde_json::Value) -> BridgeResponse {
    engine_cli_login_input(params)
}

#[tauri::command]
pub fn bridge_engine_cli_login_cancel(params: serde_json::Value) -> BridgeResponse {
    engine_cli_login_cancel(params)
}

#[tauri::command]
pub fn bridge_engine_cli_login_probe(params: serde_json::Value) -> BridgeResponse {
    engine_cli_login_probe(params)
}

#[tauri::command]
pub fn bridge_engine_set_active(params: serde_json::Value) -> BridgeResponse {
    engine_set_active(params)
}

#[tauri::command]
pub fn bridge_engine_config_save(params: serde_json::Value) -> BridgeResponse {
    engine_config_save(params)
}

#[tauri::command]
pub fn bridge_engine_config_delete(params: serde_json::Value) -> BridgeResponse {
    engine_config_delete(params)
}

#[tauri::command]
pub fn bridge_engine_secret_set(params: serde_json::Value) -> BridgeResponse {
    engine_secret_set(params)
}

#[tauri::command]
pub fn bridge_engine_secret_unlock(params: serde_json::Value) -> BridgeResponse {
    engine_secret_unlock(params)
}

#[tauri::command]
pub fn bridge_engine_secret_delete(params: serde_json::Value) -> BridgeResponse {
    engine_secret_delete(params)
}

#[tauri::command]
pub fn bridge_marketing_calendar_list(params: serde_json::Value) -> BridgeResponse {
    marketing_calendar_list(params)
}

// --- CV-70 video generation commands (ADR-5) -----------------------------
// Thin forwards to the bridge crate; `(params: Value)` shape per the HANDOFF
// Tauri args hard rule. Top-level `{params}` is enforced in bridge.ts.

#[tauri::command]
pub fn bridge_plugin_video_gen(params: serde_json::Value) -> BridgeResponse {
    plugin_video_gen(params)
}

#[tauri::command]
pub fn bridge_plugin_video_gen_status(params: serde_json::Value) -> BridgeResponse {
    plugin_video_gen_status(params)
}

#[tauri::command]
pub fn bridge_plugin_video_gen_cancel(params: serde_json::Value) -> BridgeResponse {
    plugin_video_gen_cancel(params)
}

// --- CV-52 workbench archive ---------------------------------------------
//
// These two commands cannot use the bridge crate's `forward()` helper: it is
// private to that crate, as are `BridgeResponse::from_response`/`from_error`.
// The workbench methods stay off the bridge crate's fixed method set (the
// bridge `BRIDGE_METHODS` array is a shell-surface contract, CV-70 extended it
// 21→24 for video but workbench still forwards through the public
// `BridgeClient`). We forward through `BridgeClient` + `bridge_socket_path()`
// and hand-write the equivalent response mapping here. The three mapping arms
// are unit-tested below.

/// Map a JSON-RPC outcome (already split into primitives so this is testable
/// without naming the bridge crate's private response type).
fn map_rpc_outcome(
    error: Option<(i64, String, Option<serde_json::Value>)>,
    result: Option<serde_json::Value>,
) -> BridgeResponse {
    match error {
        Some((code, message, data)) => BridgeResponse::Err {
            ok: false,
            code,
            message,
            data,
        },
        None => BridgeResponse::Ok { ok: true, result },
    }
}

/// Map a transport-level bridge failure to the same shape `forward()` uses.
fn map_transport_error(error: &BridgeError) -> BridgeResponse {
    BridgeResponse::Err {
        ok: false,
        code: error.code(),
        message: error.to_string(),
        data: None,
    }
}

/// Forward one workbench method over the bridge's public UDS client.
fn forward_workbench(method: &str, params: serde_json::Value) -> BridgeResponse {
    let socket = bridge_socket_path();
    let response = BridgeClient::connect(&socket).and_then(|mut client| client.call(method, params));
    match response {
        Ok(reply) => map_rpc_outcome(
            reply
                .error
                .as_ref()
                .map(|e| (e.code, e.message.clone(), e.data.clone())),
            reply.result.clone(),
        ),
        Err(error) => map_transport_error(&error),
    }
}

#[tauri::command]
pub fn bridge_workbench_read(params: serde_json::Value) -> BridgeResponse {
    forward_workbench("workbench.read", params)
}

#[tauri::command]
pub fn bridge_workbench_write(params: serde_json::Value) -> BridgeResponse {
    forward_workbench("workbench.write", params)
}

// --- M4 social/publish commands (CV-68, plan §6.3(b)) ----------------------
// Thin forwards only; names require owner review / M2 protocol freeze.

#[tauri::command]
pub fn bridge_social_connect(params: serde_json::Value) -> BridgeResponse {
    social_connect(params)
}

#[tauri::command]
pub fn bridge_social_status(params: serde_json::Value) -> BridgeResponse {
    social_status(params)
}

#[tauri::command]
pub fn bridge_social_disconnect(params: serde_json::Value) -> BridgeResponse {
    social_disconnect(params)
}

#[tauri::command]
pub fn bridge_social_x_oauth2_start(params: serde_json::Value) -> BridgeResponse {
    social_x_oauth2_start(params)
}

#[tauri::command]
pub fn bridge_social_x_oauth2_poll(params: serde_json::Value) -> BridgeResponse {
    social_x_oauth2_poll(params)
}

#[tauri::command]
pub fn bridge_social_x_oauth2_cancel(params: serde_json::Value) -> BridgeResponse {
    social_x_oauth2_cancel(params)
}

#[tauri::command]
pub fn bridge_publish_preflight(params: serde_json::Value) -> BridgeResponse {
    publish_preflight(params)
}

#[tauri::command]
pub fn bridge_publish_post(params: serde_json::Value) -> BridgeResponse {
    publish_post(params)
}

#[tauri::command]
pub fn bridge_publish_resolve_unknown(params: serde_json::Value) -> BridgeResponse {
    publish_resolve_unknown(params)
}

/// Controlled external browser launcher restricted to the exact allowlist in
/// `crevv_core::external_url::validate_external_url`.
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let validated = validate_external_url(&url).map_err(|e| e.to_string())?;
    open_with_system_browser(&validated)
        .map_err(|_| "Could not open the link in your browser. Please copy and open it manually.".to_string())
}

fn spawn_browser_opener(program: &str, args: &[&str]) -> std::io::Result<std::process::Child> {
    std::process::Command::new(program).args(args).spawn()
}

fn open_with_system_browser(validated_url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        spawn_browser_opener("/usr/bin/open", &[validated_url]).map(|_| ())
    }
    #[cfg(target_os = "linux")]
    {
        spawn_browser_opener("xdg-open", &[validated_url]).map(|_| ())
    }
    #[cfg(target_os = "windows")]
    {
        spawn_browser_opener("rundll32", &["url.dll,FileProtocolHandler", validated_url])
            .map(|_| ())
    }
}

/// Optional isolated native web login popup for supported official Creator Studios.
/// Uses a dedicated per-platform, per-slot `profile_identifier` on macOS 14+,
/// non-persistent incognito mode on older macOS (never the shared default data store),
/// and a dedicated `data_directory` under `bridge_data_root` on Windows and Linux.
#[tauri::command]
pub fn open_isolated_web_login(
    app: tauri::AppHandle,
    platform: String,
    account_slot: Option<String>,
) -> Result<serde_json::Value, String> {
    let target = crate::social_login::lookup_social_login_target(&platform)
        .ok_or_else(|| "Isolated web login is not supported for this platform.".to_string())?;
    let slot = crate::social_login::sanitize_account_slot(account_slot.as_deref())?;
    let label = crate::social_login::social_login_window_label(target.platform, &slot);
    let profile_id = crate::social_login::isolated_profile_identifier(target.platform, &slot)?;
    let profile_id_hex = crate::social_login::format_profile_id_hex(&profile_id);

    #[cfg(target_os = "macos")]
    let macos_mode = crate::social_login::macos_session_mode(
        crate::social_login::current_macos_major_version(),
        profile_id,
    );

    #[cfg(not(target_os = "macos"))]
    let profile_dir = {
        let data_root = crevv_desktop_bridge::bridge_data_root();
        crate::social_login::isolated_profile_dir(&data_root, target.platform, &slot)?
    };

    let build_response = || {
        #[cfg(target_os = "macos")]
        {
            match macos_mode {
                crate::social_login::MacOsSessionMode::PersistentProfile(_) => {
                    serde_json::json!({
                        "ok": true,
                        "label": label,
                        "url": target.start_url,
                        "profile_id": profile_id_hex,
                        "persistence": "persistent",
                    })
                }
                crate::social_login::MacOsSessionMode::NonPersistentIncognito => {
                    serde_json::json!({
                        "ok": true,
                        "label": label,
                        "url": target.start_url,
                        "persistence": "non_persistent",
                        "notice": crate::social_login::MACOS_INCOGNITO_NOTICE,
                    })
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            serde_json::json!({
                "ok": true,
                "label": label,
                "url": target.start_url,
                "isolated_profile": profile_dir.to_string_lossy(),
                "persistence": "persistent",
            })
        }
    };

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(build_response());
    }

    let parsed = tauri::Url::parse(target.start_url)
        .map_err(|_| "Invalid official login URL.".to_string())?;
    let nav_label = label.clone();
    let app_for_new_window = app.clone();
    let mut builder =
        tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(parsed))
            .title(format!("{} — Isolated Web Login", target.display_name))
            .inner_size(1040.0, 740.0)
            .on_new_window(move |url, _features| {
                if crate::social_login::is_allowed_social_login_navigation(&nav_label, &url) {
                    if let Some(win) = app_for_new_window.get_webview_window(&nav_label) {
                        let _ = win.navigate(url);
                    }
                }
                tauri::webview::NewWindowResponse::Deny
            });

    #[cfg(target_os = "macos")]
    {
        builder = match macos_mode {
            crate::social_login::MacOsSessionMode::PersistentProfile(id) => {
                builder.profile_identifier(id)
            }
            crate::social_login::MacOsSessionMode::NonPersistentIncognito => {
                builder.incognito(true)
            }
        };
    }

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.data_directory(profile_dir.clone());
    }

    builder
        .build()
        .map_err(|_| "Could not open isolated web login window.".to_string())?;

    Ok(build_response())
}

#[tauri::command]
pub fn bridge_publish_test_post(params: serde_json::Value) -> BridgeResponse {
    publish_test_post(params)
}

#[tauri::command]
pub fn bridge_publish_history(params: serde_json::Value) -> BridgeResponse {
    publish_history(params)
}

#[tauri::command]
pub fn bridge_backup_export(params: serde_json::Value) -> BridgeResponse {
    backup_export(params)
}

#[tauri::command]
pub fn bridge_backup_import(params: serde_json::Value) -> BridgeResponse {
    backup_import(params)
}

#[tauri::command]
pub fn bridge_backup_reset(params: serde_json::Value) -> BridgeResponse {
    backup_reset(params)
}

#[tauri::command]
pub fn bridge_media_provider_list() -> BridgeResponse {
    media_provider_list()
}

#[tauri::command]
pub fn bridge_media_provider_save(params: serde_json::Value) -> BridgeResponse {
    media_provider_save(params)
}

#[tauri::command]
pub fn bridge_media_provider_delete(params: serde_json::Value) -> BridgeResponse {
    media_provider_delete(params)
}

#[tauri::command]
pub fn bridge_media_secret_set(params: serde_json::Value) -> BridgeResponse {
    media_secret_set(params)
}

#[tauri::command]
pub fn bridge_media_secret_unlock(params: serde_json::Value) -> BridgeResponse {
    media_secret_unlock(params)
}

#[tauri::command]
pub fn bridge_artifact_read(params: serde_json::Value) -> BridgeResponse {
    artifact_read(params)
}

#[tauri::command]
pub fn bridge_plugin_host_script_run(params: serde_json::Value) -> BridgeResponse {
    plugin_host_script_run(params)
}

#[tauri::command]
pub fn bridge_social_platforms() -> BridgeResponse {
    crevv_desktop_bridge::social_platforms()
}

#[tauri::command]
pub fn bridge_social_probe_permissions(params: serde_json::Value) -> BridgeResponse {
    crevv_desktop_bridge::social_probe_permissions(params)
}

#[tauri::command]
pub fn bridge_social_oauth2_start(params: serde_json::Value) -> BridgeResponse {
    crevv_desktop_bridge::social_oauth2_start(params)
}

#[tauri::command]
pub fn bridge_social_oauth2_poll(params: serde_json::Value) -> BridgeResponse {
    crevv_desktop_bridge::social_oauth2_poll(params)
}

#[tauri::command]
pub fn bridge_social_oauth2_cancel(params: serde_json::Value) -> BridgeResponse {
    crevv_desktop_bridge::social_oauth2_cancel(params)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn workbench_mapping_ok_result() {
        let response = map_rpc_outcome(None, Some(serde_json::json!({ "saved": true })));
        match response {
            BridgeResponse::Ok { ok, result } => {
                assert!(ok);
                assert_eq!(result, Some(serde_json::json!({ "saved": true })));
            }
            BridgeResponse::Err { .. } => panic!("ok result mapped to an error"),
        }
    }

    #[test]
    fn workbench_mapping_json_rpc_error_keeps_code_message_and_data() {
        let response = map_rpc_outcome(
            Some((-32602, "bad params".into(), Some(serde_json::json!({ "field": "payload" })))),
            None,
        );
        match response {
            BridgeResponse::Err { ok, code, message, data } => {
                assert!(!ok);
                assert_eq!(code, -32602);
                assert_eq!(message, "bad params");
                assert_eq!(data, Some(serde_json::json!({ "field": "payload" })));
            }
            BridgeResponse::Ok { .. } => panic!("json-rpc error mapped to ok"),
        }
    }

    #[test]
    fn workbench_mapping_transport_unreachable_is_minus_32004() {
        let error = BridgeError::Unreachable {
            socket: PathBuf::from("/tmp/crevv-absent.sock"),
            source: std::io::Error::new(std::io::ErrorKind::NotFound, "absent"),
        };
        let response = map_transport_error(&error);
        match response {
            BridgeResponse::Err { ok, code, .. } => {
                assert!(!ok);
                assert_eq!(code, -32004, "Unreachable must carry the core-unreachable code");
            }
            BridgeResponse::Ok { .. } => panic!("transport error mapped to ok"),
        }
    }

    #[test]
    fn bluesky_app_passwords_url_is_fixed_https() {
        assert_eq!(
            crevv_desktop_bridge::BLUESKY_APP_PASSWORDS_URL,
            "https://bsky.app/settings/app-passwords"
        );
    }

    #[test]
    fn spawn_browser_opener_reports_missing_binary() {
        let err = spawn_browser_opener("/nonexistent/crevv-browser-opener", &[]).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }

    #[cfg(unix)]
    #[test]
    fn spawn_browser_opener_reports_nonzero_exit_status() {
        let mut child = spawn_browser_opener("/usr/bin/false", &[]).expect("spawn false");
        let status = child.wait().expect("wait false");
        assert!(!status.success(), "expected non-zero exit status");
    }
}
