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
      setError("Enter your local passphrase");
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
        setError("Incorrect local passphrase or corrupted key file. Please try again");
      }
    }
  };

  return (
    <Modal
      id="secretUnlockModal"
      title={targetKind === "media" ? `Unlock media key · ${engineId}` : `Unlock API key · ${engineId}`}
      onClose={handleClose}
    >
      <form data-testid="secretUnlockModal" className="od-stack" onSubmit={(e) => { void handleSubmit(e); }} style={{ gap: "12px" }}>
        <p className="section-sub" style={{ margin: 0, fontSize: "12.5px" }}>
          After restarting the app, locally encrypted keys must be unlocked once with your passphrase. You will not be prompted again this session.
        </p>
        <div>
          <label className="field-label" htmlFor="secretUnlockInput">Local passphrase</label>
          <input
            id="secretUnlockInput"
            data-testid="secretUnlockInput"
            className="input"
            type="password"
            autoComplete="off"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="Enter the local passphrase used when saving this API key"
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
            Cancel
          </button>
          <button
            type="submit"
            className="pill-btn pill-dark pill-sm"
            data-testid="secretUnlockSubmit"
            disabled={submitting}
          >
            {submitting ? "Unlocking..." : "Unlock & Generate"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
