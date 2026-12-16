/**
 * pluginConfigDialog.tsx — Configure Plugin（施工图 §3 #11）
 * 负责：插件 key/命令字段、Ping 按钮与配置入口说明。
 * 不负责：真实 probe、保存与 bridge；不负责外壳与关闭路径。
 * 存在理由：[data-configure-plugin] 与配置后的 Ping 重开共用一份表单。
 */
import { spacing } from "../../tokens";
import { MOCK_PLUGIN } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, DialogNote, type DialogProps } from "./bits";

export function PluginConfigDialog({ onClose }: DialogProps) {
  return (
    <Modal id="pluginConfigDialog" title={DIALOG_TITLES.pluginConfigDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="plugin-config-name" label="Plugin" value={MOCK_PLUGIN.name} />
        <DialogField id="plugin-config-key" label="API key" value="not configured" />
        <DialogNote id="plugin-config-note">Crevv 不代下载 CLI，也不代为创建账号。</DialogNote>
      </div>
      <div style={{ display: "flex", gap: spacing.sm }}>
        <button type="button" data-testid="plugin-ping">Ping</button>
        <button type="button" data-testid="plugin-save">Save</button>
      </div>
    </Modal>
  );
}
