/**
 * ids.ts — 15 个 dialog 的 id / 标题 / 宽版单一事实源
 *
 * 负责：原型 L1626–L1684 的 dialog id 清单、施工图 §3 的标题与宽版标记。
 * 不负责：body 内容、触发入口、开关状态。
 * 存在理由：id 必须与原型 1:1，集中一份可供 DialogHost 映射与测试逐条对账，
 * 避免某个组件写错 id 而测试仍通过。
 */

export const DIALOG_IDS = [
  "cmdkDialog",
  "workspaceDialog",
  "inviteDialog",
  "accountDialog",
  "notifyDialog",
  "assetDialog",
  "assetDetailDialog",
  "calendarDialog",
  "communityDialog",
  "personaDialog",
  "pluginConfigDialog",
  "promoteWorkflowDialog",
  "socialAuthDialog",
  "workflowDialog",
  "pickerDialog",
] as const;

export type DialogId = (typeof DIALOG_IDS)[number];

export const DIALOG_TITLES: Record<DialogId, string> = {
  cmdkDialog: "Command Palette",
  workspaceDialog: "Persona & Projects",
  inviteDialog: "Invite Collaborators",
  accountDialog: "Account, Plan & Quotas",
  notifyDialog: "Notifications",
  assetDialog: "New Creative Asset",
  assetDetailDialog: "Asset Inspector",
  calendarDialog: "Schedule & Publish",
  communityDialog: "Workflow details",
  personaDialog: "Persona Editor",
  pluginConfigDialog: "Configure Plugin",
  promoteWorkflowDialog: "Freeze & Promote Canvas to Closed-Loop Workflow",
  socialAuthDialog: "Connect Social Account",
  workflowDialog: "Create Closed-Loop Workflow",
  pickerDialog: "Select Asset from Library",
};

export const DIALOG_WIDE: Record<DialogId, boolean> = {
  cmdkDialog: true,
  workspaceDialog: false,
  inviteDialog: false,
  accountDialog: false,
  notifyDialog: false,
  assetDialog: false,
  assetDetailDialog: true,
  calendarDialog: false,
  communityDialog: true,
  personaDialog: false,
  pluginConfigDialog: false,
  promoteWorkflowDialog: true,
  socialAuthDialog: false,
  workflowDialog: true,
  pickerDialog: true,
};
