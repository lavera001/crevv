/**
 * cmdkDialog.tsx — Command Palette（施工图 §3 #1）
 * 负责：命令搜索输入、匹配列表与「No matching commands.」通用空态。
 * 不负责：命令真实执行与 bridge；不负责外壳与关闭路径（Modal）。
 * 存在理由：⌘/Ctrl+K 与侧栏入口共用本 dialog，搜索结果为空需有原型文案。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogEmpty, type DialogProps } from "./bits";

const COMMANDS = ["Open Canvas", "New Asset", "Schedule & Publish", "Connect MCP"];

export function CmdkDialog({ onClose, empty }: DialogProps) {
  const [query, setQuery] = useState("");
  const matches = empty ? [] : COMMANDS.filter((command) => command.toLowerCase().includes(query.toLowerCase()));
  return (
    <Modal id="cmdkDialog" title={DIALOG_TITLES.cmdkDialog} wide onClose={onClose}>
      <input
        data-testid="cmdk-query"
        aria-label="Search commands"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        style={{ width: "100%", boxSizing: "border-box", padding: spacing.md }}
      />
      {matches.length ? (
        <div data-testid="cmdk-results" style={{ display: "grid", gap: spacing.sm }}>
          {matches.map((command) => (
            <div key={command} data-testid={`cmdk-${command}`}>{command}</div>
          ))}
        </div>
      ) : (
        <DialogEmpty id="cmdk-empty">No matching commands.</DialogEmpty>
      )}
    </Modal>
  );
}
