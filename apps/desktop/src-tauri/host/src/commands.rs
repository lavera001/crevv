//! Tauri invoke commands: thin forwards into the bridge library.
//!
//! Every command maps one UI call onto one bridge call and nothing else. No
//! business logic lives here, so the bridge stays independently testable in
//! headless environments.

use crevv_desktop_bridge::{
    adapter_mcp_ensure, adapter_mcp_list_changed, adapter_mcp_tools, adapter_status, ping,
    shutdown, BridgeResponse,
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
pub fn bridge_shutdown() -> BridgeResponse {
    shutdown()
}
