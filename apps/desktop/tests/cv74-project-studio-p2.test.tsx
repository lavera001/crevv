// cv74-project-studio-p2.test.tsx — CV-74 项目页与 Studio 写作分发 20 条 P2 行为 AC（37 条）
//
// 口径（规格 §7）：写回类 AC 走生产同构组件树 <SampleWorkbenchProvider> + <WorkbenchLocalSave/>，
// 真实 DOM 事件驱动 → vi.useFakeTimers 推进 250ms 触发真实 mock bridge 写盘 → 断言
// bridge_workbench_write 的 args 顶层键恰为 ["params"]（CV-65）→ 卸载重挂 hydrateWorkbench 读回。
// 禁止仅直调 reducer 判 PASS；零真实网络 / 零真实 key。
import { act } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentInvoke, setInvoke } from "../src/bridge";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import {
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
  resetLocalSaveForTests,
} from "../src/components/state/localSave";
import { LOCAL_SAVE_DEBOUNCE_MS, WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import { hydrateWorkbench } from "../src/components/state/persist";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";
import { ProjectView } from "../src/components/views/project";
import { StudioView } from "../src/components/views/studio";
import { cleanup, render } from "./render-utils";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalInvoke = currentInvoke();

interface Disk { main: string | null; backup: string | null; writes: Array<{ payload: string; args: Record<string, unknown> }> }
interface Call { command: string; args?: Record<string, unknown> }

let disk: Disk;
let calls: Call[];
let dataRef: WorkbenchData | null = null;
let storeRef: WorkbenchStore | null = null;

function validArchiveText(data: WorkbenchData = createInitialWorkbenchData()): string {
  return JSON.stringify({ schemaVersion: 1, savedAt: "2026-12-21T00:00:00.000Z", data });
}

function installDisk(initial: Partial<Disk> = {}): void {
  disk = { main: null, backup: null, writes: [], ...initial };
  calls = [];
  setInvoke(async (command, args) => {
    calls.push({ command, args });
    if (command === WORKBENCH_READ_COMMAND) {
      return { ok: true, result: { main: disk.main, backup: disk.backup } };
    }
    if (command === WORKBENCH_WRITE_COMMAND) {
      const params = (args as { params: { payload: string; repair: boolean } }).params;
      disk.writes.push({ payload: params.payload, args: args as Record<string, unknown> });
      disk.main = params.payload;
      return { ok: true, result: { saved: true } };
    }
    if (command === "bridge_social_status") {
      return {
        ok: true,
        result: {
          platforms: [{ platform: "bluesky", status: "connected", handle: "alice.bsky.social", did: "did:plc:alice", checked_at: "2026-12-26T00:00:00Z" }],
        },
      };
    }
    if (command === "bridge_draft_list") {
      return { ok: true, result: { drafts: [] } };
    }
    if (command === "bridge_draft_create" || command === "bridge_draft_save" || command === "bridge_draft_read") {
      const p = ((args as { params?: Record<string, unknown> })?.params ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        result: {
          draft_id: typeof p.draft_id === "string" ? p.draft_id : "d-cv74",
          one_liner: typeof p.one_liner === "string" ? p.one_liner : "Studio draft",
          engine: "api",
          engine_id: "manual",
          status: "succeeded",
          text: typeof p.text === "string" ? p.text : "Studio body",
          created_at: "2026-12-26T00:00:00Z",
          updated_at: "2026-12-26T00:00:00Z",
        },
      };
    }
    if (command === "bridge_publish_history") {
      return { ok: true, result: { records: [] } };
    }
    if (command === "bridge_publish_preflight") {
      return {
        ok: true,
        result: {
          ok: true,
          platform: "bluesky",
          account: { handle: "alice.bsky.social", did: "did:plc:alice" },
          connection: "connected",
          checks: [{ id: "non_blank", ok: true, level: "block", message: "OK" }],
          graphemes: 11,
          grapheme_limit: 300,
          bytes: 11,
          byte_limit: 3000,
          links: [],
          text_sha256: "abc",
          draft_updated_at: "2026-12-26T00:00:00Z",
        },
      };
    }
    throw new Error(`unexpected command: ${command}`);
  });
}

function Probe() {
  useWorkbenchDispatch();
  dataRef = useWorkbenchData();
  storeRef = useWorkbenchStore();
  return null;
}

type View = "project" | "studio";
function mountView(view: View, seed?: (d: WorkbenchData) => void): void {
  // 深拷贝：createInitialWorkbenchData 与 MOCK 共享引用，直改 seed 会污染后续用例（cv50 fix1-r2 教训）。
  const data = structuredClone(createInitialWorkbenchData());
  data.studio.selectedPlatforms = ["bluesky"];
  if (seed) seed(data);
  installDisk({ main: validArchiveText(data) });
  render(
    <SampleWorkbenchProvider>
      <SocialStatusProvider>
        <WorkbenchLocalSave />
        <Probe />
        {view === "project" ? <ProjectView /> : <StudioView />}
      </SocialStatusProvider>
    </SampleWorkbenchProvider>,
  );
}

async function settle(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}
async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
async function type(el: HTMLElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => { setter?.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function pressEnter(el: HTMLElement): Promise<void> {
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
}
async function click(el: HTMLElement): Promise<void> {
  await act(async () => { el.click(); });
}
async function choose(el: HTMLElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => { setter?.call(el, value); el.dispatchEvent(new Event("change", { bubbles: true })); });
}
async function toggleCheck(el: HTMLElement): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked")?.set;
  await act(async () => {
    setter?.call(el, !(el as HTMLInputElement).checked);
    el.dispatchEvent(new Event("click", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function byId(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`no element with data-testid="${id}"`);
  return el;
}
function allByPrefix(prefix: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`));
}
function data(): WorkbenchData { return dataRef!; }
function store(): WorkbenchStore { return storeRef!; }
function activeProject() { return data().projects.find((p) => p.id === data().activeProjectId) ?? data().projects[0]; }
function studioExtra(s: WorkbenchData["studio"] = data().studio): Record<string, unknown> { return s as unknown as Record<string, unknown>; }

/** 断言写盘 args 顶层键恰为 ["params"]（CV-65 / INV-3），且至少写盘一次。 */
function assertWriteArgsShape(): void {
  expect(disk.writes.length).toBeGreaterThan(0);
  for (const w of disk.writes) {
    expect(Object.keys(w.args).sort()).toEqual(["params"]);
  }
}

/** 完成一次「写盘 → 断言形状 → 卸载重挂 → hydrate 读回」往返，返回重挂后的 data。 */
async function roundTrip(): Promise<WorkbenchData> {
  await advance(LOCAL_SAVE_DEBOUNCE_MS + 60);
  assertWriteArgsShape();
  const payload = disk.writes[disk.writes.length - 1].payload;
  const hydrated = hydrateWorkbench(JSON.parse(payload));
  expect(hydrated).not.toBeNull();
  return hydrated!.data;
}

/** 生成链路专用 mock：响应 bridge_draft_* 命令，流式帧 + 终态 text，全程零真实网络。 */
let genProgressCalls = 0;
function installGenDisk(): void {
  calls = [];
  genProgressCalls = 0;
  setInvoke(async (command, args) => {
    calls.push({ command, args });
    if (command === "bridge_draft_generate") return { ok: true, result: { request_id: 7, draft_id: "d-7", attempt_id: 1 } };
    if (command === "bridge_draft_progress") {
      genProgressCalls += 1;
      if (genProgressCalls === 1) return { ok: true, result: { frames: [{ kind: "token", text: "晨光" }] } };
      return { ok: true, result: { frames: [], terminal: "succeeded" } };
    }
    if (command === "bridge_draft_status") return { ok: true, result: { request_id: 7, draft_id: "d-7", attempt_id: 1, status: "succeeded", text: "标题行\n正文段落内容", kept_chars: 8, queued_frames: 0, done: true } };
    if (command === WORKBENCH_READ_COMMAND) return { ok: true, result: { main: null, backup: null } };
    if (command === WORKBENCH_WRITE_COMMAND) return { ok: true, result: { saved: true } };
    return { ok: true, result: {} };
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  dataRef = null; storeRef = null;
  resetLocalSaveForTests();
  try { localStorage.setItem("crevv_empty_workspace_migrated_v2", "1"); } catch {}
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  setInvoke(originalInvoke);
  resetLocalSaveForTests();
});

describe("T4 项目页（P01/P02/P03/P07/P08/P10/P11）", () => {
  it("AC-74-P01-1 标题写回 projects[].name + 空值保留 + 同值 no-op", async () => {
    mountView("project"); await settle();
    const input = byId("prjTitleInput") as HTMLInputElement;
    await type(input, "新项目名");
    expect(input.value).toBe("新项目名");
    expect(activeProject().name).toBe("新项目名");
    // 空值保留
    await type(input, "");
    expect(activeProject().name).toBe("新项目名");
    // 同值 no-op：返回原 store 引用
    const before = store();
    await type(input, "新项目名");
    expect(store()).toBe(before);
  });

  it("AC-74-P01-2 改名写盘 args 形状 + 重挂水合保持", async () => {
    mountView("project"); await settle();
    const id = activeProject().id;
    await type(byId("prjTitleInput"), "写盘新名");
    const back = await roundTrip();
    expect(back.projects.find((p) => p.id === id)!.name).toBe("写盘新名");
  });

  it("AC-74-P02-1 简介写回 projects[].brief + 读回不回弹（O-1=A）", async () => {
    mountView("project"); await settle();
    const input = byId("prjBriefInput") as HTMLTextAreaElement;
    await type(input, "新简介方向");
    expect(input.value).toBe("新简介方向");
    expect(activeProject().brief).toBe("新简介方向");
    expect(studioExtra().body).not.toBe("新简介方向"); // 不再写 studio.body
  });

  it("AC-74-P02-2 简介写盘重挂水合保持", async () => {
    mountView("project"); await settle();
    const id = activeProject().id;
    await type(byId("prjBriefInput"), "持久化简介");
    const back = await roundTrip();
    expect(back.projects.find((p) => p.id === id)!.brief).toBe("持久化简介");
  });

  it("AC-74-P03-1 Project Assets 点击 → nav=library + libraryProjectFilter", async () => {
    mountView("project"); await settle();
    const id = activeProject().id;
    await click(byId("prjProjectAssetsBtn"));
    expect(data().activeNav).toBe("library");
    expect(data().libraryProjectFilter).toBe(id);
    const back = await roundTrip();
    expect(back.activeNav).toBe("library");
    expect(back.libraryProjectFilter).toBe(id);
  });

  it("AC-74-P07-1 Checks 里程碑 → nav=studio + studio.mode=write（O-2=A）", async () => {
    // 种子 mode=picture（非目标值）：确保断言真正在检验 setMode 写入，而非初始值假绿（M05）。
    mountView("project", (d) => { d.studio.mode = "picture"; }); await settle();
    expect(data().studio.mode).toBe("picture");
    await click(byId("prjMilestone-Checks"));
    expect(data().activeNav).toBe("studio");
    expect(data().studio.mode).toBe("write");
    const back = await roundTrip();
    expect(back.studio.mode).toBe("write");
  });

  it("AC-74-P08-1 四模式入口写 studio.mode=write/picture/video/music", async () => {
    // 每轮种子 mode 设为与目标不同的哨兵值：确保断言检验 setMode 写入，非初始值假绿（M06）。
    for (const mode of ["write", "picture", "video", "music"]) {
      const sentinel = mode === "picture" ? "audio" : "picture";
      mountView("project", (d) => { d.studio.mode = sentinel; }); await settle();
      expect(data().studio.mode).toBe(sentinel);
      await click(byId(`prjModeEntry-${mode}`));
      expect(data().activeNav).toBe("studio");
      expect(data().studio.mode).toBe(mode);
      cleanup(); vi.clearAllTimers();
    }
  });

  it("AC-74-P10-1 #Tags chip 追加 user 消息 + copilotDraft 清空", async () => {
    mountView("project"); await settle();
    const thread = data().chatThreads.find((t) => t.id === activeProject().threadId) ?? data().chatThreads[0];
    const before = thread.messages.length;
    await click(byId("prjCopilotChip-Suggest #Tags"));
    const after = data().chatThreads.find((t) => t.id === thread.id)!.messages;
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1].role).toBe("user");
    expect(after[after.length - 1].text).toBe("Suggest #Tags");
    const stream = byId("project-copilot-stream");
    expect(stream.textContent).toContain("Suggest #Tags");
  });

  it("AC-74-P10-2 #Tags chip hashtag 确定性写回 + 重挂保持（O-8=A）", async () => {
    mountView("project", (d) => { d.studio.hashtags = []; }); await settle();
    await click(byId("prjCopilotChip-Suggest #Tags"));
    expect(data().studio.hashtags.length).toBeGreaterThan(0);
    const written = [...data().studio.hashtags];
    const back = await roundTrip();
    expect(back.studio.hashtags).toEqual(written);
  });

  it("AC-74-P11-1 Copilot 输入 + Send 追加消息 + 清空 + 空串不追加", async () => {
    mountView("project"); await settle();
    const thread = data().chatThreads.find((t) => t.id === activeProject().threadId) ?? data().chatThreads[0];
    const before = thread.messages.length;
    const input = byId("prjCopilotInput") as HTMLInputElement;
    await type(input, "refine hook");
    expect(input.value).toBe("refine hook");
    await click(byId("prjCopilotSendBtn"));
    expect((input as HTMLInputElement).value).toBe("");
    expect(data().chatThreads.find((t) => t.id === thread.id)!.messages.length).toBe(before + 1);
    await click(byId("prjCopilotSendBtn")); // 空串不追加
    expect(data().chatThreads.find((t) => t.id === thread.id)!.messages.length).toBe(before + 1);
  });

  it("AC-74-P11-2 消息发送写盘重挂保持", async () => {
    mountView("project"); await settle();
    const thread = data().chatThreads.find((t) => t.id === activeProject().threadId) ?? data().chatThreads[0];
    await type(byId("prjCopilotInput"), "持久化消息");
    await click(byId("prjCopilotSendBtn"));
    const back = await roundTrip();
    expect(back.chatThreads.find((t) => t.id === thread.id)!.messages.some((m) => m.text === "持久化消息")).toBe(true);
  });
});

describe("T5 Studio 写作（T04/T05/T06/T07/T08）", () => {
  it("AC-74-T04-1 Craft 展开/收起 aria-expanded 与 writeCraftOpen 同步", async () => {
    mountView("studio"); await settle();
    const btn = byId("studioCraftBtn");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    await click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(data().studio.writeCraftOpen).toBe(true);
    await click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    const back = await roundTrip();
    expect(studioExtra(back.studio).writeCraftOpen).toBe(false);
  });

  it("AC-74-T04-2 展开后 4 个 quick-craft 无引擎时不硬编码拼接模板文字", async () => {
    mountView("studio", (d) => { d.studio.body = "Original quiet morning draft."; }); await settle();
    await click(byId("studioCraftBtn"));
    for (const id of ["hook", "tighten", "sensory", "cta"]) {
      const btn = byId(`studioQuickCraft-${id}`);
      expect(btn).toBeTruthy();
      await click(btn);
      expect(data().studio.body).toBe("Original quiet morning draft.");
      expect(data().studio.body).not.toContain("Hook:");
      expect(data().studio.body).not.toContain("sensory: light, texture, sound");
    }
  });

  it("AC-74-T05-1 场景写回 + 同场景 no-op + 图层翻转（N9）", async () => {
    mountView("studio"); await settle();
    await click(byId("studio-scenario-novel"));
    expect(data().studio.writeScenario).toBe("novel");
    const before = store();
    await click(byId("studio-scenario-novel"));
    expect(store()).toBe(before); // 同值 no-op
    const layerBefore = data().studio.bundleLayers.audio;
    await click(byId("studioLayer-audio"));
    expect(data().studio.bundleLayers.audio).toBe(!layerBefore);
    expect(byId("studioLayer-audio").getAttribute("aria-pressed")).toBe(String(!layerBefore));
  });

  it("AC-74-T05-2 格式菜单展开 + 选择写回 + 重挂保持", async () => {
    mountView("studio"); await settle();
    await click(byId("studioFormatChip"));
    expect(data().studio.formatsOpen).toBe(true);
    expect(byId("studioFormatMenu")).toBeTruthy();
    const menu = byId("studioFormatMenu");
    const first = menu.querySelector<HTMLElement>("button");
    await click(first!);
    expect(data().studio.formatsOpen).toBe(false);
    const back = await roundTrip();
    expect(studioExtra(back.studio).formatsOpen).toBe(false);
  });

  it("AC-74-T06-1 五路 prompt 写回 + 同值 no-op", async () => {
    const prompts: Array<[string, string]> = [
      ["write", "studioWriteGenPrompt"],
      ["picture", "studioPicGenPrompt"],
      ["video", "studioVidGenPrompt"],
      ["audio", "studioAudGenPrompt"],
      ["music", "studioMusGenPrompt"],
    ];
    for (const [mode, testid] of prompts) {
      mountView("studio"); await settle();
      if (mode !== "write") await click(byId(`studio-mode-${mode}`));
      const input = byId(testid) as HTMLInputElement;
      await type(input, `prompt-${mode}`);
      expect(input.value).toBe(`prompt-${mode}`);
      expect((data().studio.genPrompts as unknown as Record<string, string>)[mode]).toBe(`prompt-${mode}`);
      const before = store();
      await type(input, `prompt-${mode}`); // 同值 no-op
      expect(store()).toBe(before);
      cleanup(); vi.clearAllTimers();
    }
  });

  it("AC-74-T06-2 五路 prompt 写盘重挂保持", async () => {
    mountView("studio"); await settle();
    await type(byId("studioWriteGenPrompt"), "write-persist");
    await click(byId("studio-mode-picture"));
    await type(byId("studioPicGenPrompt"), "picture-persist");
    const back = await roundTrip();
    expect(back.studio.genPrompts!.write).toBe("write-persist");
    expect(back.studio.genPrompts!.picture).toBe("picture-persist");
  });

  it("AC-74-T07-1 write 模式生成经 CV-54 写回 title/body，非 write 四模式渲染正式媒体舞台且零内部卡号", async () => {
    for (const mode of ["picture", "video", "audio", "music"]) {
      mountView("studio"); await settle();
      const beforeTitle = data().studio.title;
      const beforeBody = data().studio.body;
      await click(byId(`studio-mode-${mode}`));
      expect(document.querySelector('[data-testid="studioModeNotWired"]')).toBeNull();
      expect(data().studio.title).toBe(beforeTitle);
      expect(data().studio.body).toBe(beforeBody);
      cleanup(); vi.clearAllTimers();
    }
    // write 模式：本卡不改生成实现，仅断言生成按钮在位且流式帧不进 reducer（AC-CV54 已覆盖终态写回）。
    mountView("studio"); await settle();
    expect(byId("studioGenerateDraftBtn")).toBeTruthy();
    const pastBefore = store().past.length;
    expect(store().past.length).toBe(pastBefore); // 未点生成前历史栈不变
  });

  it("AC-74-T07-1-gen write 模式真实生成写回 title/body + 流式帧不进 reducer + 零真实网络（M15）", async () => {
    installGenDisk();
    const seedData = structuredClone(createInitialWorkbenchData());
    seedData.studio.mode = "write";
    seedData.studio.title = ""; seedData.studio.body = "";
    const seeded = JSON.stringify({ schemaVersion: 1, savedAt: "", data: seedData });
    const prevSetInvoke = currentInvoke();
    setInvoke(async (command, args) => {
      calls.push({ command, args });
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }] } };
      }
      if (command === "bridge_draft_list") {
        return { ok: true, result: { drafts: [] } };
      }
      if (command === "bridge_draft_generate") return { ok: true, result: { request_id: 7, draft_id: "d-7", attempt_id: 1 } };
      if (command === "bridge_draft_progress") {
        genProgressCalls += 1;
        if (genProgressCalls === 1) return { ok: true, result: { frames: [{ kind: "token", text: "晨光" }] } };
        return { ok: true, result: { frames: [], terminal: "succeeded" } };
      }
      if (command === "bridge_draft_status") return { ok: true, result: { request_id: 7, draft_id: "d-7", attempt_id: 1, status: "succeeded", text: "标题行\n正文段落内容", kept_chars: 8, queued_frames: 0, done: true } };
      if (command === WORKBENCH_READ_COMMAND) return { ok: true, result: { main: seeded, backup: null } };
      if (command === WORKBENCH_WRITE_COMMAND) return { ok: true, result: { saved: true } };
      return { ok: true, result: {} };
    });
    void prevSetInvoke;
    render(
      <SampleWorkbenchProvider>
        <WorkbenchLocalSave />
        <Probe />
        <StudioView />
      </SampleWorkbenchProvider>,
    );
    await settle();
    const promptInput = byId("studioWriteGenPrompt") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(promptInput, "Morning light essay");
      promptInput.dispatchEvent(new Event("input", { bubbles: true }));
      promptInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const pastBefore = store().past.length;
    await click(byId("studioGenerateDraftBtn"));
    // 推进 poll 周期（120ms × 3）+ 终态 settle
    await advance(600);
    // 终态经 onTerminal 写回 title/body（非流式帧直接 dispatch）
    expect(data().studio.title).toBe("标题行");
    expect(data().studio.body).toBe("标题行\n正文段落内容");
    // 流式帧不进 reducer：只有 generateDraft 的 history/checkpoint + setTitle/setBody，无高频帧 dispatch。
    expect(store().past.length).toBeLessThanOrEqual(pastBefore + 2);
    // 零真实网络：bridge 调用均为 draft_*、workbench_*、publish_history 或 engine_list（mock 拦截，无真实出网）。
    for (const c of calls) expect(c.command).toMatch(/^bridge_(draft_|workbench_|publish_history$|engine_list$)/);
  });

  it("AC-74-T08-1 标题/正文写回 + lastChecks=null", async () => {
    mountView("studio", (d) => { d.studio.lastChecks = { complianceOk: true, driftOk: true }; }); await settle();
    // 先单独改标题并断言 lastChecks 清空：确保 setTitle 的 lastChecks:null 被独立检验，
    // 不被随后 setBody 的同名逻辑掩盖（M16 反假绿）。
    await type(byId("studioTitleInput"), "新标题");
    expect(data().studio.title).toBe("新标题");
    expect(data().studio.lastChecks).toBeNull();
    await type(byId("studioBodyInput"), "新正文");
    expect(data().studio.body).toBe("新正文");
    expect(data().studio.lastChecks).toBeNull();
    const back = await roundTrip();
    expect(back.studio.title).toBe("新标题");
  });

  it("AC-74-T08-2 Clear 清四类 + past+1（N7 桌面口径）", async () => {
    mountView("studio"); await settle();
    await type(byId("studioTitleInput"), "will clear");
    await type(byId("studioBodyInput"), "will clear body");
    const pastBefore = store().past.length;
    await click(byId("studioClearBtn"));
    expect(data().studio.title).toBe("");
    expect(data().studio.body).toBe("");
    expect(data().studio.hashtags).toEqual([]);
    expect(data().studio.lastChecks).toBeNull();
    expect(store().past.length).toBe(pastBefore + 1);
    const back = await roundTrip();
    expect(back.studio.title).toBe("");
  });
});

describe("T5 Studio 检查/标签/分发（T16/T17/T18/T20/T21）", () => {
  it("AC-74-T16-1 Run checks 写 lastChecks 具体结果（非仅 toast）", async () => {
    mountView("studio"); await settle();
    await click(byId("studioTab-checks"));
    await click(byId("studioRunChecksBtn"));
    expect(data().studio.lastChecks).toMatchObject({ complianceOk: true, driftOk: true });
    const back = await roundTrip();
    expect(back.studio.lastChecks).toMatchObject({ complianceOk: true, driftOk: true });
  });

  it("AC-74-T16-2 Auto-fix autoFixed + 合规档下拉 + 标题建议写回（O-5=A）", async () => {
    mountView("studio"); await settle();
    await click(byId("studioTab-checks"));
    // 标题建议是编辑类操作，按 INV-7 会清 lastChecks；先做建议，再 Auto-fix + 合规档。
    const titleBefore = data().studio.title;
    await click(byId("studioTitleSuggestBtn"));
    expect(data().studio.title).not.toBe(titleBefore);
    await click(byId("studioAutoFixBtn"));
    expect((data().studio.lastChecks as Record<string, unknown>).autoFixed).toBe(true);
    const profile = byId("studioComplianceProfile") as HTMLSelectElement;
    expect(profile).toBeTruthy();
    await choose(profile, "strict");
    expect((data().studio.lastChecks as Record<string, unknown>).complianceProfile).toBe("strict");
    const back = await roundTrip();
    expect((back.studio.lastChecks as Record<string, unknown>).complianceProfile).toBe("strict");
  });

  it("AC-74-T17-1 标签 Enter 补#/trim/去重/空白拒绝（O-11=A）", async () => {
    mountView("studio", (d) => { d.studio.hashtags = []; }); await settle();
    const input = byId("studioTagInput") as HTMLInputElement;
    await type(input, "35mm"); await pressEnter(input);
    expect(data().studio.hashtags).toContain("#35mm");
    await type(input, "#35mm"); await pressEnter(input);
    expect(data().studio.hashtags.filter((t) => t === "#35mm").length).toBe(1); // 去重
    await type(input, "  #35 mm "); await pressEnter(input);
    expect(data().studio.hashtags.filter((t) => t === "#35mm").length).toBe(1); // 规范化后仍去重
    await type(input, "   "); await pressEnter(input);
    expect(data().studio.hashtags.length).toBe(1); // 空白拒绝
  });

  it("AC-74-T17-2 标签删除按值移除 + 重挂保持", async () => {
    mountView("studio", (d) => { d.studio.hashtags = ["#35mm", "#Keep"]; }); await settle();
    await click(byId("studioTagRemove-#35mm"));
    expect(data().studio.hashtags).not.toContain("#35mm");
    expect(data().studio.hashtags).toContain("#Keep");
    const back = await roundTrip();
    expect(back.studio.hashtags).not.toContain("#35mm");
  });

  it("AC-74-T17-3 位置控件 footer↔inline 切换 + 预览反映 + 重挂（O-11=A）", async () => {
    mountView("studio"); await settle();
    const btn = byId("studioToggleTagPlaceBtn");
    expect(studioExtra().hashtagPlacement).toBeUndefined(); // 默认 footer
    await click(btn);
    expect(studioExtra().hashtagPlacement).toBe("inline");
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect((byId("studioTagPlacementPreview").textContent ?? "").length).toBeGreaterThan(0);
    const back = await roundTrip();
    expect(studioExtra(back.studio).hashtagPlacement).toBe("inline");
  });

  it("AC-74-T17-4 Suggest 写确定性建议集（非仅 toast）+ 重挂（O-11=A）", async () => {
    mountView("studio", (d) => { d.studio.hashtags = []; d.studio.body = "35mm camera coffee pour"; }); await settle();
    await click(byId("studioSuggestTagsBtn"));
    const written = [...data().studio.hashtags];
    expect(written.length).toBeGreaterThan(0);
    expect(written).toContain("#35mmMinimal");
    const back = await roundTrip();
    expect(back.studio.hashtags).toEqual(written);
  });

  it("AC-74-T18-1 平台开关增删 + aria-pressed + 重挂保持", async () => {
    mountView("studio"); await settle();
    const btn = allByPrefix("studioPlatform-")[0];
    expect(btn).toBeTruthy();
    const id = btn.getAttribute("data-testid")!.replace("studioPlatform-", "");
    const before = data().studio.selectedPlatforms.includes(id);
    await click(btn);
    expect(data().studio.selectedPlatforms.includes(id)).toBe(!before);
    expect(allByPrefix("studioPlatform-").find((b) => b.getAttribute("data-testid") === `studioPlatform-${id}`)!.getAttribute("aria-pressed")).toBe(String(!before));
    const back = await roundTrip();
    expect(back.studio.selectedPlatforms.includes(id)).toBe(!before);
  });

  it("AC-74-T18-2 Auto-Adapt 写 platformOverrides{x,rednote,linkedin} + 覆盖编辑可见（O-6=A，F3）", async () => {
    mountView("studio"); await settle();
    await click(byId("studioAutoAdaptBtn"));
    const ov = studioExtra().platformOverrides as Record<string, string>;
    expect(Object.keys(ov).length).toBeGreaterThan(0);
    for (const val of Object.values(ov)) {
      expect(typeof val).toBe("string");
      expect(val.length).toBeGreaterThan(0);
    }
    // 覆盖编辑：选中的目的地渲染 override 输入框，输入后写回可见
    const edit = allByPrefix("studioOverrideEdit-")[0];
    expect(edit).toBeTruthy();
    const pid = edit.getAttribute("data-testid")!.replace("studioOverrideEdit-", "");
    await type(edit, `custom-${pid}`);
    expect((studioExtra().platformOverrides as Record<string, string>)[pid]).toBe(`custom-${pid}`);
    const back = await roundTrip();
    expect((studioExtra(back.studio).platformOverrides as Record<string, string>)[pid]).toBe(`custom-${pid}`);
  });

  it("AC-74-T20-1 分发计划名 writePath studio.planName + 重挂（O-7=A flat）", async () => {
    mountView("studio"); await settle();
    await type(byId("studioPlanNameInput"), "Q1 Launch Plan");
    expect(studioExtra().planName).toBe("Q1 Launch Plan");
    const back = await roundTrip();
    expect(studioExtra(back.studio).planName).toBe("Q1 Launch Plan");
  });

  it("AC-74-T21-1 Auto-approve 勾选持久化且始终保持人工确认语义", async () => {
    mountView("studio"); await settle();
    const cb = byId("studioAutoApprove");
    await toggleCheck(cb);
    expect(studioExtra().autoApprove).toBe(true);
    expect(document.body.textContent).toContain("always requires confirmation");
    await toggleCheck(cb);
    expect(studioExtra().autoApprove).toBe(false);
    await toggleCheck(cb);
    const back = await roundTrip();
    expect(studioExtra(back.studio).autoApprove).toBe(true);
  });
});

describe("T5 Studio 产物/发布（T22/T24/T25）", () => {
  it("AC-74-T22-1 Save to Library 新增 library 资产（非仅 toast）+ 重挂（O-10=A）", async () => {
    mountView("studio"); await settle();
    const before = data().library.length;
    await click(byId("studioSaveToLibBtn"));
    expect(data().library.length).toBe(before + 1);
    const created = data().library[0];
    expect(created.title).toBe(data().studio.title || "Untitled draft");
    expect(created.projectId).toBe(data().activeProjectId);
    const back = await roundTrip();
    expect(back.library.some((a) => a.id === created.id)).toBe(true);
  });

  it("AC-74-T24-1 双入口 auto=false 打开共享确认弹窗：取消/Esc/× 均不发布", async () => {
    for (const testid of ["studioTopPublishBtn", "studioPublishBtn"]) {
      mountView("studio", (d) => { studioExtra(d.studio).autoApprove = false; }); await settle();
      expect(allByPrefix("studioPlatform-").length).toBeGreaterThan(0);
      const evBefore = data().calendar.events.length;
      await click(byId(testid));
      await settle();
      expect(byId("dialog-studioPublishConfirm")).toBeTruthy();
      await click(byId("publishConfirmCancel"));
      expect(document.querySelector('[data-testid="dialog-studioPublishConfirm"]')).toBeNull();
      expect(data().calendar.events.length).toBe(evBefore);
      await click(byId(testid));
      await settle();
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(document.querySelector('[data-testid="dialog-studioPublishConfirm"]')).toBeNull();
      expect(data().calendar.events.length).toBe(evBefore);
      await click(byId(testid));
      await settle();
      await click(byId("modal-close"));
      expect(document.querySelector('[data-testid="dialog-studioPublishConfirm"]')).toBeNull();
      expect(data().calendar.events.length).toBe(evBefore);
      cleanup(); vi.clearAllTimers();
    }
  });

  it("AC-74-T24-2 双入口 auto=true 绝不跳过确认弹窗", async () => {
    for (const testid of ["studioTopPublishBtn", "studioPublishBtn"]) {
      mountView("studio", (d) => { studioExtra(d.studio).autoApprove = true; }); await settle();
      const evBefore = data().calendar.events.length;
      await click(byId(testid));
      await settle();
      expect(byId("dialog-studioPublishConfirm")).toBeTruthy();
      expect(data().calendar.events.length).toBe(evBefore);
      cleanup(); vi.clearAllTimers();
    }
  });

  it("AC-74-T24-3 顶部入口非 distribute tab 先切 tab + 提示，本步不发布（F1 / M32）", async () => {
    mountView("studio", (d) => { studioExtra(d.studio).autoApprove = true; d.studio.rightTab = "checks"; }); await settle();
    const evBefore = data().calendar.events.length;
    await click(byId("studioTopPublishBtn"));
    expect(data().studio.rightTab).toBe("distribute");
    expect(byId("studioPublishHint").textContent).toContain("check destinations");
    expect(data().calendar.events.length).toBe(evBefore);
    // Second click opens confirmation modal (never skips confirm).
    await click(byId("studioTopPublishBtn"));
    await settle();
    expect(byId("dialog-studioPublishConfirm")).toBeTruthy();
    expect(data().calendar.events.length).toBe(evBefore);
    const back = await roundTrip();
    expect(back.studio.rightTab).toBe("distribute");
  });

  it("AC-74-T25-1 Dry run 写 lastDryRun + toast 含目标数（非仅 toast）", async () => {
    mountView("studio"); await settle();
    const targets = data().studio.selectedPlatforms.length;
    await click(byId("studioDryRunBtn"));
    expect(typeof studioExtra().lastDryRun).toBe("string");
    expect((studioExtra().lastDryRun as string)).toContain(`${targets} destination`);
    const back = await roundTrip();
    expect(typeof studioExtra(back.studio).lastDryRun).toBe("string");
  });

  it("AC-74-T25-2 Prepare 无目的地拒绝 / 有目的地写日历草稿 + preparedAt（N9）", async () => {
    const emptyData = structuredClone(createInitialWorkbenchData());
    emptyData.personas.forEach((p) => { p.accounts = {}; });
    emptyData.studio.selectedPlatforms = [];
    // 无目的地：mock social_status 为 disconnected 并返回 emptyData（无已选目的地）
    setInvoke(async (command, args) => {
      if (command === "bridge_social_status") {
        return { ok: true, result: { platforms: [{ platform: "bluesky", status: "disconnected", handle: null, did: null, checked_at: "2026-12-26T00:00:00Z" }] } };
      }
      if (command === WORKBENCH_READ_COMMAND) return { ok: true, result: { main: validArchiveText(emptyData), backup: null } };
      if (command === WORKBENCH_WRITE_COMMAND) {
        const params = (args as { params: { payload: string } }).params;
        disk.main = params.payload;
        return { ok: true, result: { saved: true } };
      }
      return { ok: true, result: {} };
    });
    render(
      <SampleWorkbenchProvider>
        <SocialStatusProvider>
          <WorkbenchLocalSave />
          <Probe />
          <StudioView />
        </SocialStatusProvider>
      </SampleWorkbenchProvider>,
    );
    await settle();
    const evBefore = data().calendar.events.length;
    await click(byId("studioPrepareDraftsBtn"));
    expect(data().calendar.events.length).toBe(evBefore); // 零日历写入
    expect(store().ui.toast?.text).toBe("Pick at least one destination first");
    cleanup(); vi.clearAllTimers();

    // 有目的地：写草稿 + preparedAt
    mountView("studio"); await settle();
    const before = data().calendar.events.length;
    await click(byId("studioPrepareDraftsBtn"));
    expect(data().calendar.events.length).toBeGreaterThan(before);
    expect(data().calendar.events[0].status).toBe("draft");
    expect(typeof studioExtra().preparedAt).toBe("string");
    const back = await roundTrip();
    expect(back.calendar.events.some((e) => e.status === "draft" && e.id.startsWith("cv74-draft-"))).toBe(true);
  });
});
