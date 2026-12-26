//! Tauri 2 host for the Crevv desktop shell.
//!
//! Responsible for owning the window and forwarding UI invoke calls to the
//! bridge. All desktop-shell business logic lives in `crevv-desktop-bridge`.
//!
//! On startup it asks the bridge to ensure a core is responding (reusing a
//! running one, spawning one otherwise) so the packaged shell never opens
//! onto a dead core. Not responsible for UDS framing or socket paths.
//!
//! Built only at packaging time; headless CI never compiles this crate.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

fn main() {
    // F1 wiring: ensure the core is up before the UI starts calling it.
    // Runs off the main thread so a slow spawn never blocks window creation;
    // failures surface through the UI's normal -32004 hint path.
    std::thread::spawn(|| {
        let _ = crevv_desktop_bridge::ensure_core_responding();
    });
    tauri::Builder::default()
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
            commands::bridge_engine_config_save,
            commands::bridge_engine_config_delete,
            commands::bridge_engine_secret_set,
            commands::bridge_engine_secret_unlock,
            commands::bridge_marketing_calendar_list,
            commands::bridge_plugin_video_gen,
            commands::bridge_plugin_video_gen_status,
            commands::bridge_plugin_video_gen_cancel,
            commands::bridge_workbench_read,
            commands::bridge_workbench_write,
            commands::bridge_social_connect,
            commands::bridge_social_status,
            commands::bridge_social_disconnect,
            commands::bridge_publish_preflight,
            commands::bridge_publish_post,
            commands::bridge_publish_test_post,
            commands::bridge_publish_history,
            commands::bridge_backup_export,
            commands::bridge_backup_import,
            commands::bridge_backup_reset,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
