// Bridge unit tests (AC-DSK-5): error-code → Chinese-hint mapping and the
// callBridge surface. No socket, no Tauri runtime — invoke is a mock.
import { afterEach, describe, expect, it } from "vitest";
import {
  callAdapterConfigList,
  callAdapterConfigSave,
  callAdapterMcpListChanged,
  callAdapterMcpEnsure,
  callAdapterMcpTools,
  callAdapterProbe,
  callAdapterStatus,
  callPing,
  callShutdown,
  currentInvoke,
  draftCancel,
  draftCreate,
  draftDelete,
  draftGenerate,
  draftList,
  draftProgress,
  draftRead,
  draftSave,
  draftStatus,
  engineCliScan,
  engineConfigDelete,
  engineConfigSave,
  engineList,
  engineSecretSet,
  engineSecretUnlock,
  errorHint,
  BridgeCallError,
  pluginVideoGen,
  pluginVideoGenCancel,
  pluginVideoGenStatus,
  publishHistory,
  publishPost,
  publishPreflight,
  publishTestPost,
  setInvoke,
  socialConnect,
  socialDisconnect,
  socialStatus,
  type BridgeResult,
} from "../src/bridge";

afterEach(() => {
  setInvoke(async () => {
    throw new Error("bridge 未接入：桌面宿主未注入 invoke");
  });
});

describe("error code → readable Chinese hint (AC-DSK-5)", () => {
  it("maps the three contract codes", () => {
    expect(errorHint(-32602)).toBe("Invalid parameters: check request fields");
    expect(errorHint(-32002)).toBe("MCP session is not ready: connect it on the Tools page first");
    expect(errorHint(-32003)).toBe("MCP peer protocol error: check peer response details");
  });

  it("maps the bridge transport families", () => {
    expect(errorHint(-32000)).toBe("Core request failed: retry or restart the core");
    expect(errorHint(-32004)).toBe("Crevv engine is restarting. Please retry in a moment.");
  });

  // CV-61: -32005 is probe-only (bridge-contract.draft.ts:100-104). The
  // frozen wording wins over the raw message so an off-contract peer string
  // cannot leak into the UI.
  it("maps the probe-only -32005 hint", () => {
    expect(errorHint(-32005)).toBe("Tool probe failed: check configuration or connect on the Tools page");
    expect(errorHint(-32005, "raw", "adapter.probe")).toBe("Tool probe failed: check configuration or connect on the Tools page");
  });

  // CV-65 probe-only supplement (test-only; errorHint semantics unchanged).
  // -32005 is emitted only on the adapter.probe failure path. Its frozen text
  // is byte-for-byte fixed and wins over any raw peer string, on every method
  // face — it must never borrow a -32001 draft/engine wording and never leak
  // the raw message into the UI.
  it("keeps -32005 byte-exact, method-agnostic and free of raw-message leakage (probe-only)", () => {
    const frozen = "Tool probe failed: check configuration or connect on the Tools page";
    const canary = "RAW-PEER-MESSAGE-MUST-NOT-LEAK-9f3c";
    // Exact wording, including the full-width colon, on the probe face.
    expect(errorHint(-32005, canary, "adapter.probe")).toBe(frozen);
    // Method-agnostic: -32005 is not part of the -32001 per-method family.
    expect(errorHint(-32005, canary, "draft.generate")).toBe(frozen);
    expect(errorHint(-32005, canary, "engine.secret.set")).toBe(frozen);
    expect(errorHint(-32005)).toBe(frozen);
    // No raw message escapes on any face.
    for (const method of ["adapter.probe", "draft.generate", "engine.secret.set"] as const) {
      expect(errorHint(-32005, canary, method)).not.toContain(canary);
      expect(errorHint(-32005, canary, method)).not.toContain("RAW-PEER-MESSAGE");
    }
    // The frozen probe text is distinct from every -32001 draft/engine face.
    expect(frozen).not.toBe(errorHint(-32001, undefined, "draft.generate"));
    expect(frozen).not.toBe(errorHint(-32001, undefined, "engine.secret.set"));
  });

  it("falls back to the raw message for unknown codes", () => {
    expect(errorHint(-32601, "method not found")).toBe("method not found");
    expect(errorHint(undefined)).toBe("Core request failed: unknown error");
  });

  it("keeps the adapter-era -32001 wording when no method is given", () => {
    expect(errorHint(-32001)).toBe("CLI is not ready: connect it on the Tools page first");
    expect(errorHint(-32001, "raw", "adapter.probe")).toBe("CLI is not ready: connect it on the Tools page first");
  });

  it("maps -32001 per method face (SPEC-CREATE-DRAFT-001 §3.4)", () => {
    expect(errorHint(-32001, undefined, "draft.generate")).toBe("Engine not configured or invalid request");
    expect(errorHint(-32001, undefined, "draft.cancel")).toBe("Request ID is invalid or already finished");
    expect(errorHint(-32001, undefined, "draft.status")).toBe("Request ID is invalid or expired");
    expect(errorHint(-32001, undefined, "draft.progress")).toBe("Request ID is invalid or expired");
    expect(errorHint(-32001, undefined, "draft.read")).toBe("Draft not found");
    expect(errorHint(-32001, undefined, "draft.save")).toBe("Draft not found");
    expect(errorHint(-32001, undefined, "draft.delete")).toBe("Draft not found");
    expect(errorHint(-32001, undefined, "engine.secret.set")).toBe("Configure the engine first");
  });

  it("has no -32001 semantics for draft.list but still shows a draft-safe wording", () => {
    // draft.list returns an empty page instead of -32001; if one ever
    // surfaces it must not read as a draft-missing error on a list call.
    expect(errorHint(-32001, undefined, "draft.list")).toBe("CLI is not ready: connect it on the Tools page first");
  });
});

describe("callBridge forwards command + args to the Tauri invoke", () => {
  it("throws the readable hint when the bridge answers not-ok", async () => {
    setInvoke(async () => ({ ok: false, code: -32004, message: "unreachable" }));
    await expect(callPing()).rejects.toThrow("Crevv engine is restarting. Please retry in a moment.");
  });

  // CV-61: a raw peer message must not override the frozen probe wording.
  it("throws the frozen probe hint on -32005, not the raw message", async () => {
    setInvoke(async () => ({ ok: false, code: -32005, message: "x" }));
    await expect(callAdapterProbe("cli:zed")).rejects.toThrow("Tool probe failed: check configuration or connect on the Tools page");
  });

  // CV-65 probe-only supplement: -32005 travels through callBridge on the
  // probe path; the thrown message is exactly the frozen wording and the raw
  // message never appears, byte-for-byte.
  it("callBridge -32005 probe failure throws byte-exact frozen hint, never raw (CV-65)", async () => {
    const canary = "RAW-PROBE-PEER-MESSAGE-MUST-NOT-LEAK-77ab";
    setInvoke(async () => ({ ok: false, code: -32005, message: canary }));
    let caught: unknown;
    try {
      await callAdapterProbe("cli:any");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Tool probe failed: check configuration or connect on the Tools page");
    expect((caught as Error).message).not.toContain(canary);
  });

  it("passes the method through so method-aware hints render", async () => {
    setInvoke(async () => ({ ok: false, code: -32001, message: "Engine not configured or invalid request" }));
    await expect(draftGenerate({ engine: "cli", engine_id: "e", one_liner: "x", request_id: 1 }))
      .rejects.toThrow("Engine not configured or invalid request");
  });
});

describe("the 20-command surface", () => {
  type Captured = { command: string; args?: Record<string, unknown> };
  const captured: Captured[] = [];

  function captureOk(result: unknown = {}): void {
    captured.length = 0;
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      return { ok: true, result } satisfies BridgeResult;
    });
  }

  it("M1/M2 wrappers hit their fixed command names with mapped args", async () => {
    captureOk({ pong: true });
    await callPing();
    await callAdapterStatus();
    await callAdapterMcpEnsure();
    await callAdapterMcpTools("cursor-9");
    await callAdapterMcpListChanged();
    await callAdapterProbe("cli:zed");
    await callAdapterConfigList();
    await callAdapterConfigSave({ version: 1 });
    await callShutdown();

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_ping",
      "bridge_adapter_status",
      "bridge_adapter_mcp_ensure",
      "bridge_adapter_mcp_tools",
      "bridge_adapter_mcp_list_changed",
      "bridge_adapter_probe",
      "bridge_adapter_config_list",
      "bridge_adapter_config_save",
      "bridge_shutdown",
    ]);
    expect(captured[3].args).toEqual({ cursor: "cursor-9" });
    expect(captured[5].args).toEqual({ toolId: "cli:zed" });
    expect(captured[7].args).toEqual({ config: { version: 1 } });
  });

  it("the 11 M3 draft/engine wrappers hit their command names and pass params verbatim", async () => {
    captureOk({ stored: true });
    await draftGenerate({ engine: "cli", engine_id: "cli-zed", one_liner: "写周报", request_id: 7 });
    await draftCancel({ request_id: 7 });
    await draftStatus({ request_id: 7 });
    await draftProgress({ request_id: 7 });
    await draftList();
    await draftList({ cursor: "d1" });
    await draftRead({ draft_id: "d1" });
    await draftSave({ draft_id: "d1", text: "正文" });
    await draftDelete({ draft_id: "d1" });
    await engineList();
    await engineConfigSave({ kind: "api", engine_id: "kimi", base_url: "https://api.example.com/v1", model: "k2" });
    await engineSecretSet({ engine_id: "kimi", key: "sk-canary", passphrase: "口令" });

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_draft_generate",
      "bridge_draft_cancel",
      "bridge_draft_status",
      "bridge_draft_progress",
      "bridge_draft_list",
      "bridge_draft_list",
      "bridge_draft_read",
      "bridge_draft_save",
      "bridge_draft_delete",
      "bridge_engine_list",
      "bridge_engine_config_save",
      "bridge_engine_secret_set",
    ]);
    expect(captured[0].args).toEqual({
      params: { engine: "cli", engine_id: "cli-zed", one_liner: "写周报", request_id: 7 },
    });
    expect(captured[1].args).toEqual({ params: { request_id: 7 } });
    // draftList() with no arg still carries a top-level { params } key holding
    // an empty object — never undefined — so Tauri sees the required `params`
    // command arg and the core's parse_params<DraftListParams> accepts `{}`.
    expect(captured[4].args).toEqual({ params: {} });
    expect(captured[5].args).toEqual({ params: { cursor: "d1" } });
    expect(captured[7].args).toEqual({ params: { draft_id: "d1", text: "正文" } });
    expect(captured[10].args).toEqual({
      params: {
        kind: "api",
        engine_id: "kimi",
        base_url: "https://api.example.com/v1",
        model: "k2",
      },
    });
    expect(captured[11].args).toEqual({
      params: { engine_id: "kimi", key: "sk-canary", passphrase: "口令" },
    });
  });

  // CV-65 core regression guard: every M3 wrapper that carries params must hand
  // Tauri a single top-level `params` key. Checking Object.keys — not just the
  // nested value — catches a partial nest (some fields inside, some flat) or a
  // stray flat key riding alongside `params`, both of which break the real host.
  it("M3 wrappers nest every param under exactly one top-level {params} key (CV-65)", async () => {
    captureOk({ stored: true });
    await draftGenerate({ engine: "cli", engine_id: "e", one_liner: "x", request_id: 1 });
    await draftCancel({ request_id: 1 });
    await draftStatus({ request_id: 1 });
    await draftProgress({ request_id: 1 });
    await draftList();
    await draftList({ cursor: "c" });
    await draftRead({ draft_id: "d" });
    await draftSave({ draft_id: "d", text: "t" });
    await draftDelete({ draft_id: "d" });
    await engineConfigSave({ kind: "cli", engine_id: "e", command: "c" });
    await engineSecretSet({ engine_id: "e", key: "k", passphrase: "p" });

    // 11 param-bearing calls cover all 10 wrappers; draftList appears twice
    // (no-arg + cursor). engineList carries no params and is intentionally absent.
    expect(captured).toHaveLength(11);
    for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      expect(Object.keys(captured[i].args ?? {}), `captured[${i}] ${captured[i].command} top-level keys`)
        .toEqual(["params"]);
    }
    expect(captured[4].args).toEqual({ params: {} });
  });

  it("resolves with the core's result payload", async () => {
    captureOk({ request_id: 7, draft_id: "d1", attempt_id: 1 });
    await expect(draftGenerate({ engine: "cli", engine_id: "e", one_liner: "x", request_id: 7 })).resolves.toEqual({
      request_id: 7,
      draft_id: "d1",
      attempt_id: 1,
    });
    expect(currentInvoke()).toBeDefined();
  });

  // CV-68 / CV-65 hard rule: every new M4 wrapper must hand Tauri exactly one
  // top-level `params` key. Checking Object.keys catches partial nesting and
  // stray flat keys, both of which break the real host.
  it("M4 social/publish wrappers keep one top-level {params} key (CV-65)", async () => {
    captureOk({ ok: true });
    await socialConnect({ identifier: "alice.bsky.social", password: "app-canary" });
    await socialStatus();
    await socialDisconnect();
    await publishPreflight({ platform: "bluesky", draft_id: "d1", text: "hello" });
    await publishPost({
      platform: "bluesky",
      draft_id: "d1",
      draft_updated_at: "2026-12-26T10:00:00Z",
      idempotency_key: "idem-1",
    });
    await publishHistory({ draft_id: "d1", limit: 20 });
    await publishTestPost({ text: "hello", collection: "app.bsky.feed.post" });

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_social_connect",
      "bridge_social_status",
      "bridge_social_disconnect",
      "bridge_publish_preflight",
      "bridge_publish_post",
      "bridge_publish_history",
      "bridge_publish_test_post",
    ]);
    for (const entry of captured) {
      expect(Object.keys(entry.args ?? {}), `${entry.command} top-level keys`).toEqual(["params"]);
    }
    expect(captured[0].args).toEqual({
      params: { identifier: "alice.bsky.social", password: "app-canary" },
    });
    expect(captured[1].args).toEqual({ params: {} });
    expect(captured[2].args).toEqual({ params: {} });
    expect(captured[3].args).toEqual({ params: { platform: "bluesky", draft_id: "d1", text: "hello" } });
    expect(captured[4].args).toEqual({
      params: {
        platform: "bluesky",
        draft_id: "d1",
        draft_updated_at: "2026-12-26T10:00:00Z",
        idempotency_key: "idem-1",
      },
    });
    expect(captured[5].args).toEqual({
      params: { draft_id: "d1", limit: 20 },
    });
  });

  it("M4 failure kinds travel in data and publish errors keep rawMessage", async () => {
    setInvoke(async () => ({
      ok: false,
      code: -32000,
      message: "Bluesky rate-limited this request. Wait a moment and try again.",
      data: { kind: "rate_limited", record_id: "pub_1" },
    }) satisfies BridgeResult);
    let caught: unknown;
    try {
      await publishPost({
        platform: "bluesky",
        draft_id: "d1",
        draft_updated_at: "2026-12-26T10:00:00Z",
        idempotency_key: "idem-1",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BridgeCallError);
    const err = caught as BridgeCallError;
    expect(err.message).toBe("Bluesky rate-limited this request. Wait a moment and try again.");
    expect(err.rawMessage).toBe("Bluesky rate-limited this request. Wait a moment and try again.");
    expect(err.data).toEqual({ kind: "rate_limited", record_id: "pub_1" });
    expect(errorHint(-32000, "Could not reach Bluesky before sending.", "publish.post")).toBe(
      "Could not reach Bluesky before sending.",
    );
    expect(errorHint(-32000, "Publish history file could not be read.", "publish.history")).toBe(
      "Publish history file could not be read.",
    );
    expect(errorHint(-32000, "引擎配置中有一项看起来包含密钥", "backup.export")).toBe(
      "引擎配置中有一项看起来包含密钥",
    );
    expect(errorHint(-32000, "备份版本不兼容", "backup.import")).toBe("备份版本不兼容");
    expect(errorHint(-32000, "发布历史文件损坏，重置已中止", "backup.reset")).toBe(
      "发布历史文件损坏，重置已中止",
    );
  });

  // CV-70 / ADR-5: the three video wrappers use the fixed command names and
  // hand Tauri exactly one top-level `params` key (CV-65 hard rule). A flat
  // or partially nested shape silently loses the values in the real host.
  it("CV-70 video wrappers keep one top-level {params} key (CV-65)", async () => {
    captureOk({ ok: true });
    const wire = {
      source_node_id: "n1",
      prompt_source_node_id: "n0",
      prompt: "visible prompt",
      model_ref: "my-engine",
      aspect: "9:16" as const,
      duration_s: 5,
      cost_cap_usd: 5.0,
      idempotency_key: "idem-1",
    };
    await pluginVideoGen(wire);
    await pluginVideoGenStatus({ call_id: "call-1" });
    await pluginVideoGenCancel({ call_id: "call-1" });

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_plugin_video_gen",
      "bridge_plugin_video_gen_status",
      "bridge_plugin_video_gen_cancel",
    ]);
    for (const entry of captured) {
      expect(Object.keys(entry.args ?? {}), `${entry.command} top-level keys`).toEqual(["params"]);
    }
    expect(captured[0].args).toEqual({ params: wire });
    expect(captured[1].args).toEqual({ params: { call_id: "call-1" } });
    expect(captured[2].args).toEqual({ params: { call_id: "call-1" } });
    // No key-shaped value may travel on the generation face (AC-V-4).
    expect(JSON.stringify(captured[0].args)).not.toMatch(/sk-|AIza/);
  });

  it("engine.cli.scan and engine.config.delete keep one top-level {params} key", async () => {
    captureOk({ scanned_at: "2026-12-26T00:00:00Z", clis: [] });
    await engineCliScan({ custom_paths: { claude: "/opt/homebrew/bin/claude" }, include_version: true });
    await engineCliScan();
    await engineConfigDelete({ engine_id: "byok-openai" });

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_engine_cli_scan",
      "bridge_engine_cli_scan",
      "bridge_engine_config_delete",
    ]);
    for (const entry of captured) {
      expect(Object.keys(entry.args ?? {})).toEqual(["params"]);
    }
    expect(captured[0].args).toEqual({
      params: { custom_paths: { claude: "/opt/homebrew/bin/claude" }, include_version: true },
    });
    expect(captured[1].args).toEqual({ params: {} });
    expect(captured[2].args).toEqual({ params: { engine_id: "byok-openai" } });
  });

  it("draft.create and engine.secret.unlock keep one top-level {params} key", async () => {
    captureOk({ ok: true });
    await draftCreate({ text: "manual text", persona: "Maya", one_liner: "note" });
    await draftCreate();
    await engineSecretUnlock({ engine_id: "byok-openai", passphrase: "secret-pass" });

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_draft_create",
      "bridge_draft_create",
      "bridge_engine_secret_unlock",
    ]);
    for (const entry of captured) {
      expect(Object.keys(entry.args ?? {})).toEqual(["params"]);
    }
    expect(captured[0].args).toEqual({
      params: { text: "manual text", persona: "Maya", one_liner: "note" },
    });
    expect(captured[1].args).toEqual({ params: {} });
    expect(captured[2].args).toEqual({
      params: { engine_id: "byok-openai", passphrase: "secret-pass" },
    });
  });
});
