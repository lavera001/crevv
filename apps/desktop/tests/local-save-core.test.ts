// local-save-core.test.ts — CV-52 本地保存核心编排层（纯函数 + callBridge mock）
//
// 命名硬规定：每条 AC 的 it 名以 AC-CV52-<N> 开头；INV 名含 INV-52-<N>。
// 环境：全局 setInvoke mock + 内存盘（无真 fs、无真 HOME、无网络），密钥
// 只用 bridge-contract.draft.ts 的演示夹具，断言只扫形态、不打印值。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { currentInvoke, setInvoke } from "../src/bridge";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import {
  buildEnvelope,
  checkArchiveSize,
  CORRUPTION_NOTICE,
  hydrateFromEnvelope,
  isAutoSavePaused,
  loadWorkbench,
  normalizeForCompare,
  OVERSIZE_NOTICE,
  parseEnvelope,
  resetLocalSaveForTests,
  saveWorkbench,
  scanKeyShapes,
  setNoticeSink,
  stringifyEnvelope,
  utf8ByteLength,
  validateWorkbenchData,
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
} from "../src/components/state/localSave";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";

const originalInvoke = currentInvoke();

interface WriteParams {
  payload: string;
  repair: boolean;
}

interface Disk {
  main: string | null;
  backup: string | null;
  corrupt?: string | null;
  failWrite?: boolean;
  writes: WriteParams[];
}

interface CapturedCall {
  command: string;
  args?: Record<string, unknown>;
}

let disk: Disk;
let calls: CapturedCall[];
let notices: string[];

function installDisk(initial: Partial<Disk> = {}): void {
  disk = {
    main: null,
    backup: null,
    writes: [],
    ...initial,
  };
  calls = [];
  setInvoke(async (command, args) => {
    calls.push({ command, args });
    if (command === WORKBENCH_READ_COMMAND) {
      return { ok: true, result: { main: disk.main, backup: disk.backup } };
    }
    if (command === WORKBENCH_WRITE_COMMAND) {
      const params = (args as { params: WriteParams }).params;
      if (disk.failWrite) throw new Error("mock disk write failure");
      if (params.repair) {
        if (disk.main !== null) disk.corrupt = disk.main;
        disk.backup = params.payload;
      } else if (disk.main !== null) {
        disk.backup = disk.main;
      }
      disk.main = params.payload;
      disk.writes.push(params);
      return { ok: true, result: { saved: true } };
    }
    throw new Error(`unexpected command: ${command}`);
  });
}

/** 深拷贝权威初值，避免测试间共享 MOCK_SETTINGS 引用串扰。 */
function freshData(): WorkbenchData {
  return structuredClone(createInitialWorkbenchData());
}

function makeStore(overrides: Partial<WorkbenchData> = {}): WorkbenchStore {
  return {
    data: { ...freshData(), ...overrides },
    ui: {
      openDialog: null,
      dialogPayload: null,
      accountFlyoutOpen: false,
      homePopover: null,
      canvasSkillOpen: false,
      selectedWireId: "",
      toast: null,
      pendingConfirms: {},
      pluginsFilter: "all",
      pluginsSearch: "",
      workflowMoreOpen: false,
    },
    past: [{ label: "undo", snapshot: { activeProjectId: "p", projects: [], studio: {} as never, studioByProject: {}, canvas: {} as never, library: [], calendar: {} as never, workflows: [] } }],
    future: [{ label: "redo", snapshot: { activeProjectId: "p", projects: [], studio: {} as never, studioByProject: {}, canvas: {} as never, library: [], calendar: {} as never, workflows: [] } }],
    dirty: true,
    hydrated: true,
  };
}

function archive(store: WorkbenchStore): ReturnType<typeof parseEnvelope> {
  return parseEnvelope(stringifyEnvelope(buildEnvelope(store)));
}

function envelopeText(data: WorkbenchData, schemaVersion = 1, savedAt = "2026-12-19T00:00:00.000Z"): string {
  return JSON.stringify({ schemaVersion, savedAt, data });
}

beforeEach(() => {
  resetLocalSaveForTests();
  notices = [];
  installDisk();
  setNoticeSink((text) => notices.push(text));
});

afterEach(() => {
  setInvoke(originalInvoke);
  resetLocalSaveForTests();
});

describe("CV-52 core orchestration (AC / INV)", () => {
  it("AC-CV52-1 canvas 五字段逐字入档、schemaVersion=1、ui/past/future 不入 data", () => {
    const store = makeStore();
    const env = archive(store);
    expect(env).not.toBeNull();
    expect(env!.data.canvas.boards[0]).toEqual(store.data.canvas.boards[0]);
    expect(env!.schemaVersion).toBe(1);
    expect(env!.data).not.toHaveProperty("ui");
    expect(env!.data).not.toHaveProperty("past");
    expect(env!.data).not.toHaveProperty("future");
    expect(env).not.toHaveProperty("past");
    expect(env).not.toHaveProperty("future");
    // serializeWorkbench 冻结：savedAt 仍为空串，写盘封装另行覆盖。
    expect(serializeWorkbench(store).savedAt).toBe("");
  });

  it("AC-CV52-2 serialize → JSON 圆整 → hydrate 结构深等、migrated=false", () => {
    const store = makeStore({
      homeComposerDraft: "中文草稿 · 往返",
      canvas: { ...createInitialWorkbenchData().canvas },
    });
    const env = buildEnvelope(store);
    const hydrated = hydrateWorkbench(JSON.parse(JSON.stringify(env)));
    expect(hydrated?.migrated).toBe(false);
    expect(normalizeForCompare(hydrated!.data)).toEqual(normalizeForCompare(store.data));
  });

  it("AC-CV52-3 一次写盘更新目标、.bak 保持写入前旧版、目标不半写", async () => {
    installDisk({ main: "old-full", backup: "older-full" });
    const store = makeStore({ homeComposerDraft: "current-snapshot" });
    const result = await saveWorkbench(store);
    expect(result.ok).toBe(true);
    const written = parseEnvelope(disk.main)!;
    expect(written.data.homeComposerDraft).toBe("current-snapshot");
    expect(disk.backup).toBe("old-full");
    expect(() => JSON.parse(disk.main!)).not.toThrow();
    expect(calls.filter((c) => c.command === WORKBENCH_WRITE_COMMAND)).toHaveLength(1);
  });

  it("AC-CV52-4 改坏一字节自动回退 .bak、数据一致、触发用户可见提示", async () => {
    const good = createInitialWorkbenchData();
    const bakText = envelopeText({ ...good, homeComposerDraft: "from-backup" });
    installDisk({ main: bakText.slice(0, -1) + "X", backup: bakText });
    const result = await loadWorkbench();
    expect(result.source).toBe("backup");
    expect(result.data.homeComposerDraft).toBe("from-backup");
    expect(result.notice).toBe(CORRUPTION_NOTICE);
    expect(notices).toContain(CORRUPTION_NOTICE);
    expect(() => JSON.parse(disk.main!)).not.toThrow();
  });

  it("AC-CV52-5 schemaVersion=0 迁移补默认、已有值不动", () => {
    const initial = createInitialWorkbenchData();
    const legacy = { ...initial, activeNav: "settings" } as unknown as Record<string, unknown>;
    delete legacy.libraryPlayingId;
    const result = hydrateWorkbench({ schemaVersion: 0, data: legacy });
    expect(result?.migrated).toBe(true);
    expect(result?.data.activeNav).toBe("settings");
    expect(result?.data.libraryPlayingId).toBeNull();
  });

  it("AC-CV52-6 schemaVersion=2 返回 null、降级打开落初始值且原档保留", async () => {
    const rawV2 = envelopeText(createInitialWorkbenchData(), 2);
    expect(hydrateWorkbench(JSON.parse(rawV2))).toBeNull();
    installDisk({ main: rawV2, backup: null });
    const result = await loadWorkbench();
    expect(result.source).toBe("initial");
    expect(result.data).toEqual(createInitialWorkbenchData());
    expect(disk.corrupt).toBe(rawV2);
  });

  it("AC-CV52-7 D7 非法 canvas 字符串被覆盖为初始值、立即写回、提示、store 无非法值", async () => {
    const broken = { ...createInitialWorkbenchData(), canvas: "not-an-object" } as unknown as WorkbenchData;
    installDisk({ main: envelopeText(broken), backup: null });
    const result = await loadWorkbench();
    expect(result.data.canvas).toEqual(createInitialWorkbenchData().canvas);
    expect(result.repaired).toContain("canvas");
    expect(notices).toContain(CORRUPTION_NOTICE);
    expect(disk.writes).toHaveLength(1);
    expect(typeof parseEnvelope(disk.main)!.data.canvas).toBe("object");
  });

  it("AC-CV52-8 非法 JSON/半写/非对象/缺字段/空对象全部回落不抛异常", () => {
    const bad = ["{", "half-written", "null", "[]", "{}", '{"schemaVersion":1}', '{"schemaVersion":1,"data":{}}'];
    for (const raw of bad) {
      expect(() => hydrateFromEnvelope(raw)).not.toThrow();
      expect(hydrateFromEnvelope(raw)).toBeNull();
    }
    expect(() => createInitialWorkbenchData()).not.toThrow();
  });

  it("AC-CV52-9 损坏启动回落到 createInitialWorkbenchData 深等、boards≥1、二次启动不再恢复", async () => {
    installDisk({ main: "{corrupt", backup: "{also-corrupt" });
    const first = await loadWorkbench();
    expect(first.data).toEqual(createInitialWorkbenchData());
    expect(first.data.canvas.boards.length).toBeGreaterThan(0);
    expect(disk.writes).toHaveLength(1);
    notices = [];
    const second = await loadWorkbench();
    expect(second.recovered).toBe(false);
    expect(notices).toEqual([]);
  });

  it("AC-CV52-13 自动保存开关随盘持久化：关→重启仍关、开→仍开", async () => {
    for (const flag of [false, true]) {
      installDisk();
      const data = freshData();
      data.settings.general.autoSave = flag;
      await saveWorkbench(makeStore({ settings: data.settings }));
      const reread = await loadWorkbench();
      expect(reread.data.settings.general.autoSave).toBe(flag);
    }
  });

  it("AC-CV52-16 手势瞬态与 UI 态不进存档 data", async () => {
    const store = makeStore();
    const transient = {
      dragOp: { nodeId: "n1" },
      pointerId: 7,
      marquee: { x: 1, y: 2 },
      spaceHeld: true,
      contextMenuOpen: true,
    };
    Object.assign(store.ui, transient);
    Object.assign(store as unknown as Record<string, unknown>, transient);
    await saveWorkbench(store);
    const env = parseEnvelope(disk.main)!;
    for (const key of Object.keys(transient)) {
      expect(env.data).not.toHaveProperty(key);
      expect(env).not.toHaveProperty(key);
    }
  });

  it("AC-CV52-17 默认密钥写盘后存档无 apiKeys、形态判据零命中、内存 BYOK 不空", async () => {
    const store = makeStore();
    expect((store.data.settings as unknown as { apiKeys: unknown[] }).apiKeys.length).toBeGreaterThan(0);
    await saveWorkbench(store);
    const raw = JSON.parse(disk.main!);
    expect(raw.data.settings).not.toHaveProperty("apiKeys");
    expect(scanKeyShapes(raw)).toEqual([]);
    // 普通英文文本含 secret/credentials 但按形态判据不命中（避免裸子串假红）。
    expect(JSON.stringify(raw).includes("developer credentials")).toBe(true);
    expect((store.data.settings as unknown as { apiKeys: unknown[] }).apiKeys.length).toBeGreaterThan(0);
  });

  it("AC-CV52-18 writeFile 抛错被捕获、store 与 UI 不受影响、不回滚", async () => {
    installDisk({ failWrite: true });
    const store = makeStore({ homeComposerDraft: "keep-in-memory" });
    const before = JSON.stringify(store.data);
    let thrown: unknown = null;
    let result: Awaited<ReturnType<typeof saveWorkbench>> | null = null;
    try {
      result = await saveWorkbench(store);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeNull();
    expect(result?.ok).toBe(false);
    expect(result?.reason).toBe("write-failed");
    expect(JSON.stringify(store.data)).toBe(before);
  });

  it("AC-CV52-19 savedAt 为当前真实 ISO、只存在包络层", async () => {
    const before = Date.now();
    await saveWorkbench(makeStore());
    const env = parseEnvelope(disk.main)!;
    expect(new Date(env.savedAt).toISOString()).toBe(env.savedAt);
    expect(Date.now() - new Date(env.savedAt).getTime()).toBeLessThan(2000);
    expect(before - new Date(env.savedAt).getTime()).toBeLessThan(2000);
    expect(env.data).not.toHaveProperty("savedAt");
  });

  it("AC-CV52-20 4.8MB 正常写、5.2MB 超限不写且提示、体积回落自动恢复", async () => {
    installDisk({ main: "existing-archive", backup: "older" });
    const small = makeStore({ homeComposerDraft: "x".repeat(4_800_000) });
    expect(utf8ByteLength(stringifyEnvelope(buildEnvelope(small)))).toBeLessThanOrEqual(5 * 1024 * 1024);
    const ok = await saveWorkbench(small);
    expect(ok.ok).toBe(true);

    notices = [];
    const huge = makeStore({ homeComposerDraft: "x".repeat(5_300_000) });
    expect(utf8ByteLength(stringifyEnvelope(buildEnvelope(huge)))).toBeGreaterThan(5 * 1024 * 1024);
    const blocked = await saveWorkbench(huge);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("too-large");
    expect(disk.writes).toHaveLength(1);
    expect(disk.main).not.toContain("x".repeat(5_000_000));
    expect(notices.some((text) => text.includes("存档过大"))).toBe(true);
    expect(notices).toContain(OVERSIZE_NOTICE);
    expect(isAutoSavePaused()).toBe(true);
    const recovered = await saveWorkbench(makeStore());
    expect(recovered.ok).toBe(true);
    expect(isAutoSavePaused()).toBe(false);
    expect(checkArchiveSize("a").ok).toBe(true);
  });

  it("AC-CV52-22 写盘→重启→读盘归一化往返深等（含演示密钥、savedAt 除外）", async () => {
    const before = makeStore().data;
    await saveWorkbench(makeStore());
    const after = (await loadWorkbench()).data;
    expect(normalizeForCompare(after)).toEqual(normalizeForCompare(before));
    expect(after).not.toHaveProperty("savedAt");
  });

  it("INV-52-1 任意坏输入后 store 仍是完整 WorkbenchData", async () => {
    for (const raw of ["{", "null", "[]", envelopeText({ ...createInitialWorkbenchData(), canvas: 3 } as never)]) {
      installDisk({ main: raw, backup: null });
      const result = await loadWorkbench();
      expect(() => JSON.stringify(result.data)).not.toThrow();
      expect(result.data.canvas.boards.length).toBeGreaterThan(0);
    }
  });

  it("INV-52-2 hydrateWorkbench 返回形状只有 hydrated / null", () => {
    const fixtures: unknown[] = [
      null,
      1,
      "x",
      {},
      { schemaVersion: 1, data: {} },
      JSON.parse(envelopeText(createInitialWorkbenchData())),
    ];
    for (const raw of fixtures) {
      const result = hydrateWorkbench(raw);
      if (result === null) {
        expect(result).toBeNull();
      } else {
        expect(Object.keys(result).sort()).toEqual(["data", "migrated"]);
        expect(typeof result.migrated).toBe("boolean");
      }
    }
  });

  it("INV-52-3 回落后立即写回（幂等），二次启动不再走恢复", async () => {
    installDisk({ main: "{bad", backup: "{bad" });
    await loadWorkbench();
    expect(disk.writes).toHaveLength(1);
    notices = [];
    const second = await loadWorkbench();
    expect(second.recovered).toBe(false);
    expect(disk.writes).toHaveLength(1);
    expect(notices).toEqual([]);
  });

  it("INV-52-4 成功写盘后读回与写前归一化逐字段一致，禁止陈旧覆盖", async () => {
    const first = makeStore({ homeComposerDraft: "first" });
    await saveWorkbench(first);
    const second = makeStore({ homeComposerDraft: "latest" });
    await saveWorkbench(second);
    expect(parseEnvelope(disk.main)!.data.homeComposerDraft).toBe("latest");
    expect(normalizeForCompare((await loadWorkbench()).data)).toEqual(normalizeForCompare(second.data));
  });

  it("INV-52-5 canvas 五字段与节点位置逐画板往返一致", async () => {
    const canvas = createInitialWorkbenchData().canvas;
    const store = makeStore({ canvas });
    await saveWorkbench(store);
    const after = (await loadWorkbench()).data.canvas;
    for (let i = 0; i < canvas.boards.length; i += 1) {
      expect(after.boards[i].panX).toBe(canvas.boards[i].panX);
      expect(after.boards[i].panY).toBe(canvas.boards[i].panY);
      expect(after.boards[i].zoom).toBe(canvas.boards[i].zoom);
      expect(after.boards[i].tool).toBe(canvas.boards[i].tool);
      expect(after.boards[i].snapToGrid).toBe(canvas.boards[i].snapToGrid);
      expect(after.boards[i].nodes).toEqual(canvas.boards[i].nodes);
    }
  });

  it("INV-52-6 任意写盘采样点存档 data 无手势瞬态键", async () => {
    const store = makeStore();
    for (const key of ["dragOp", "pointerId", "marquee", "spaceHeld", "contextMenuOpen"]) {
      Object.assign(store.ui, { [key]: "transient" });
    }
    await saveWorkbench(store);
    expect(scanKeyShapes(parseEnvelope(disk.main))).toEqual([]);
    for (const key of ["dragOp", "pointerId", "marquee", "spaceHeld", "contextMenuOpen"]) {
      expect(parseEnvelope(disk.main)!.data).not.toHaveProperty(key);
    }
  });

  it("INV-52-7 存档绝不出现密钥形态字段（含演示密钥无豁免）", () => {
    const env = buildEnvelope(makeStore());
    expect(scanKeyShapes(env)).toEqual([]);
    const raw = { data: { settings: { apiKeys: [{ secret: "sk-ant-local-only-91f4" }] } } };
    expect(scanKeyShapes(raw).length).toBeGreaterThan(0);
  });

  it("INV-52-8 autoSave 开关双向持久化", async () => {
    for (const flag of [true, false]) {
      installDisk();
      const settings = structuredClone(createInitialWorkbenchData().settings);
      settings.general.autoSave = flag;
      await saveWorkbench(makeStore({ settings }));
      expect((await loadWorkbench()).data.settings.general.autoSave).toBe(flag);
    }
  });

  it("INV-52-9 写盘失败被捕获，store/UI 不回滚", async () => {
    installDisk({ failWrite: true });
    const store = makeStore({ homeComposerDraft: "safe" });
    const snapshot = JSON.stringify(store);
    const result = await saveWorkbench(store);
    expect(result.reason).toBe("write-failed");
    expect(JSON.stringify(store)).toBe(snapshot);
  });

  it("INV-52-10 防抖不延迟 store 提交（dispatch 同步生效，写盘在 250ms 之后）", async () => {
    const store = makeStore({ homeComposerDraft: "sync" });
    expect(store.data.homeComposerDraft).toBe("sync");
    expect(serializeWorkbench(store).data.homeComposerDraft).toBe("sync");
    // 防抖参数由 localSaveHooks 导出，纯逻辑层只负责异步写盘。
    const { LOCAL_SAVE_DEBOUNCE_MS } = await import("../src/components/state/localSaveHooks");
    expect(LOCAL_SAVE_DEBOUNCE_MS).toBe(250);
  });

  it("INV-52-11 目标文件不存在半写状态（mock 中断点产出可解析 JSON）", async () => {
    installDisk();
    const store = makeStore();
    await saveWorkbench(store);
    expect(() => JSON.parse(disk.main!)).not.toThrow();
    expect(parseEnvelope(disk.main)!.schemaVersion).toBe(1);
  });

  it("INV-52-12 .bak 恒为上一份完整存档副本", async () => {
    const previous = envelopeText({ ...createInitialWorkbenchData(), homeComposerDraft: "v1" });
    installDisk({ main: previous, backup: envelopeText({ ...createInitialWorkbenchData(), homeComposerDraft: "v0" }) });
    const first = makeStore({ homeComposerDraft: "v2" });
    await saveWorkbench(first);
    expect(disk.backup).toBe(previous);
    expect(() => JSON.parse(disk.backup!)).not.toThrow();
    expect(parseEnvelope(disk.backup!)!.data.homeComposerDraft).toBe("v1");
  });

  it("AC-CV52-22 apiKeys 读盘回填不写回存档（归一化往返）", async () => {
    const store = makeStore();
    await saveWorkbench(store);
    const loaded = await loadWorkbench();
    expect((loaded.data.settings as unknown as { apiKeys: unknown[] }).apiKeys.length).toBeGreaterThan(0);
    expect(parseEnvelope(disk.main)!.data.settings).not.toHaveProperty("apiKeys");
  });

  it("AC-CV52-7 D7 校验清单覆盖 WorkbenchData 全部顶层字段", () => {
    const checked = validateWorkbenchData(createInitialWorkbenchData());
    expect(checked).not.toBeNull();
    expect(checked!.repaired).toEqual([]);
    const broken = { ...createInitialWorkbenchData(), settings: "bad" } as unknown as WorkbenchData;
    expect(validateWorkbenchData(broken)!.repaired).toEqual(["settings"]);
  });

  it("AC-CV52-17 形态判据精确匹配键名与前缀，不用裸子串", () => {
    expect(scanKeyShapes({ note: "secret link" })).toEqual([]);
    expect(scanKeyShapes({ note: "developer credentials" })).toEqual([]);
    for (const key of ["secret", "mask", "token", "credential", "apiKey"]) {
      expect(scanKeyShapes({ [key]: "plain" }).length).toBe(1);
    }
    // 真密钥形态：前缀后带足够长的随机段（OpenAI/Anthropic/Google 实际形态）。
    expect(scanKeyShapes({ note: `sk-${"a".repeat(32)}` }).length).toBe(1);
    expect(scanKeyShapes({ note: `AIza${"B".repeat(35)}` }).length).toBe(1);
    // 冻结 mock 的 skill id "sk-1" 是非密钥短 id，不得假红（形态判据精确化）。
    expect(scanKeyShapes({ id: "sk-1" })).toEqual([]);
  });
});
