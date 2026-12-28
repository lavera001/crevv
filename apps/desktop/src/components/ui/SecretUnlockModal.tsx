import { useEffect, useState, type FormEvent } from "react";
import { BridgeCallError, engineSecretUnlock, mediaSecretUnlock } from "../../bridge";
import { Modal } from "./Modal";

export function SecretUnlockModal({
  engineId,
  targetKind = "engine",
  onUnlocked,
  onCancel,
}: {
  engineId: string | null;
  targetKind?: "engine" | "media";
  onUnlocked: () => void;
  onCancel: () => void;
}) {
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setPassphrase("");
    setError(null);
    setSubmitting(false);
  }, [engineId]);

  if (!engineId) return null;

  const handleClose = () => {
    setPassphrase("");
    setError(null);
    setSubmitting(false);
    onCancel();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passphrase) {
      setError("请输入本地口令");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (targetKind === "media") {
        await mediaSecretUnlock({ provider_id: engineId, passphrase });
      } else {
        await engineSecretUnlock({ engine_id: engineId, passphrase });
      }
      setPassphrase("");
      setSubmitting(false);
      onUnlocked();
    } catch (err) {
      setPassphrase("");
      setSubmitting(false);
      if (err instanceof BridgeCallError) {
        setError(err.rawMessage || err.message);
      } else {
        setError("本地口令不正确或密钥文件已损坏，请重试");
      }
    }
  };

  return (
    <Modal
      id="secretUnlockModal"
      title={targetKind === "media" ? `解锁媒体密钥 · ${engineId}` : `解锁 API 密钥 · ${engineId}`}
      onClose={handleClose}
    >
      <form data-testid="secretUnlockModal" className="od-stack" onSubmit={(e) => { void handleSubmit(e); }} style={{ gap: "12px" }}>
        <p className="section-sub" style={{ margin: 0, fontSize: "12.5px" }}>
          应用重启后，本地加密密钥需要口令解锁一次；本次会话解锁后不再重复询问。
        </p>
        <div>
          <label className="field-label" htmlFor="secretUnlockInput">本地口令</label>
          <input
            id="secretUnlockInput"
            data-testid="secretUnlockInput"
            className="input"
            type="password"
            autoComplete="off"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="输入保存 API Key 时设置的本地口令"
            autoFocus
          />
        </div>
        {error ? (
          <div data-testid="secretUnlockError" style={{ fontSize: "12px", color: "var(--red-ink)" }}>
            {error}
          </div>
        ) : null}
        <div className="od-row" style={{ justifyContent: "flex-end", gap: "8px" }}>
          <button
            type="button"
            className="pill-btn pill-outline pill-sm"
            data-testid="secretUnlockCancel"
            onClick={handleClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="submit"
            className="pill-btn pill-dark pill-sm"
            data-testid="secretUnlockSubmit"
            disabled={submitting}
          >
            {submitting ? "解锁中…" : "解锁并生成"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
