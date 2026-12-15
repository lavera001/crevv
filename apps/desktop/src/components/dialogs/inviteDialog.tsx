/**
 * inviteDialog.tsx — Invite Collaborators（施工图 §3 #3）
 * 负责：协作者邮箱/角色字段与邀请按钮的本地视觉。
 * 不负责：真实邀请、网络与 bridge；不负责外壳与关闭路径。
 * 存在理由：侧栏邀请入口与 workspace dialog 的邀请按钮共用本 dialog。
 */
import { spacing } from "../../tokens";
import { MOCK_WORKSPACE } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, DialogRow, type DialogProps } from "./bits";

export function InviteDialog({ onClose }: DialogProps) {
  return (
    <Modal id="inviteDialog" title={DIALOG_TITLES.inviteDialog} onClose={onClose}>
      <DialogRow id="invite-space" label="Space" value={MOCK_WORKSPACE.name} />
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="invite-email" label="Email" value="collaborator@example.invalid" />
        <DialogField id="invite-role" label="Role" value="Editor" />
      </div>
      <button type="button" data-testid="invite-submit">Send invite</button>
    </Modal>
  );
}
