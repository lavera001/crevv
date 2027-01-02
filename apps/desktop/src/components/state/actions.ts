/**
 * actions.ts — 统一操作分发契约（SPEC-DESKTOP-STATE-001 §5）
 *
 * 负责：WorkbenchAction 联合类型的唯一事实源；覆盖 CV-46 清单 17 项中归属
 * CV-47 的写回动作（S06 H06 H11 H13 P03 P07 P08 T06 G03 W06 W13 E10）、
 * 导航/外壳、UI 临时态、历史栈与 CV-52 的持久化边界；CV-48 追加侧栏底部
 * 四块与账户浮层的写回动作（workspace/project 增删改、通知已读、density、
 * autoSave）。
 * 不负责：reducer 实现（reducer.ts）；按钮接线（CV-50）。
 * 存在理由：CV-48～CV-51 追加 action 时按同样格式扩展本联合，不另建 store；
 * 页面只允许经 dispatch 修改状态。
 */

import type {
  Campaign,
  CalendarEvent,
  ChatMessage,
  ChatThread,
  LibraryAsset,
  Persona,
  Workflow,
  WorkflowStep,
} from "../../bridge-contract.draft";
import type { PageId } from "../../nav";
import type { DialogId } from "../dialogs/ids";
import type { WorkbenchData } from "./types";

export type WorkbenchAction =
  // 导航与外壳
  | { type: "nav/set"; nav: PageId }
  | { type: "sidebar/toggleCollapsed" }
  | { type: "sidebar/toggleRecent" }
  // 共享选择
  | { type: "project/switch"; projectId: string; nav?: PageId }
  | { type: "workspace/switch"; workspaceId: string }
  | { type: "persona/setActive"; personaId: string }
  // CV-48 侧栏底部四块（F01 F13–F18：Spaces & Projects）
  | { type: "workspace/create"; name: string; ownerName: string; ownerEmail: string }
  | { type: "project/create"; name: string }
  | { type: "project/rename"; projectId: string; name: string }
  | { type: "project/delete"; projectId: string }
  | { type: "workspace/invite"; workspaceId: string; email: string }
  // CV-48 通知（F24 F25）
  | { type: "notification/read"; id: string }
  | { type: "notification/readAll" }
  // CV-48 账户浮层 quick preferences（F05 F06）
  | { type: "settings/setDensity"; density: string }
  | { type: "settings/toggleAutoSave" }
  // Home
  | { type: "home/setComposerDraft"; text: string }
  | { type: "home/setIntent"; intent: "quick" | "project" }
  | { type: "home/selectThread"; threadId: string }
  // Studio
  | { type: "studio/setMode"; mode: StudioMode; rightTab?: string }
  | { type: "studio/setRightTab"; tab: string }
  | { type: "studio/setGenPrompt"; mode: string; text: string }
  // CV-49 F1 返修：cmdk 打开非图素材时写标题/正文（原型 L9609）。
  | { type: "studio/setContent"; title: string; body: string }
  // Library
  | { type: "library/setProjectFilter"; projectId: string }
  // Campaigns / Workflows / Settings
  | { type: "plan/rename"; planId: string; name: string }
  | { type: "workflow/update"; workflowId: string; patch: Partial<Pick<Workflow, "name" | "schedule">> }
  | { type: "workflow/setAutoApprove"; workflowId: string; value: boolean }
  | { type: "workflow/updateStep"; workflowId: string; stepId: string; patch: Partial<import("./types").WorkflowStepWithMedia> }
  | { type: "settings/updateProviderDraft"; providerId: string; patch: Record<string, string> }
  // UI 临时态
  | { type: "ui/openDialog"; id: DialogId; payload?: Record<string, unknown> }
  | { type: "ui/closeDialog" }
  | { type: "ui/toast"; text: string | null }
  | { type: "ui/setAccountFlyout"; open: boolean }
  | { type: "ui/setMobileNav"; open: boolean }
  | { type: "ui/selectWire"; wireId: string }
  // 历史
  | { type: "history/checkpoint"; label: string }
  | { type: "history/undo" }
  | { type: "history/redo" }
  // CV-49 其余弹窗（SPEC-DESKTOP-DIALOGS-001；id 全部由调用方生成）
  | { type: "persona/upsert"; persona: Persona; isNew: boolean }
  | { type: "persona/delete"; personaId: string; fallbackId: string }
  | { type: "calendar/upsertEvent"; event: CalendarEvent | import("./types").CalendarEventWithDraft; createLibraryAsset: boolean; linkedAssetId?: string; newAssetId?: string }
  | { type: "calendar/deleteEvent"; eventId: string }
  | { type: "asset/create"; asset: LibraryAsset }
  | { type: "asset/update"; assetId: string; patch: Partial<LibraryAsset> }
  | { type: "asset/duplicate"; assetId: string; newId: string }
  | { type: "asset/delete"; assetId: string }
  | { type: "asset/attachToChat"; assetId: string }
  | { type: "asset/toStudio"; assetId: string; slot: "pic" | "vid" | "aud" | "mus" }
  | { type: "canvas/addNodeFromAsset"; boardId: string; assetId: string; nodeId: string; x: number; y: number }
  /// CV-49 D02：cmdk 的 canvas-node 动作需选中节点并进 Canvas（原型 setCanvasBoardSelection）。
  /// 选择态不入撤销栈（与原型一致）；sourceBoardId 由调用方传入，reducer 不生成 id。
  | { type: "canvas/selectNodes"; boardId: string; nodeIds: string[] }
  // ── CV-51 桌面交互阶段 6：Canvas 缩放 / 平移 / 拖动写回 ──
  // viewport 数值进共享 store（规格 §6.1）；dx/dy 为世界坐标位移增量，
  // 由视图层按「屏幕位移/zoom」换算后传入（规格 AC-6/24/25）；id 由调用方生成。
  // 入栈规则（规格 INV-9 + §12 D5）：setViewport/moveNodes/moveFrame/resizeFrame
  // 不入栈；createNode/addWire 按原型 pushHistory（AC-22/23、INV-14）。
  | { type: "canvas/setViewport"; boardId: string; zoom: number; panX: number; panY: number }
  | { type: "canvas/moveNodes"; boardId: string; nodeIds: string[]; dx: number; dy: number }
  | { type: "canvas/addWire"; boardId: string; wireId: string; from: string; to: string }
  | { type: "canvas/moveFrame"; boardId: string; frameId: string; dx: number; dy: number }
  | { type: "canvas/resizeFrame"; boardId: string; frameId: string; w: number; h: number }
  | { type: "canvas/createNode"; boardId: string; node: import("./types").CanvasNodeWithDraft }
  | { type: "canvas/updateNode"; boardId: string; nodeId: string; patch: Partial<import("./types").CanvasNodeWithDraft> }
  | { type: "chat/attachDraftId"; messageId: string; draftId: string }
  | { type: "draft/clearDeleted"; draftId: string }
  | { type: "workflow/promoteCanvas"; workflow: import("./types").WorkflowWithRun; sourceBoardId: string; scope: "board" | "selection" }
  | { type: "workflow/create"; workflow: import("./types").WorkflowWithRun }
  /// CV-76 M04（D-3 A）：remix 建真实副本；newId 由调用方生成（reducer 纯函数不造 id）。
  | { type: "community/remix"; communityId: string; newId?: string }
  | { type: "plugin/updateConfig"; pluginId: string; keyId: string; modeRule: string }
  | { type: "plugin/uninstall"; pluginId: string }
  // CV-60 M06/M07：筛选/搜索为 UI 临时态；Install / 启停写回 plugins[]，全部不入撤销栈。
  | { type: "plugins/setFilter"; filter: string }
  | { type: "plugins/setSearch"; text: string }
  | { type: "plugin/install"; pluginId: string }
  | { type: "plugin/setEnabled"; pluginId: string; value: boolean }
  /// CV-76 M07：Ping 延迟徽标写回（调用方生成延迟字符串，reducer 纯函数不造随机值）。
  | { type: "plugin/ping"; pluginId: string; lastPing: string }
  | { type: "social/setAccount"; personaId: string; platformId: string; account: SocialAccountPatch; syncStudio: boolean }
  // ── CV-50 桌面交互阶段 5：页面按钮 / 可编辑输入写回 ──
  // 命名规则：id 全部由调用方生成（reducer 纯函数不造 id）；只补既有 action 未覆盖的语义。
  // Home（复用 home/setComposerDraft、home/setIntent、home/selectThread、persona/setActive）
  | { type: "chat/threadCreate"; thread: ChatThread }
  | { type: "chat/threadRename"; threadId: string; title: string }
  | { type: "chat/threadDelete"; threadId: string; fallbackId: string }
  | { type: "home/setEngine"; engineId: string }
  | { type: "home/dismissOnboarding" }
  | { type: "chat/linkTool"; tool: { kind: string; id: string; name: string } }
  | { type: "chat/unlinkTool"; kind: string; id: string }
  | { type: "chat/attachAsset"; assetId: string }
  | { type: "chat/detachAsset"; assetId: string }
  // D-3 按选项 A 执行，待 Victoria 裁定：接受可选 size/excerpt 扩展（不改冻结契约）。
  | { type: "chat/addLocalFile"; file: import("./types").HomeLocalFileWithExtra }
  | { type: "chat/removeLocalFile"; id: string }
  | { type: "chat/send"; message: import("./types").ChatMessageWithExtra; intent: "quick" | "project"; project?: import("./types").ProjectWithPersona; threadId?: string; projectThread?: import("./types").ChatThreadWithExtra; board?: import("../../bridge-contract.draft").CanvasBoard }
  | { type: "quickpost/update"; messageId: string; patch: Partial<Pick<ChatMessage, "text">> & { quickPost?: QuickPostDraft } }
  | { type: "reply/toQuickPost"; id: string; messageId: string; quickPost: QuickPostDraft }
  // D-4 按选项 A 执行，待 Victoria 裁定：建关联 project+board+thread 并切激活；
  // id 全部由调用方生成，reducer 保持纯函数。
  | {
      type: "reply/toProject";
      messageId: string;
      project: import("./types").ProjectWithPersona;
      board: import("../../bridge-contract.draft").CanvasBoard;
      thread: import("./types").ChatThreadWithExtra;
    }
  | { type: "reply/toStudio"; messageId: string }
  // Send reply to Canvas: caller supplies unique opaque nodeId and resolved form/artifacts.
  | {
      type: "reply/toCanvas";
      messageId: string;
      nodeId: string;
      form?: import("../../lib/draftMedia").DraftForm;
      artifacts?: import("../../lib/draftMedia").DraftArtifactWire[];
      targetBoardId?: string;
    }
  // Project（复用 project/rename(name)、project/switch）
  | { type: "project/setBrief"; projectId: string; brief: string }
  // Studio（复用 studio/setMode、studio/setRightTab、studio/setContent）
  | { type: "studio/setTitle"; title: string }
  | { type: "studio/setBody"; body: string }
  | { type: "studio/bindDraft"; draftId?: string; title?: string; body?: string; customTitle?: string; projectId?: string }
  | { type: "studio/clearDraftBinding"; draftId?: string }
  | { type: "studio/setPlanName"; name: string }
  | { type: "studio/setAutoApprove"; value: boolean }
  | { type: "studio/setHashtags"; hashtags: string[] }
  | { type: "studio/setPlatforms"; platforms: string[] }
  | { type: "studio/clearContent" }
  // Studio T04–T19：模式内容与 UI 展开态写回（临时展开态不入撤销栈）。
  | { type: "studio/setScenario"; scenario: string }
  | { type: "studio/toggleLayer"; layer: "write" | "picture" | "video" | "audio" | "music" }
  | { type: "studio/toggleFormatPinned" }
  | { type: "studio/toggleFormatsOpen" }
  | { type: "studio/toggleCraftOpen" }
  | { type: "studio/setVideoShots"; shots: Array<{ id: string; time: string; label: string; prompt: string; stable: boolean }> }
  | { type: "studio/setAudioTranscript"; text: string }
  | { type: "studio/setMusicParams"; patch: { musicBpm?: number; musicPrompt?: string } }
  | { type: "studio/setLastChecks"; checks: Record<string, boolean> | null }
  // CV-74（O-6/O-7/O-11=A）：以下字段非冻结 StudioState 声明，沿用 planName 式
  // spread+cast 落点；id/值由调用方生成/传入，reducer 纯函数不造时间戳。
  | { type: "studio/setHashtagPlacement"; placement: "footer" | "inline" }
  | { type: "studio/setPlatformOverrides"; overrides: Record<string, string> }
  | { type: "studio/setLastDryRun"; value: string }
  | { type: "studio/setPreparedAt"; value: string }
  // Library（复用 asset/create、asset/update、asset/delete、asset/toStudio、library/setProjectFilter）
  | { type: "library/setSearch"; text: string }
  | { type: "library/setFilter"; key: "type" | "schedule" | "origin"; value: string }
  | { type: "library/setPinnedOnly"; value: boolean }
  | { type: "library/setViewMode"; mode: "grid" | "list" }
  | { type: "library/toggleSelect"; assetId: string }
  | { type: "library/selectVisible"; ids: string[] }
  | { type: "library/clearSelection" }
  | { type: "library/togglePin"; assetId: string }
  /// CV-50 L12：音频/乐谱试听开关（原型 libAuditionId 单实例语义：点正在播的
  /// 同一 id 即停；点别的 id 即切换）。写入顶层 libraryPlayingId，不入撤销栈。
  | { type: "library/togglePlaying"; assetId: string }
  // Calendar（复用 calendar/upsertEvent、calendar/deleteEvent）
  | { type: "calendar/setView"; viewMode: string }
  | { type: "calendar/setFilter"; key: "personaFilter" | "platformFilter" | "statusFilter" | "searchQuery"; value: string }
  | { type: "calendar/setMonth"; year: number; month: number }
  | { type: "calendar/moveEvent"; eventId: string; date: string }
  | { type: "calendar/publishEvent"; eventId: string }
  | { type: "calendar/bindDraft"; eventId: string; draftId?: string }
  | { type: "calendar/reconcileOrphans"; knownDraftIds: string[]; draftProjectById?: Record<string, string> }
  | { type: "calendar/copyEvent"; eventId: string; newId: string }
  /// C12：计划行 Prepare schedule / Confirm & Publish。原型 writePlanSlots() 按
  /// startDate × days × perDay 生成 draft/published slots；id 由调用方生成。
  | {
      type: "calendar/writePlanSlots";
      planId: string;
      status: "draft" | "published";
      events: Array<{ id: string; date: string; time: string; title: string; body: string; personaId: string; platforms: string[]; assetIds: string[] }>;
      preparedAt: string;
    }
  /// C13：把当前 Studio 草稿带进排期（打开 calendarDialog 并预填），payload 由调用方决定。
  | { type: "calendar/loadStudioDraft"; payload: Record<string, unknown> }
  // Campaigns（复用 plan/rename(name)）
  | { type: "campaign/create"; campaign: Campaign }
  | { type: "campaign/setActive"; planId: string }
  | { type: "campaign/delete"; planId: string }
  | { type: "campaign/setParams"; planId: string; patch: Partial<Pick<Campaign, "startDate" | "days" | "perDay">> }
  | { type: "campaign/setAutoApprove"; planId: string; value: boolean }
  | { type: "campaign/toggleExpand"; planId: string }
  | { type: "campaign/togglePlatform"; planId: string; platform: string }
  | { type: "campaign/setStatus"; planId: string; status: string }
  // Workflows（复用 workflow/update、workflow/setAutoApprove、workflow/updateStep、workflow/create）
  | { type: "workflow/setActive"; workflowId: string }
  /// CV-76 W12：对话框确认删除后移除 workflow 并回落 activeId（id 由调用方给定）。
  | { type: "workflow/delete"; workflowId: string; fallbackId: string }
  | { type: "workflow/togglePause"; workflowId: string }
  | { type: "workflow/addStep"; workflowId: string; step: WorkflowStep }
  | { type: "workflow/moveStep"; workflowId: string; stepId: string; direction: "up" | "down" }
  | { type: "workflow/removeStep"; workflowId: string; stepId: string }
  | { type: "workflow/runStep"; workflowId: string; step: number }
  | { type: "workflow/setRunStep"; step: number }
  /// W14：approve 可带运行回执（原型 L6380 的 assetId/eventId/title/live/date/time）。
  /// CV-50 不做真实运行（bridge 热区），id 由调用方生成；不传则保持原 approve 语义。
  | { type: "workflow/approve"; workflowId: string; receipt?: { assetId: string; eventId: string; title: string; live: boolean; date: string; time: string } }
  | { type: "workflow/keepDrafts"; workflowId: string }
  // W14 View in Library / Open slot（原型 L6526/6527、L8830-8837）：按回执落点跳转。
  | { type: "workflow/openReceiptAsset"; assetTitle: string }
  | { type: "workflow/openReceiptEvent"; eventId: string }
  // Workflows W03–W05：闭环信号/阶段页签写回共享 closedLoop；menu 为 UI 临时态。
  | { type: "closedLoop/setStage"; tab: string }
  | { type: "closedLoop/selectSignal"; signalId: string }
  | { type: "closedLoop/addSignal"; signal: import("../../bridge-contract.draft").ClosedLoopSignal }
  | { type: "closedLoop/applyInsight"; insightId: string }
  | { type: "closedLoop/addAnalytics"; item: import("../../bridge-contract.draft").ClosedLoopState["analytics"][number] }
  | { type: "closedLoop/pullSignals"; signals: Array<import("../../bridge-contract.draft").ClosedLoopSignal> }
  | { type: "workflow/toggleMoreMenu" }
  | { type: "workflow/setMoreMenu"; open: boolean }
  | { type: "workflow/restoreGate"; workflowId: string }
  | { type: "workflow/setRunRecord"; workflowId: string; record: import("./types").WorkflowRunRecord | null; markDirty?: boolean }
  // Community（复用 community/remix、community/toggleSaved、ui/openDialog）
  | { type: "community/toggleSaved"; communityId: string }
  | { type: "community/setFilter"; filter: string }
  | { type: "community/setSearch"; text: string }
  | { type: "community/setSavedOnly"; value: boolean }
  | { type: "community/setSort"; sort: "remixes" | "newest" }
  /// M05 Share a workflow：把 Studio 当前配置发布为社区条目（原型 L9391）。
  /// id 由调用方生成，reducer 纯函数不造 id。
  | { type: "community/share"; template: import("../../bridge-contract.draft").CommunityTemplate }
  // Settings（复用 settings/setDensity、settings/toggleAutoSave、settings/updateProviderDraft）
  | { type: "settings/setGeneral"; key: "language" | "defaultMode" | "timezone" | "dateFormat" | "fontScale"; value: string }
  | { type: "settings/setInstructions"; text: string }
  | { type: "settings/togglePrivacy"; key: string; value: boolean }
  | { type: "settings/setProvider"; providerId: string; patch: Record<string, string> }
  // Settings E05–E14（复用以上 action；E06/E07/E08/E11/E14 为本批新增）。
  | { type: "settings/setSection"; section: string; providerTab?: string }
  | { type: "settings/cliAction"; cliId: string; action: "run"; value?: string }
  | { type: "settings/setCliModel"; cliId: string; model: string }
  | { type: "settings/setCliSearch"; text: string }
  | { type: "settings/togglePlatformCli"; cliId: string }
  | { type: "settings/toggleKeyReveal"; providerId: string }
  | { type: "settings/removeApiKey"; providerId: string }
  | { type: "settings/setMediaProvider"; patch: Record<string, unknown> }
  /// CV-76 M05/E12/E18：本地可断言 marker / 地区写回（容器扩展字段，零真实外部 API）。
  | { type: "settings/setLocalMeta"; patch: Partial<import("./types").SettingsStateExtra> }
  | { type: "settings/setMemory"; key: "enabled" | "search"; value: string | boolean }
  | { type: "settings/toggleMemoryLock"; memoryId: string }
  | { type: "settings/removeMemory"; memoryId: string }
  | { type: "settings/updateMemoryText"; memoryId: string; text: string }
  | { type: "settings/addMemory"; memory: { id: string; scope: string; title: string; text: string; locked: boolean } }
  /// CV-50 E15：MCP 卡片三按钮 + Add MCP 表单（原型 data-ping-mcp /
  /// data-toggle-mcp / data-delete-mcp / #addMcpServerBtn）。Ping 只改延迟徽标
  /// （调用方传值，reducer 纯函数不造随机数）；server 由调用方构造完整条目。
  | { type: "settings/pingMcp"; serverId: string; latency: string }
  | { type: "settings/toggleMcp"; serverId: string }
  | { type: "settings/removeMcp"; serverId: string }
  | { type: "settings/addMcp"; server: import("../../bridge-contract.draft").McpServerEntry }
  // ── CV-75 资产/日历/画布/全局 P2（17 条，全是追加式纯分支；id 一律由调用方生成） ──
  // Library：排序下拉写回（原型 state.librarySort #libSortSelect）；批量删除（原型
  // #libBulkDeleteBtn armed 两步后 pushUndoSnapshot('Bulk delete assets')）。
  | { type: "library/setSort"; sort: string }
  | { type: "library/bulkDelete"; ids: string[] }
  // Calendar：focusedDate / agendaScope 写回（原型 #calPrevMonthBtn/#calNextMonthBtn
  // 与 [data-cal-agenda-scope]）；autoSlot 纯 reducer（原型 #calAutoSlotBtn :8939-8949，
  // nextOpen() 从 cal.todayIso 起 1..45 天跳过已占用日；新事件/新资产 id 由调用方给）。
  | { type: "calendar/setFocusedDate"; date: string }
  | { type: "calendar/setAgendaScope"; scope: "month" | "all" }
  | { type: "calendar/autoSlot"; newAssetId: string; newEventId: string }
  // Calendar scheduled execution (non-undoable; never calls pushHistory)
  | {
      type: "calendar/scheduleUpdate";
      eventId: string;
      runState: import("./types").CalendarScheduleRunState | undefined;
      logEntry?: import("./types").CalendarScheduleRunLogEntry;
      eventStatus?: string;
      expectedOccurrence?: {
        date: string;
        time: string;
        draftId?: string;
        platforms: string[];
        status: string;
      };
      markDirty?: boolean;
    }
  | { type: "calendar/scheduleRecoverStartup"; nowIso: string }
  | { type: "calendar/scheduleImportNormalize"; nowIso: string }
  | {
      type: "calendar/scheduleMarkPublished";
      eventId: string;
      nowIso: string;
      publishedUrl?: string;
      recordId?: string;
      idempotencyKey?: string;
    }
  | { type: "calendar/scheduleCancel"; eventId: string; nowIso: string }
  | { type: "calendar/scheduleMarkSuperseded"; eventId: string; nowIso: string }
  // Canvas：Skill 面板开合（ui.canvasSkillOpen）/搜索词（ui.canvasSkillQuery）/
  // 启停写 canvas.skills[].enabled；节点锁与删除（原型 #canvasFloatDeleteBtn /
  // #canvasDeleteNodeBtn / [data-canvas-lock-node]）。
  | { type: "canvas/setSkillOpen"; open: boolean }
  | { type: "canvas/setSkillQuery"; text: string }
  | { type: "canvas/toggleSkill"; skillId: string }
  | { type: "canvas/setNodeLocked"; boardId: string; nodeId: string; locked?: boolean }
  | { type: "canvas/removeNodes"; boardId: string; nodeIds: string[] }
  | { type: "canvas/setActiveBoard"; boardId: string }
  | { type: "canvas/renameBoard"; boardId: string; name: string }
  | { type: "canvas/createBoard"; board: import("./types").CanvasBoardWithFrame }
  | { type: "chat/updateMessage"; messageId: string; patch: Partial<import("./types").ChatMessageExtra> }
  | { type: "canvas/deleteBoard"; boardId: string; fallbackBoardId: string }
  | { type: "canvas/setTool"; boardId: string; tool: string }
  | { type: "canvas/toggleSnap"; boardId: string }
  | { type: "canvas/layoutNodes"; boardId: string; mode: "left" | "tidy"; nodeIds?: string[] }
  | { type: "canvas/createFrame"; boardId: string; frame: import("../../bridge-contract.draft").CanvasFrame; select?: boolean }
  | { type: "canvas/updateFrame"; boardId: string; frameId: string; patch: Partial<Pick<import("../../bridge-contract.draft").CanvasFrame, "title" | "tint">> }
  | { type: "canvas/deleteFrame"; boardId: string; frameId: string }
  | { type: "canvas/selectFrame"; boardId: string; frameId: string }
  | { type: "canvas/duplicateNodes"; boardId: string; nodes: import("./types").CanvasNodeWithDraft[] }
  | { type: "canvas/deleteWire"; boardId: string; wireId: string }
  | {
      type: "canvas/scaffoldCluster";
      boardId: string;
      nodes: import("./types").CanvasNodeWithDraft[];
      wires: import("../../bridge-contract.draft").CanvasWire[];
      selectNodeIds: string[];
    }
  // Studio：bundleLayers 定向置值（toggleLayer 是翻转，适配 L15/批量送 Studio 的
  // 「写回 = true」语义；原型 state.studio.bundleLayers[type] = true）。
  | { type: "studio/setLayer"; layer: "write" | "picture" | "video" | "audio" | "music"; value: boolean }
  // Plugins：Ping 结果写回 plugin.lastPing（原型 :9405-9406 p.lastPing = 'xxms · OK'）。
  | { type: "plugin/setLastPing"; pluginId: string; lastPing: string }
  // 持久化边界（CV-52 调用）
  | { type: "persist/hydrate"; data: WorkbenchData }
  | { type: "persist/markSaved" };

/// 与 StudioState["mode"] 对齐的本地别名（冻结文件里是 string，本别名只收窄
/// 五种原型模式，供调用方提示；运行时不额外校验）。
export type StudioMode = "write" | "picture" | "video" | "audio" | "music";

/// CV-50：Quick Post 结果卡的可编辑草稿片。冻结的 ChatMessage 只有 id/role/text，
/// 本扩展与 StudioMediaState 同理——只在容器内追加可选字段，不改冻结契约。
export interface QuickPostDraft {
  title: string;
  body: string;
  hashtags: string[];
  mediaId: string;
  platforms: string[];
  published: boolean;
}

/// CV-49 社媒账号写回片：普通平台只填前四字段；BYO webhook 额外带 endpoint/channel/byo。
/// 结构对齐 bridge-contract.draft.ts Persona.accounts 的值形状。
export interface SocialAccountPatch {
  connected: boolean;
  handle: string;
  followers: string;
  isDefault: boolean;
  endpoint?: string;
  channel?: string;
  byo?: boolean;
}
