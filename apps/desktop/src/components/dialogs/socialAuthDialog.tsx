/**
 * socialAuthDialog.tsx — Connect Social Account（施工图 §3 #13）
 * 负责：handle / BYO webhook 两种连接分支的字段与连接按钮。
 * 不负责：真实 OAuth、探测与 bridge；不负责外壳与关闭路径。
 * 存在理由：Persona 的 Connect/Manage 入口与 webhook 分支共用本 dialog。
 */
import { spacing } from "../../tokens";
import { MOCK_WORKSPACE } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, DialogNote, type DialogProps } from "./bits";

export function SocialAuthDialog({ onClose }: DialogProps) {
  return (
    <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="social-handle" label="Handle" value={MOCK_WORKSPACE.name} />
        <DialogField id="social-webhook" label="BYO webhook" value="not set" />
        <DialogNote id="social-auth-note">登录必须由你显式点击触发，Crevv 不自动登录。</DialogNote>
      </div>
      <button type="button" data-testid="social-connect">Connect</button>
    </Modal>
  );
}
