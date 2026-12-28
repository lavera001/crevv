/**
 * inviteDialog.tsx — Invite Collaborators（原型 openInviteModal 移植，CV-48）
 *
 * 负责：F02 + F20–F23。Invite Link 卡（readonly 链接 + Copy 按钮 + toast）、
 * 邮箱输入 + Invite 按钮（加入成员列表，role Editor）、Members (n) 列表。
 * 写回走 workbench store（workspace/invite）；toast 走 ui/toast。
 * 不负责：真实邀请发送（本地演示层，与参考一致）；外壳与关闭路径（Modal）。
 * 存在理由：CV-46 盘点时 Email/Role 是展示文字、Send invite 无处理（F02/F21/F22
 * 「静态」）；本版按原型结构与行为重建。
 */

import { useState, type CSSProperties } from "react";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import type { DialogProps } from "./bits";

export function InviteDialog({ onClose }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const [email, setEmail] = useState("");

  const ws = data.workspaces.find((w) => w.id === data.activeWorkspaceId) ?? data.workspaces[0];

  const handleCopy = () => {
    try {
      if (navigator.clipboard) void navigator.clipboard.writeText(ws.inviteCode).catch(() => {});
    } catch {
      // clipboard 不可用（如 jsdom）时静默——与参考的 .catch(() => {}) 一致。
    }
    dispatch({ type: "ui/toast", text: "Copied invite link" });
  };

  const handleSend = () => {
    const trimmed = email.trim();
    if (!trimmed) return;
    dispatch({ type: "workspace/invite", workspaceId: ws.id, email: trimmed });
    setEmail("");
  };

  return (
    <Modal id="inviteDialog" title={DIALOG_TITLES.inviteDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "14px" } as CSSProperties}>
        <div className="card-subtle">
          <div className="field-label">Invite Link</div>
          <div className="od-row">
            <input
              className="input"
              type="text"
              readOnly
              data-testid="invite-link"
              value={ws?.inviteCode ?? ""}
              style={{ fontFamily: "var(--font-mono)" } as CSSProperties}
            />
            <button type="button" className="pill-btn pill-dark pill-sm" id="copyInviteLinkBtn" data-testid="copyInviteLinkBtn" onClick={handleCopy}>
              Copy
            </button>
          </div>
        </div>
        <div className="od-row">
          <input
            className="input"
            id="inviteEmailInput"
            data-testid="inviteEmailInput"
            type="email"
            placeholder="collaborator@studio.co"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <button type="button" className="pill-btn pill-sky pill-sm" id="sendInviteEmailBtn" data-testid="sendInviteEmailBtn" onClick={handleSend}>
            Invite
          </button>
        </div>
        <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
          <div className="field-label">Members ({ws.members.length})</div>
          {ws.members.map((m, index) => (
            <div
              key={`${m.email}-${index}`}
              className="od-row"
              data-testid={`invite-member-${index}`}
              style={{ justifyContent: "space-between", fontSize: 13 } as CSSProperties}
            >
              <span>
                {m.name} ({m.email})
              </span>
              <span className="badge-pill badge-neutral">{m.role}</span>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
