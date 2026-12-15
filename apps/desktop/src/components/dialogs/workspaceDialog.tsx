/**
 * workspaceDialog.tsx — Spaces & Projects（施工图 §3 #2）
 * 负责：空间/项目列表、「该空间还没有项目」空态与邀请入口。
 * 不负责：空间/项目真实创建与 bridge；不负责外壳与关闭路径。
 * 存在理由：侧栏空间按钮与新建项目按钮都打开本 dialog，空项目必须有文案。
 */
import { spacing } from "../../tokens";
import { MOCK_PROJECT, MOCK_WORKSPACE } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogEmpty, DialogRow, type DialogProps } from "./bits";

export function WorkspaceDialog({ onClose, onOpenDialog, empty }: DialogProps) {
  return (
    <Modal id="workspaceDialog" title={DIALOG_TITLES.workspaceDialog} onClose={onClose}>
      <DialogRow id="workspace-space" label="Space" value={MOCK_WORKSPACE.name} />
      <div data-testid="workspace-projects" style={{ display: "grid", gap: spacing.sm }}>
        {empty ? (
          <DialogEmpty id="workspace-empty-projects">该空间还没有项目。</DialogEmpty>
        ) : (
          <DialogRow id="workspace-project-1" label="Project" value={MOCK_PROJECT.name} />
        )}
      </div>
      <button type="button" data-testid="workspace-invite-btn" onClick={() => onOpenDialog?.("inviteDialog")}>
        邀请协作者
      </button>
    </Modal>
  );
}
