// cv54-byok.test.tsx — CV-54 T5 BYOK 接线与全 mock 零凭据门禁
//
// 口径：AC-CV54-9（cli/api 区分、cli 免 key 无 base_url/key_ref、模型 ID 只读
// EngineEntry.model、零硬编码 key）、AC-CV54-10（SSRF 前置门禁：HTTPS 或 loopback
// 明文 HTTP，禁 userinfo/query/fragment 带 key）、AC-CV54-11（全 mock 网络 spy=0、
// 零真实凭据、禁 fixture 充数）、AC-CV54-12（未授权真跑一律 mock）。
// 全程 setInvoke mock；无真实 key / 账号 / 公网出网。
import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { setInvoke, type BridgeResult } from "../src/bridge";
import {
  buildEngineConfig, engineEndpointAllowed, saveApiProvider,
} from "../src/components/views/settings";
import { SettingsView } from "../src/components/views/settings";
import {
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";

afterEach(() => {
  cleanup();
  setInvoke(async () => { throw new Error("bridge 未接入"); });
});

// 纯测试占位符（非真实 key，不含 sk-/AIza 前缀，grep sentinel 门禁不命中）。
const FAKE_KEY = "unit-test-placeholder-key";
const FAKE_PASS = "unit-test-passphrase";

function Seed({ children }: { children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    dispatch({ type: "persist/hydrate", data: createInitialWorkbenchData() });
    setReady(true);
  }, [dispatch, ready]);
  return ready ? <>{children}</> : null;
}

function mockEngineBridge(opts: { secretSetFail?: boolean; configSaveFail?: boolean } = {}) {
  const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
  setInvoke(async (command, args) => {
    captured.push({ command, args });
    if (command === "bridge_engine_config_save") {
      if (opts.configSaveFail) return { ok: false, code: -32001, message: "raw" } satisfies BridgeResult;
      return { ok: true, result: { saved: true, engine: { engine_id: "byok-anthropic", kind: "api", model: "claude-sonnet-4-5" } } } satisfies BridgeResult;
    }
    if (command === "bridge_engine_secret_set") {
      if (opts.secretSetFail) return { ok: false, code: -32001, message: "raw" } satisfies BridgeResult;
      return { ok: true, result: { stored: true } } satisfies BridgeResult;
    }
    if (command === "bridge_engine_list") {
      // engineList 响应零 key 字段。
      return { ok: true, result: { engines: [{ engine_id: "byok-anthropic", kind: "api", model: "claude-sonnet-4-5" }] } } satisfies BridgeResult;
    }
    return { ok: true, result: {} } satisfies BridgeResult;
  });
  return captured;
}

describe("AC-CV54-9 BYOK cli/api 区分与零硬编码", () => {
  it("cli 免 key：buildEngineConfig(cli) 不携带 base_url / key_ref", () => {
    const cfg = buildEngineConfig({ kind: "cli", engine_id: "cli-crevv", base_url: "https://ignored", model: "ignored" });
    expect(cfg).toEqual({ kind: "cli", engine_id: "cli-crevv" });
    expect("key_ref" in cfg).toBe(false);
    expect("base_url" in cfg).toBe(false);
  });

  it("api 仅带 base_url/model，零 key 字段；模型 ID 来自入参（EngineEntry.model）", () => {
    const cfg = buildEngineConfig({ kind: "api", engine_id: "byok-openai", base_url: "https://api.example.test/v1", model: "from-entry-model" });
    expect(cfg).toEqual({ kind: "api", engine_id: "byok-openai", base_url: "https://api.example.test/v1", model: "from-entry-model" });
    expect("key" in cfg).toBe(false);
    expect("secret" in cfg).toBe(false);
    expect("key_ref" in cfg).toBe(false);
  });

  it("saveApiProvider 有 key：configSave→secretSet 写一次→engineList 刷新，顶层键恰 params（engineList 零参 undefined）", async () => {
    const captured = mockEngineBridge();
    const actions: Array<Record<string, unknown>> = [];
    await saveApiProvider(
      "openai", "OpenAI",
      { baseUrl: "https://api.example.test/v1", model: "from-entry-model", secret: FAKE_KEY },
      FAKE_PASS,
      () => {},
      (a) => actions.push(a as unknown as Record<string, unknown>),
    );
    const cfg = captured.find((c) => c.command === "bridge_engine_config_save");
    const sec = captured.find((c) => c.command === "bridge_engine_secret_set");
    const list = captured.find((c) => c.command === "bridge_engine_list");
    expect(Object.keys(cfg?.args ?? {})).toEqual(["params"]);
    expect(Object.keys(sec?.args ?? {})).toEqual(["params"]);
    expect(list?.args).toBeUndefined();
    expect((sec?.args as { params?: { key?: string; passphrase?: string } } | undefined)?.params?.key).toBe(FAKE_KEY);
    expect(actions.some((a) => a.type === "settings/setProvider")).toBe(true);
    // 关键：store 写入与 toast 都不含 key / passphrase。
    expect(JSON.stringify(actions)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(actions)).not.toContain(FAKE_PASS);
    expect(JSON.stringify(captured.filter((c) => c.command === "bridge_engine_list"))).not.toContain(FAKE_KEY);
  });

  it("saveApiProvider 无 key：不调 engineSecretSet（cli 语义延后，不写空 key）", async () => {
    const captured = mockEngineBridge();
    await saveApiProvider("anthropic", "Anthropic", { baseUrl: "https://api.anthropic.com", model: "m" }, "", () => {}, () => {});
    expect(captured.some((c) => c.command === "bridge_engine_secret_set")).toBe(false);
    expect(captured.some((c) => c.command === "bridge_engine_config_save")).toBe(true);
  });
});

describe("AC-CV54-10 SSRF 前置门禁", () => {
  it("拒绝非 loopback 明文 HTTP、私网、userinfo/query/fragment 带 key", () => {
    expect(engineEndpointAllowed("http://10.0.0.5/v1")).toBe(false);
    expect(engineEndpointAllowed("http://api.example.test/v1")).toBe(false);
    expect(engineEndpointAllowed("https://user:pass@api.example.test/v1")).toBe(false);
    expect(engineEndpointAllowed("https://api.example.test/v1?key=abc")).toBe(false);
    expect(engineEndpointAllowed("https://api.example.test/v1#key=abc")).toBe(false);
    expect(engineEndpointAllowed("not-a-url")).toBe(false);
  });

  it("放行 HTTPS 与本机 loopback 明文 HTTP", () => {
    expect(engineEndpointAllowed("https://api.example.test/v1")).toBe(true);
    expect(engineEndpointAllowed("http://127.0.0.1:11434/v1")).toBe(true);
    expect(engineEndpointAllowed("http://[::1]:8080/v1")).toBe(true);
  });

  it("非法端点：不触发任何 bridge 调用，只回友好文案", async () => {
    const captured = mockEngineBridge();
    const actions: Array<Record<string, unknown>> = [];
    await saveApiProvider("x", "X", { baseUrl: "http://10.0.0.5/v1", secret: FAKE_KEY }, FAKE_PASS, () => {}, (a) => actions.push(a as unknown as Record<string, unknown>));
    expect(captured).toHaveLength(0);
    expect(JSON.stringify(actions)).toContain("security check");
    expect(JSON.stringify(actions)).not.toContain(FAKE_KEY);
  });

  it("有 key 但空passphrase：不调 secretSet，不给空passphrase过桥", async () => {
    const captured = mockEngineBridge();
    const actions: Array<Record<string, unknown>> = [];
    await saveApiProvider("x", "X", { baseUrl: "https://api.example.test/v1", secret: FAKE_KEY }, "", () => {}, (a) => actions.push(a as unknown as Record<string, unknown>));
    expect(captured).toHaveLength(0);
    expect(JSON.stringify(actions)).toContain("passphrase");
  });
});

describe("AC-CV54-11/12 全 mock 零凭据与失败友好", () => {
  it("secretSet 失败：-32001 friendly 文案，不回显 raw 报文", async () => {
    const actions: Array<Record<string, unknown>> = [];
    mockEngineBridge({ secretSetFail: true });
    await saveApiProvider("x", "X", { baseUrl: "https://api.example.test/v1", secret: FAKE_KEY }, FAKE_PASS, () => {}, (a) => actions.push(a as unknown as Record<string, unknown>));
    const toast = actions.find((a) => a.type === "ui/toast") as { text?: string } | undefined;
    expect(toast?.text).toBe("Saved X config, but saving the API key failed. Check your local passphrase and try again.");
    expect(toast?.text).not.toContain("raw");
    expect(toast?.text).not.toContain(FAKE_KEY);
  });

  it("UI：SettingsView 的 Save 按钮经 bridge 落 engineConfigSave（顶层键恰 params）", async () => {
    const captured = mockEngineBridge();
    const view = render(
      <SampleWorkbenchProvider>
        <Seed><SettingsView /></Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => { view.getByTestId("setProviderTabApi").click(); });
    await act(async () => {
      view.getByTestId("setProviderSave").click();
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    const cfg = captured.find((c) => c.command === "bridge_engine_config_save");
    expect(cfg).toBeDefined();
    expect(Object.keys(cfg?.args ?? {})).toEqual(["params"]);
  });
});
