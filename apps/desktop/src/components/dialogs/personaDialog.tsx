/**
 * personaDialog.tsx — Persona Editor（施工图 §3 #10；CV-49 D04–D06）
 * 负责：新建/编辑 Persona 六字段受控表单、Save（空名拒绝 + 建/改 + 默认账号）、
 * Delete（>1 守卫、忠于原型直接删除、回落 active 人设并同步 studio 平台）。
 * 不负责：真实保存与 bridge；不负责外壳与关闭路径（Modal）。
 * 存在理由：#newPersonaBtn 与 #editCurrentPersonaBtn 共用一份表单，避免两套字段漂移；
 * 打开后可编辑、可保存、可删除，才满足清单 D04–D06。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { MOCK_DESTINATIONS } from "../../bridge-contract.draft";
import type { Persona } from "../../bridge-contract.draft";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogSelect, type DialogProps } from "./bits";

const COMPLIANCE_OPTIONS = [
  { value: "cn-xhs", label: "Xiaohongshu / CN" },
  { value: "global", label: "Global / general" },
];

/** 与原型 savePersonaModal 的默认账号派生一致：只连 instagram / x。 */
function defaultAccounts(name: string): Persona["accounts"] {
  const accounts: NonNullable<Persona["accounts"]> = {};
  const handle = `@${name.toLowerCase().replace(/\s+/g, "")}`;
  for (const platform of MOCK_DESTINATIONS) {
    accounts[platform.id] = {
      connected: platform.id === "instagram" || platform.id === "x",
      handle,
      followers: "1.0K",
      isDefault: false,
    };
  }
  return accounts;
}

export function PersonaDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const editingId = typeof payload?.editingId === "string" ? payload.editingId : data.activePersonaId;
  const existing = data.personas.find((p) => p.id === editingId);
  const isEdit = Boolean(existing);

  const [name, setName] = useState(existing?.name ?? "");
  const [tagline, setTagline] = useState(existing?.tagline ?? "");
  const [voice, setVoice] = useState(existing?.voice ?? "");
  const [audience, setAudience] = useState(existing?.audience ?? "");
  const [compliance, setCompliance] = useState(existing?.complianceDefault ?? "cn-xhs");
  const [drift, setDrift] = useState((existing?.driftTopics ?? []).join(", "));

  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      dispatch({ type: "ui/toast", text: "Enter a Persona name" });
      return;
    }
    const driftTopics = drift
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const base: Persona = existing ?? {
      id: `per-${Date.now()}`,
      name: trimmed,
      initial: trimmed[0].toUpperCase(),
      voice: "",
      audience: "",
      lockedRules: [],
      accounts: defaultAccounts(trimmed),
    };
    const persona: Persona = {
      ...base,
      name: trimmed,
      initial: trimmed[0].toUpperCase(),
      tagline: tagline || "Creator voice",
      voice: voice || base.voice,
      audience: audience || "General readers",
      complianceDefault: compliance,
      driftTopics,
      tone: base.tone || "Authentic",
    };
    dispatch({ type: "persona/upsert", persona, isNew: !isEdit });
    dispatch({ type: "ui/toast", text: "Saved persona" });
    onClose();
  };

  const remove = () => {
    if (data.personas.length <= 1 || !existing) return;
    const fallback = data.personas.find((p) => p.id !== existing.id)?.id ?? "";
    dispatch({ type: "persona/delete", personaId: existing.id, fallbackId: fallback });
    onClose();
  };

  return (
    <Modal id="personaDialog" title={DIALOG_TITLES.personaDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogInput id="persona-name" label="Name" value={name} onChange={setName} />
        <DialogInput id="persona-tagline" label="Tagline" value={tagline} onChange={setTagline} />
        <DialogInput id="persona-voice" label="Voice & Tone" value={voice} onChange={setVoice} />
        <DialogInput id="persona-audience" label="Target Audience" value={audience} onChange={setAudience} />
        <DialogSelect
          id="persona-compliance"
          label="Default claim-check profile"
          value={compliance}
          options={COMPLIANCE_OPTIONS}
          onChange={setCompliance}
        />
        <DialogInput
          id="persona-rules"
          label="Drift Guard Topics (comma separated)"
          value={drift}
          onChange={setDrift}
        />
        <div data-testid="persona-locked-rules" style={{ color: "var(--ink-muted)", fontSize: 12 }}>
          {(existing?.lockedRules ?? []).join(", ")}
        </div>
      </div>
      <div style={{ display: "flex", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          data-testid="persona-save"
          onClick={save}
          style={{
            border: "none",
            borderRadius: 6,
            padding: `${spacing.sm} ${spacing.lg}`,
            background: "var(--accent)",
            color: "#050505",
            cursor: "pointer",
          }}
        >
          Save persona
        </button>
        {/* 忠于原型 L9177：人设删除一步到位，无二次确认；仅 >1 时显示。 */}
        {isEdit && data.personas.length > 1 ? (
          <button
            type="button"
            data-testid="persona-delete"
            onClick={remove}
            style={{
              border: "1px solid var(--danger)",
              borderRadius: 6,
              padding: `${spacing.sm} ${spacing.lg}`,
              background: "transparent",
              color: "var(--danger)",
              cursor: "pointer",
            }}
          >
            Delete
          </button>
        ) : null}
      </div>
    </Modal>
  );
}
