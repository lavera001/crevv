// workbench-state.test.ts — CV-47 状态层单元测试（SPEC-DESKTOP-STATE-001 §8）
//
// 覆盖：§5 每个 action 至少一个用例（断言目标字段变化、其它字段引用不变、
// 非法 id 不变状态）；项目切换 studioByProject 交换；§6 撤销/重做（入栈、
// 上限 25、新动作清 future、hydrate 清历史、UI 临时态与导航不入栈、连续输入
// 合并）；§7 serialize/hydrate 往返与坏输入。
import { describe, expect, it, vi, afterEach } from "vitest";
import { UNDO_LIMIT, workbenchReducer } from "../src/components/state/reducer";
import {  createInitialWorkbenchUi } from "../src/components/state/initial";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { hydrateWorkbench, serializeWorkbench, WORKBENCH_SCHEMA_VERSION } from "../src/components/state/persist";
import { canRedo, canUndo, selectCurrentPersona, selectCurrentProject, selectLibraryForProject } from "../src/components/state/selectors";
import type { WorkbenchStore } from "../src/components/state/types";
import { MOCK_WORKBENCH } from "../src/bridge-contract.draft";

function createStore(): WorkbenchStore {
  return {
    data: createInitialWorkbenchData(),
    ui: createInitialWorkbenchUi(),
    past: [],
    future: [],
    dirty: false,
    hydrated: false,
  };
}

/// 连续 dispatch 到同一 store。
function dispatchAll(store: WorkbenchStore, ...actions: Parameters<typeof workbenchReducer>[1][]): WorkbenchStore {
  return actions.reduce(workbenchReducer, store);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("nav / shell actions", () => {
  it("nav/set 更新 activeNav 镜像且不改数据引用", () => {
    const s0 = createStore();
    const data0 = s0.data;
    const s1 = workbenchReducer(s0, { type: "nav/set", nav: "studio" });
    expect(s1.data.activeNav).toBe("studio");
    expect(s1.data).not.toBe(data0);
    expect(s1.data.projects).toBe(data0.projects);
    expect(s1.past).toBe(s0.past);
  });

  it("sidebar/toggleCollapsed 与 toggleRecent 翻转且互不影响", () => {
    const s1 = dispatchAll(createStore(), { type: "sidebar/toggleCollapsed" }, { type: "sidebar/toggleRecent" });
    expect(s1.data.sidebarCollapsed).toBe(true);
    expect(s1.data.recentExpanded).toBe(false);
    const s2 = dispatchAll(s1, { type: "sidebar/toggleCollapsed" });
    expect(s2.data.sidebarCollapsed).toBe(false);
    expect(s2.data.recentExpanded).toBe(false);
  });
});

describe("project/switch (S06) — studio 交换", () => {
  it("切到 prj-2：旧 studio 存回 studioByProject[prj-1]，新 studio 取自 prj-2 或沿用", () => {
    const s0 = createStore();
    const studio1 = s0.data.studio;
    const s1 = workbenchReducer(s0, { type: "project/switch", projectId: "prj-2" });
    expect(s1.data.activeProjectId).toBe("prj-2");
    expect(s1.data.studioByProject["prj-1"]).toBe(studio1);
    // prj-2 无存档时沿用当前 studio，并随目标项目 Persona (per-noir) 同步已连接平台。
    expect(s1.data.studio.title).toBe(studio1.title);
    expect(s1.data.studio.body).toBe(studio1.body);
    expect(s1.data.studio.selectedPlatforms).toEqual(["instagram", "rednote", "x"]);
    expect(s1.data.activePersonaId).toBe("per-noir");
  });

  it("带 nav 时同时更新 activeNav", () => {
    const s1 = workbenchReducer(createStore(), { type: "project/switch", projectId: "prj-2", nav: "project" });
    expect(s1.data.activeProjectId).toBe("prj-2");
    expect(s1.data.activeNav).toBe("project");
  });

  it("重复切同一项目且无 nav 时状态不变", () => {
    const s0 = createStore();
    const s1 = workbenchReducer(s0, { type: "project/switch", projectId: "prj-1" });
    expect(s1).toBe(s0);
  });

  it("非法 projectId 不改变状态", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s0 = createStore();
    const s1 = workbenchReducer(s0, { type: "project/switch", projectId: "nope" });
    expect(s1).toBe(s0);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("workspace/switch 与 persona/setActive (H06)", () => {
  it("workspace/switch 切到 ws-editorial；未知 id 不变", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s1 = workbenchReducer(createStore(), { type: "workspace/switch", workspaceId: "ws-editorial" });
    expect(s1.data.activeWorkspaceId).toBe("ws-editorial");
    const s0 = createStore();
    expect(workbenchReducer(s0, { type: "workspace/switch", workspaceId: "nope" })).toBe(s0);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("persona/setActive 切到 per-noir；未知 id 不变", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s1 = workbenchReducer(createStore(), { type: "persona/setActive", personaId: "per-noir" });
    expect(s1.data.activePersonaId).toBe("per-noir");
    expect(selectCurrentPersona(s1)?.name).toBe("Harbor Fiction Desk");
    const s0 = createStore();
    expect(workbenchReducer(s0, { type: "persona/setActive", personaId: "nope" })).toBe(s0);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("Home actions (H13)", () => {
  it("setComposerDraft / setIntent / selectThread 写回目标字段", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "home/setComposerDraft", text: "Hello draft" },
      { type: "home/setIntent", intent: "project" },
      { type: "home/selectThread", threadId: "th-2" },
    );
    expect(s1.data.homeComposerDraft).toBe("Hello draft");
    expect(s1.data.homeComposerIntent).toBe("project");
    expect(s1.data.activeThreadId).toBe("th-2");
  });

  it("未知 threadId 不改变状态", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s0 = createStore();
    expect(workbenchReducer(s0, { type: "home/selectThread", threadId: "nope" })).toBe(s0);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("Studio actions (H11 P07 P08 T06)", () => {
  it("setMode 写 mode 与可选 rightTab，且入栈一次", () => {
    const s1 = workbenchReducer(createStore(), { type: "studio/setMode", mode: "picture", rightTab: "previews" });
    expect(s1.data.studio.mode).toBe("picture");
    expect(s1.data.studio.rightTab).toBe("previews");
    expect(s1.past).toHaveLength(1);
    expect(canUndo(s1)).toBe(true);
  });

  it("setRightTab / setGenPrompt 写回且同值时引用不变", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "studio/setRightTab", tab: "previews" },
      { type: "studio/setGenPrompt", mode: "write", text: "a prompt" },
    );
    expect(s1.data.studio.rightTab).toBe("previews");
    expect(s1.data.studio.genPrompts?.write).toBe("a prompt");
    const s2 = workbenchReducer(s1, { type: "studio/setRightTab", tab: "previews" });
    expect(s2).toBe(s1);
  });
});

describe("Library / Campaigns / Workflows / Settings", () => {
  it("library/setProjectFilter (P03) 更新过滤值；选择器按项目过滤", () => {
    const s1 = workbenchReducer(createStore(), { type: "library/setProjectFilter", projectId: "prj-2" });
    expect(s1.data.libraryProjectFilter).toBe("prj-2");
    const lib = selectLibraryForProject(s1);
    expect(lib.length).toBeGreaterThan(0);
    expect(lib.every((a) => a.projectId === "prj-2")).toBe(true);
    // "all" 返回全量。
    const s2 = workbenchReducer(s1, { type: "library/setProjectFilter", projectId: "all" });
    expect(selectLibraryForProject(s2)).toBe(s2.data.library);
  });

  it("plan/rename (G03) 只改目标计划；未知 id 不变；plans 不在快照范围不入栈", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s1 = workbenchReducer(createStore(), { type: "plan/rename", planId: "plan-1", name: "Renamed Plan" });
    expect(s1.data.plans.find((p) => p.id === "plan-1")?.name).toBe("Renamed Plan");
    expect(s1.data.plans.find((p) => p.id === "plan-2")?.name).toBe(MOCK_WORKBENCH.campaigns[1].name);
    // plans 不在撤销快照范围（spec §6 第 1 条，与参考一致）→ 不入栈。
    expect(s1.past).toHaveLength(0);
    const s0 = createStore();
    expect(workbenchReducer(s0, { type: "plan/rename", planId: "nope", name: "x" })).toBe(s0);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("workflow/update (W06) 名称与排期；setAutoApprove 翻转", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "workflow/update", workflowId: "wf-1", patch: { name: "WF Renamed", schedule: "Weekly on Mon" } },
      { type: "workflow/setAutoApprove", workflowId: "wf-1", value: true },
    );
    const wf = s1.data.workflows.find((w) => w.id === "wf-1");
    expect(wf?.name).toBe("WF Renamed");
    expect(wf?.schedule).toBe("Weekly on Mon");
    expect(wf?.autoApprove).toBe(true);
    expect(s1.past).toHaveLength(2);
  });

  it("workflow/updateStep (W13) 改标题与 detail；未知 stepId 不变", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s0 = createStore();
    const stepId = s0.data.workflows[0].steps[0].id;
    const wfId = s0.data.workflows[0].id;
    const s1 = workbenchReducer(s0, { type: "workflow/updateStep", workflowId: wfId, stepId, patch: { title: "New step title", detail: "Updated detail" } });
    const step = s1.data.workflows[0].steps.find((st) => st.id === stepId);
    expect(step?.title).toBe("New step title");
    expect(step?.detail).toBe("Updated detail");
    expect(workbenchReducer(s1, { type: "workflow/updateStep", workflowId: wfId, stepId: "nope", patch: { title: "x" } })).toBe(s1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("settings/updateProviderDraft (E10) 写回 provider 草稿字段（剥离敏感字段）；settings 不入栈", () => {
    const s0 = createStore();
    const s1 = workbenchReducer(s0, {
      type: "settings/updateProviderDraft",
      providerId: "openai",
      patch: { model: "test-model", maxTokens: "8192", secret: "must-strip" },
    });
    const drafts = (s1.data.settings as unknown as { providerDrafts?: Record<string, Record<string, unknown>> }).providerDrafts;
    expect(drafts?.openai?.model).toBe("test-model");
    expect(drafts?.openai?.maxTokens).toBe("8192");
    expect(drafts?.openai?.secret).toBeUndefined();
    expect(s1.past).toHaveLength(0);
  });
});

describe("UI 临时态", () => {
  it("openDialog/closeDialog/toast/setAccountFlyout 只改 ui，不入栈", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "ui/openDialog", id: "pickerDialog", payload: { target: "composer" } },
      { type: "ui/toast", text: "Saved" },
      { type: "ui/setAccountFlyout", open: true },
    );
    expect(s1.ui.openDialog).toBe("pickerDialog");
    expect(s1.ui.dialogPayload).toEqual({ target: "composer" });
    expect(s1.ui.toast?.text).toBe("Saved");
    expect(s1.ui.accountFlyoutOpen).toBe(true);
    expect(s1.past).toHaveLength(0);
    const s2 = workbenchReducer(s1, { type: "ui/closeDialog" });
    expect(s2.ui.openDialog).toBeNull();
    expect(s2.ui.dialogPayload).toBeNull();
  });
});

describe("历史栈（spec §6）", () => {
  it("入栈动作可撤销、可重做；撤销/重做本身不再入栈；undo/redo 置 dirty", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "workflow/update", workflowId: "wf-1", patch: { name: "A" } },
      { type: "workflow/update", workflowId: "wf-1", patch: { name: "B" } },
    );
    expect(s1.past).toHaveLength(2);
    const s2 = workbenchReducer(s1, { type: "history/undo" });
    expect(s2.data.workflows.find((w) => w.id === "wf-1")?.name).toBe("A");
    expect(s2.past).toHaveLength(1);
    expect(s2.future).toHaveLength(1);
    expect(s2.dirty).toBe(true);
    const s3 = workbenchReducer(s2, { type: "history/undo" });
    expect(s3.data.workflows.find((w) => w.id === "wf-1")?.name).toBe(MOCK_WORKBENCH.workflows[0].name);
    const s4 = workbenchReducer(s3, { type: "history/redo" });
    expect(s4.data.workflows.find((w) => w.id === "wf-1")?.name).toBe("A");
    expect(s4.dirty).toBe(true);
    const s5 = workbenchReducer(s4, { type: "history/redo" });
    expect(s5.data.workflows.find((w) => w.id === "wf-1")?.name).toBe("B");
    expect(canRedo(s5)).toBe(false);
  });

  it("UI 临时态与导航不入栈", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "nav/set", nav: "library" },
      { type: "ui/openDialog", id: "cmdkDialog" },
      { type: "sidebar/toggleCollapsed" },
      { type: "library/setProjectFilter", projectId: "prj-1" },
    );
    expect(s1.past).toHaveLength(0);
    expect(workbenchReducer(s1, { type: "history/undo" })).toBe(s1);
  });

  it("第 26 步挤掉最早一步", () => {
    let s = createStore();
    for (let i = 0; i < UNDO_LIMIT + 1; i++) {
      s = workbenchReducer(s, { type: "workflow/setAutoApprove", workflowId: "wf-1", value: i % 2 === 0 });
    }
    expect(s.past).toHaveLength(UNDO_LIMIT);
    // 栈里是「每次动作前」的快照：undo 一次回到第 25 次动作前的值（i=24 → true）；
    // 第 1 次动作前的快照（i=0 前的初值）已被挤掉。
    const s2 = workbenchReducer(s, { type: "history/undo" });
    expect(s2.data.workflows.find((w) => w.id === "wf-1")?.autoApprove).toBe((UNDO_LIMIT - 1) % 2 === 0);
  });

  it("新动作清空 future", () => {
    const s1 = workbenchReducer(createStore(), { type: "workflow/update", workflowId: "wf-1", patch: { name: "A" } });
    const s2 = workbenchReducer(s1, { type: "history/undo" });
    expect(s2.future).toHaveLength(1);
    const s3 = workbenchReducer(s2, { type: "workflow/update", workflowId: "wf-1", patch: { name: "C" } });
    expect(s3.future).toHaveLength(0);
  });

  it("history/checkpoint 手动入栈一次（连续输入合并的锚点）", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "history/checkpoint", label: "Composer draft" },
      { type: "home/setComposerDraft", text: "h" },
      { type: "home/setComposerDraft", text: "he" },
      { type: "home/setComposerDraft", text: "hel" },
    );
    // 草稿连续编辑本身不入栈（不在快照范围），checkpoint 只记一次。
    expect(s1.past).toHaveLength(1);
    expect(s1.data.homeComposerDraft).toBe("hel");
    const s2 = workbenchReducer(s1, { type: "history/undo" });
    expect(s2.data.homeComposerDraft).toBe("hel"); // 草稿不参与快照回滚
  });

  it("persist/hydrate 清空历史并置 hydrated；markSaved 清 dirty", () => {
    const s1 = dispatchAll(createStore(), { type: "workflow/setAutoApprove", workflowId: "wf-1", value: true }, { type: "history/undo" });
    expect(s1.past.length + s1.future.length).toBeGreaterThan(0);
    const s2 = workbenchReducer(s1, { type: "persist/hydrate", data: createInitialWorkbenchData() });
    expect(s2.past).toHaveLength(0);
    expect(s2.future).toHaveLength(0);
    expect(s2.hydrated).toBe(true);
    expect(s2.dirty).toBe(false);
    const s3 = workbenchReducer({ ...s2, dirty: true }, { type: "persist/markSaved" });
    expect(s3.dirty).toBe(false);
  });

  it("canUndo / canRedo 与空栈时 undo/redo 不变", () => {
    const s0 = createStore();
    expect(canUndo(s0)).toBe(false);
    expect(canRedo(s0)).toBe(false);
    expect(workbenchReducer(s0, { type: "history/undo" })).toBe(s0);
    expect(workbenchReducer(s0, { type: "history/redo" })).toBe(s0);
  });

  it("selectCurrentProject 返回当前项目", () => {
    const s1 = workbenchReducer(createStore(), { type: "project/switch", projectId: "prj-2" });
    expect(selectCurrentProject(s1)?.id).toBe("prj-2");
  });
});

describe("serialize / hydrate 往返（spec §7）", () => {
  it("serialize → JSON → hydrate 往返相等", () => {
    const s1 = dispatchAll(
      createStore(),
      { type: "project/switch", projectId: "prj-2" },
      { type: "plan/rename", planId: "plan-1", name: "Round trip" },
    );
    const persisted = serializeWorkbench(s1);
    expect(persisted.schemaVersion).toBe(WORKBENCH_SCHEMA_VERSION);
    const parsed = JSON.parse(JSON.stringify(persisted));
    const hydrated = hydrateWorkbench(parsed);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.migrated).toBe(false);
    expect(hydrated?.data).toEqual(s1.data);
  });

  it("坏 JSON / 非对象 / 缺字段 / 未来版本 → null", () => {
    expect(hydrateWorkbench(null)).toBeNull();
    expect(hydrateWorkbench("junk")).toBeNull();
    expect(hydrateWorkbench({})).toBeNull();
    expect(hydrateWorkbench({ schemaVersion: 1 })).toBeNull();
    expect(hydrateWorkbench({ schemaVersion: 1, data: { activeNav: "home" } })).toBeNull();
    expect(hydrateWorkbench({ schemaVersion: 99, data: createInitialWorkbenchData() })).toBeNull();
  });

  it("旧版本（缺新增字段）迁移补默认值并标 migrated", () => {
    const old = {
      schemaVersion: 0,
      data: {
        activeNav: "home",
        activeProjectId: "prj-1",
        activePersonaId: "per-maya",
        projects: MOCK_WORKBENCH.projects,
        personas: MOCK_WORKBENCH.personas,
        studio: MOCK_WORKBENCH.studio,
        canvas: MOCK_WORKBENCH.canvas,
        library: MOCK_WORKBENCH.library,
        calendar: MOCK_WORKBENCH.calendar,
        workflows: MOCK_WORKBENCH.workflows,
        settings: MOCK_WORKBENCH.settings,
      },
    };
    const result = hydrateWorkbench(old);
    expect(result).not.toBeNull();
    expect(result?.migrated).toBe(true);
    expect(result?.data.homeComposerDraft).toBe("");
    expect(result?.data.plans).toEqual([]); // 无 campaigns 字段时补空
    expect(result?.data.sidebarCollapsed).toBe(false);
  });
});
