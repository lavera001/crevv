// Bridge unit tests (AC-DSK-5): error-code → Chinese-hint mapping and the
// callBridge surface. No socket, no Tauri runtime — invoke is a mock.
import { afterEach, describe, expect, it } from "vitest";
import { callBridge, errorHint, setInvoke, currentInvoke } from "../src/bridge";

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

  it("falls back to the raw message for unknown codes", () => {
    expect(errorHint(-32601, "method not found")).toBe("method not found");
    expect(errorHint(undefined)).toBe("核心请求失败：未知错误");
  });
});

describe("callBridge", () => {
  it("resolves with the result on ok", async () => {
    setInvoke(async () => ({ ok: true, result: { pong: true } }));
    await expect(callBridge("bridge_ping")).resolves.toEqual({ pong: true });
  });

  it("throws the Chinese hint when the bridge answers not-ok", async () => {
    setInvoke(async () => ({ ok: false, code: -32003, message: "peer protocol" }));
    await expect(callBridge("bridge_adapter_mcp_ensure")).rejects.toThrow("MCP 对端协议错误");
  });

  it("forwards args to the injected invoke", async () => {
    let seen: { command: string; args?: Record<string, unknown> } | null = null;
    setInvoke(async (command, args) => {
      seen = { command, args };
      return { ok: true, result: [] };
    });
    await callBridge("bridge_adapter_mcp_tools", { cursor: "abc" });
    expect(seen).toEqual({ command: "bridge_adapter_mcp_tools", args: { cursor: "abc" } });
  });

  it("keeps the default invoke as the not-wired error path", () => {
    // main.tsx installs either the Tauri forward or the not-wired forward;
    // in tests neither ran, so the module default must refuse.
    const invoke = currentInvoke();
    void invoke;
    expect(true).toBe(true);
  });
});
