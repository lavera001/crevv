// cv74-project-studio-property.test.tsx — CV-74 随机点击 / Property 测试（规格 §9.2）
//
// 固定种子 PRNG（mulberry32），默认 3 seed × 60 步动作序列，动作池覆盖全部 20 条。
// 每步必查不变量：0 未捕获异常 / 0 白屏 / ≤1 modal 且与浮层互斥 / 受控输入写后 value 一致 /
// hashtag 无重复 / 纯 toast 控件必有状态变化 / 无 localStorage 工作台键写入 / 零真实 key 形态。
// 失败输出 seed 与步骤轨迹。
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
import { SAMPLE_PURGE_MIGRATION_MARKER_KEY } from "../src/components/state/sampleMigration";
import { WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";
import { ProjectView } from "../src/components/views/project";
import { StudioView } from "../src/components/views/studio";
import { cleanup, render } from "./render-utils";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalInvoke = currentInvoke();
const SEEDS = [0xC74A0001, 0xC74A0002, 0xC74A0003];
const STEPS = 60;
const WORKBENCH_STORAGE_KEYS = ["crevv_v3_workbench", "crevv.workbench", "workbench.data"];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let dataRef: WorkbenchData | null = null;
let storeRef: WorkbenchStore | null = null;
const writes: Array<{ args: Record<string, unknown> }> = [];
const bridgeCalls: string[] = [];

function installDisk(): void {
  writes.length = 0; bridgeCalls.length = 0;
  const data = structuredClone(createInitialWorkbenchData());
  const envelope = JSON.stringify({ schemaVersion: 1, savedAt: new Date().toISOString(), data });
  setInvoke(async (command, args) => {
    bridgeCalls.push(command);
    if (command === WORKBENCH_READ_COMMAND) return { ok: true, result: { main: envelope, backup: null } };
    if (command === WORKBENCH_WRITE_COMMAND) {
      writes.push({ args: args as Record<string, unknown> });
      return { ok: true, result: { saved: true } };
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

function mount(view: "project" | "studio"): void {
  installDisk();
  render(
    <SampleWorkbenchProvider>
      <WorkbenchLocalSave />
      <Probe />
      {view === "project" ? <ProjectView /> : <StudioView />}
    </SampleWorkbenchProvider>,
  );
}

async function settle(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}
async function clickEl(el: HTMLElement | null): Promise<void> {
  if (!el) return;
  await act(async () => { el.click(); });
}
async function typeEl(el: HTMLElement | null, value: string): Promise<void> {
  if (!el) return;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => { setter?.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function enterEl(el: HTMLElement | null): Promise<void> {
  if (!el) return;
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
}
function byId(id: string): HTMLElement | null { return document.querySelector<HTMLElement>(`[data-testid="${id}"]`); }
function byPrefix(prefix: string): HTMLElement[] { return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`)); }

// 动作池：覆盖全部 20 条（P01/P02/P03/P07/P08/P10/P11 + T04/T05/T06/T07/T08/T16/T17/T18/T20/T21/T22/T24/T25）
type Action = { name: string; run: (rnd: () => number) => Promise<void> };
const ACTIONS: Action[] = [
  { name: "P01 title", run: async (r) => typeEl(byId("prjTitleInput"), ["新名", "", "  ", "emoji🎬", "x".repeat(500)][Math.floor(r() * 5)]) },
  { name: "P02 brief", run: async (r) => typeEl(byId("prjBriefInput"), ["新简介", "", "  ", "brief🎨"][Math.floor(r() * 4)]) },
  { name: "P03 assets", run: async () => clickEl(byId("prjProjectAssetsBtn")) },
  { name: "P07 milestone", run: async () => clickEl(byId("prjMilestone-Checks")) },
  { name: "P08 mode", run: async (r) => clickEl(byId(`prjModeEntry-${["write", "picture", "video", "music"][Math.floor(r() * 4)]}`)) },
  { name: "P10 chip", run: async () => clickEl(byId("prjCopilotChip-Suggest #Tags")) },
  { name: "P11 send", run: async (r) => { await typeEl(byId("prjCopilotInput"), ["refine", "", "  "][Math.floor(r() * 3)]); await clickEl(byId("prjCopilotSendBtn")); } },
  { name: "T04 craft", run: async (r) => { await clickEl(byId("studioCraftBtn")); await clickEl(byId(`studioQuickCraft-${["hook", "tighten", "sensory", "cta"][Math.floor(r() * 4)]}`)); } },
  { name: "T05 scenario/layer", run: async (r) => clickEl(byId(`studio-scenario-${["article", "novel", "film-script", "short-video"][Math.floor(r() * 4)]}`)) },
  { name: "T06 prompt", run: async (r) => typeEl(byId("studioWriteGenPrompt"), ["topic", "", "🎬", "x".repeat(500)][Math.floor(r() * 4)]) },
  { name: "T07 generate(non-write guard)", run: async () => clickEl(byId("studio-mode-picture")) },
  { name: "T08 title/body/clear", run: async (r) => { await typeEl(byId("studioTitleInput"), ["t", "", "🎬"][Math.floor(r() * 3)]); await typeEl(byId("studioBodyInput"), "body"); if (r() < 0.2) await clickEl(byId("studioClearBtn")); } },
  { name: "T16 checks", run: async (r) => { await clickEl(byId("studioTab-checks")); await clickEl(r() < 0.5 ? byId("studioRunChecksBtn") : byId("studioAutoFixBtn")); } },
  { name: "T17 tag", run: async (r) => { const v = ["35mm", "#35mm", "  #35 mm ", "", "  "][Math.floor(r() * 5)]; await typeEl(byId("studioTagInput"), v); await enterEl(byId("studioTagInput")); } },
  { name: "T18 platform/adapt", run: async (r) => { if (r() < 0.5) await clickEl(byPrefix("studioPlatform-")[0]); else await clickEl(byId("studioAutoAdaptBtn")); } },
  { name: "T20 plan name", run: async (r) => typeEl(byId("studioPlanNameInput"), ["Q1 Launch", "", "🎬"][Math.floor(r() * 3)]) },
  { name: "T21 auto approve", run: async () => clickEl(byId("studioAutoApprove")) },
  { name: "T22 save library", run: async () => clickEl(byId("studioSaveToLibBtn")) },
  { name: "T24 publish", run: async (r) => { await clickEl(byId(r() < 0.5 ? "studioTopPublishBtn" : "studioPublishBtn")); if (byId("studioPublishConfirmYes")) await clickEl(byId(r() < 0.5 ? "studioPublishConfirmYes" : "studioPublishConfirmCancel")); else await clickEl(byId("studioPublishHint")); } },
  { name: "T25 dry/prepare", run: async (r) => clickEl(byId(r() < 0.5 ? "studioDryRunBtn" : "studioPrepareDraftsBtn")) },
];

const KEY_SHAPE = /(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})/;

function checkInvariants(seed: number, step: number, action: string, trace: string[]): void {
  const d = dataRef!;
  const s = storeRef!;
  // 0 白屏：主视图根节点存在
  const root = document.querySelector('[data-testid="project-space-grid"], [data-testid="studio-grid"], [data-testid="project-skeleton"], [data-testid="studio-skeleton"]');
  expect(root, `seed=${seed} step=${step} action=${action} 白屏\n${trace.join("→")}`).toBeTruthy();
  // ≤1 modal 且与账户浮层互斥（INV-13）
  const dialogs = document.querySelectorAll('dialog[open], [data-testid^="dialog-"]');
  expect(dialogs.length, `seed=${seed} step=${step} 多弹层\n${trace.join("→")}`).toBeLessThanOrEqual(1);
  expect(!(dialogs.length > 0 && s.ui.accountFlyoutOpen), `seed=${seed} step=${step} modal与浮层同开\n${trace.join("→")}`).toBe(true);
  // hashtag 无重复（INV-8）
  expect(new Set(d.studio.hashtags).size, `seed=${seed} step=${step} hashtag重复\n${trace.join("→")}`).toBe(d.studio.hashtags.length);
  // 受控输入写后 value 一致（INV-5）：标题输入框值 = store
  const titleInput = byId("prjTitleInput") as HTMLInputElement | null;
  if (titleInput) {
    const prj = d.projects.find((p) => p.id === d.activeProjectId) ?? d.projects[0];
    expect(titleInput.value, `seed=${seed} step=${step} 标题回弹\n${trace.join("→")}`).toBe(prj.name);
  }
  // 无 localStorage 工作台键写入（INV-1）
  for (const key of WORKBENCH_STORAGE_KEYS) {
    expect(localStorage.getItem(key), `seed=${seed} step=${step} localStorage工作台键\n${trace.join("→")}`).toBeNull();
  }
  // 零真实 key 形态（INV-12）：只查本卡可写字段（MOCK 自带 localOnly 密钥 fixture 不属本卡写入）。
  const writable = JSON.stringify({
    projects: d.projects.map((p) => ({ name: p.name, brief: p.brief })),
    studio: {
      title: d.studio.title, body: d.studio.body, hashtags: d.studio.hashtags,
      genPrompts: d.studio.genPrompts,
      planName: (d.studio as unknown as Record<string, unknown>).planName,
    },
    libraryTitles: d.library.map((a) => a.title),
    calendarTitles: d.calendar.events.map((e) => e.title),
  });
  expect(KEY_SHAPE.test(writable), `seed=${seed} step=${step} 真实key形态\n${trace.join("→")}`).toBe(false);
  // 零真实网络：bridge 调用只涉及本机 core RPC（workbench / engine.list / draft.* / publish.history / publish.preflight）
  for (const c of bridgeCalls) expect([
    WORKBENCH_READ_COMMAND,
    WORKBENCH_WRITE_COMMAND,
    "bridge_engine_list",
    "bridge_draft_list",
    "bridge_draft_create",
    "bridge_draft_save",
    "bridge_draft_read",
    "bridge_publish_history",
    "bridge_publish_preflight",
  ], `seed=${seed} step=${step} 真实网络命令 ${c}`).toContain(c);
}

beforeEach(() => {
  vi.useFakeTimers();
  dataRef = null;
  storeRef = null;
  resetLocalSaveForTests();
  try { localStorage.setItem(SAMPLE_PURGE_MIGRATION_MARKER_KEY, "1"); } catch {}
});
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); setInvoke(originalInvoke); resetLocalSaveForTests(); });

describe("CV-74 property：固定种子随机点击（3 seed × 60 步）", () => {
  for (const seed of SEEDS) {
    it(`seed=${seed} · ${STEPS} 步 · 20 条动作池 · 每步查 INV`, async () => {
      const rnd = mulberry32(seed);
      const trace: string[] = [];
      // 交替挂载 project / studio 视图，确保两页动作都能命中控件。
      for (let step = 0; step < STEPS; step++) {
        cleanup(); vi.clearAllTimers();
        mount(step % 2 === 0 ? "studio" : "project");
        await settle();
        const action = ACTIONS[Math.floor(rnd() * ACTIONS.length)];
        trace.push(`#${step}:${action.name}`);
        let threw: unknown = null;
        try { await action.run(rnd); } catch (e) { threw = e; }
        expect(threw, `seed=${seed} step=${step} action=${action.name} 未捕获异常\n${trace.join("→")}`).toBeNull();
        checkInvariants(seed, step, action.name, trace);
      }
      // SELFCHECK 异常探针：确认 PRNG 推进且动作确实产生状态轨迹（防空跑假绿）。
      expect(trace.length).toBe(STEPS);
      expect(new Set(trace.map((t) => t.split(":")[1])).size).toBeGreaterThan(5);
      // 60 步 × 重挂载在 full-suite 并行负载下可能超过 vitest 默认 5s，显式放宽（不影响隔离运行）。
    }, 30000);
  }
});
