/**
 * pluginConfigDialog.tsx — Configure Plugin（施工图 §3 #11；CV-49 D24–D25）
 * 负责：key 绑定（从现有 apiKeys 选择，不写真实凭据）、modeRule、Ping 本地演示反馈、
 * Save Config 写回、Uninstall 直接执行（忠于原型无二次确认）、缺权限引导到 Settings/Models。
 * 不负责：真实 probe / 出网；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { navigateWithStore } from "../navigate";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogNote, DialogSelect, type DialogProps } from "./bits";

const MODE_RULES = [
  { value: "Standard Formatting", label: "Standard Formatting" },
  { value: "Strict Claim Checks", label: "Strict Claim Checks" },
  { value: "Minimal", label: "Minimal" },
];

export function PluginConfigDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const pluginId =
    (typeof payload?.pluginId === "string" ? payload.pluginId : undefined) ?? data.plugins[0]?.id ?? "";
  const plugin = data.plugins.find((p) => p.id === pluginId) ?? data.plugins[0];
  const [keyId, setKeyId] = useState(plugin?.keyId ?? "");
  const [modeRule, setModeRule] = useState(plugin?.modeRule ?? "Standard Formatting");
  const [pingResult, setPingResult] = useState("");

  if (!plugin) {
    return (
      <Modal id="pluginConfigDialog" title={DIALOG_TITLES.pluginConfigDialog} onClose={onClose}>
        <div data-testid="plugin-config-empty">No plugin selected.</div>
      </Modal>
    );
  }

  const save = () => {
    dispatch({ type: "plugin/updateConfig", pluginId: plugin.id, keyId, modeRule });
    onClose();
  };

  const uninstall = () => {
    // 忠于原型 L9427：卸载一步到位，无二次确认。
    dispatch({ type: "plugin/uninstall", pluginId: plugin.id });
    onClose();
  };

  const ping = () => {
    // 本地演示反馈，不出网、不写真实凭据（原型 ping 也是本地随机延迟值）。
    const result = `${12 + Math.floor(Math.random() * 18)}ms · OK`;
    setPingResult(result);
    // CV-75 D25（D-5 选项 A 最小补丁）：原型 :9405-9406 同时写回 p.lastPing。
    dispatch({ type: "plugin/setLastPing", pluginId: plugin.id, lastPing: result });
  };

  const goToKeys = () => {
    onClose();
    // CV-75 D25：原型 :9407 写 settings.section='models' + providerTab='api-providers'。
    dispatch({ type: "settings/setSection", section: "models", providerTab: "api-providers" });
    navigateWithStore(dispatch, "settings");
  };

  return (
    <Modal id="pluginConfigDialog" title={DIALOG_TITLES.pluginConfigDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <div data-testid="plugin-config-name" style={{ fontSize: 14 }}>{plugin.name}</div>
        <DialogSelect
          id="plugin-config-key"
          label="Binding key"
          value={keyId}
          options={[
            { value: "", label: "Not configured" },
            ...(data.settings.apiKeys ?? []).map((k) => ({ value: k.id, label: `${k.name} (${k.mask})` })),
          ]}
          onChange={setKeyId}
        />
        <DialogSelect
          id="plugin-config-mode"
          label="Mode rule"
          value={modeRule}
          options={MODE_RULES}
          onChange={setModeRule}
        />
        {plugin.requiresAccess && !keyId ? (
          <div data-testid="plugin-config-permission" style={{ display: "grid", gap: spacing.sm }}>
            <DialogNote>Add a key with {plugin.requiresAccess} access</DialogNote>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="plugin-config-goto-keys" onClick={goToKeys} style={{ justifySelf: "start" }}>
              Open Settings / Models
            </button>
          </div>
        ) : null}
        <div data-testid="plugin-config-ping-result" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
          {pingResult || `Last ping: ${plugin.lastPing ?? "never"}`}
        </div>
        <DialogNote id="plugin-config-note">Crevv does not download CLIs or create accounts on your behalf.</DialogNote>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          className="pill-btn pill-danger pill-sm"
          data-testid="plugin-uninstall"
          onClick={uninstall}
        >
          Uninstall
        </button>
        <div style={{ display: "flex", gap: spacing.sm }}>
          <button type="button" className="pill-btn pill-light pill-sm" data-testid="plugin-ping" onClick={ping}>
            Ping
          </button>
          <button
            type="button"
            className="pill-btn pill-dark pill-sm"
            data-testid="plugin-save"
            onClick={save}
          >
            Save Config
          </button>
        </div>
      </div>
    </Modal>
  );
}
