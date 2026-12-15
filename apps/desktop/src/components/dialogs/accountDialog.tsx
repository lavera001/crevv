/**
 * accountDialog.tsx — Account, Plan & Quotas（施工图 §3 #4）
 * 负责：账户/套餐/配额信息行与 #accSignOutBtn 退出回路。
 * 不负责：真实账户接口、票据刷新与 bridge；不负责外壳与关闭路径。
 * 存在理由：原型退出动作在此 dialog 内；批1 临时右上角按钮迁到这里，
 * 复用 AuthGate 已导出的 signOut() 回调。
 */
import { spacing } from "../../tokens";
import { MOCK_AUTH } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

export function AccountDialog({ onClose, onSignOut }: DialogProps) {
  return (
    <Modal id="accountDialog" title={DIALOG_TITLES.accountDialog} onClose={onClose}>
      <div data-testid="account-info" style={{ display: "grid", gap: spacing.sm }}>
        <DialogRow id="account-name" label="Creator" value={MOCK_AUTH.user.name} />
        <DialogRow id="account-email" label="Email" value={MOCK_AUTH.user.email} />
        <DialogRow id="account-plan" label="Plan" value={MOCK_AUTH.user.plan} />
        <DialogRow id="account-quota" label="Quota" value={`${MOCK_AUTH.user.quotaUsed} / ${MOCK_AUTH.user.quotaLimit}`} />
      </div>
      <button
        type="button"
        id="accSignOutBtn"
        data-testid="accSignOutBtn"
        onClick={() => onSignOut?.()}
      >
        Sign out
      </button>
    </Modal>
  );
}
