//! Tauri invoke commands: thin forwards into the bridge library.
//!
//! Every command maps one UI call onto one bridge call and nothing else. No
//! business logic lives here, so the bridge stays independently testable in
//! headless environments.

use crevv_desktop_bridge::{
    adapter_config_list, adapter_config_save, adapter_mcp_ensure, adapter_mcp_list_changed,
    adapter_mcp_tools, adapter_probe, adapter_status, draft_cancel, draft_delete, draft_generate,
    draft_list, draft_progress, draft_read, draft_save, draft_status, engine_config_save,
    engine_list, engine_secret_set, marketing_calendar_list, ping, shutdown, BridgeResponse,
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
pub fn bridge_draft_delete(params: serde_json::Value) -> BridgeResponse {
    draft_delete(params)
}

#[tauri::command]
pub fn bridge_engine_list() -> BridgeResponse {
    engine_list()
}

#[tauri::command]
pub fn bridge_engine_config_save(params: serde_json::Value) -> BridgeResponse {
    engine_config_save(params)
}

#[tauri::command]
pub fn bridge_engine_secret_set(params: serde_json::Value) -> BridgeResponse {
    engine_secret_set(params)
}

#[tauri::command]
pub fn bridge_marketing_calendar_list(params: serde_json::Value) -> BridgeResponse {
    marketing_calendar_list(params)
}
