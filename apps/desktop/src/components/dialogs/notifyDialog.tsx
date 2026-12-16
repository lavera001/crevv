/**
 * notifyDialog.tsx — Notifications（施工图 §3 #5）
 * 负责：通知列表（文本/时间/未读标记）的本地视觉。
 * 不负责：真实通知拉取与已读写回、bridge；不负责外壳与关闭路径。
 * 存在理由：顶栏通知按钮复用本 dialog，列表行结构固定避免已读切换抖动。
 */
import { spacing } from "../../tokens";
import { MOCK_CLOSED_LOOP } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

export function NotifyDialog({ onClose }: DialogProps) {
  return (
    <Modal id="notifyDialog" title={DIALOG_TITLES.notifyDialog} onClose={onClose}>
      <div data-testid="notify-list" style={{ display: "grid", gap: spacing.sm }}>
        {MOCK_CLOSED_LOOP.analytics.map((item, index) => (
          <DialogRow key={item.id} id={`notify-${index}`} label={item.title} value={item.applied ? "Applied" : "New"} />
        ))}
      </div>
    </Modal>
  );
}
