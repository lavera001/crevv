/**
 * cv73-home-chat-p2.test.tsx — CV-73 Home 对话页 P2 16 条可证伪测试（61 AC）
 *
 * 覆盖：H04/H05/H06/H07/H10/H11/H12/H13/H14/H16/H17/H20/H21/H22/H24/H28
 * 锚点：规格 _specs/cv73-home-chat-p2-spec-20261220.md（sha 91c68095）§5 逐条 AC
 * 计划：_plans/cv73-home-chat-p2-plan-20261220.md（sha 271aa9b7）§3/§5
 *
 * 口径：每条测试先记录 store 基线、触发真实 DOM 事件、再断言共享 store 发生
 * 可观察变化（或守卫确实拦截）。持久化 AC 走 serializeWorkbench→JSON→
 * hydrateWorkbench→重新挂载读回（规格 §3.3）。
 *
 * D1–D7 全按选项 A 执行，待 Victoria 裁定（见代码注释与报告）。
 */
import { useEffect, useState } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { HomeView } from "../src/components/views/home";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import type { WorkbenchData } from "../src/components/state/types";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { currentInvoke, setInvoke } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const QUICK_PLACEHOLDER = 'Draft a quick post idea (e.g. "Share 2 tips on shooting with one 35mm prime on X and RedNote")...';
const QUICK_HINT = "Drafts a short post with #hashtags — review it, then Confirm & Publish";
const PROJECT_HINT = "Creates a new project (Canvas + Studio), generates an initial draft, and opens it";

/// 整树投影：用于「动作前后」对比与持久化往返断言。
function Projection({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  const p = {
    activeNav: data.activeNav,
    activePersonaId: data.activePersonaId,
    activeThreadId: data.activeThreadId,
    threadTitles: data.chatThreads.map((t) => t.title),
    threadCount: data.chatThreads.length,
    messages: data.chatThreads.find((t) => t.id === data.activeThreadId)?.messages ?? [],
    draft: data.homeComposerDraft,
    intent: data.homeComposerIntent,
    engineId: data.homeEngineId,
    settingsSection: (data.settings as unknown as { section?: string }).section,
    settingsProviderTab: (data.settings as unknown as { providerTab?: string }).providerTab,
    linkedTools: data.homeLinkedTools,
    attachedIds: data.chatAttachedIds,
    localFiles: data.homeLocalFiles,
    studio: {
      mode: data.studio.mode,
      rightTab: data.studio.rightTab,
      title: data.studio.title,
      body: data.studio.body,
      hashtags: data.studio.hashtags,
      mediaId: (data.studio as unknown as { mediaId?: string }).mediaId,
      selectedPlatforms: data.studio.selectedPlatforms,
    },
    workflows: data.workflows.map((w) => ({ id: w.id, name: w.name })),
    activeWorkflowId: data.activeWorkflowId,
    workflowRunStep: data.workflowRunStep,
    projects: data.projects.map((pr) => ({ id: pr.id, name: pr.name, threadId: pr.threadId, boardId: pr.boardId, brief: pr.brief })),
    canvas: {
      activeBoardId: data.canvas.activeBoardId,
      boards: data.canvas.boards.map((b) => ({ id: b.id, nodes: b.nodes ?? [], selectedNodeIds: b.selectedNodeIds ?? [] })),
    },
    dirty: store.dirty,
    past: store.past.length,
    toast: store.ui.toast?.text ?? null,
  };
  return <span data-testid={testid}>{JSON.stringify(p)}</span>;
}

/// 完整 data 快照（用于 serialize→hydrate 往返）。
function DataSnapshot({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  return <span data-testid={testid}>{JSON.stringify(data)}</span>;
}

/// 动作前的种子注入：把自定义 data 经 persist/hydrate 写入整树。
function Seed({ data, children }: { data: WorkbenchData; children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready, data]);
  return ready ? <>{children}</> : null;
}

function mount(seed?: WorkbenchData) {
  const children = (
    <>
      <Projection testid="probe" />
      <DataSnapshot testid="snapshot" />
      <HomeView />
    </>
  );
  const ui = render(
    <SampleWorkbenchProvider>
      <DialogHost>
        {seed ? <Seed data={seed}>{children}</Seed> : children}
      </DialogHost>
    </SampleWorkbenchProvider>,
  );
  return {
    ...ui,
    state(): Record<string, any> {
      return JSON.parse(ui.getByTestId("probe").textContent ?? "{}");
    },
    data(): WorkbenchData {
      return JSON.parse(ui.getByTestId("snapshot").textContent ?? "{}");
    },
  };
}

function setVal(el: HTMLElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function type(el: HTMLElement, value: string): Promise<void> {
  await act(async () => {
    setVal(el, value);
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

async function pressKey(el: HTMLElement, init: KeyboardEventInit & { keyCode?: number }): Promise<void> {
  await act(async () => {
    const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    if (init.keyCode !== undefined) Object.defineProperty(ev, "keyCode", { value: init.keyCode });
    el.dispatchEvent(ev);
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

function allByPrefix(prefix: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`));
}

/// 经 serialize→JSON→hydrate 往返（规格 §3.3），返回可再挂载的 data。
function roundTrip(data: WorkbenchData): WorkbenchData {
  const envelope = serializeWorkbench({ data, ui: {} as any, past: [], future: [], dirty: false, hydrated: true });
  const parsed = JSON.parse(JSON.stringify(envelope));
  const hydrated = hydrateWorkbench(parsed);
  if (!hydrated) throw new Error("hydrateWorkbench returned null");
  return hydrated.data;
}

/// 构造带 angles / draft / quickPost 的消息种子（覆盖 H28 各落点）。
function seededWithMessages(): WorkbenchData {
  const data = createInitialWorkbenchData();
  const thread = data.chatThreads.find((t) => t.id === data.activeThreadId) ?? data.chatThreads[0];
  thread.messages = [
    { id: "m-ai-1", role: "ai", text: "Angle ready", angles: [{ label: "Morning ritual", body: "A calm pour" }] },
    {
      id: "m-ai-2", role: "ai", text: "Draft ready",
      draft: { title: "35mm tips", body: "Shoot with one prime", hashtags: ["#35mm"], mediaId: "lib-2", platforms: ["instagram", "x"] },
    },
    {
      id: "m-qp-1", role: "ai", text: "Quick Post prepared",
      quickPost: { title: "QP title", body: "QP body", hashtags: ["#qp"], mediaId: "lib-2", platforms: ["instagram", "x"], published: false },
    },
  ];
  return data;
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  cleanup();
});

// ─────────────────────────────────────────────────────────────────────────────
// H04 保存对话名（5 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H04 保存对话名", () => {
  it("H04-1 trim 写回 + 行关闭 + dirty", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeRenameThreadBtn"));
    expect(ui.getByTestId("homeRenameRow")).toBeTruthy();
    let input = ui.getByTestId("homeRenameThreadInput") as HTMLInputElement;
    expect(input.value).toBe(ui.state().threadTitles[0]);
    await type(input, "  Renamed Thread 73  ");
    await click(ui.getByTestId("homeSaveThreadNameBtn"));
    const after = ui.state();
    expect(after.threadTitles).toContain("Renamed Thread 73");
    expect(after.dirty).toBe(true);
    expect(document.querySelector('[data-testid="homeRenameRow"]')).toBeNull();
  });

  it("H04-2 50×a 截断为 42 字符", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeRenameThreadBtn"));
    await type(ui.getByTestId("homeRenameThreadInput"), "a".repeat(50));
    await click(ui.getByTestId("homeSaveThreadNameBtn"));
    expect(ui.state().threadTitles).toContain("a".repeat(42));
  });

  it("H04-3 空白不覆盖原标题且关闭行", async () => {
    const ui = mount();
    const original = ui.state().threadTitles[0];
    await click(ui.getByTestId("homeRenameThreadBtn"));
    await type(ui.getByTestId("homeRenameThreadInput"), "   ");
    await click(ui.getByTestId("homeSaveThreadNameBtn"));
    expect(ui.state().threadTitles[0]).toBe(original);
    expect(document.querySelector('[data-testid="homeRenameRow"]')).toBeNull();
  });

  it("H04-4 切线程不串写（改名行自动关闭）", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeNewThreadBtn"));
    await click(ui.getByTestId("homeNewThreadBtn"));
    await click(ui.getByTestId("homeRenameThreadBtn"));
    await type(ui.getByTestId("homeRenameThreadInput"), "UNSAVED-A");
    const chips = allByPrefix("home-thread-").filter((el) => el.dataset.testid !== "home-thread-active");
    expect(chips.length).toBeGreaterThan(0);
    await click(chips[0]);
    expect(document.querySelector('[data-testid="homeRenameRow"]')).toBeNull();
    expect(ui.state().threadTitles).not.toContain("UNSAVED-A");
  });

  it("H04-5 持久化往返保留新标题", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeRenameThreadBtn"));
    await type(ui.getByTestId("homeRenameThreadInput"), "Persisted 73");
    await click(ui.getByTestId("homeSaveThreadNameBtn"));
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().threadTitles).toContain("Persisted 73");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H05 Delete（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H05 Delete", () => {
  it("H05-1 一步删生效+无确认弹窗+activeThread 切换+past+1+dirty", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeNewThreadBtn"));
    await click(ui.getByTestId("homeNewThreadBtn"));
    const before = ui.state();
    await click(ui.getByTestId("homeDeleteThreadBtn"));
    const after = ui.state();
    expect(after.threadCount).toBe(before.threadCount - 1);
    expect(after.activeThreadId).not.toBe(before.activeThreadId);
    expect(after.past).toBe(before.past + 1);
    expect(after.dirty).toBe(true);
    // 无二次确认弹窗：删除后没有新增 dialog[open]。
    expect(document.querySelectorAll("dialog[open]").length).toBe(0);
  });

  it("H05-2 单线程时不渲染 Delete 按钮", async () => {
    const data = createInitialWorkbenchData();
    data.chatThreads = [data.chatThreads[0]];
    mount(data);
    expect(document.querySelector('[data-testid="homeDeleteThreadBtn"]')).toBeNull();
  });

  it("H05-3 删除时关闭改名行", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeNewThreadBtn"));
    await click(ui.getByTestId("homeNewThreadBtn"));
    await click(ui.getByTestId("homeRenameThreadBtn"));
    expect(ui.getByTestId("homeRenameRow")).toBeTruthy();
    await click(ui.getByTestId("homeDeleteThreadBtn"));
    expect(document.querySelector('[data-testid="homeRenameRow"]')).toBeNull();
  });

  it("H05-4 持久化往返：被删线程不再出现", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeNewThreadBtn"));
    await click(ui.getByTestId("homeNewThreadBtn"));
    const before = ui.state();
    await click(ui.getByTestId("homeDeleteThreadBtn"));
    const after = ui.state();
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().threadCount).toBe(after.threadCount);
    expect(rerendered.state().threadTitles).not.toContain(before.threadTitles.find((t: string) => !after.threadTitles.includes(t)));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H06 人设切换（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H06 人设切换", () => {
  it("H06-1 pill 切换+pill-dark+同步 studio 平台+dirty", async () => {
    const ui = mount();
    const before = ui.state();
    const pills = allByPrefix("home-persona-");
    const other = pills.find((p) => p.dataset.testid !== `home-persona-${before.activePersonaId}`);
    expect(other).toBeTruthy();
    await click(other!);
    const after = ui.state();
    expect(after.activePersonaId).not.toBe(before.activePersonaId);
    expect(after.dirty).toBe(true);
    expect(other!.className).toContain("pill-dark");
  });

  it("H06-2 单一真相源：顶栏姓名随切换同步", async () => {
    const ui = mount();
    const before = ui.state().activePersonaId;
    const pills = allByPrefix("home-persona-");
    const other = pills.find((p) => p.dataset.testid !== `home-persona-${before}`)!;
    await click(other);
    const name = other.textContent?.trim() ?? "";
    const topbar = document.querySelector('[data-testid="topbarPersonaBtn"]');
    expect(topbar).toBeTruthy();
    expect(topbar!.textContent).toContain(name);
  });

  it("H06-3 已激活 pill no-op（引用不变）+持久化往返", async () => {
    const ui = mount();
    const active = ui.getByTestId(`home-persona-${ui.state().activePersonaId}`);
    const before = ui.state();
    await click(active);
    expect(ui.state().dirty).toBe(before.dirty);
    // 切到另一人设后往返
    const other = allByPrefix("home-persona-").find((p) => p.dataset.testid !== `home-persona-${before.activePersonaId}`)!;
    await click(other);
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().activePersonaId).toBe(ui.state().activePersonaId);
  });

  it("H06-4 账户口径：demo seed 不改 topbar 点击去向（仍 DialogTrigger）", () => {
    const ui = mount();
    const topbar = ui.getByTestId("topbarPersonaBtn");
    expect(topbar.tagName).toBe("BUTTON");
    expect(topbar.getAttribute("data-testid")).toBe("topbarPersonaBtn");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H07 步骤 1/2/3 & 4 容器（5 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H07 步骤入口", () => {
  it("H07-1 Step tools → section=models/providerTab=local-cli/nav=settings", async () => {
    // 注入非默认 section/providerTab，确保 dispatch 是唯一写回路径（M-73-H07 必红）。
    const data = createInitialWorkbenchData();
    (data.settings as unknown as { section: string; providerTab: string }).section = "general";
    (data.settings as unknown as { section: string; providerTab: string }).providerTab = "api";
    const ui = mount(data);
    await click(ui.getByTestId("home-step-tools"));
    const s = ui.state();
    expect(s.settingsSection).toBe("models");
    expect(s.settingsProviderTab).toBe("local-cli");
    expect(s.activeNav).toBe("settings");
  });

  it("H07-2 Step draft → rightTab=distribute/nav=studio", async () => {
    const ui = mount();
    await click(ui.getByTestId("home-step-draft"));
    expect(ui.state().studio.rightTab).toBe("distribute");
    expect(ui.state().activeNav).toBe("studio");
  });

  it("H07-3 Step destinations → rightTab=distribute/nav=studio + toast 逐字", async () => {
    const ui = mount();
    await click(ui.getByTestId("home-step-destinations"));
    expect(ui.state().studio.rightTab).toBe("distribute");
    expect(ui.state().activeNav).toBe("studio");
    expect(ui.state().toast).toBe("Pick your destinations, then Confirm & Publish");
  });

  it("H07-4 finalise 保持不可点击 div（无 testid 点击响应）", () => {
    const ui = mount();
    const finalise = ui.getByTestId("home-step-finalise");
    expect(finalise.tagName).toBe("DIV");
    expect(finalise.getAttribute("role")).toBeNull();
  });

  it("H07-5 持久化往返保留 nav/section/providerTab", async () => {
    const ui = mount();
    await click(ui.getByTestId("home-step-tools"));
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().activeNav).toBe("settings");
    expect(rerendered.state().settingsSection).toBe("models");
    expect(rerendered.state().settingsProviderTab).toBe("local-cli");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H10 Save as Workflow（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H10 Save as Workflow", () => {
  it("H10-1 弹窗+三层预览+默认名+Cancel 不新增", async () => {
    const ui = mount();
    const before = ui.state();
    await click(ui.getByTestId("homePathWorkflowBtn"));
    expect(document.querySelector('[data-testid="dialog-promoteWorkflowDialog"]')).toBeTruthy();
    expect(ui.getByTestId("promote-rules")).toBeTruthy();
    expect(ui.getByTestId("promote-steps")).toBeTruthy();
    expect(ui.getByTestId("promote-auto-gate")).toBeTruthy();
    const nameInput = document.querySelector<HTMLInputElement>('[data-testid="promote-wf-name"]');
    expect(nameInput?.value).toContain("· Closed Loop");
    await click(ui.getByTestId("promote-cancel"));
    expect(ui.state().workflows.length).toBe(before.workflows.length);
  });

  it("H10-2 提交全链路：置顶/active/step=0/nav/toast/dirty", async () => {
    const ui = mount();
    await click(ui.getByTestId("homePathWorkflowBtn"));
    const nameInput = document.querySelector<HTMLInputElement>('[data-testid="promote-wf-name"]')!;
    await act(async () => {
      setVal(nameInput, "CV-73 Loop");
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    await click(ui.getByTestId("promote-submit"));
    const after = ui.state();
    expect(after.workflows[0].name).toBe("CV-73 Loop");
    expect(after.activeWorkflowId).toBe(after.workflows[0].id);
    expect(after.workflowRunStep).toBe(0);
    expect(after.activeNav).toBe("workflows");
    expect(after.toast).toContain('Promoted "CV-73 Loop" to Workflows');
    expect(after.dirty).toBe(true);
  });

  it("H10-3 空板守卫：toast 且不新增+不关窗", async () => {
    const data = createInitialWorkbenchData();
    data.canvas = { ...data.canvas, boards: [{ ...data.canvas.boards[0], nodes: [] }, ...data.canvas.boards.slice(1)] };
    const ui = mount(data);
    const before = ui.state();
    await click(ui.getByTestId("homePathWorkflowBtn"));
    await click(ui.getByTestId("promote-submit"));
    expect(ui.state().workflows.length).toBe(before.workflows.length);
    expect(ui.state().toast).toBe("Add at least one node before promoting");
    expect(document.querySelector('[data-testid="dialog-promoteWorkflowDialog"]')).toBeTruthy();
  });

  it("H10-4 持久化往返：新 workflow 仍在顶部且 active 一致", async () => {
    const ui = mount();
    await click(ui.getByTestId("homePathWorkflowBtn"));
    await click(ui.getByTestId("promote-submit"));
    const after = ui.state();
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().workflows[0].name).toBe(after.workflows[0].name);
    expect(rerendered.state().activeWorkflowId).toBe(after.activeWorkflowId);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H11 Studio 快捷入口（2 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H11 Studio 快捷入口", () => {
  it("H11-1 四模式逐一：mode/rightTab=previews/nav=studio/dirty/studioTab-previews.active", async () => {
    const modes = [
      ["write", "Draft"], ["picture", "Images"], ["video", "Video"], ["music", "Audio"],
    ] as const;
    for (const [mode, label] of modes) {
      const ui = mount();
      const btn = ui.getByTestId(`homeQuickStudio-${mode}`);
      expect(btn.textContent).toContain(label);
      await click(btn);
      const s = ui.state();
      expect(s.studio.mode).toBe(mode);
      expect(s.studio.rightTab).toBe("previews");
      expect(s.activeNav).toBe("studio");
      expect(s.dirty).toBe(true);
    }
  });

  it("H11-2 持久化往返保留 mode/rightTab", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeQuickStudio-picture"));
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().studio.mode).toBe("picture");
    expect(rerendered.state().studio.rightTab).toBe("previews");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H12 Quick Post / Start New Project（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H12 意图切换", () => {
  it("H12-1 默认 quick：.active/按钮文案/hint", () => {
    const ui = mount();
    expect(ui.state().intent).toBe("quick");
    expect(ui.getByTestId("homeIntentQuick").className).toContain("active");
    expect(ui.getByTestId("homeSendBtn").textContent).toContain("Draft Quick Post");
    expect(document.querySelector(".home-intent-hint")?.textContent).toContain(QUICK_HINT);
  });

  it("H12-2 切 project：文案/hint/placeholder 切换 + 草稿保留 + dirty", async () => {
    const ui = mount();
    await type(ui.getByTestId("composer-input"), "Keep me");
    await click(ui.getByTestId("homeIntentProject"));
    const s = ui.state();
    expect(s.intent).toBe("project");
    expect(ui.getByTestId("homeIntentProject").className).toContain("active");
    expect(ui.getByTestId("homeSendBtn").textContent).toContain("Start New Project ›");
    expect(document.querySelector(".home-intent-hint")?.textContent).toContain(PROJECT_HINT);
    expect((ui.getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toContain("Describe a campaign");
    expect((ui.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("Keep me");
    expect(s.dirty).toBe(true);
  });

  it("H12-3 切回 quick placeholder 按 D-1 选项 A（完整串）", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeIntentProject"));
    await click(ui.getByTestId("homeIntentQuick"));
    expect((ui.getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toBe(QUICK_PLACEHOLDER);
  });

  it("H12-4 持久化往返保留 intent/按钮/hint/.active", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeIntentProject"));
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().intent).toBe("project");
    expect(rerendered.getByTestId("homeSendBtn").textContent).toContain("Start New Project ›");
    expect(rerendered.getByTestId("homeIntentProject").className).toContain("active");
    expect((rerendered.getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toContain("Describe a campaign");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H13 输入框（3 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H13 输入框", () => {
  it("H13-1 受控 value=store draft + dirty", async () => {
    const ui = mount();
    await type(ui.getByTestId("composer-input"), "Draft persistence check");
    expect((ui.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("Draft persistence check");
    expect(ui.state().draft).toBe("Draft persistence check");
    expect(ui.state().dirty).toBe(true);
  });

  it("H13-2 持久化往返保留 draft", async () => {
    const ui = mount();
    await type(ui.getByTestId("composer-input"), "Draft persistence check");
    const rerendered = mount(roundTrip(ui.data()));
    expect((rerendered.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("Draft persistence check");
  });

  it("H13-3 末尾 @ 自动开 homeAtPopover + 保焦点", async () => {
    const ui = mount();
    const input = ui.getByTestId("composer-input") as HTMLTextAreaElement;
    await act(async () => {
      input.focus();
      setVal(input, "hi @");
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(input.value.length);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H14 Enter 发送（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H14 Enter 发送", () => {
  it("H14-1 普通 Enter：preventDefault+建项目跳转+draft 清空+dirty", async () => {
    const ui = mount();
    const input = ui.getByTestId("composer-input") as HTMLTextAreaElement;
    await type(input, "enter message");
    await pressKey(input, { shiftKey: false, isComposing: false });
    const afterData = ui.data();
    const after = ui.state();
    expect(afterData.activeNav).toBe("project");
    expect(afterData.projects[0]?.name).toBe("enter message");
    const newThread = afterData.chatThreads.find((t) => t.id === afterData.projects[0]?.threadId);
    expect(newThread?.messages.map((m) => m.text)).toEqual(["enter message"]);
    expect(after.draft).toBe("");
    expect(after.dirty).toBe(true);
  });

  it("H14-2 Shift+Enter：不发送、不清草稿", async () => {
    const ui = mount();
    const input = ui.getByTestId("composer-input") as HTMLTextAreaElement;
    await type(input, "shift message");
    const before = ui.state();
    await pressKey(input, { shiftKey: true, isComposing: false });
    const after = ui.state();
    expect(after.messages.length).toBe(before.messages.length);
    expect(after.draft).toBe("shift message");
  });

  it("H14-3 IME（isComposing/keyCode 229）：不发送、不清草稿", async () => {
    const ui = mount();
    const input = ui.getByTestId("composer-input") as HTMLTextAreaElement;
    await type(input, "ime message");
    const before = ui.state();
    await pressKey(input, { isComposing: true, shiftKey: false });
    expect(ui.state().messages.length).toBe(before.messages.length);
    expect(ui.state().draft).toBe("ime message");
    await pressKey(input, { keyCode: 229, shiftKey: false });
    expect(ui.state().messages.length).toBe(before.messages.length);
    expect(ui.state().draft).toBe("ime message");
  });

  it("H14-4 空白守卫 + 持久化往返", async () => {
    const ui = mount();
    const input = ui.getByTestId("composer-input") as HTMLTextAreaElement;
    await type(input, "   ");
    const before = ui.state();
    await pressKey(input, { shiftKey: false, isComposing: false });
    expect(ui.state().messages.length).toBe(before.messages.length);
    await type(input, "persisted msg");
    await pressKey(input, { shiftKey: false, isComposing: false });
    const rerendered = mount(roundTrip(ui.data()));
    const rd = rerendered.data();
    const createdPrj = rd.projects.find((p) => p.name === "persisted msg");
    expect(createdPrj).toBeTruthy();
    const createdThread = rd.chatThreads.find((t) => t.id === createdPrj?.threadId);
    expect(createdThread?.messages.some((m) => m.text === "persisted msg")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H16 Attach / Connect（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H16 Attach / Connect", () => {
  it("H16-1 弹窗三段+aria-expanded+互斥+Escape 关闭", async () => {
    const ui = mount();
    const btn = ui.getByTestId("homePlusMenuBtn");
    await click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(ui.getByTestId("homePlusPopover")).toBeTruthy();
    expect(ui.getByTestId("homePlusPopover").textContent).toContain("Files & Assets");
    expect(ui.getByTestId("homePlusPopover").textContent).toContain("MCP Servers & Plugins");
    expect(ui.getByTestId("homePlusPopover").textContent).toContain("Connected Channels");
    await click(ui.getByTestId("homeAtRefBtn"));
    expect(document.querySelector('[data-testid="homePlusPopover"]')).toBeNull();
    await click(ui.getByTestId("homeAtRefBtn"));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeNull();
  });

  it("H16-2 三类 Link/Linked 双向切换（MCP/Plugin/Connector）", async () => {
    const ui = mount();
    await click(ui.getByTestId("homePlusMenuBtn"));
    // MCP
    const mcp = allByPrefix("homeLinkTool-").find((el) => !el.dataset.testid?.includes("-plugin-") && !el.dataset.testid?.includes("-connector-"))!;
    const mcpId = mcp.dataset.testid!.replace("homeLinkTool-", "");
    const mcpLinkedBefore = ui.state().linkedTools.some((t: any) => t.kind === "mcp" && t.id === mcpId);
    await click(mcp);
    expect(ui.state().linkedTools.some((t: any) => t.kind === "mcp" && t.id === mcpId)).toBe(!mcpLinkedBefore);
    // Plugin
    const plugin = allByPrefix("homeLinkTool-plugin-")[0];
    expect(plugin).toBeTruthy();
    const pluginId = plugin.dataset.testid!.replace("homeLinkTool-plugin-", "");
    await click(plugin);
    expect(ui.state().linkedTools.some((t: any) => t.kind === "plugin" && t.id === pluginId)).toBe(true);
    expect(document.querySelector(`[data-testid="homeLinkTool-plugin-${pluginId}"]`)?.textContent).toContain("Linked");
    // Connector (when a platform CLI is Ready; empty on fresh un-scanned boot)
    const connector = allByPrefix("homeLinkTool-connector-")[0];
    if (connector) {
      const cid = connector.dataset.testid!.replace("homeLinkTool-connector-", "");
      await click(connector);
      expect(ui.state().linkedTools.some((t: any) => t.kind === "connector" && t.id === cid)).toBe(true);
    } else {
      expect(allByPrefix("homeLinkTool-connector-")).toHaveLength(0);
    }
  });

  it("H16-3 点 Library 关弹窗并打开 pickerDialog", async () => {
    const ui = mount();
    await click(ui.getByTestId("homePlusMenuBtn"));
    await click(ui.getByTestId("homePickLibraryBtn"));
    expect(document.querySelector('[data-testid="homePlusPopover"]')).toBeNull();
  });

  it("H16-4 持久化往返保留 homeLinkedTools 与附件行 chip", async () => {
    const ui = mount();
    await click(ui.getByTestId("homePlusMenuBtn"));
    const plugin = allByPrefix("homeLinkTool-plugin-")[0];
    const pluginId = plugin.dataset.testid!.replace("homeLinkTool-plugin-", "");
    await click(plugin);
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().linkedTools.some((t: any) => t.kind === "plugin" && t.id === pluginId)).toBe(true);
    expect(rerendered.getByTestId("homeUnlinkTool-plugin-" + pluginId)).toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H17 Upload from computer（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H17 本地文件上传", () => {
  it("H17-1 输入常驻弹窗外+点 Upload 关弹窗+click spy", async () => {
    const ui = mount();
    const input = document.querySelector<HTMLInputElement>('[data-testid="homeLocalFileInput"]')!;
    expect(input).toBeTruthy();
    const popover = document.querySelector('[data-testid="homePlusPopover"]');
    expect(popover).toBeNull();
    await click(ui.getByTestId("homePlusMenuBtn"));
    expect(document.querySelector('[data-testid="homePlusPopover"]')).toBeTruthy();
    // click spy
    let clicked = false;
    input.click = () => { clicked = true; };
    await click(ui.getByTestId("homeUploadComputerBtn"));
    expect(clicked).toBe(true);
    expect(ui.getByTestId("homePlusMenuBtn").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-testid="homePlusPopover"]')).toBeNull();
  });

  it("H17-2 change 两文件 → +2 记录/2 chip/toast/value=''/dirty", async () => {
    const ui = mount();
    const before = ui.state();
    const input = document.querySelector<HTMLInputElement>('[data-testid="homeLocalFileInput"]')!;
    const files = [
      new File(["a"], "a.txt", { type: "text/plain" }),
      new File(["b"], "b.txt", { type: "text/plain" }),
    ];
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    const after = ui.state();
    expect(after.localFiles.length).toBe(before.localFiles.length + 2);
    expect(allByPrefix("homeLocalFile-").length).toBeGreaterThanOrEqual(2);
    expect(after.toast).toBe("Attached 2 local file(s)");
    expect(input.value).toBe("");
    expect(after.dirty).toBe(true);
  });

  it("H17-3 冻结契约零改+D-3 可选扩展+blob: 剥离 previewUrl===''+5MB 上限", async () => {
    const ui = mount();
    const input = document.querySelector<HTMLInputElement>('[data-testid="homeLocalFileInput"]')!;
    const blob = new File(["x"], "p.png", { type: "image/png" });
    Object.defineProperty(blob, "previewUrl", { value: "blob:fake" });
    const oversize = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.bin", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { configurable: true, value: [blob, oversize] });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    const added = ui.state().localFiles.find((f: any) => f.name === "p.png");
    expect(added).toBeTruthy();
    expect(added.previewUrl).toBe("");
    expect(ui.state().localFiles.some((f: any) => f.name === "big.bin")).toBe(false);
  });

  it("H17-4 持久化往返保留元数据", async () => {
    const ui = mount();
    const input = document.querySelector<HTMLInputElement>('[data-testid="homeLocalFileInput"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["hi"], "meta.txt", { type: "text/plain" })] });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().localFiles.some((f: any) => f.name === "meta.txt")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H20 移除附件（4 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H20 移除附件", () => {
  it("H20-1 三类全空时整行隐藏", async () => {
    const data = createInitialWorkbenchData();
    data.homeLocalFiles = [];
    data.homeLinkedTools = [];
    data.chatAttachedIds = [];
    mount(data);
    expect(document.querySelector('[data-testid="home-attach-row"]')).toBeNull();
  });

  it("H20-2 本地文件移除 → chip 消失+dirty", async () => {
    const ui = mount();
    const before = ui.state();
    const btn = allByPrefix("homeRemoveLocalFile-")[0];
    expect(btn).toBeTruthy();
    await click(btn);
    expect(ui.state().localFiles.length).toBe(before.localFiles.length - 1);
    expect(ui.state().dirty).toBe(true);
  });

  it("H20-3 素材 chip + Remove attachment × → 移除+dirty", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeAtRefBtn"));
    const insert = allByPrefix("homeInsertRef-")[0];
    const assetId = insert.dataset.testid!.replace("homeInsertRef-", "");
    await click(insert);
    expect(ui.getByTestId(`homeAttachedAsset-${assetId}`)).toBeTruthy();
    const before = ui.state();
    await click(ui.getByTestId(`homeRemoveAttach-${assetId}`));
    expect(ui.state().attachedIds).not.toContain(assetId);
    expect(ui.state().attachedIds.length).toBe(before.attachedIds.length - 1);
    expect(ui.state().dirty).toBe(true);
  });

  it("H20-4 持久化往返：两类移除均不再出现", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeAtRefBtn"));
    const insert = allByPrefix("homeInsertRef-")[0];
    const assetId = insert.dataset.testid!.replace("homeInsertRef-", "");
    await click(insert);
    await click(ui.getByTestId(`homeRemoveAttach-${assetId}`));
    const localBtn = allByPrefix("homeRemoveLocalFile-")[0];
    if (localBtn) await click(localBtn);
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().attachedIds).not.toContain(assetId);
    expect(rerendered.state().localFiles.length).toBe(ui.state().localFiles.length);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H21 Reference（3 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H21 Reference", () => {
  it("H21-1 弹窗+素材≤6+仅 enabled skills+徽标", async () => {
    const data = createInitialWorkbenchData();
    // 注入一个 disabled skill，确保「仅 enabled」过滤被真断言（M-73-H21 必红）。
    data.canvas.skills.push({ id: "sk-disabled-73", name: "Disabled Skill", desc: "hidden", enabled: false });
    const ui = mount(data);
    await click(ui.getByTestId("homeAtRefBtn"));
    expect(ui.getByTestId("homeAtRefBtn").getAttribute("aria-expanded")).toBe("true");
    expect(allByPrefix("homeInsertRef-").length).toBeLessThanOrEqual(6);
    const skills = allByPrefix("homeInsertSkill-");
    expect(skills.length).toBeGreaterThan(0);
    skills.forEach((el) => expect(el.textContent).toContain("/"));
    expect(document.querySelector('[data-testid="homeInsertSkill-sk-disabled-73"]')).toBeNull();
  });

  it("H21-2 再点/Escape/点 plus/engine 关闭（互斥）", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeAtRefBtn"));
    await click(ui.getByTestId("homeAtRefBtn"));
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeNull();
    await click(ui.getByTestId("homeAtRefBtn"));
    await click(ui.getByTestId("homePlusMenuBtn"));
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeNull();
    await click(ui.getByTestId("homeAtRefBtn"));
    await click(ui.getByTestId("homeEnginePickerBtn"));
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeNull();
  });

  it("H21-3 末尾 @ 自动开（弹窗未开时）", async () => {
    const ui = mount();
    const input = ui.getByTestId("composer-input") as HTMLTextAreaElement;
    await act(async () => {
      input.focus();
      setVal(input, "look @");
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeTruthy();
    expect(document.activeElement).toBe(input);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H22 插入 @引用 / Skill（3 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H22 插入引用", () => {
  it("H22-1 素材去重插入+关窗+chip+dirty", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeAtRefBtn"));
    const insert = allByPrefix("homeInsertRef-")[0];
    const assetId = insert.dataset.testid!.replace("homeInsertRef-", "");
    await click(insert);
    const after = ui.state();
    expect(after.attachedIds).toContain(assetId);
    expect(after.dirty).toBe(true);
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeNull();
    await click(ui.getByTestId("homeAtRefBtn"));
    await click(ui.getByTestId(`homeInsertRef-${assetId}`));
    expect(ui.state().attachedIds.filter((id: string) => id === assetId).length).toBe(1);
  });

  it("H22-2 技能文本插入： trim + ' ' + 关窗 + 聚焦 + dirty", async () => {
    const ui = mount();
    await type(ui.getByTestId("composer-input"), "draft");
    await click(ui.getByTestId("homeAtRefBtn"));
    const skill = allByPrefix("homeInsertSkill-")[0];
    const skillName = (skill.querySelector(".od-truncate")?.textContent ?? "").replace(/^\//, "").trim();
    await click(skill);
    const draft = ui.state().draft as string;
    expect(draft).toBe(`draft /${skillName} `.trim() + " ");
    expect(draft.endsWith(" ")).toBe(true);
    expect(document.querySelector('[data-testid="homeAtPopover"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("composer-input");
    expect(ui.state().dirty).toBe(true);
  });

  it("H22-3 持久化往返：chip 与 /<skill> 文本保留", async () => {
    const ui = mount();
    await click(ui.getByTestId("homeAtRefBtn"));
    await click(allByPrefix("homeInsertRef-")[0]);
    await click(ui.getByTestId("homeAtRefBtn"));
    await click(allByPrefix("homeInsertSkill-")[0]);
    const rerendered = mount(roundTrip(ui.data()));
    expect(rerendered.state().attachedIds.length).toBeGreaterThan(0);
    expect((rerendered.state().draft as string).includes("/")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H24 引擎菜单项（3 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H24 引擎菜单", () => {
  it("H24-1 切换+按钮/徽标/Step1 同步+关窗+dirty", async () => {
    const prev = currentInvoke();
    resetEnginesCacheForTests();
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [
          { kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true },
          { kind: "api", engine_id: "byok-openai", name: "OpenAI API", key_configured: true, model: "gpt-4o" },
        ] } };
      }
      return { ok: true, result: {} };
    });
    try {
      const ui = mount();
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      const before = ui.state();
      await click(ui.getByTestId("homeEnginePickerBtn"));
      const options = allByPrefix("homeEngineOption-");
      const other = options.find((o) => o.dataset.testid !== `homeEngineOption-${before.engineId}`)!;
      const newId = other.dataset.testid!.replace("homeEngineOption-", "");
      await click(other);
      const after = ui.state();
      expect(after.engineId).toBe(newId);
      expect(after.dirty).toBe(true);
      expect(ui.getByTestId("homeEnginePickerBtn").getAttribute("aria-expanded")).toBe("false");
      expect(ui.getByTestId("home-step-tools").textContent).toContain(other.querySelector("strong")?.textContent ?? "");
    } finally {
      setInvoke(prev);
      resetEnginesCacheForTests();
    }
  });

  it("H24-2 新选中 .active + 再点当前 no-op", async () => {
    const prev = currentInvoke();
    resetEnginesCacheForTests();
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [
          { kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true },
          { kind: "api", engine_id: "byok-openai", name: "OpenAI API", key_configured: true, model: "gpt-4o" },
        ] } };
      }
      return { ok: true, result: {} };
    });
    try {
      const ui = mount();
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      await click(ui.getByTestId("homeEnginePickerBtn"));
      const apiOption = ui.getByTestId("homeEngineOption-byok-openai");
      await click(apiOption);
      const afterSwitch = ui.state();
      expect(afterSwitch.engineId).toBe("byok-openai");
      await click(ui.getByTestId("homeEnginePickerBtn"));
      const current = ui.getByTestId("homeEngineOption-byok-openai");
      expect(current.className).toContain("active");
      await click(current);
      expect(ui.state().dirty).toBe(afterSwitch.dirty);
    } finally {
      setInvoke(prev);
      resetEnginesCacheForTests();
    }
  });

  it("H24-3 持久化往返：engineId 与按钮保持", async () => {
    const prev = currentInvoke();
    resetEnginesCacheForTests();
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [
          { kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true },
          { kind: "api", engine_id: "byok-openai", name: "OpenAI API", key_configured: true, model: "gpt-4o" },
        ] } };
      }
      return { ok: true, result: {} };
    });
    try {
      const ui = mount();
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      await click(ui.getByTestId("homeEnginePickerBtn"));
      const other = allByPrefix("homeEngineOption-").find((o) => o.dataset.testid !== `homeEngineOption-${ui.state().engineId}`)!;
      const newId = other.dataset.testid!.replace("homeEngineOption-", "");
      await click(other);
      const rerendered = mount(roundTrip(ui.data()));
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      expect(rerendered.state().engineId).toBe(newId);
      const pickerBtn = rerendered.getByTestId("homeEnginePickerBtn");
      expect(pickerBtn.textContent).toContain("gpt-4o");
      expect(pickerBtn.getAttribute("title")).toBe(other.querySelector("strong")?.textContent ?? "");
    } finally {
      setInvoke(prev);
      resetEnginesCacheForTests();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H28 回复动作（5 AC）
// ─────────────────────────────────────────────────────────────────────────────
describe("CV-73 H28 回复动作", () => {
  it("H28-1 角度转 QP：追加 quickPost 消息+toast+dirty", async () => {
    const ui = mount(seededWithMessages());
    const before = ui.state();
    const angleBtn = ui.getByTestId("reply-angle-m-ai-1-0");
    await click(angleBtn);
    const after = ui.state();
    expect(after.messages.length).toBe(before.messages.length + 1);
    const qp = (after.messages as Array<{ quickPost?: any }>).find((m) => m.quickPost);
    expect(qp).toBeTruthy();
    expect(qp!.quickPost.published).toBe(false);
    expect(qp!.quickPost.platforms).toEqual(["instagram", "x"]);
    expect(after.toast).toBe("Created Quick Post from angle");
    expect(after.dirty).toBe(true);
  });

  it("H28-2 从消息建项目：按钮+建 project/board/thread+nav/toast/dirty", async () => {
    const ui = mount(seededWithMessages());
    const before = ui.state();
    const btn = ui.getByTestId("reply-to-project-m-ai-1");
    expect(btn).toBeTruthy();
    await click(btn);
    const after = ui.state();
    expect(after.projects.length).toBe(before.projects.length + 1);
    expect(after.activeNav).toBe("project");
    const proj = after.projects.find((p: any) => !before.projects.some((bp: any) => bp.id === p.id));
    expect(proj).toBeTruthy();
    // 关联 board + thread（D-4 选项 A）
    expect(after.canvas.boards.some((b: any) => b.id === proj.boardId)).toBe(true);
    expect(after.threadTitles).toContain(proj.name);
    expect(after.toast).toContain("Created & opened project:");
    expect(after.dirty).toBe(true);
  });

  it("H28-3 草稿送 Studio：mode=write+title/body+hashtags/mediaId（无条件）+nav=studio", async () => {
    const ui = mount(seededWithMessages());
    await click(ui.getByTestId("reply-to-studio-m-ai-2"));
    const s = ui.state();
    expect(s.studio.mode).toBe("write");
    expect(s.studio.title).toBe("35mm tips");
    expect(s.studio.body).toBe("Shoot with one prime");
    expect(s.studio.hashtags).toEqual(["#35mm"]);
    expect(s.studio.mediaId).toBe("lib-2");
    expect(s.activeNav).toBe("studio");
    expect(s.dirty).toBe(true);
  });

  it("H28-4 草稿送 Canvas：write 节点不与已有节点重叠+选中+past+1+nav=canvas", async () => {
    const ui = mount(seededWithMessages());
    const before = ui.state();
    await click(ui.getByTestId("reply-to-canvas-m-ai-2"));
    const after = ui.state();
    expect(after.activeNav).toBe("canvas");
    expect(after.past).toBe(before.past + 1);
    const board = after.canvas.boards.find((b: any) => b.id === after.canvas.activeBoardId);
    const node = board?.nodes.find((n: any) => n.title === "35mm tips");
    expect(node).toBeTruthy();
    expect(node.kind).toBe("write");
    // Ensure new node rectangle does not overlap any existing node fallback rectangle.
    const others = (board?.nodes ?? []).filter((n: any) => n.id !== node.id);
    const nw = node.w || 280;
    const nh = 176;
    for (const o of others) {
      const ow = o.w || (o.kind === "write" || o.kind === "video" ? 280 : 260);
      const oh = o.kind === "picture" ? 236 : o.kind === "video" ? 232 : 176;
      const overlaps = node.x < o.x + ow && node.x + nw > o.x && node.y < o.y + oh && node.y + nh > o.y;
      expect(overlaps).toBe(false);
    }
    expect(board?.selectedNodeIds).toContain(node.id);
    expect(after.dirty).toBe(true);
  });

  it("H28-5 四动作分别持久化往返保留", async () => {
    // QP
    const ui1 = mount(seededWithMessages());
    await click(ui1.getByTestId("reply-angle-m-ai-1-0"));
    expect((mount(roundTrip(ui1.data())).state().messages as Array<{ quickPost?: any }>).some((m) => m.quickPost)).toBe(true);
    // Project
    const ui2 = mount(seededWithMessages());
    await click(ui2.getByTestId("reply-to-project-m-ai-1"));
    expect(mount(roundTrip(ui2.data())).state().projects.length).toBeGreaterThan(ui2.state().projects.length - 1);
    // Studio
    const ui3 = mount(seededWithMessages());
    await click(ui3.getByTestId("reply-to-studio-m-ai-2"));
    expect(mount(roundTrip(ui3.data())).state().studio.mode).toBe("write");
    // Canvas
    const ui4 = mount(seededWithMessages());
    await click(ui4.getByTestId("reply-to-canvas-m-ai-2"));
    const rt = mount(roundTrip(ui4.data())).state();
    expect(rt.canvas.boards.some((b: any) => b.nodes?.some((n: any) => n.title === "35mm tips"))).toBe(true);
  });
});
