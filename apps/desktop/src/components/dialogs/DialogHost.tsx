/**
 * DialogHost.tsx — 15 个 dialog 的唯一挂载点与打开入口
 *
 * 负责：保存当前打开的 dialog id，渲染对应 dialog 组件；提供 useOpenDialog()
 * 让 components/ 内的 view / Sidebar / AppWithAuth 只靠 id 打开；⌘/Ctrl+K
 * 打开 cmdkDialog；把 signOut 回调转交给 account dialog。
 * 不负责：App.tsx 外壳与路由（永久冻结）；不负责 dialog body 与关闭路径
 * （各 dialog + Modal）；不负责桥接数据。
 * 存在理由：App.tsx 冻结，dialog 不能在应用根部硬编码；一个 context + 一个
 * 宿主即可让 15 个触发入口与 15 个组件解耦，且测试可逐个从入口打开验证。
 */

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { DIALOG_IDS, type DialogId } from "./ids";
import type { DialogProps } from "./bits";
import { useWorkbenchDispatchOptional, useWorkbenchUiOptional } from "../state/WorkbenchProvider";
import { CmdkDialog } from "./cmdkDialog";
import { WorkspaceDialog } from "./workspaceDialog";
import { InviteDialog } from "./inviteDialog";
import { AccountDialog } from "./accountDialog";
import { NotifyDialog } from "./notifyDialog";
import { AssetDialog } from "./assetDialog";
import { AssetDetailDialog } from "./assetDetailDialog";
import { CalendarDialog } from "./calendarDialog";
import { CommunityDialog } from "./communityDialog";
import { PersonaDialog } from "./personaDialog";
import { PluginConfigDialog } from "./pluginConfigDialog";
import { PromoteWorkflowDialog } from "./promoteWorkflowDialog";
import { SocialAuthDialog } from "./socialAuthDialog";
import { WorkflowDialog } from "./workflowDialog";
import { PickerDialog } from "./pickerDialog";

const COMPONENTS: Record<DialogId, ComponentType<DialogProps>> = {
  cmdkDialog: CmdkDialog,
  workspaceDialog: WorkspaceDialog,
  inviteDialog: InviteDialog,
  accountDialog: AccountDialog,
  notifyDialog: NotifyDialog,
  assetDialog: AssetDialog,
  assetDetailDialog: AssetDetailDialog,
  calendarDialog: CalendarDialog,
  communityDialog: CommunityDialog,
  personaDialog: PersonaDialog,
  pluginConfigDialog: PluginConfigDialog,
  promoteWorkflowDialog: PromoteWorkflowDialog,
  socialAuthDialog: SocialAuthDialog,
  workflowDialog: WorkflowDialog,
  pickerDialog: PickerDialog,
};

const OpenDialogContext = createContext<(id: string) => void>(() => {});

/// components/ 内的触发入口调用它；脱离 DialogHost 渲染时是安全的 no-op。
export function useOpenDialog() {
  return useContext(OpenDialogContext);
}

export function DialogHost({
  children,
  onSignOut,
}: {
  children?: ReactNode;
  onSignOut?: () => void;
}) {
  const [open, setOpen] = useState<DialogId | null>(null);
  const [payload, setPayload] = useState<Record<string, unknown> | undefined>(undefined);
  // CV-49：宿主在 Provider 内时订阅 store 的 ui.openDialog / dialogPayload，
  // 使跨弹窗跳转（asset detail → schedule / plugin → settings 等）携带上下文；
  // 脱离 Provider 独立渲染（单测空态）时降级为本地 state，零回归。
  const storeUi = useWorkbenchUiOptional();
  const storeDispatch = useWorkbenchDispatchOptional();

  useEffect(() => {
    if (!storeUi?.openDialog) return;
    setOpen(storeUi.openDialog);
    setPayload(storeUi.dialogPayload ?? undefined);
  }, [storeUi?.openDialog, storeUi?.dialogPayload]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen("cmdkDialog");
        setPayload(undefined);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  const openById = (id: string) => {
    if ((DIALOG_IDS as readonly string[]).includes(id)) {
      setOpen(id as DialogId);
      setPayload(undefined);
    }
  };
  const close = () => {
    setOpen(null);
    setPayload(undefined);
    // 同步 store，避免 ui.openDialog 残留导致下次打开错弹窗。
    storeDispatch?.({ type: "ui/closeDialog" });
  };
  const Active = open ? COMPONENTS[open] : null;

  return (
    <OpenDialogContext.Provider value={openById}>
      {children}
      {Active ? (
        // payload 变化时强制重挂载：各 dialog 用 useState 从 payload 回填表单，
        // 同一 dialog 带不同 editingId/pluginId 打开必须反映新上下文。
        <Active
          key={`${open}:${payload ? JSON.stringify(payload) : ""}`}
          onClose={close}
          onSignOut={onSignOut}
          onOpenDialog={openById}
          payload={payload}
        />
      ) : null}
    </OpenDialogContext.Provider>
  );
}
