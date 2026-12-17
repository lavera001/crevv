/**
 * reducer.ts — 纯函数 reducer（SPEC-DESKTOP-STATE-001 §5 规则 + §6 历史栈）
 *
 * 负责：(store, action) => store 的全部状态迁移；撤销/重做栈（上限 25、
 * 新动作清 future、hydrate 清历史、undo/redo 置 dirty）；非法 id 不变状态
 * 并在开发模式 console.warn；项目切换时 studio 与 studioByProject 按参考交换。
 * 不负责：localStorage、桥接、时间戳（由调用方传入）；按钮接线（CV-50）。
 * 存在理由：CV-47 只交付状态层——所有页面共享同一份可测、可回放、可撤销
 * 的迁移逻辑，CV-48～CV-52 按动作格式扩展即可，不再各页造状态。
 * CV-48 追加：workspace/project 增删改、workspace/invite、notification
 * 已读、settings density/autoSave（均不入撤销栈，与参考一致）；
 * ui/openDialog 同时关账户浮层（弹层互斥）。
 */

import type { WorkbenchAction } from "./actions";
import type { HistoryEntry, UndoSnapshot, WorkbenchStore } from "./types";

type LibraryAssetT = WorkbenchStore["data"]["library"][number];
type CanvasNodeT = NonNullable<WorkbenchStore["data"]["canvas"]["boards"][number]["nodes"]>[number];
type StudioPictureFrameT = WorkbenchStore["data"]["studio"]["pictureGallery"][number];

/** 参考原型 undoStack 上限同值（spec §6 第 4 条）。 */
export const UNDO_LIMIT = 25;

const isDev = typeof import.meta !== "undefined" && !!(import.meta as { env?: { DEV?: boolean } }).env?.DEV;

function warnInvalid(message: string): void {
  if (isDev) console.warn(`[workbench] ${message}`);
}

function snapshotOf(data: WorkbenchStore["data"]): UndoSnapshot {
  return {
    activeProjectId: data.activeProjectId,
    projects: data.projects,
    studio: data.studio,
    studioByProject: data.studioByProject,
    canvas: data.canvas,
    library: data.library,
    calendar: data.calendar,
    workflows: data.workflows,
  };
}

/// 入栈规则（spec §6）：上限 25 挤掉最早一步；新动作清空 future。
function pushHistory(store: WorkbenchStore, label: string): Pick<WorkbenchStore, "past" | "future"> {
  const past = [...store.past, { label, snapshot: snapshotOf(store.data) }];
  if (past.length > UNDO_LIMIT) past.shift();
  return { past, future: [] };
}

/**
 * CV-49：人设/账号变动后同步 studio.selectedPlatforms，只保留当前人设已连接的平台。
 * 对齐原型 syncPersonaPlatformsToStudio（CV-48 F07 minor 缺口收口）。纯函数。
 */
function syncStudioPlatforms(data: WorkbenchStore["data"]): WorkbenchStore["data"] {
  const persona = data.personas.find((p) => p.id === data.activePersonaId);
  if (!persona || !persona.accounts) return data;
  const connected = Object.entries(persona.accounts)
    .filter(([, acc]) => acc.connected)
    .map(([pid]) => pid);
  if (!connected.length) return data;
  // 原型 syncPersonaPlatformsToStudio：先按已连接平台过滤现选渠道；
  // 过滤后为空则回落到前三个已连接平台（L3178–L3184）。
  const filtered = data.studio.selectedPlatforms.filter((pid) => connected.includes(pid));
  const next = filtered.length ? filtered : connected.slice(0, 3);
  if (next.length === data.studio.selectedPlatforms.length && next.every((pid, i) => pid === data.studio.selectedPlatforms[i])) {
    return data;
  }
  return { ...data, studio: { ...data.studio, selectedPlatforms: next } };
}

/** 从快照恢复文档数据（undo / redo 共用）。 */
function applySnapshot(data: WorkbenchStore["data"], snap: UndoSnapshot): WorkbenchStore["data"] {
  return {
    ...data,
    activeProjectId: snap.activeProjectId,
    projects: snap.projects,
    studio: snap.studio,
    studioByProject: snap.studioByProject,
    canvas: snap.canvas,
    library: snap.library,
    calendar: snap.calendar,
    workflows: snap.workflows,
  };
}

export function workbenchReducer(store: WorkbenchStore, action: WorkbenchAction): WorkbenchStore {
  switch (action.type) {
    // ------------------------------------------------------------------
    // 导航与外壳（不入栈：spec §6 第 2 条）
    // ------------------------------------------------------------------
    case "nav/set": {
      if (action.nav === store.data.activeNav) return store;
      return { ...store, data: { ...store.data, activeNav: action.nav } };
    }
    case "sidebar/toggleCollapsed":
      return { ...store, data: { ...store.data, sidebarCollapsed: !store.data.sidebarCollapsed } };
    case "sidebar/toggleRecent":
      return { ...store, data: { ...store.data, recentExpanded: !store.data.recentExpanded } };

    // ------------------------------------------------------------------
    // 共享选择
    // ------------------------------------------------------------------
    case "project/switch": {
      const d = store.data;
      const target = d.projects.find((p) => p.id === action.projectId);
      if (!target) {
        warnInvalid(`project/switch: unknown projectId "${action.projectId}"`);
        return store;
      }
      if (target.id === d.activeProjectId && !action.nav) return store;
      // 参考开关项目：当前 studio 存回 studioByProject[旧]，再取出新项目 studio。
      const nextData = { ...d };
      if (target.id !== d.activeProjectId) {
        nextData.studioByProject = { ...d.studioByProject, [d.activeProjectId]: d.studio };
        nextData.studio = d.studioByProject[target.id] ?? d.studio;
        nextData.activeProjectId = target.id;
      }
      if (action.nav) nextData.activeNav = action.nav;
      const history = target.id !== d.activeProjectId ? pushHistory(store, "Switch project") : store;
      return { ...store, ...history, data: nextData };
    }
    case "workspace/switch": {
      const target = store.data.workspaces.find((ws) => ws.id === action.workspaceId);
      if (!target) {
        warnInvalid(`workspace/switch: unknown workspaceId "${action.workspaceId}"`);
        return store;
      }
      if (target.id === store.data.activeWorkspaceId) return store;
      return { ...store, data: { ...store.data, activeWorkspaceId: target.id } };
    }
    case "persona/setActive": {
      const target = store.data.personas.find((p) => p.id === action.personaId);
      if (!target) {
        warnInvalid(`persona/setActive: unknown personaId "${action.personaId}"`);
        return store;
      }
      if (target.id === store.data.activePersonaId) return store;
      return { ...store, data: syncStudioPlatforms({ ...store.data, activePersonaId: target.id }) };
    }

    // ------------------------------------------------------------------
    // CV-48 侧栏底部四块（F01 F13–F18 F24 F25 F05 F06）
    // 参考侧：workspace/project 增删改名不入撤销栈（原型 pushUndoSnapshot
    // 只用于 Canvas/Studio/Library），notifications 与 settings 也不入栈。
    // ------------------------------------------------------------------
    case "workspace/create": {
      const name = action.name.trim();
      if (!name) return store;
      const wsId = `ws-${Date.now()}`;
      const workspace = {
        id: wsId,
        name,
        initial: name[0].toUpperCase(),
        kind: "Team",
        // 与 mock 数据同约定（bridge-contract.draft.ts 的 inviteCode 无 scheme；
        // ui.test 禁止 src/** 出现 http(s) 字面量），仅展示用，不做真实请求。
        inviteCode: `crevv.studio/invite/${wsId.slice(-5)}`,
        members: [{ name: action.ownerName, email: action.ownerEmail, role: "Owner" }],
      };
      return {
        ...store,
        data: {
          ...store.data,
          workspaces: [...store.data.workspaces, workspace],
          activeWorkspaceId: wsId,
        },
      };
    }
    case "project/create": {
      const name = action.name.trim();
      if (!name) return store;
      const ts = Date.now();
      const prjId = `prj-${ts}`;
      const workspaceId = store.data.activeWorkspaceId;
      const threadId = `th-${ts}`;
      const boardId = `brd-${ts}`;
      const project = {
        id: prjId,
        workspaceId,
        name,
        icon: "edit",
        updated: "Just now",
        threadId,
        boardId,
        habit: "text-pics",
        brief: `Project workspace for ${name}`,
      };
      const thread = { id: threadId, workspaceId, title: name, updated: "Just now", messages: [] };
      const board = {
        id: boardId,
        workspaceId,
        name: `${name} Board`,
        panX: 40,
        panY: 40,
        zoom: 0.92,
        tool: "select",
        snapToGrid: true,
        nodes: [],
        wires: [],
        frames: [],
        selectedNodeIds: [],
      };
      return {
        ...store,
        data: {
          ...store.data,
          projects: [project, ...store.data.projects],
          chatThreads: [thread, ...store.data.chatThreads],
          canvas: { ...store.data.canvas, boards: [board, ...store.data.canvas.boards] },
          activeThreadId: threadId,
          activeProjectId: prjId,
          activeNav: "project",
        },
      };
    }
    case "project/rename": {
      const index = store.data.projects.findIndex((p) => p.id === action.projectId);
      if (index < 0) {
        warnInvalid(`project/rename: unknown projectId "${action.projectId}"`);
        return store;
      }
      // 参考：input handler 用 `p.name = t.value || p.name`——空值保留旧名。
      const nextName = action.name || store.data.projects[index].name;
      if (store.data.projects[index].name === nextName) return store;
      const projects = [...store.data.projects];
      projects[index] = { ...projects[index], name: nextName };
      return { ...store, data: { ...store.data, projects } };
    }
    case "project/delete": {
      const d = store.data;
      const target = d.projects.find((p) => p.id === action.projectId);
      if (!target) {
        warnInvalid(`project/delete: unknown projectId "${action.projectId}"`);
        return store;
      }
      const wsProjects = d.projects.filter((p) => p.workspaceId === target.workspaceId);
      if (wsProjects.length <= 1) return store;
      const projects = d.projects.filter((p) => p.id !== action.projectId);
      const studioByProject = { ...d.studioByProject };
      delete studioByProject[action.projectId];
      let nextData = { ...d, projects, studioByProject };
      if (d.activeProjectId === action.projectId) {
        const fallback = projects.find((p) => p.workspaceId === target.workspaceId);
        if (fallback) {
          nextData = {
            ...nextData,
            studioByProject: { ...nextData.studioByProject, [d.activeProjectId]: d.studio },
            studio: nextData.studioByProject[fallback.id] ?? d.studio,
            activeProjectId: fallback.id,
            activeNav: "project",
          };
        }
      }
      return { ...store, data: nextData };
    }
    case "workspace/invite": {
      const email = action.email.trim();
      if (!email) return store;
      const index = store.data.workspaces.findIndex((ws) => ws.id === action.workspaceId);
      if (index < 0) {
        warnInvalid(`workspace/invite: unknown workspaceId "${action.workspaceId}"`);
        return store;
      }
      const ws = store.data.workspaces[index];
      const member = { name: email.split("@")[0] || email, email, role: "Editor" };
      const workspaces = [...store.data.workspaces];
      workspaces[index] = { ...ws, members: [...ws.members, member] };
      return { ...store, data: { ...store.data, workspaces } };
    }
    case "notification/read": {
      const target = store.data.notifications.find((n) => n.id === action.id);
      if (!target || !target.unread) return store;
      return {
        ...store,
        data: {
          ...store.data,
          notifications: store.data.notifications.map((n) => (n.id === action.id ? { ...n, unread: false } : n)),
        },
      };
    }
    case "notification/readAll": {
      if (!store.data.notifications.some((n) => n.unread)) return store;
      return {
        ...store,
        data: {
          ...store.data,
          notifications: store.data.notifications.map((n) => ({ ...n, unread: false })),
        },
      };
    }
    case "settings/setDensity": {
      if (store.data.settings.general.density === action.density) return store;
      return {
        ...store,
        data: {
          ...store.data,
          settings: { ...store.data.settings, general: { ...store.data.settings.general, density: action.density } },
        },
      };
    }
    case "settings/toggleAutoSave":
      return {
        ...store,
        data: {
          ...store.data,
          settings: {
            ...store.data.settings,
            general: { ...store.data.settings.general, autoSave: !store.data.settings.general.autoSave },
          },
        },
      };

    // ------------------------------------------------------------------
    // Home（H06 H13；入栈范围不含 Home 草稿——spec §6 第 1 条清单无 Home）
    // ------------------------------------------------------------------
    case "home/setComposerDraft":
      return { ...store, data: { ...store.data, homeComposerDraft: action.text } };
    case "home/setIntent":
      return { ...store, data: { ...store.data, homeComposerIntent: action.intent } };
    case "home/selectThread": {
      const target = store.data.chatThreads.find((t) => t.id === action.threadId);
      if (!target) {
        warnInvalid(`home/selectThread: unknown threadId "${action.threadId}"`);
        return store;
      }
      return { ...store, data: { ...store.data, activeThreadId: target.id } };
    }

    // ------------------------------------------------------------------
    // Studio（H11 P07 P08 T06）
    // ------------------------------------------------------------------
    case "studio/setMode": {
      const nextData = { ...store.data };
      const studio = { ...nextData.studio, mode: action.mode };
      if (action.rightTab) studio.rightTab = action.rightTab;
      nextData.studio = studio;
      const history = pushHistory(store, "Studio mode");
      return { ...store, ...history, data: nextData };
    }
    case "studio/setRightTab": {
      if (store.data.studio.rightTab === action.tab) return store;
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, rightTab: action.tab } } };
    }
    case "studio/setGenPrompt": {
      type GenPrompts = NonNullable<WorkbenchStore["data"]["studio"]["genPrompts"]>;
      const base: GenPrompts = store.data.studio.genPrompts ?? { write: "", picture: "", video: "", audio: "", music: "" };
      const prompts = { ...base } as GenPrompts & Record<string, string>;
      if (prompts[action.mode] === action.text) return store;
      prompts[action.mode] = action.text;
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, genPrompts: prompts } } };
    }
    case "studio/setContent": {
      const studio = { ...store.data.studio, title: action.title, body: action.body };
      return { ...store, data: { ...store.data, studio } };
    }

    // ------------------------------------------------------------------
    // Library（P03）
    // ------------------------------------------------------------------
    case "library/setProjectFilter":
      return { ...store, data: { ...store.data, libraryProjectFilter: action.projectId } };

    // ------------------------------------------------------------------
    // Campaigns / Workflows / Settings（G03 W06 W13 E10）
    // ------------------------------------------------------------------
    case "plan/rename": {
      const index = store.data.plans.findIndex((p) => p.id === action.planId);
      if (index < 0) {
        warnInvalid(`plan/rename: unknown planId "${action.planId}"`);
        return store;
      }
      if (store.data.plans[index].name === action.name) return store;
      const plans = [...store.data.plans];
      plans[index] = { ...plans[index], name: action.name };
      // plans 不在撤销快照范围（spec §6 第 1 条与参考 pushUndoSnapshot 一致），
      // 因此不入栈——入栈会给出「可撤销」的假象。
      return { ...store, data: { ...store.data, plans } };
    }
    case "workflow/update": {
      const index = store.data.workflows.findIndex((wf) => wf.id === action.workflowId);
      if (index < 0) {
        warnInvalid(`workflow/update: unknown workflowId "${action.workflowId}"`);
        return store;
      }
      const current = store.data.workflows[index];
      if (
        (action.patch.name === undefined || action.patch.name === current.name) &&
        (action.patch.schedule === undefined || action.patch.schedule === current.schedule)
      ) {
        return store;
      }
      const workflows = [...store.data.workflows];
      workflows[index] = { ...current, ...action.patch };
      const history = pushHistory(store, "Update workflow");
      return { ...store, ...history, data: { ...store.data, workflows } };
    }
    case "workflow/setAutoApprove": {
      const index = store.data.workflows.findIndex((wf) => wf.id === action.workflowId);
      if (index < 0) {
        warnInvalid(`workflow/setAutoApprove: unknown workflowId "${action.workflowId}"`);
        return store;
      }
      if (store.data.workflows[index].autoApprove === action.value) return store;
      const workflows = [...store.data.workflows];
      workflows[index] = { ...workflows[index], autoApprove: action.value };
      const history = pushHistory(store, "Toggle auto-approve");
      return { ...store, ...history, data: { ...store.data, workflows } };
    }
    case "workflow/updateStep": {
      const wf = store.data.workflows.find((w) => w.id === action.workflowId);
      if (!wf) {
        warnInvalid(`workflow/updateStep: unknown workflowId "${action.workflowId}"`);
        return store;
      }
      const stepIndex = wf.steps.findIndex((s) => s.id === action.stepId);
      if (stepIndex < 0) {
        warnInvalid(`workflow/updateStep: unknown stepId "${action.stepId}"`);
        return store;
      }
      const step = wf.steps[stepIndex];
      const merged = { ...step, ...action.patch };
      if (JSON.stringify(merged) === JSON.stringify(step)) return store;
      const steps = [...wf.steps];
      steps[stepIndex] = merged;
      const workflows = store.data.workflows.map((w) => (w.id === wf.id ? { ...w, steps } : w));
      const history = pushHistory(store, "Edit workflow step");
      return { ...store, ...history, data: { ...store.data, workflows } };
    }
    case "settings/updateProviderDraft": {
      const provider = store.data.settings.apiKeys?.find((k) => k.id === action.providerId);
      if (!provider) {
        warnInvalid(`settings/updateProviderDraft: unknown providerId "${action.providerId}"`);
        return store;
      }
      // provider 预设草稿字段（预设 / 模型 / Max tokens）落 provider 对象上的
      // 可选字段（model 已有；preset / maxTokens 由 CV-50 按需以字符串写入）。
      const apiKeys = (store.data.settings.apiKeys ?? []).map((k) =>
        k.id === action.providerId ? { ...k, ...(action.patch as Partial<typeof k>) } : k,
      );
      // settings 不在撤销快照范围（spec §6 第 1 条），不入栈。
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, apiKeys } } };
    }

    // ------------------------------------------------------------------
    // UI 临时态（不入栈）
    // ------------------------------------------------------------------
    case "ui/openDialog":
      // 打开任何弹窗时先关账户浮层（参考所有入口先 accountFlyoutOpen=false），
      // 避免浮层与 top-layer modal 同时存在造成弹层重叠。
      return {
        ...store,
        ui: {
          ...store.ui,
          openDialog: action.id,
          dialogPayload: action.payload ?? null,
          accountFlyoutOpen: false,
        },
      };
    case "ui/closeDialog":
      return { ...store, ui: { ...store.ui, openDialog: null, dialogPayload: null } };
    case "ui/toast":
      return {
        ...store,
        ui: { ...store.ui, toast: action.text === null ? null : { id: Date.now(), text: action.text } },
      };
    case "ui/setAccountFlyout":
      return { ...store, ui: { ...store.ui, accountFlyoutOpen: action.open } };

    // ------------------------------------------------------------------
    // CV-49 其余弹窗（SPEC-DESKTOP-DIALOGS-001）
    // 忠于原型：仅 asset/delete 入撤销栈（L8917），其余不入栈。
    // ------------------------------------------------------------------
    case "persona/upsert": {
      const p = action.persona;
      if (!p || !p.id || !p.name.trim()) {
        warnInvalid("persona/upsert: missing id or empty name");
        return store;
      }
      if (action.isNew) {
        if (store.data.personas.some((x) => x.id === p.id)) {
          warnInvalid(`persona/upsert: duplicate id "${p.id}"`);
          return store;
        }
        const data = { ...store.data, personas: [...store.data.personas, p], activePersonaId: p.id };
        return { ...store, data: syncStudioPlatforms(data) };
      }
      if (!store.data.personas.some((x) => x.id === p.id)) {
        warnInvalid(`persona/upsert: unknown id "${p.id}"`);
        return store;
      }
      const personas = store.data.personas.map((x) => (x.id === p.id ? p : x));
      return { ...store, data: syncStudioPlatforms({ ...store.data, personas }) };
    }
    case "persona/delete": {
      if (store.data.personas.length <= 1) return store;
      if (!store.data.personas.some((x) => x.id === action.personaId)) {
        warnInvalid(`persona/delete: unknown id "${action.personaId}"`);
        return store;
      }
      const personas = store.data.personas.filter((x) => x.id !== action.personaId);
      const activePersonaId = store.data.activePersonaId === action.personaId ? action.fallbackId : store.data.activePersonaId;
      return { ...store, data: syncStudioPlatforms({ ...store.data, personas, activePersonaId }) };
    }
    case "calendar/upsertEvent": {
      const ev = action.event;
      if (!ev || !ev.id || !ev.title.trim()) {
        warnInvalid("calendar/upsertEvent: missing id or empty title");
        return store;
      }
      const exists = store.data.calendar.events.some((x) => x.id === ev.id);
      let events = exists
        ? store.data.calendar.events.map((x) => (x.id === ev.id ? ev : x))
        : [ev, ...store.data.calendar.events];
      let library = store.data.library;
      // 原型 L9068–L9086：新建事件生成 Library 素材回填 assetIds；
      // 编辑事件同步其 write 素材（title/body/tags/updated），无关联 write 素材则补建。
      const writeTags = ev.hashtags.map((h) => h.replace(/^#/, ""));
      if (!exists && action.createLibraryAsset) {
        // 新建：补建素材并回填到本次事件（不得写 events[0]，编辑时索引 0 未必是目标事件）。
        const asset: LibraryAssetT = {
          id: action.newAssetId ?? `lib-${ev.id}`, projectId: ev.projectId, type: "write", title: ev.title,
          body: ev.body, tags: writeTags, author: "Maya Lin",
          updated: "Just now", pinned: false, imageSrc: "", w: 0, h: 0, alt: "", origin: "creator",
        };
        library = [asset, ...library];
        events = events.map((x) => (x.id === ev.id ? { ...x, assetIds: [asset.id] } : x));
      } else if (exists && ev.assetIds.length) {
        // 编辑：优先同步调用方指定的 write 素材；否则在 assetIds 中找第一份 write 素材。
        const linked = store.data.library.find(
          (x) => x.id === action.linkedAssetId && ev.assetIds.includes(x.id) && x.type === "write",
        ) ?? store.data.library.find((x) => ev.assetIds.includes(x.id) && x.type === "write");
        if (linked) {
          library = library.map((x) =>
            x.id === linked.id ? { ...x, title: ev.title, body: ev.body, tags: writeTags, updated: "Just now" } : x,
          );
        } else if (action.newAssetId) {
          const asset: LibraryAssetT = {
            id: action.newAssetId, projectId: ev.projectId, type: "write", title: ev.title,
            body: ev.body, tags: writeTags, author: "Maya Lin",
            updated: "Just now", pinned: false, imageSrc: "", w: 0, h: 0, alt: "", origin: "creator",
          };
          library = [asset, ...library];
          events = events.map((x) => (x.id === ev.id ? { ...x, assetIds: [...x.assetIds, asset.id] } : x));
        }
      }
      return { ...store, data: { ...store.data, calendar: { ...store.data.calendar, events }, library } };
    }
    case "calendar/deleteEvent": {
      if (!store.data.calendar.events.some((x) => x.id === action.eventId)) {
        warnInvalid(`calendar/deleteEvent: unknown id "${action.eventId}"`);
        return store;
      }
      const events = store.data.calendar.events.filter((x) => x.id !== action.eventId);
      return { ...store, data: { ...store.data, calendar: { ...store.data.calendar, events } } };
    }
    case "asset/create": {
      const a = action.asset;
      if (!a || !a.id || !a.title.trim()) {
        warnInvalid("asset/create: missing id or empty title");
        return store;
      }
      if (store.data.library.some((x) => x.id === a.id)) {
        warnInvalid(`asset/create: duplicate id "${a.id}"`);
        return store;
      }
      return { ...store, data: { ...store.data, library: [a, ...store.data.library] } };
    }
    case "asset/update": {
      if (!store.data.library.some((x) => x.id === action.assetId)) {
        warnInvalid(`asset/update: unknown id "${action.assetId}"`);
        return store;
      }
      const library = store.data.library.map((x) => (x.id === action.assetId ? { ...x, ...action.patch } : x));
      return { ...store, data: { ...store.data, library } };
    }
    case "asset/duplicate": {
      const src = store.data.library.find((x) => x.id === action.assetId);
      if (!src) {
        warnInvalid(`asset/duplicate: unknown id "${action.assetId}"`);
        return store;
      }
      if (store.data.library.some((x) => x.id === action.newId)) {
        warnInvalid(`asset/duplicate: duplicate newId "${action.newId}"`);
        return store;
      }
      const copy: LibraryAssetT = { ...src, id: action.newId, title: `${src.title} (Copy)` };
      return { ...store, data: { ...store.data, library: [copy, ...store.data.library] } };
    }
    case "asset/delete": {
      if (!store.data.library.some((x) => x.id === action.assetId)) {
        warnInvalid(`asset/delete: unknown id "${action.assetId}"`);
        return store;
      }
      const library = store.data.library.filter((x) => x.id !== action.assetId);
      const librarySelectedIds = store.data.librarySelectedIds.filter((id) => id !== action.assetId);
      const history = pushHistory(store, "Delete asset");
      return { ...store, ...history, data: { ...store.data, library, librarySelectedIds } };
    }
    case "asset/attachToChat": {
      if (!store.data.library.some((x) => x.id === action.assetId)) {
        warnInvalid(`asset/attachToChat: unknown id "${action.assetId}"`);
        return store;
      }
      if (store.data.chatAttachedIds.includes(action.assetId)) return store;
      return { ...store, data: { ...store.data, chatAttachedIds: [...store.data.chatAttachedIds, action.assetId] } };
    }
    case "asset/toStudio": {
      const asset = store.data.library.find((x) => x.id === action.assetId);
      if (!asset) {
        warnInvalid(`asset/toStudio: unknown id "${action.assetId}"`);
        return store;
      }
      const studio = { ...store.data.studio };
      if (action.slot === "pic") {
        const frame: StudioPictureFrameT = {
          id: `frame-${asset.id}`, libId: asset.id, title: asset.title,
          imageSrc: asset.imageSrc || "", w: asset.w || 900, h: asset.h || 600,
          ratio: "16 / 10", grade: "neutral", brightness: 0, contrast: 0, overlayOn: false,
          overlayText: "", alt: asset.alt || "", note: "",
        };
        studio.pictureGallery = [frame, ...studio.pictureGallery.filter((f) => f.libId !== asset.id)];
      } else if (action.slot === "vid") {
        studio.videoId = asset.id;
      } else if (action.slot === "aud") {
        studio.audioId = asset.id;
        if (asset.body && !asset.body.startsWith("Imported ")) studio.audioTranscript = asset.body;
      } else {
        studio.musicId = asset.id;
        if (asset.body && !asset.body.startsWith("Imported ")) studio.musicPrompt = asset.body;
      }
      return { ...store, data: { ...store.data, studio } };
    }
    case "canvas/addNodeFromAsset": {
      const asset = store.data.library.find((x) => x.id === action.assetId);
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!asset || !board) {
        warnInvalid("canvas/addNodeFromAsset: unknown assetId or boardId");
        return store;
      }
      if ((board.nodes ?? []).some((n) => n.id === action.nodeId)) {
        warnInvalid(`canvas/addNodeFromAsset: duplicate nodeId "${action.nodeId}"`);
        return store;
      }
      const kind: CanvasNodeT["kind"] =
        asset.type === "picture" || asset.type === "video" || asset.type === "audio" || asset.type === "music" || asset.type === "memory"
          ? asset.type
          : "write";
      const node: CanvasNodeT = {
        id: action.nodeId, kind, title: asset.title, x: action.x, y: action.y, w: 240,
        locked: false, version: "v1", body: asset.body, locks: [], assetId: asset.id,
      };
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, nodes: [...(b.nodes ?? []), node] } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/selectNodes": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/selectNodes: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (board.selectedNodeIds?.length === action.nodeIds.length && board.selectedNodeIds.every((id, i) => id === action.nodeIds[i])) {
        return store;
      }
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, selectedNodeIds: [...action.nodeIds] } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "workflow/promoteCanvas": {
      const wf = action.workflow;
      if (!wf || !wf.id || !wf.name.trim()) {
        warnInvalid("workflow/promoteCanvas: missing id or name");
        return store;
      }
      const board = store.data.canvas.boards.find((b) => b.id === action.sourceBoardId);
      if (!board) {
        warnInvalid(`workflow/promoteCanvas: unknown boardId "${action.sourceBoardId}"`);
        return store;
      }
      return {
        ...store,
        data: {
          ...store.data,
          workflows: [wf, ...store.data.workflows.filter((x) => x.id !== wf.id)],
          activeWorkflowId: wf.id,
          workflowRunStep: 0,
        },
      };
    }
    case "workflow/create": {
      const wf = action.workflow;
      if (!wf || !wf.id || !wf.name.trim()) {
        warnInvalid("workflow/create: missing id or name");
        return store;
      }
      if (store.data.workflows.some((x) => x.id === wf.id)) {
        warnInvalid(`workflow/create: duplicate id "${wf.id}"`);
        return store;
      }
      return {
        ...store,
        data: {
          ...store.data,
          workflows: [wf, ...store.data.workflows],
          activeWorkflowId: wf.id,
        },
      };
    }
    case "community/remix": {
      const c = store.data.community.find((x) => x.id === action.communityId);
      if (!c) {
        warnInvalid(`community/remix: unknown id "${action.communityId}"`);
        return store;
      }
      const community = store.data.community.map((x) =>
        x.id === action.communityId ? { ...x, remixes: x.remixes + 1 } : x,
      );
      const kind: string = c.type === "video" || c.type === "music" || c.type === "picture" ? c.type : "write";
      const studio = {
        ...store.data.studio,
        mode: kind,
        title: c.sampleTitle || c.title,
        body: c.sampleBody || "",
        hashtags: (c as { hashtags?: string[] }).hashtags?.length
          ? [...(c as { hashtags?: string[] }).hashtags!]
          : store.data.studio.hashtags,
        selectedPlatforms: [...(c.platforms || store.data.studio.selectedPlatforms)],
      };
      // 原型 L9381 syncPictureToGallery：Remix 同步图库。id 确定性派生，
      // 与 asset/toStudio 的 frame-${asset.id} 同风格，reducer 不生成随机 id。
      const frame: StudioPictureFrameT = {
        id: `pg-${c.id}`, libId: "", title: c.title,
        imageSrc: c.imageSrc || "assets/stock/studio-picture.jpg",
        w: c.w || 1280, h: c.h || 1280,
        ratio: "16 / 10", grade: "none", brightness: 100, contrast: 100,
        overlayOn: false, overlayText: "", alt: c.title, note: c.sampleBody || "Synced visual",
      };
      studio.pictureGallery = [frame, ...studio.pictureGallery.filter((f) => f.id !== frame.id)];
      return { ...store, data: { ...store.data, community, studio } };
    }
    case "plugin/updateConfig": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/updateConfig: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, keyId: action.keyId, modeRule: action.modeRule } : x,
      );
      return { ...store, data: { ...store.data, plugins } };
    }
    case "plugin/uninstall": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/uninstall: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, installed: false, enabled: false } : x,
      );
      return { ...store, data: { ...store.data, plugins } };
    }
    // CV-60：筛选/搜索只写 ui；Install / 启停写 plugins[]，与 CV-49 plugin action 一样不入撤销栈。
    case "plugins/setFilter":
      return { ...store, ui: { ...store.ui, pluginsFilter: action.filter } };
    case "plugins/setSearch":
      return { ...store, ui: { ...store.ui, pluginsSearch: action.text } };
    case "plugin/install": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/install: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, installed: true, enabled: true } : x,
      );
      return { ...store, data: { ...store.data, plugins } };
    }
    case "plugin/setEnabled": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/setEnabled: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, enabled: action.value } : x,
      );
      return { ...store, data: { ...store.data, plugins } };
    }
    case "social/setAccount": {
      const persona = store.data.personas.find((p) => p.id === action.personaId);
      if (!persona) {
        warnInvalid(`social/setAccount: unknown personaId "${action.personaId}"`);
        return store;
      }
      const accounts = { ...(persona.accounts ?? {}), [action.platformId]: action.account };
      const personas = store.data.personas.map((p) =>
        p.id === action.personaId ? { ...p, accounts } : p,
      );
      const next = { ...store.data, personas };
      return { ...store, data: action.syncStudio ? syncStudioPlatforms(next) : next };
    }

    // ------------------------------------------------------------------
    // 历史栈（spec §6）
    // ------------------------------------------------------------------
    case "history/checkpoint":
      return { ...store, ...pushHistory(store, action.label) };
    case "history/undo": {
      if (!store.past.length) return store;
      const past = [...store.past];
      const entry = past.pop() as HistoryEntry;
      return {
        ...store,
        past,
        future: [{ label: entry.label, snapshot: snapshotOf(store.data) }, ...store.future],
        data: applySnapshot(store.data, entry.snapshot),
        dirty: true,
      };
    }
    case "history/redo": {
      if (!store.future.length) return store;
      const [entry, ...future] = store.future;
      return {
        ...store,
        past: [...store.past, { label: entry.label, snapshot: snapshotOf(store.data) }],
        future,
        data: applySnapshot(store.data, entry.snapshot),
        dirty: true,
      };
    }

    // ------------------------------------------------------------------
    // 持久化边界（CV-52；hydrate 清空历史——spec §6 第 5 条）
    // ------------------------------------------------------------------
    case "persist/hydrate":
      return {
        ...store,
        data: action.data,
        past: [],
        future: [],
        dirty: false,
        hydrated: true,
      };
    case "persist/markSaved":
      return { ...store, dirty: false };

    default:
      return store;
  }
}
