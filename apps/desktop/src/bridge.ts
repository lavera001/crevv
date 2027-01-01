// UDS invoke wrapper (AC-DSK-5 frontend side).
//
// The only way the UI touches the core. In the packaged app this calls the
// Tauri command surface (thin forwards into the Rust bridge over the local
// Unix domain socket); in tests it is replaced by mocks. Error codes map to
// readable Chinese hints; the bridge's own -32000/-32004 transport families
// are covered too. -32001 is method-aware (SPEC-CREATE-DRAFT-001 §3.4): the
// same "not found / not configured" code means different things per method
// face, so the draft/engine wrappers pass their method through.

export type BridgeResult = {
  ok: boolean;
  result?: unknown;
  code?: number;
  message?: string;
  data?: unknown;
};

export type BridgeInvoke = (command: string, args?: Record<string, unknown>) => Promise<BridgeResult>;

let invoke: BridgeInvoke = async () => {
  throw new Error("Bridge unavailable: desktop host did not inject invoke");
};

/// Install the real bridge (the Tauri host injects it at startup).
export function setInvoke(fn: BridgeInvoke): void {
  invoke = fn;
}

/// Current invoke implementation (tests use this to restore state).
export function currentInvoke(): BridgeInvoke {
  return invoke;
}

/// The JSON-RPC methods the shell speaks; callers pass the originating one
/// when mapping errors so per-method faces get their own wording.
export type CrevvMethod =
  | "ping"
  | "adapter.status"
  | "adapter.mcp.ensure"
  | "adapter.mcp.tools"
  | "adapter.mcp.list_changed"
  | "adapter.probe"
  | "adapter.config.list"
  | "adapter.config.save"
  | "shutdown"
  | "draft.generate"
  | "draft.cancel"
  | "draft.status"
  | "draft.progress"
  | "draft.list"
  | "draft.read"
  | "draft.save"
  | "draft.create"
  | "draft.delete"
  | "engine.list"
  | "engine.cli.scan"
  | "engine.cli.install.start"
  | "engine.cli.install.poll"
  | "engine.cli.install.cancel"
  | "engine.cli.install.current"
  | "engine.cli.models"
  | "engine.ollama_local.probe"
  | "engine.test_cli"
  | "engine.cli.login.start"
  | "engine.cli.login.poll"
  | "engine.cli.login.input"
  | "engine.cli.login.cancel"
  | "engine.cli.login.probe"
  | "engine.set_active"
  | "engine.config.save"
  | "engine.config.delete"
  | "engine.secret.set"
  | "engine.secret.unlock"
  | "engine.secret.delete"
  // M4 publish closure (CV-68). Names and shapes follow plan §6.3(b) and are
  // still subject to owner review / M2 protocol freeze — not a frozen contract.
  | "social.platforms"
  | "social.connect"
  | "social.status"
  | "social.disconnect"
  | "social.probe_permissions"
  | "social.oauth2.start"
  | "social.oauth2.poll"
  | "social.oauth2.cancel"
  | "social.x.oauth2.start"
  | "social.x.oauth2.poll"
  | "social.x.oauth2.cancel"
  | "publish.preflight"
  | "publish.post"
  | "publish.resolve_unknown"
  | "publish.history"
  | "publish.test_post"
  // CV-70 · video generation boundary (ADR-5). Domain failures travel in the
  // result body, so -32001 here is a compatibility hint only (Qwen 附注).
  | "plugin.video_gen"
  | "plugin.video_gen.status"
  | "plugin.video_gen.cancel"
  | "backup.export"
  | "backup.import"
  | "backup.reset"
  | "media.provider.list"
  | "media.provider.save"
  | "media.provider.delete"
  | "media.secret.set"
  | "media.secret.unlock"
  | "artifact.read"
  | "plugin.host_script.run";

/// Readable Chinese hint for a JSON-RPC error code. Mirrors the Rust
/// `error_hint` mapping; unknown codes fall back to the raw message.
/// `method` selects the -32001 wording per SPEC §3.4 (the adapter faces keep
/// their existing text); omitting it keeps the adapter-era wording. -32005
/// stays probe-only by contract even though the text is generic.
export function errorHint(code: number | undefined, message?: string, method?: CrevvMethod): string {
  switch (code) {
    case -32602:
      return "Invalid parameters: check request fields";
    case -32001:
      switch (method) {
        case "draft.generate":
          return "Engine not configured or invalid request";
        case "draft.cancel":
          return "Request ID is invalid or already finished";
        case "draft.status":
        case "draft.progress":
          return "Request ID is invalid or expired";
        case "draft.read":
        case "draft.save":
        case "draft.delete":
          return "Draft not found";
        case "engine.secret.set":
          return "Configure the engine first";
        case "engine.secret.unlock":
          return "No secret file found for this engine; configure an API key in Settings";
        case "social.connect":
          return message?.trim()
            ? message
            : "Failed to connect social account. Check your credentials and try again.";
        case "social.status":
          return message?.trim() ? message : "Unable to check social connection status.";
        case "social.disconnect":
          return message?.trim() ? message : "Failed to disconnect social account.";
        case "social.x.oauth2.start":
        case "social.x.oauth2.poll":
        case "social.x.oauth2.cancel":
          return message?.trim() ? message : "X authorization could not be completed. Start Connect again.";
        case "publish.preflight":
        case "publish.post":
        case "publish.resolve_unknown":
        case "publish.history":
          return message?.trim() ? message : "Publish request failed. Please try again.";
        case "plugin.video_gen":
        case "plugin.video_gen.status":
        case "plugin.video_gen.cancel":
          return "Engine not configured, or check model/API key";
        default:
          return "CLI is not ready: connect it on the Tools page first";
      }
    case -32002:
      return "MCP session is not ready: connect it on the Tools page first";
    case -32003:
      return "MCP peer protocol error: check peer response details";
    case -32000:
      if (
        method === "social.connect" ||
        method === "social.status" ||
        method === "social.disconnect" ||
        method === "social.x.oauth2.start" ||
        method === "social.x.oauth2.poll" ||
        method === "social.x.oauth2.cancel"
      ) {
        return message?.trim()
          ? message
          : "Social connection failed. Please try again.";
      }
      if (method === "engine.secret.unlock" || method === "media.secret.unlock") {
        return message?.trim()
          ? message
          : "Incorrect local passphrase or unable to unlock key. Please try again.";
      }
      if (method === "draft.generate") {
        return message?.trim()
          ? message
          : "Generation failed. Check your engine settings and try again.";
      }
      if (
        method === "engine.test_cli" ||
        method === "engine.set_active" ||
        method === "engine.cli.install.start" ||
        method === "engine.cli.install.poll" ||
        method === "engine.cli.install.cancel" ||
        method === "engine.cli.install.current" ||
        method === "engine.cli.models" ||
        method === "engine.config.save"
      ) {
        return message?.trim()
          ? message
          : "Engine request failed. Check your Local CLI settings and try again.";
      }
      if (
        method === "publish.preflight" ||
        method === "publish.post" ||
        method === "publish.history"
      ) {
        return message?.trim() ? message : "Publish request failed. Please try again.";
      }
      if (
        method === "backup.export" ||
        method === "backup.import" ||
        method === "backup.reset"
      ) {
        return message?.trim() ? message : "Backup request failed. Please try again.";
      }
      return "Core request failed: retry or restart the core";
    case -32004:
      return "Crevv is restarting. Please retry in a moment.";
    case -32005:
      return "Tool probe failed: check configuration or connect on the Tools page";
    default:
      return message ?? "Core request failed: unknown error";
  }
}

/// Structured error thrown by callBridge while preserving the readable
/// Chinese message on `.message`.
export class BridgeCallError extends Error {
  readonly code?: number;
  readonly rawMessage?: string;
  readonly data?: unknown;

  constructor(message: string, code?: number, rawMessage?: string, data?: unknown) {
    super(message);
    this.name = "BridgeCallError";
    this.code = code;
    this.rawMessage = rawMessage;
    this.data = data;
  }
}

/// Call one bridge command. Throws an Error whose message is the readable
/// Chinese hint when the bridge answers not-ok. `method` is the originating
/// JSON-RPC method, used for the method-aware -32001 wording.
export async function callBridge(
  command: string,
  args?: Record<string, unknown>,
  method?: CrevvMethod,
): Promise<unknown> {
  const response = await invoke(command, args);
  if (!response.ok) {
    throw new BridgeCallError(
      errorHint(response.code, response.message, method),
      response.code,
      response.message,
      response.data,
    );
  }
  return response.result;
}

// --- M1/M2 surface -------------------------------------------------------

/// Liveness probe of the resident core.
export function callPing(): Promise<unknown> {
  return callBridge("bridge_ping", undefined, "ping");
}

/// Warm-state snapshot of the CLI/MCP adapter sessions.
export function callAdapterStatus(): Promise<unknown> {
  return callBridge("bridge_adapter_status", undefined, "adapter.status");
}

/// Warm (or establish) the MCP session.
export function callAdapterMcpEnsure(): Promise<unknown> {
  return callBridge("bridge_adapter_mcp_ensure", undefined, "adapter.mcp.ensure");
}

/// One page of the warm session's tools.
export function callAdapterMcpTools(cursor?: string): Promise<unknown> {
  return callBridge(
    "bridge_adapter_mcp_tools",
    cursor === undefined ? undefined : { cursor },
    "adapter.mcp.tools",
  );
}

/// Drain accumulated tools/servers list_changed notifications.
export function callAdapterMcpListChanged(): Promise<unknown> {
  return callBridge("bridge_adapter_mcp_list_changed", undefined, "adapter.mcp.list_changed");
}

/// Probe one configured tool's real presence.
export function callAdapterProbe(toolId: string): Promise<unknown> {
  return callBridge("bridge_adapter_probe", { toolId }, "adapter.probe");
}

/// List configured CLI engines and MCP servers (with warm state).
export function callAdapterConfigList(): Promise<unknown> {
  return callBridge("bridge_adapter_config_list", undefined, "adapter.config.list");
}

/// Persist an adapter config document.
export function callAdapterConfigSave(config: unknown): Promise<unknown> {
  return callBridge("bridge_adapter_config_save", { config }, "adapter.config.save");
}

/// Ask this shell's own core to exit on window close.
export function callShutdown(): Promise<unknown> {
  return callBridge("bridge_shutdown", undefined, "shutdown");
}

// --- M3 draft/engine surface (SPEC-CREATE-DRAFT-001 §3.3) ----------------
//
// Wire shapes are snake_case (request_id / draft_id / attempt_id / ...) with
// camelCase aliases accepted by the core; see bridge-contract.draft.ts.

/// Start one generation; resolves with the ack { request_id, draft_id,
/// attempt_id, form? } as soon as the worker is registered.
export function draftGenerate(params: {
  engine: string;
  engine_id: string;
  one_liner: string;
  persona?: string;
  persona_id?: string;
  project_id?: string;
  memory_enabled?: boolean;
  request_id: number;
  form?: import("./lib/draftMedia").DraftForm;
  source_node_id?: string;
  media_params?: Record<string, unknown>;
  upstream_refs?: import("./lib/draftMedia").UpstreamRefWire[];
  /// CV-133: optional target platform + explicit character limit; core
  /// enforces the output contract (no title/narration/count in copy).
  platform?: string;
  char_limit?: number;
}): Promise<unknown> {
  return callBridge("bridge_draft_generate", { params }, "draft.generate");
}

/// Cancel an in-flight or finished attempt (idempotent); resolves with
/// { cancelled, kept_chars, status }.
export function draftCancel(params: { request_id: number }): Promise<unknown> {
  return callBridge("bridge_draft_cancel", { params }, "draft.cancel");
}

/// Current state of one attempt: { request_id, attempt_id, draft_id, status,
/// text, kept_chars, queued_frames, done, error? }.
export function draftStatus(params: { request_id: number; attempt_id?: number }): Promise<unknown> {
  return callBridge("bridge_draft_status", { params }, "draft.status");
}

/// Pull-drain the bounded frame queue: { frames: [{kind, text?, finish?}],
/// excess?, terminal? }.
export function draftProgress(params: { request_id: number }): Promise<unknown> {
  return callBridge("bridge_draft_progress", { params }, "draft.progress");
}

export type DraftStatusWire = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type DraftRecordWire = {
  draft_id: string;
  one_liner: string;
  engine: string;
  engine_id: string;
  persona?: string;
  status: DraftStatusWire;
  text: string;
  created_at: string;
  updated_at: string;
  error?: string;
  interrupted?: boolean;
  form?: import("./lib/draftMedia").DraftForm;
  artifacts?: import("./lib/draftMedia").DraftArtifactWire[];
};

export type DraftListResult = {
  drafts: DraftRecordWire[];
  next_cursor?: string;
};

export type EngineListRow = {
  kind: "cli" | "api";
  engine_id: string;
  name: string;
  price_per_call_usd?: number;
  installed?: boolean;
  path?: string;
  key_configured?: boolean;
  key_locked?: boolean;
  cli_key_env?: string;
  cli_key_mask?: string;
  auth_mode?: string;
  suggested_key_env?: string;
  /// CV-141: loopback api engine that runs with no API key.
  keyless?: boolean;
  base_url?: string;
  model?: string;
  cli_id?: string;
  active?: boolean;
  supported?: boolean;
  builtin_models?: string[];
};

export type EngineListResult = {
  engines: EngineListRow[];
};

/// One page of the draft store (oldest first): { drafts, next_cursor? }.
export function draftList(params?: { cursor?: string }): Promise<DraftListResult> {
  return callBridge("bridge_draft_list", { params: params ?? {} }, "draft.list") as Promise<DraftListResult>;
}

/// Full text + metadata of one draft (the DraftRecord row).
export function draftRead(params: { draft_id: string }): Promise<DraftRecordWire> {
  return callBridge("bridge_draft_read", { params }, "draft.read") as Promise<DraftRecordWire>;
}

/// Overwrite draft text; pass the read row's updated_at for CAS.
export function draftSave(params: { draft_id: string; text: string; updated_at?: string }): Promise<DraftRecordWire> {
  return callBridge("bridge_draft_save", { params }, "draft.save") as Promise<DraftRecordWire>;
}

/// Create a manual (non-generated) succeeded draft row.
export function draftCreate(params?: { text?: string; persona?: string; one_liner?: string }): Promise<DraftRecordWire> {
  return callBridge("bridge_draft_create", { params: params ?? {} }, "draft.create") as Promise<DraftRecordWire>;
}

/// Physically delete one draft: { deleted: true, draft_id }.
export function draftDelete(params: { draft_id: string }): Promise<{ deleted: boolean; draft_id: string }> {
  return callBridge("bridge_draft_delete", { params }, "draft.delete") as Promise<{ deleted: boolean; draft_id: string }>;
}

/// Configured CLI/api engines; zero key material in the response.
export function engineList(): Promise<EngineListResult> {
  return callBridge("bridge_engine_list", undefined, "engine.list") as Promise<EngineListResult>;
}

export type CliScanRow = {
  cli_id: string;
  name: string;
  commands: string[];
  group: "agent" | "platform";
  org: string;
  install_hint: string;
  destination?: string;
  status: "installed" | "not_found" | "found_not_launchable" | "error";
  path: string | null;
  source: "custom" | "login_shell" | "process" | "path" | "standard" | null;
  install_capability?: "auto_npm" | "manual_only";
  npm_package?: string;
  binary_name?: string;
  min_node?: string;
  source_url?: string;
  manual_command?: string;
  install_prefix?: string | null;
  custom_path_warning?: string;
  generation_supported?: boolean;
  saved: boolean;
  key_configured?: boolean;
  cli_key_env?: string | null;
  cli_key_mask?: string | null;
  auth_mode?: string;
  suggested_key_env?: string;
  engine_id: string | null;
  reason: string | null;
  version: string | null;
  supported?: boolean;
  builtin_models?: string[];
  active?: boolean;
  model?: string | null;
  custom_args?: string[];
  login_supported?: boolean;
  login_command?: string | null;
  login_next_step?: string | null;
};

export type CliLoginStartResult = {
  supported: boolean;
  cli_id: string;
  session_id: string | null;
  command: string | null;
  state: string;
  next_step: string | null;
};

export type CliLoginProbeResult = {
  cli_id: string;
  supported: boolean;
  state: "signed_in" | "signed_out" | "unknown" | "unsupported";
  detail: string;
  next_step: string | null;
};

export type CliLoginPollResult = {
  session_id: string;
  cli_id: string;
  state: "running" | "exited" | "cancelled" | "timed_out";
  output: string;
  next_offset: number;
  truncated: boolean;
  exit_code: number | null;
  probe: CliLoginProbeResult | null;
};

export type EngineTestCliResult = {
  ok: boolean;
  latency_ms: number;
  reply_preview: string | null;
  error: string | null;
  error_kind: string | null;
};

export type CliModelsResult = {
  cli_id: string;
  models: string[];
  source: "cli" | "builtin";
  cached?: boolean;
  refreshing?: boolean;
};

export type CliScanResult = {
  scanned_at: string;
  scan_id?: number;
  clis: CliScanRow[];
  node_version?: string;
  npm_version?: string;
  install_platform_supported?: boolean;
};

export type CliInstallStartResult = {
  ok: boolean;
  install_id?: string;
  cli_id: string;
  phase?: string;
  error_kind?: string;
  message?: string;
  source_url?: string;
  running_cli_id?: string;
  warning?: string;
};

export type CliInstallPollResult = {
  ok: boolean;
  install_id: string;
  cli_id: string;
  phase: "checking_prereq" | "installing" | "verifying" | "done" | "failed" | "cancelled";
  elapsed_ms: number;
  log_tail: string;
  error_kind?: string;
  message?: string;
  version?: string;
  path?: string;
  expected_binary?: string;
  searched_dirs?: string;
};

/// Read-only machine CLI scan across the canonical core catalog.
export function engineCliScan(params?: {
  custom_paths?: Record<string, string>;
  include_version?: boolean;
  force?: boolean;
}): Promise<CliScanResult> {
  return callBridge(
    "bridge_engine_cli_scan",
    { params: params ?? {} },
    "engine.cli.scan",
  ) as Promise<CliScanResult>;
}

/// CV-140 click-to-install. UI sends only cli_id; core owns the
/// InstallSpec allowlist (package/argv/source never come from UI).
export function engineCliInstallStart(params: {
  cli_id: string;
}): Promise<CliInstallStartResult> {
  return callBridge(
    "bridge_engine_cli_install_start",
    { params },
    "engine.cli.install.start",
  ) as Promise<CliInstallStartResult>;
}

export function engineCliInstallPoll(params: {
  install_id: string;
}): Promise<CliInstallPollResult> {
  return callBridge(
    "bridge_engine_cli_install_poll",
    { params },
    "engine.cli.install.poll",
  ) as Promise<CliInstallPollResult>;
}

export function engineCliInstallCancel(params: {
  install_id: string;
}): Promise<CliInstallPollResult> {
  return callBridge(
    "bridge_engine_cli_install_cancel",
    { params },
    "engine.cli.install.cancel",
  ) as Promise<CliInstallPollResult>;
}

export function engineCliInstallCurrent(): Promise<{
  install: CliInstallPollResult | null;
}> {
  return callBridge(
    "bridge_engine_cli_install_current",
    { params: {} },
    "engine.cli.install.current",
  ) as Promise<{ install: CliInstallPollResult | null }>;
}

/// Refresh available model IDs for a local CLI, falling back to built-in models.
export function engineCliModels(params: {
  cli_id: string;
  custom_path?: string;
  refresh?: boolean;
}): Promise<CliModelsResult> {
  return callBridge(
    "bridge_engine_cli_models",
    { params },
    "engine.cli.models",
  ) as Promise<CliModelsResult>;
}

export type OllamaLocalProbeResult = {
  status: "running" | "no_models" | "not_running" | "unexpected_response" | "invalid_endpoint";
  base_url: string;
  models: string[];
  embedding_only_count: number;
  guidance: string;
};

/// CV-141: probe a local Ollama for its real installed models.
export function engineOllamaLocalProbe(params?: {
  base_url?: string;
}): Promise<OllamaLocalProbeResult> {
  return callBridge(
    "bridge_engine_ollama_local_probe",
    { params: params ?? {} },
    "engine.ollama_local.probe",
  ) as Promise<OllamaLocalProbeResult>;
}

/// Run a real short connection test against a local CLI.
export function engineTestCli(params: {
  cli_id: string;
  model?: string;
  custom_path?: string;
}): Promise<EngineTestCliResult> {
  return callBridge(
    "bridge_engine_test_cli",
    { params },
    "engine.test_cli",
  ) as Promise<EngineTestCliResult>;
}

/// Start the CLI's own verified sign-in inside Crevv (embedded panel).
/// Unsupported CLIs resolve supported=false with an honest next step.
export function engineCliLoginStart(params: {
  cli_id: string;
  custom_path?: string;
}): Promise<CliLoginStartResult> {
  return callBridge(
    "bridge_engine_cli_login_start",
    { params },
    "engine.cli.login.start",
  ) as Promise<CliLoginStartResult>;
}

/// Poll streamed sign-in output since offset; probe verdict once exited.
export function engineCliLoginPoll(params: {
  session_id: string;
  offset?: number;
}): Promise<CliLoginPollResult> {
  return callBridge(
    "bridge_engine_cli_login_poll",
    { params },
    "engine.cli.login.poll",
  ) as Promise<CliLoginPollResult>;
}

/// Forward panel input (picker keys, pasted code) to the sign-in process.
/// Crevv never stores it; the CLI owns its credentials.
export function engineCliLoginInput(params: {
  session_id: string;
  text: string;
  submit?: boolean;
}): Promise<{ sent: boolean }> {
  return callBridge(
    "bridge_engine_cli_login_input",
    { params },
    "engine.cli.login.input",
  ) as Promise<{ sent: boolean }>;
}

/// Cancel a sign-in session.
export function engineCliLoginCancel(params: {
  session_id: string;
}): Promise<{ cancelled: boolean; state: string }> {
  return callBridge(
    "bridge_engine_cli_login_cancel",
    { params },
    "engine.cli.login.cancel",
  ) as Promise<{ cancelled: boolean; state: string }>;
}

/// Live sign-in state via the CLI's own status command.
export function engineCliLoginProbe(params: {
  cli_id: string;
  custom_path?: string;
}): Promise<CliLoginProbeResult> {
  return callBridge(
    "bridge_engine_cli_login_probe",
    { params },
    "engine.cli.login.probe",
  ) as Promise<CliLoginProbeResult>;
}

/// Set the single active local CLI without overwriting command, args, or model.
export function engineSetActive(params: {
  engine_id: string;
}): Promise<{ active_engine_id: string }> {
  return callBridge(
    "bridge_engine_set_active",
    { params },
    "engine.set_active",
  ) as Promise<{ active_engine_id: string }>;
}

/// Validate + persist one engine entry; resolves { saved: true, engine }.
export function engineConfigSave(params: {
  kind: string;
  engine_id: string;
  cli_id?: string;
  command?: string;
  args?: string[] | null;
  base_url?: string;
  model?: string | null;
  key_ref?: string;
  allow_private?: boolean;
  set_active?: boolean;
}): Promise<unknown> {
  return callBridge("bridge_engine_config_save", { params }, "engine.config.save");
}

/// Idempotent deletion of one engine entry and its local secret key file.
export function engineConfigDelete(params: {
  engine_id: string;
}): Promise<{ deleted: boolean; secret_deleted: boolean }> {
  return callBridge(
    "bridge_engine_config_delete",
    { params },
    "engine.config.delete",
  ) as Promise<{ deleted: boolean; secret_deleted: boolean }>;
}

/// Write-only key path (BYOK api or CV-129 per-CLI); never echoes the key.
export function engineSecretSet(params: {
  engine_id: string;
  key: string;
  passphrase: string;
  env_name?: string;
}): Promise<unknown> {
  return callBridge("bridge_engine_secret_set", { params }, "engine.secret.set");
}

/// CV-129: delete a stored key (per-CLI or BYOK); resolves { deleted }.
export function engineSecretDelete(params: {
  engine_id: string;
}): Promise<{ deleted: boolean; key_configured: boolean }> {
  return callBridge(
    "bridge_engine_secret_delete",
    { params },
    "engine.secret.delete",
  ) as Promise<{ deleted: boolean; key_configured: boolean }>;
}

/// Unlock an encrypted api key in core memory; resolves { unlocked: true }.
export function engineSecretUnlock(params: {
  engine_id: string;
  passphrase: string;
}): Promise<{ unlocked: boolean }> {
  return callBridge(
    "bridge_engine_secret_unlock",
    { params },
    "engine.secret.unlock",
  ) as Promise<{ unlocked: boolean }>;
}

// --- Media provider, secret, artifact & host-script wrappers --------------

export type MediaProviderViewWire = {
  provider_id: string;
  form: import("./lib/draftMedia").MediaForm;
  name: string;
  base_url: string;
  model: string;
  key_mask: string;
  key_configured: boolean;
  allow_private: boolean;
  price_per_call_usd?: number;
};

export function mediaProviderList(): Promise<{ providers: MediaProviderViewWire[] }> {
  return callBridge("bridge_media_provider_list", undefined, "media.provider.list") as Promise<{
    providers: MediaProviderViewWire[];
  }>;
}

export function mediaProviderSave(params: {
  provider_id: string;
  form: import("./lib/draftMedia").MediaForm;
  name?: string;
  base_url?: string;
  model?: string;
  key_mask?: string;
  allow_private?: boolean;
  price_per_call_usd?: number;
}): Promise<{ saved: boolean; provider: MediaProviderViewWire }> {
  return callBridge("bridge_media_provider_save", { params }, "media.provider.save") as Promise<{
    saved: boolean;
    provider: MediaProviderViewWire;
  }>;
}

export function mediaProviderDelete(params: {
  provider_id: string;
}): Promise<{ deleted: boolean; secret_deleted: boolean }> {
  return callBridge("bridge_media_provider_delete", { params }, "media.provider.delete") as Promise<{
    deleted: boolean;
    secret_deleted: boolean;
  }>;
}

export function mediaSecretSet(params: {
  provider_id: string;
  key: string;
  passphrase: string;
}): Promise<{ stored: boolean; key_mask: string }> {
  return callBridge("bridge_media_secret_set", { params }, "media.secret.set") as Promise<{
    stored: boolean;
    key_mask: string;
  }>;
}

export function mediaSecretUnlock(params: {
  provider_id: string;
  passphrase: string;
}): Promise<{ unlocked: boolean }> {
  return callBridge("bridge_media_secret_unlock", { params }, "media.secret.unlock") as Promise<{
    unlocked: boolean;
  }>;
}

export function artifactRead(params: {
  artifact_id: string;
}): Promise<import("./lib/draftMedia").DraftArtifactWire> {
  return callBridge("bridge_artifact_read", { params }, "artifact.read") as Promise<
    import("./lib/draftMedia").DraftArtifactWire
  >;
}

export function pluginHostScriptRun(params: {
  script: string;
  input: string;
  output: string;
  params?: Array<[string, string]>;
  timeout_ms?: number;
}): Promise<{ ok: boolean; script: string; script_version: string; artifact_path: string; stdout: string }> {
  return callBridge("bridge_plugin_host_script_run", { params }, "plugin.host_script.run") as Promise<{
    ok: boolean;
    script: string;
    script_version: string;
    artifact_path: string;
    stdout: string;
  }>;
}

// --- Social & publish surface ----------------------------------------------
//
// Credentials are forwarded once in memory only: this module never stores,
// logs, or echoes them.

export const NODEJS_DOWNLOAD_URL = "https://nodejs.org";
export const BLUESKY_APP_PASSWORDS_URL = "https://bsky.app/settings/app-passwords";
export const X_DEVELOPER_CONSOLE_URL = "https://developer.x.com/en/portal/dashboard";
export const X_OAUTH2_CALLBACK_URL = "http://127.0.0.1:53682/callback";
export const SUBSTACK_PUBLISH_URL = "https://substack.com/publish/post";
export const SUBSTACK_NOTES_URL = "https://substack.com/notes";
export const SPOTIFY_CREATORS_SUBMIT_URL = "https://podcasters.spotify.com/dash/submit";
export const SPOTIFY_CREATORS_DASH_URL = "https://creators.spotify.com/";
export const APPLE_PODCASTS_CONNECT_URL = "https://podcastsconnect.apple.com/";

export type SocialConnectParams =
  | {
      platform?: "bluesky" | string;
      identifier: string;
      password: string;
    }
  | {
      platform: "x";
      auth_mode: "oauth1";
      api_key: string;
      api_secret: string;
      access_token: string;
      access_token_secret: string;
    }
  | ({
      platform: string;
      auth_mode?: string;
    } & Record<string, unknown>);

export type XOAuth2StartResult = {
  authorize_url: string;
  flow_id: string;
  expires_at: number;
};

export type XOAuth2PollResult =
  | { status: "pending" | "cancelled" | "expired" }
  | {
      status: "connected";
      handle: string;
      user_id: string;
      auth_mode: "oauth2";
      checked_at: string;
    }
  | { status: "failed"; message: string };

/// Explicit Connect only. Credentials are passed once and never cached here.
export function socialConnect(params: SocialConnectParams): Promise<unknown> {
  return callBridge("bridge_social_connect", { params }, "social.connect");
}

/// Start X OAuth 2.0 PKCE loopback authorization flow.
export function socialXOAuth2Start(params: {
  client_id: string;
  client_secret?: string;
}): Promise<XOAuth2StartResult> {
  return callBridge(
    "bridge_social_x_oauth2_start",
    { params },
    "social.x.oauth2.start",
  ) as Promise<XOAuth2StartResult>;
}

/// Non-blocking status poll for an active X OAuth 2.0 flow.
export function socialXOAuth2Poll(params: { flow_id: string }): Promise<XOAuth2PollResult> {
  return callBridge(
    "bridge_social_x_oauth2_poll",
    { params },
    "social.x.oauth2.poll",
  ) as Promise<XOAuth2PollResult>;
}

/// Idempotent cancellation releasing the local loopback callback listener.
export function socialXOAuth2Cancel(params: { flow_id: string }): Promise<{ cancelled: boolean }> {
  return callBridge(
    "bridge_social_x_oauth2_cancel",
    { params },
    "social.x.oauth2.cancel",
  ) as Promise<{ cancelled: boolean }>;
}

/// Connection status. For X, default probe is false (local-only, zero network).
export function socialStatus(params?: { platform?: string; probe?: boolean }): Promise<unknown> {
  return callBridge("bridge_social_status", { params: params ?? {} }, "social.status");
}

/// Disconnect a social platform and remove credentials from the OS keyring.
export function socialDisconnect(params?: { platform?: string }): Promise<unknown> {
  return callBridge("bridge_social_disconnect", { params: params ?? {} }, "social.disconnect");
}

/// Open an allowlisted URL in the system default browser via the Tauri host.
/// Never falls back to in-WebView navigation.
export async function openExternalUrl(url: string): Promise<void> {
  let raw: unknown;
  try {
    raw = await invoke("open_external_url", { url });
  } catch (err) {
    const msg =
      err instanceof Error && err.message.trim()
        ? err.message.trim()
        : typeof err === "string" && err.trim()
          ? err.trim()
          : "Could not open the link in your browser. Please copy and open it manually.";
    throw new Error(msg);
  }
  if (raw && typeof raw === "object" && "ok" in raw && (raw as BridgeResult).ok === false) {
    const msg =
      typeof (raw as BridgeResult).message === "string" && (raw as BridgeResult).message!.trim()
        ? (raw as BridgeResult).message!.trim()
        : "Could not open the link in your browser. Please copy and open it manually.";
    throw new Error(msg);
  }
}

export type IsolatedWebLoginResult = {
  ok: boolean;
  label?: string;
  url: string;
  isolated_profile?: string;
  profile_id?: string;
  persistence?: "persistent" | "non_persistent";
  notice?: string;
  mode: "tauri_isolated" | "browser_fallback";
};

export const ISOLATED_WEB_LOGIN_PLATFORMS = new Set([
  "bilibili",
  "douyin",
  "toutiao",
  "wechatmp",
  "weibo",
  "kuaishou",
  "rednote",
  "wechat",
  "zhihu",
  "ximalaya",
]);

/// Open an optional isolated native web login popup in Tauri (dedicated per-platform
/// session storage; never reads system browser cookies). Falls back to opening the
/// caller-provided Creator Studio URL in the system browser outside Tauri.
export async function openIsolatedWebLogin(
  platform: string,
  accountSlot?: string,
  fallbackUrl?: string,
): Promise<IsolatedWebLoginResult> {
  const key = platform.trim().toLowerCase();
  const hasTauri =
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  if (hasTauri) {
    const raw = (await invoke("open_isolated_web_login", {
      platform: key,
      accountSlot: accountSlot?.trim() || undefined,
    })) as {
      ok?: boolean;
      label?: string;
      url?: string;
      isolated_profile?: string;
      profile_id?: string;
      persistence?: "persistent" | "non_persistent";
      notice?: string;
    };
    return {
      ok: raw?.ok !== false,
      label: raw?.label,
      url: raw?.url ?? fallbackUrl ?? "",
      isolated_profile: raw?.isolated_profile,
      profile_id: raw?.profile_id,
      persistence: raw?.persistence,
      notice: raw?.notice,
      mode: "tauri_isolated",
    };
  }

  const targetUrl = fallbackUrl?.trim();
  if (!targetUrl || !ISOLATED_WEB_LOGIN_PLATFORMS.has(key)) {
    throw new Error("Isolated web login is not supported for this platform.");
  }
  await openExternalUrl(targetUrl);
  return {
    ok: true,
    url: targetUrl,
    mode: "browser_fallback",
  };
}

export type PublishPreflightCheck = {
  id: string;
  ok: boolean;
  level: "block" | "warn";
  message: string;
  detail?: string;
};

export type PublishPreflightLink = {
  uri: string;
  byte_start: number;
  byte_end: number;
};

export type PublishAlreadyPublished = {
  url?: string | null;
  uri?: string | null;
  published_at: string;
  record_id?: string;
};

export type XEstimatedCost = {
  total_usd_micro: number;
  total_usd: string;
  tier: string;
  table_version: string;
  verified_at: string;
};

export type AiMediaKindWire =
  | "none"
  | "text_only"
  | "realistic_image"
  | "realistic_video"
  | "realistic_audio";

export type AiDisclosureHintWire = {
  should_nudge: boolean;
  supports_api_label: boolean;
  message: string;
};

export type AuthFieldDescriptorWire = {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  placeholder: string;
  help?: string;
  advanced?: boolean;
};

export type AuthModeDescriptorWire = {
  id: string;
  label: string;
  recommended: boolean;
  url_kind: "static" | "instance_template" | "oauth2_dynamic";
  official_url: string;
  requires_instance_host: boolean;
  hint?: string;
  warning?: string;
  fields: AuthFieldDescriptorWire[];
};

export type PlatformCapabilitiesWire = {
  max_length: number;
  length_unit: "graphemes" | "bytes" | "chars" | "weighted" | "utf16_units";
  media_caption_limit?: number;
  max_tags?: number;
  supports_title: boolean;
  requires_title: boolean;
  supports_tags: boolean;
  supports_target_selector: boolean;
  target_label?: string;
  supports_draft_mode: boolean;
  default_publish_mode: string;
  content_format: "plain" | "markdown" | "html" | "mrkdwn" | "npf";
  supports_manual_import?: boolean;
  manual_import_url?: string;
  supports_test_draft?: boolean;
  supports_permission_probe?: boolean;
  supports_dynamic_limit?: boolean;
  requires_media?: boolean;
  accepted_media_kinds?: string[];
  requires_public_media_url?: boolean;
  requires_client_review_for_public?: boolean;
  requires_https_redirect?: boolean;
  ai_label_api_field?: string;
};

export type PlatformStrategyCardWire = {
  rewrite_guide: string;
  hook_guide: string;
  link_and_compliance_guide: string;
  preflight_summary: string;
  recommended_formats: string[];
  auto_adapt_prompt_hint: string;
  preflight_rules: string[];
  distribution_model?: string;
  primary_signals?: string[];
  signal_guide?: string;
  evolve_focus?: string;
};

export type PlatformMetricsCapabilityWire = {
  mode: "api_available" | "partial" | "none";
  summary: string;
  fields: string[];
  honest_note: string;
};

export type PlatformDescriptorWire = {
  id: string;
  display_name: string;
  category: string;
  batch: number;
  notice?: string;
  auth_modes: AuthModeDescriptorWire[];
  capabilities: PlatformCapabilitiesWire;
  ai_disclosure: {
    requires_label_or_throttles: boolean;
    has_api_label_field: boolean;
    tip_message?: string;
  };
  strategy: PlatformStrategyCardWire;
  metrics_capability: PlatformMetricsCapabilityWire;
};

export type SocialPlatformsResult = {
  platforms: PlatformDescriptorWire[];
};

export function socialPlatforms(): Promise<SocialPlatformsResult> {
  return callBridge("bridge_social_platforms", {}, "social.platforms") as Promise<SocialPlatformsResult>;
}

export type TikTokCreatorInfoWire = {
  creator_nickname?: string;
  privacy_level_options?: string[];
  max_video_post_duration_sec?: number | null;
  comment_disabled?: boolean;
  duet_disabled?: boolean;
  stitch_disabled?: boolean;
  is_unaudited?: boolean;
};

export function socialProbePermissions(params: {
  platform: string;
}): Promise<{
  ok: boolean;
  can_post?: boolean | null;
  summary: string;
  creator_info?: TikTokCreatorInfoWire;
}> {
  return callBridge("bridge_social_probe_permissions", { params }, "social.probe_permissions") as Promise<{
    ok: boolean;
    can_post?: boolean | null;
    summary: string;
    creator_info?: TikTokCreatorInfoWire;
  }>;
}

export function socialOAuth2Start(params: Record<string, unknown>): Promise<{
  platform?: string;
  authorize_url: string;
  flow_id?: string;
  expires_at?: number;
  manual_code_exchange?: boolean;
}> {
  return callBridge("bridge_social_oauth2_start", { params }, "social.oauth2.start") as Promise<{
    platform?: string;
    authorize_url: string;
    flow_id?: string;
    expires_at?: number;
    manual_code_exchange?: boolean;
  }>;
}

export function socialOAuth2Poll(params: { flow_id: string }): Promise<Record<string, unknown>> {
  return callBridge("bridge_social_oauth2_poll", { params }, "social.oauth2.poll") as Promise<Record<string, unknown>>;
}

export function socialOAuth2Cancel(params: { flow_id: string }): Promise<{ cancelled: boolean }> {
  return callBridge("bridge_social_oauth2_cancel", { params }, "social.oauth2.cancel") as Promise<{
    cancelled: boolean;
  }>;
}

export type PublishPreflightResult = {
  ok: boolean;
  platform: string;
  account: { handle: string; did?: string; user_id?: string; account_id?: string } | null;
  connection: "connected" | "disconnected" | "unreachable" | "expired" | "unsupported";
  checks: PublishPreflightCheck[];
  graphemes: number;
  grapheme_limit: number;
  length_unit?: "graphemes" | "weighted" | "bytes" | "chars" | "utf16_units";
  bytes: number;
  byte_limit: number;
  links: PublishPreflightLink[];
  text_sha256: string;
  draft_updated_at?: string;
  already_published?: PublishAlreadyPublished;
  estimated_cost?: XEstimatedCost;
  ai_disclosure_hint?: AiDisclosureHintWire;
};

export type PodcastExportWire = {
  feed_path: string;
  item_xml: string;
  show_notes: string;
  warnings: string[];
  ai_audio_reminder?: string | null;
  official_url?: string | null;
};

export type PublishPostResult = {
  status: "published" | "exported_to_studio";
  record_id: string;
  platform: string;
  draft_id: string;
  uri?: string | null;
  cid?: string | null;
  url?: string | null;
  handle?: string | null;
  published_at: string;
  duplicate_of?: string;
  formatted_text?: string;
  manual_import_url?: string | null;
  media_paths?: string[];
  podcast_export?: PodcastExportWire;
};

export type PublishHistoryRecordWire = {
  record_id: string;
  platform: string;
  draft_id: string;
  did?: string;
  rkey?: string;
  idempotency_key: string;
  text_sha256: string;
  status: "sending" | "published" | "failed" | "unknown" | "exported_to_studio";
  uri?: string;
  cid?: string;
  url?: string;
  handle?: string;
  failure_kind?: string;
  message?: string;
  created_at: string;
  updated_at: string;
  duplicate_of?: string;
  target_id?: string;
  instance_host?: string;
  title_sha256?: string;
  publish_mode?: "publish" | "draft" | "export" | string;
  ai_disclosure_selected?: boolean;
};

export type PublishHistoryResult = {
  records: PublishHistoryRecordWire[];
};

/// Server-verified preflight: platform support, connection state, draft status,
/// length limits, link candidates, cost estimate (X), AI disclosure tip, and duplicate detection.
export function publishPreflight(params: {
  platform: string;
  draft_id?: string;
  text?: string;
  title?: string;
  tags?: string[];
  target_id?: string;
  publish_mode?: "publish" | "draft" | "export";
  content_format?: string;
  ai_media_kind?: AiMediaKindWire;
  ai_disclosure_selected?: boolean;
  media_url?: string;
  media_urls?: string[];
  media_artifact_id?: string;
  media_mime?: string;
  media_bytes?: number;
  media_filename?: string;
  privacy_status?: string;
  privacy_level?: string;
  disable_comment?: boolean;
  disable_duet?: boolean;
  disable_stitch?: boolean;
  genre?: string;
  digest?: string;
  content_source_url?: string;
}): Promise<PublishPreflightResult> {
  return callBridge("bridge_publish_preflight", { params }, "publish.preflight") as Promise<PublishPreflightResult>;
}

/// Live publish through core. Failure kinds travel in data.kind on -32000 errors.
export function publishPost(params: {
  platform: string;
  draft_id: string;
  text?: string;
  draft_updated_at: string;
  idempotency_key: string;
  allow_duplicate?: boolean;
  resolve_unknown?: "retry";
  title?: string;
  tags?: string[];
  target_id?: string;
  publish_mode?: "publish" | "draft" | "export";
  content_format?: string;
  ai_media_kind?: AiMediaKindWire;
  ai_disclosure_selected?: boolean;
  media_url?: string;
  media_urls?: string[];
  media_artifact_id?: string;
  media_mime?: string;
  media_bytes?: number;
  media_filename?: string;
  privacy_status?: string;
  privacy_level?: string;
  disable_comment?: boolean;
  disable_duet?: boolean;
  disable_stitch?: boolean;
  genre?: string;
  digest?: string;
  content_source_url?: string;
}): Promise<PublishPostResult> {
  return callBridge("bridge_publish_post", { params }, "publish.post") as Promise<PublishPostResult>;
}

/// Zero-network manual resolution for an uncertain X publish record.
export function publishResolveUnknown(params: {
  record_id: string;
  resolution: "mark_published";
}): Promise<PublishPostResult> {
  return callBridge("bridge_publish_resolve_unknown", { params }, "publish.resolve_unknown") as Promise<PublishPostResult>;
}

/// Read persisted publish history sorted newest first.
export function publishHistory(params?: {
  draft_id?: string;
  platform?: string;
  limit?: number;
}): Promise<PublishHistoryResult> {
  return callBridge("bridge_publish_history", { params: params ?? {} }, "publish.history") as Promise<PublishHistoryResult>;
}

/// Offline test-post loop: createRecord -> deleteRecord -> getRecord.
export function publishTestPost(params: {
  text: string;
  collection: string;
  repo?: string;
  rkey?: string;
}): Promise<unknown> {
  return callBridge("bridge_publish_test_post", { params }, "publish.test_post");
}

// --- CV-70 video generation surface (ADR-5) -------------------------------
//
// The only bridge wrappers for video. Params are nested under exactly one
// top-level `params` key (CV-65 hard rule). No key field ever travels here:
// the host resolves the key from `model_ref → EngineEntry.key_ref`.

export type VideoGenWireParams = {
  source_node_id: string;
  prompt_source_node_id: string;
  prompt: string;
  model_ref: string;
  aspect: "16:9" | "9:16" | "1:1";
  duration_s: number;
  cost_cap_usd: number;
  idempotency_key: string;
  confirm_unknown_price?: boolean;
};

export function pluginVideoGen(params: VideoGenWireParams): Promise<unknown> {
  return callBridge("bridge_plugin_video_gen", { params }, "plugin.video_gen");
}

export function pluginVideoGenStatus(params: { call_id: string }): Promise<unknown> {
  return callBridge("bridge_plugin_video_gen_status", { params }, "plugin.video_gen.status");
}

export function pluginVideoGenCancel(params: { call_id: string }): Promise<unknown> {
  return callBridge("bridge_plugin_video_gen_cancel", { params }, "plugin.video_gen.cancel");
}

// --- Local workspace backup surface (export / import / reset) -------------

export type BackupExportResult = {
  backup: Record<string, unknown>;
  warnings: string[];
};

export type BackupImportSummary = {
  drafts: number;
  dataProfile: string;
  currentProfile: string;
  enginesRequiringUnlock: string[];
  hasPublishHistory: boolean;
  publishHistory: number;
  warnings: string[];
};

export type BackupImportDryRunResult = {
  valid: boolean;
  summary: BackupImportSummary;
};

export type BackupImportWriteResult = {
  imported: boolean;
};

export function backupExport(params?: { includePublishHistory?: boolean }): Promise<BackupExportResult> {
  return callBridge("bridge_backup_export", { params: params ?? {} }, "backup.export") as Promise<BackupExportResult>;
}

export function backupImport(params: {
  payload: string;
  dryRun?: boolean;
  importPublishHistory?: boolean;
}): Promise<BackupImportDryRunResult | BackupImportWriteResult> {
  return callBridge("bridge_backup_import", { params }, "backup.import") as Promise<
    BackupImportDryRunResult | BackupImportWriteResult
  >;
}

export function backupReset(params: {
  confirm: true;
  clearPublishHistory?: boolean;
  workbenchPayload?: string;
}): Promise<{ reset: boolean }> {
  return callBridge("bridge_backup_reset", { params }, "backup.reset") as Promise<{ reset: boolean }>;
}
