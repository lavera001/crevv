/**
 * notifyDialog.tsx — Notifications（原型 openNotifyModal 移植，CV-48）
 *
 * 负责：F04 + F24–F25。右上 "Mark all read"（全部标已读并关弹窗，参考同款
 * 关闭行为）；通知行（未读加粗 + amber 圆点），点行 = 标已读 → 通知带 mode 时
 * 切 Studio 模式 → 跳到通知目标页 → 关弹窗。数据与写回走 workbench store
 * （notification/readAll、notification/read、studio/setMode）+ navigateTo。
 * 不负责：真实通知拉取；外壳与关闭路径（Modal）。
 * 存在理由：CV-46 盘点时只列通知行、无 Mark all read、行不可点（F04/F24/F25）；
 * 本版按原型结构与行为重建。
 */

import { type CSSProperties } from "react";
import { navigateTo } from "../navigate";
import type { PageId } from "../../nav";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import type { StudioMode } from "../state/actions";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import type { DialogProps } from "./bits";

const STUDIO_MODES = ["write", "picture", "video", "audio", "music"] as const;
const isStudioMode = (m: string): m is StudioMode => (STUDIO_MODES as readonly string[]).includes(m);

export function NotifyDialog({ onClose }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();

  const handleOpen = (id: string) => {
    const nt = data.notifications.find((n) => n.id === id);
    if (!nt) return;
    dispatch({ type: "notification/read", id: nt.id });
    // 参考：`if (nt.mode) state.studio.mode = nt.mode`——只认五种模式值。
    if (nt.mode && isStudioMode(nt.mode)) {
      dispatch({ type: "studio/setMode", mode: nt.mode });
    }
    onClose();
    // 参考 setNav(nt.nav || 'home')：无目标页时回 Home。
    navigateTo((nt.nav || "home") as PageId);
  };

  return (
    <Modal id="notifyDialog" title={DIALOG_TITLES.notifyDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
        <div className="od-row" style={{ justifyContent: "flex-end" } as CSSProperties}>
          <button
            type="button"
            className="pill-btn pill-light pill-sm"
            id="markAllNotifyReadBtn"
            data-testid="markAllNotifyReadBtn"
            onClick={() => {
              dispatch({ type: "notification/readAll" });
              onClose();
            }}
          >
            Mark all read
          </button>
        </div>
        {data.notifications.map((n) => (
          <button
            key={n.id}
            type="button"
            className="card-subtle od-row"
            data-testid={`notify-item-${n.id}`}
            data-open-notify={n.id}
            style={{ justifyContent: "space-between", width: "100%", textAlign: "left" } as CSSProperties}
            onClick={() => handleOpen(n.id)}
          >
            <div>
              <div style={{ fontSize: 13, fontWeight: n.unread ? 700 : 500 }}>{n.text}</div>
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{n.time}</div>
            </div>
            {n.unread ? <span className="dot-status dot-amber" /> : null}
          </button>
        ))}
      </div>
    </Modal>
  );
}
