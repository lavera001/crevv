/**
 * accountDialog.tsx — Account, Plan & Quotas（原型 openAccountModal 移植，CV-48）
 *
 * 负责：F26–F27 + F28。Plan/Quota 卡（plan 名、月度配额或本地说明、Active/Local
 * 徽标、quota 进度条）、Display Name / Email 可编辑输入、Sign Out + Save Profile
 * （trim 后写回 auth：空名回落 "Maya Lin"、空邮箱保留旧值、initial 取首字母大写；
 * 写 localStorage 并经 authBus 通知侧栏 / 外壳重读，随后关弹窗）。
 * 不负责：浮层本体（AccountFlyout.tsx）；真实账户接口；外壳与关闭路径（Modal）。
 * 存在理由：CV-46 盘点时四行只读、无 Save 按钮（F26/F27「静态/缺失」）；本版
 * 按原型结构与保存回路重建；退出回路沿用 AuthGate.signOut() + onSignOut。
 */

import { useState, type CSSProperties } from "react";
import { persistAuth, readAuthState } from "../AuthGate";
import { notifyAuthChanged } from "../authBus";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import type { DialogProps } from "./bits";

export function AccountDialog({ onClose, onSignOut }: DialogProps) {
  const auth = readAuthState();
  const user = auth.user;
  const [name, setName] = useState(user.name);
  const [email, setEmail] = useState(user.email);

  const limit = Number(user.quotaLimit) || 0;
  const used = Number(user.quotaUsed) || 0;
  const hasQuota = limit > 0;
  const pct = hasQuota ? Math.min(100, Math.round((used / limit) * 100)) : 0;

  const handleSave = () => {
    const nextName = name.trim() || "Maya Lin";
    persistAuth({
      ...auth,
      user: {
        ...user,
        name: nextName,
        email: email.trim() || user.email,
        initial: nextName[0].toUpperCase(),
      },
    });
    notifyAuthChanged();
    onClose();
  };

  return (
    <Modal id="accountDialog" title={DIALOG_TITLES.accountDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "14px" } as CSSProperties}>
        <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", gap: 8 } as CSSProperties}>
            <div>
              <strong>{user.plan}</strong>
              <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                {hasQuota
                  ? `Monthly studio runs: ${used} / ${limit} (${pct}%)`
                  : "Runs and keys stay on this device — no Crevv quota is applied."}
              </div>
            </div>
            <span className="badge-pill badge-active">{hasQuota ? "Active" : "Local"}</span>
          </div>
          {hasQuota ? (
            <div className="quota-track">
              <div className="quota-fill" style={{ width: `${pct}%` }} />
            </div>
          ) : null}
        </div>

        <div>
          <label className="field-label" htmlFor="accNameInput">
            Display Name
          </label>
          <input
            className="input"
            id="accNameInput"
            data-testid="accNameInput"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="accEmailInput">
            Email
          </label>
          <input
            className="input"
            id="accEmailInput"
            data-testid="accEmailInput"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>

        <div className="od-row" style={{ justifyContent: "space-between" } as CSSProperties}>
          <button
            type="button"
            className="pill-btn pill-danger pill-sm"
            id="accSignOutBtn"
            data-testid="accSignOutBtn"
            onClick={() => onSignOut?.()}
          >
            Sign Out
          </button>
          <button type="button" className="pill-btn pill-dark pill-sm" id="accSaveBtn" data-testid="accSaveBtn" onClick={handleSave}>
            Save Profile
          </button>
        </div>
      </div>
    </Modal>
  );
}
