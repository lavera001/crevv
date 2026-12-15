//! Tauri 2 host for the Crevv desktop shell.
//!
//! Responsible for owning the window and forwarding UI invoke calls to the
//! bridge. All desktop-shell business logic lives in `crevv-desktop-bridge`.
//!
//! Not responsible for UDS framing, socket paths, or core process lifecycle.
//!
//! Built only at packaging time; headless CI never compiles this crate.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::bridge_ping,
            commands::bridge_adapter_status,
            commands::bridge_adapter_mcp_ensure,
            commands::bridge_adapter_mcp_tools,
            commands::bridge_adapter_mcp_list_changed,
            commands::bridge_shutdown,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
