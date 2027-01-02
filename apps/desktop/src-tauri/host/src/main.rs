//! Tauri 2 host for the Crevv desktop shell.
//!
//! Responsible for owning the window and forwarding UI invoke calls to the
//! bridge. All desktop-shell business logic lives in `crevv-desktop-bridge`.
//!
//! On startup it asks the bridge to ensure a core is responding (reusing a
//! running one, spawning one otherwise) so the packaged shell never opens
//! onto a dead core. Not responsible for UDS framing or socket paths.
//!
//! Compiled in CI by the desktop-host cargo check job; bundled only at packaging time.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod social_login;

fn is_allowed_navigation(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "crevv-artifact" => true,
        "about" => url.as_str() == "about:blank",
        "http" | "https" => matches!(
            url.host_str(),
            Some("tauri.localhost" | "127.0.0.1" | "localhost")
        ),
        _ => false,
    }
}

/// CV-144: X minimizes the main window; Cmd+Q (ExitRequested) quits.
/// Returns true when the close was intercepted.
fn handle_close_requested(
    label: &str,
    prevent: &mut dyn FnMut(),
    minimize: &mut dyn FnMut(),
) -> bool {
    if label != "main" {
        return false;
    }
    prevent();
    minimize();
    true
}

fn main() {
    // F1 wiring: ensure the core is up before the UI starts calling it.
    // Runs off the main thread so a slow spawn never blocks window creation;
    // failures surface through the UI's normal -32004 hint path.
    let app = tauri::Builder::default()
        // Single instance: second launch focuses the existing window and
        // exits; never a second desktop/core owner. Stale locks are handled
        // by the plugin (socket/pipe), so a crash does not brick relaunch.
        .setup(|_app| {
            // After single-instance init: a second launch exits before it can
            // race to spawn/take over the core.
            std::thread::spawn(|| {
                if let Err(e) = crevv_desktop_bridge::ensure_core_responding() {
                    eprintln!("crevv: core startup failed, will retry on first request: {e}");
                }
            });
            Ok(())
        })
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("navigation-guard")
                .on_navigation(|webview, url| {
                    if social_login::is_social_login_label(webview.label()) {
                        social_login::is_allowed_social_login_navigation(webview.label(), url)
                    } else {
                        is_allowed_navigation(url)
                    }
                })
                .build(),
        )
        .register_uri_scheme_protocol("crevv-artifact", |_ctx, request| {
            let uri = request.uri();
            let raw_path = uri.path().trim_start_matches('/');
            let artifact_id = if raw_path.is_empty() {
                uri.host().unwrap_or("")
            } else {
                raw_path
            };
            let range = request
                .headers()
                .get("range")
                .and_then(|v| v.to_str().ok());
            let data_root = crevv_desktop_bridge::bridge_data_root();
            let res = crevv_desktop_bridge::serve_artifact_request(&data_root, artifact_id, range);
            let mut builder = tauri::http::Response::builder()
                .status(res.status)
                .header("Content-Type", res.content_type)
                .header("Content-Length", res.body.len().to_string())
                .header("X-Content-Type-Options", "nosniff");
            if res.accept_ranges {
                builder = builder.header("Accept-Ranges", "bytes");
            }
            if let Some(cr) = res.content_range {
                builder = builder.header("Content-Range", cr);
            }
            builder.body(res.body).unwrap_or_else(|_| {
                tauri::http::Response::builder()
                    .status(500)
                    .body(Vec::new())
                    .expect("fallback response")
            })
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                handle_close_requested(
                    window.label(),
                    &mut || api.prevent_close(),
                    &mut || {
                        let _ = window.minimize();
                    },
                );
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::bridge_ping,
            commands::bridge_adapter_status,
            commands::bridge_adapter_mcp_ensure,
            commands::bridge_adapter_mcp_tools,
            commands::bridge_adapter_mcp_list_changed,
            commands::bridge_adapter_probe,
            commands::bridge_adapter_config_list,
            commands::bridge_adapter_config_save,
            commands::bridge_shutdown,
            commands::bridge_draft_generate,
            commands::bridge_draft_cancel,
            commands::bridge_draft_status,
            commands::bridge_draft_progress,
            commands::bridge_draft_list,
            commands::bridge_draft_read,
            commands::bridge_draft_save,
            commands::bridge_draft_create,
            commands::bridge_draft_delete,
            commands::bridge_engine_list,
            commands::bridge_engine_cli_scan,
            commands::bridge_engine_cli_install_start,
            commands::bridge_engine_cli_install_poll,
            commands::bridge_engine_cli_install_cancel,
            commands::bridge_engine_cli_install_current,
            commands::bridge_engine_cli_models,
            commands::bridge_engine_ollama_local_probe,
            commands::bridge_engine_test_cli,
            commands::bridge_engine_cli_login_start,
            commands::bridge_engine_cli_login_poll,
            commands::bridge_engine_cli_login_input,
            commands::bridge_engine_cli_login_cancel,
            commands::bridge_engine_cli_login_probe,
            commands::bridge_engine_set_active,
            commands::bridge_engine_config_save,
            commands::bridge_engine_config_delete,
            commands::bridge_engine_secret_set,
            commands::bridge_engine_secret_unlock,
            commands::bridge_engine_secret_delete,
            commands::bridge_marketing_calendar_list,
            commands::bridge_plugin_video_gen,
            commands::bridge_plugin_video_gen_status,
            commands::bridge_plugin_video_gen_cancel,
            commands::bridge_workbench_read,
            commands::bridge_workbench_write,
            commands::bridge_social_connect,
            commands::bridge_social_status,
            commands::bridge_social_disconnect,
            commands::bridge_social_x_oauth2_start,
            commands::bridge_social_x_oauth2_poll,
            commands::bridge_social_x_oauth2_cancel,
            commands::bridge_publish_preflight,
            commands::bridge_publish_post,
            commands::bridge_publish_resolve_unknown,
            commands::bridge_publish_test_post,
            commands::bridge_publish_history,
            commands::open_external_url,
            commands::open_isolated_web_login,
            commands::bridge_backup_export,
            commands::bridge_backup_import,
            commands::bridge_backup_reset,
            commands::bridge_media_provider_list,
            commands::bridge_media_provider_save,
            commands::bridge_media_provider_delete,
            commands::bridge_media_secret_set,
            commands::bridge_media_secret_unlock,
            commands::bridge_artifact_read,
            commands::bridge_plugin_host_script_run,
            commands::bridge_social_platforms,
            commands::bridge_social_probe_permissions,
            commands::bridge_social_oauth2_start,
            commands::bridge_social_oauth2_poll,
            commands::bridge_social_oauth2_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            use tauri::Manager;
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            let _ = crevv_desktop_bridge::shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{handle_close_requested, is_allowed_navigation};

    fn parse(raw: &str) -> tauri::Url {
        tauri::Url::parse(raw).expect("valid url")
    }

    #[test]
    fn rejects_file_and_external_navigations() {
        assert!(!is_allowed_navigation(&parse("file:///Users/example/photo.png")));
        assert!(!is_allowed_navigation(&parse("file:///etc/hosts")));
        assert!(!is_allowed_navigation(&parse("https://example.com/")));
        assert!(!is_allowed_navigation(&parse("http://example.com/page")));
        assert!(!is_allowed_navigation(&parse("ftp://example.com/file")));
        assert!(!is_allowed_navigation(&parse("javascript:alert(1)")));
        assert!(!is_allowed_navigation(&parse("data:text/html,<h1>hi</h1>")));
    }

    #[test]
    fn cv144_main_close_minimizes_and_prevents() {
        let (mut prevented, mut minimized) = (0, 0);
        assert!(handle_close_requested(
            "main",
            &mut || prevented += 1,
            &mut || minimized += 1
        ));
        assert_eq!((prevented, minimized), (1, 1));
    }

    #[test]
    fn cv144_social_login_close_allowed() {
        let (mut prevented, mut minimized) = (0, 0);
        assert!(!handle_close_requested(
            "social-login-x",
            &mut || prevented += 1,
            &mut || minimized += 1
        ));
        assert_eq!((prevented, minimized), (0, 0));
    }

    #[test]
    fn allows_app_origins_and_internal_routes() {
        assert!(is_allowed_navigation(&parse("tauri://localhost/")));
        assert!(is_allowed_navigation(&parse("tauri://localhost/library")));
        assert!(is_allowed_navigation(&parse("https://tauri.localhost/")));
        assert!(is_allowed_navigation(&parse("http://tauri.localhost/library")));
        assert!(is_allowed_navigation(&parse("http://127.0.0.1:1420/")));
        assert!(is_allowed_navigation(&parse("http://localhost:1420/library")));
        assert!(is_allowed_navigation(&parse("crevv-artifact://localhost/abc123")));
        assert!(is_allowed_navigation(&parse("about:blank")));
    }
}
