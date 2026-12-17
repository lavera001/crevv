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
  draftDelete,
  draftGenerate,
  draftList,
  draftProgress,
  draftRead,
  draftSave,
  draftStatus,
  engineConfigSave,
  engineList,
  engineSecretSet,
  errorHint,
  setInvoke,
  type BridgeResult,
} from "../src/bridge";

afterEach(() => {
  setInvoke(async () => {
    throw new Error("bridge 未接入：桌面宿主未注入 invoke");
  });
});

describe("error code → readable Chinese hint (AC-DSK-5)", () => {
  it("maps the three contract codes", () => {
    expect(errorHint(-32602)).toBe("参数无效：请检查请求参数");
    expect(errorHint(-32002)).toBe("MCP 会话未就绪：请先在工具页完成接入");
    expect(errorHint(-32003)).toBe("MCP 对端协议错误：请查看对端返回详情");
  });

  it("maps the bridge transport families", () => {
    expect(errorHint(-32000)).toBe("核心请求失败：请重试或重启核心");
    expect(errorHint(-32004)).toBe("核心不可达：请确认 crevv-core 正在运行");
  });

  // CV-61: -32005 is probe-only (bridge-contract.draft.ts:100-104). The
  // frozen wording wins over the raw message so an off-contract peer string
  // cannot leak into the UI.
  it("maps the probe-only -32005 hint", () => {
    expect(errorHint(-32005)).toBe("工具探测失败：请检查配置或先在工具页接入");
    expect(errorHint(-32005, "raw", "adapter.probe")).toBe("工具探测失败：请检查配置或先在工具页接入");
  });

  it("falls back to the raw message for unknown codes", () => {
    expect(errorHint(-32601, "method not found")).toBe("method not found");
    expect(errorHint(undefined)).toBe("核心请求失败：未知错误");
  });

  it("keeps the adapter-era -32001 wording when no method is given", () => {
    expect(errorHint(-32001)).toBe("CLI 未就绪：请先在工具页完成接入");
    expect(errorHint(-32001, "raw", "adapter.probe")).toBe("CLI 未就绪：请先在工具页完成接入");
  });

  it("maps -32001 per method face (SPEC-CREATE-DRAFT-001 §3.4)", () => {
    expect(errorHint(-32001, undefined, "draft.generate")).toBe("引擎未配置或请求无效");
    expect(errorHint(-32001, undefined, "draft.cancel")).toBe("请求 ID 无效或已结束");
    expect(errorHint(-32001, undefined, "draft.status")).toBe("请求 ID 无效或已过期");
    expect(errorHint(-32001, undefined, "draft.progress")).toBe("请求 ID 无效或已过期");
    expect(errorHint(-32001, undefined, "draft.read")).toBe("草稿未找到");
    expect(errorHint(-32001, undefined, "draft.save")).toBe("草稿未找到");
    expect(errorHint(-32001, undefined, "draft.delete")).toBe("草稿未找到");
    expect(errorHint(-32001, undefined, "engine.secret.set")).toBe("请先配置引擎");
  });

  it("has no -32001 semantics for draft.list but still shows a draft-safe wording", () => {
    // draft.list returns an empty page instead of -32001; if one ever
    // surfaces it must not read as a draft-missing error on a list call.
    expect(errorHint(-32001, undefined, "draft.list")).toBe("CLI 未就绪：请先在工具页完成接入");
  });
});

describe("callBridge forwards command + args to the Tauri invoke", () => {
  it("throws the readable hint when the bridge answers not-ok", async () => {
    setInvoke(async () => ({ ok: false, code: -32004, message: "unreachable" }));
    await expect(callPing()).rejects.toThrow("核心不可达：请确认 crevv-core 正在运行");
  });

  // CV-61: a raw peer message must not override the frozen probe wording.
  it("throws the frozen probe hint on -32005, not the raw message", async () => {
    setInvoke(async () => ({ ok: false, code: -32005, message: "x" }));
    await expect(callAdapterProbe("cli:zed")).rejects.toThrow("工具探测失败：请检查配置或先在工具页接入");
  });

  it("passes the method through so method-aware hints render", async () => {
    setInvoke(async () => ({ ok: false, code: -32001, message: "引擎未配置或请求无效" }));
    await expect(draftGenerate({ engine: "cli", engine_id: "e", one_liner: "x", request_id: 1 }))
      .rejects.toThrow("引擎未配置或请求无效");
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
    expect(captured[0].args).toEqual({ engine: "cli", engine_id: "cli-zed", one_liner: "写周报", request_id: 7 });
    expect(captured[1].args).toEqual({ request_id: 7 });
    expect(captured[4].args).toBeUndefined();
    expect(captured[5].args).toEqual({ cursor: "d1" });
    expect(captured[7].args).toEqual({ draft_id: "d1", text: "正文" });
    expect(captured[10].args).toEqual({
      kind: "api",
      engine_id: "kimi",
      base_url: "https://api.example.com/v1",
      model: "k2",
    });
    expect(captured[11].args).toEqual({ engine_id: "kimi", key: "sk-canary", passphrase: "口令" });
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
});
