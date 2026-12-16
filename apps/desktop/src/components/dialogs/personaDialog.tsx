/**
 * personaDialog.tsx — Persona Editor（施工图 §3 #10）
 * 负责：新建/编辑 Persona 共用的名称、voice、受众与锁定规则字段。
 * 不负责：真实保存与 bridge；不负责外壳与关闭路径。
 * 存在理由：#newPersonaBtn 与 #editCurrentPersonaBtn 共用一份表单，避免两套字段漂移。
 */
import { spacing } from "../../tokens";
import { MOCK_PERSONA } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, type DialogProps } from "./bits";

export function PersonaDialog({ onClose }: DialogProps) {
  const persona = MOCK_PERSONA;
  return (
    <Modal id="personaDialog" title={DIALOG_TITLES.personaDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="persona-name" label="Name" value={persona.name} />
        <DialogField id="persona-voice" label="Voice" value={persona.voice} />
        <DialogField id="persona-audience" label="Audience" value={persona.audience} />
        <DialogField id="persona-rules" label="Locked rules" value={persona.lockedRules.join(", ")} />
      </div>
      <button type="button" data-testid="persona-save">Save persona</button>
    </Modal>
  );
}
