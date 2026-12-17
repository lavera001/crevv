/**
 * assetDialog.tsx — New Creative Asset（施工图 §3 #6；CV-49 D16–D17）
 * 负责：modality / project / title / body / tags 受控表单、本地文件选择（仅演示态），
 * Save to Library（空标题拒绝、tag 回落、按 modality 给默认展示字段、新素材置顶）。
 * 不负责：真实上传、出网与 bridge；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import type { LibraryAsset } from "../../bridge-contract.draft";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogSelect, type DialogProps } from "./bits";

const TYPE_LABELS: Record<string, string> = {
  write: "Draft", picture: "Picture", video: "Video", audio: "Audio", music: "Music",
};

export function AssetDialog({ onClose }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const [type, setType] = useState("picture");
  const [projectId, setProjectId] = useState(data.activeProjectId);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [tags, setTags] = useState("");
  const [fileName, setFileName] = useState("");

  const create = () => {
    const trimmed = title.trim();
    if (!trimmed) {
      dispatch({ type: "ui/toast", text: "Enter an asset title" });
      return;
    }
    const parsedTags = tags
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const asset: LibraryAsset = {
      id: `lib-${Date.now()}`,
      projectId,
      type,
      title: trimmed,
      body,
      tags: parsedTags.length ? parsedTags : [TYPE_LABELS[type] ?? type],
      author: "Maya Lin",
      updated: "Just now",
      pinned: false,
      imageSrc: "",
      w: 900,
      h: 600,
      alt: "",
      origin: "creator",
    };
    // 按 modality 给默认展示字段（原型 createNewAssetBtn），不联网。
    if (type === "picture") {
      asset.imageSrc = "assets/stock/studio-picture.jpg";
      asset.w = 1280;
      asset.h = 1280;
    } else if (type === "video") {
      asset.imageSrc = "assets/stock/studio-video.jpg";
      asset.w = 1280;
      asset.h = 914;
      asset.duration = "0:24";
    } else if (type === "audio" || type === "music") {
      asset.duration = "0:45";
      asset.waveform = [30, 56, 74, 48, 86, 68, 52, 90, 72, 54, 80, 44];
    }
    dispatch({ type: "asset/create", asset });
    onClose();
  };

  return (
    <Modal id="assetDialog" title={DIALOG_TITLES.assetDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogSelect
          id="asset-type-select"
          label="Modality"
          value={type}
          options={Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label }))}
          onChange={setType}
        />
        <DialogSelect
          id="asset-project"
          label="Linked Project"
          value={projectId}
          options={data.projects.map((p) => ({ value: p.id, label: p.name }))}
          onChange={setProjectId}
        />
        <DialogInput id="asset-title-input" label="Title" value={title} onChange={setTitle} />
        <DialogInput id="asset-body" label="Copy · Prompt · Notes" value={body} onChange={setBody} multiline />
        <DialogInput id="asset-tags-input" label="Tags (comma separated)" value={tags} onChange={setTags} />
        <div style={{ display: "grid", gap: spacing.xs }}>
          <label htmlFor="asset-file" style={{ color: "var(--ink-muted)", fontSize: 12 }}>
            Choose File (image / video / audio / txt / md)
          </label>
          <input
            id="asset-file"
            data-testid="asset-file"
            type="file"
            accept="image/*,video/*,audio/*,.txt,.md"
            onChange={(event) => setFileName(event.target.files?.[0]?.name ?? "")}
            style={{ fontSize: 12 }}
          />
          <div data-testid="asset-file-status" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            {fileName ? `Selected: ${fileName} (local demo, not uploaded)` : "No file selected"}
          </div>
        </div>
        {/* CV-48 视觉契约：原静态读取钩子保留为镜像。 */}
        <div data-testid="asset-title" hidden>{title}</div>
        <div data-testid="asset-type" hidden>{type}</div>
        <div data-testid="asset-tags" hidden>{tags}</div>
      </div>
      <button
        type="button"
        data-testid="asset-create"
        onClick={create}
        style={{
          marginTop: spacing.lg,
          border: "none",
          borderRadius: 6,
          padding: `${spacing.sm} ${spacing.lg}`,
          background: "var(--accent)",
          color: "#050505",
          cursor: "pointer",
        }}
      >
        Save to Library
      </button>
    </Modal>
  );
}
