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
  CalendarEvent,
  LibraryAsset,
  Persona,
  Workflow,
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
  | { type: "workflow/updateStep"; workflowId: string; stepId: string; patch: Partial<Workflow["steps"][number]> }
  | { type: "settings/updateProviderDraft"; providerId: string; patch: Record<string, string> }
  // UI 临时态
  | { type: "ui/openDialog"; id: DialogId; payload?: Record<string, unknown> }
  | { type: "ui/closeDialog" }
  | { type: "ui/toast"; text: string | null }
  | { type: "ui/setAccountFlyout"; open: boolean }
  // 历史
  | { type: "history/checkpoint"; label: string }
  | { type: "history/undo" }
  | { type: "history/redo" }
  // CV-49 其余弹窗（SPEC-DESKTOP-DIALOGS-001；id 全部由调用方生成）
  | { type: "persona/upsert"; persona: Persona; isNew: boolean }
  | { type: "persona/delete"; personaId: string; fallbackId: string }
  | { type: "calendar/upsertEvent"; event: CalendarEvent; createLibraryAsset: boolean; linkedAssetId?: string; newAssetId?: string }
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
  | { type: "workflow/promoteCanvas"; workflow: Workflow; sourceBoardId: string; scope: "board" | "selection" }
  | { type: "workflow/create"; workflow: Workflow }
  | { type: "community/remix"; communityId: string }
  | { type: "plugin/updateConfig"; pluginId: string; keyId: string; modeRule: string }
  | { type: "plugin/uninstall"; pluginId: string }
  // CV-60 M06/M07：筛选/搜索为 UI 临时态；Install / 启停写回 plugins[]，全部不入撤销栈。
  | { type: "plugins/setFilter"; filter: string }
  | { type: "plugins/setSearch"; text: string }
  | { type: "plugin/install"; pluginId: string }
  | { type: "plugin/setEnabled"; pluginId: string; value: boolean }
  | { type: "social/setAccount"; personaId: string; platformId: string; account: SocialAccountPatch; syncStudio: boolean }
  // 持久化边界（CV-52 调用）
  | { type: "persist/hydrate"; data: WorkbenchData }
  | { type: "persist/markSaved" };

/// 与 StudioState["mode"] 对齐的本地别名（冻结文件里是 string，本别名只收窄
/// 五种原型模式，供调用方提示；运行时不额外校验）。
export type StudioMode = "write" | "picture" | "video" | "audio" | "music";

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
