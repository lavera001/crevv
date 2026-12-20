/**
 * assetDetailDialog.tsx — Asset Inspector（施工图 §3 #7，宽版；CV-49 D18–D19）
 * 负责：素材字段编辑与 Save Changes、Duplicate（深拷贝置顶）、Delete（armed 两步，
 * 原型唯一入栈删除）、Schedule / Drop on Canvas / Open in Studio 委派。
 * 不负责：真实媒体播放与出网；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { colors, radius } from "../../tokens";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { ArmedButton, DialogInput, DialogRow, DialogSelect, type DialogProps } from "./bits";

const TYPE_OPTIONS = [
  { value: "write", label: "Draft" },
  { value: "picture", label: "Picture" },
  { value: "video", label: "Video" },
  { value: "audio", label: "Audio" },
  { value: "music", label: "Music" },
];

export function AssetDetailDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const editingId =
    (typeof payload?.assetId === "string" ? payload.assetId : undefined) ??
    (typeof payload?.editingId === "string" ? payload.editingId : undefined) ??
    data.librarySelectedIds[0] ??
    data.library[0]?.id ??
    "";
  const asset = data.library.find((a) => a.id === editingId) ?? data.library[0];
  const [type, setType] = useState(asset?.type ?? "write");
  const [projectId, setProjectId] = useState(asset?.projectId ?? "");
  const [title, setTitle] = useState(asset?.title ?? "");
  const [body, setBody] = useState(asset?.body ?? "");
  const [tags, setTags] = useState((asset?.tags ?? []).join(", "));
  const [replaceName, setReplaceName] = useState("");

  if (!asset) {
    return (
      <Modal id="assetDetailDialog" title={DIALOG_TITLES.assetDetailDialog} wide onClose={onClose}>
        <div data-testid="asset-detail-empty">No asset selected.</div>
      </Modal>
    );
  }

  const save = () => {
    dispatch({
      type: "asset/update",
      assetId: asset.id,
      patch: {
        type,
        projectId,
        title: title.trim() || asset.title,
        body,
        tags: tags.split(",").map((x) => x.trim()).filter(Boolean),
        updated: "Just now",
      },
    });
    dispatch({ type: "ui/toast", text: "Saved asset" });
    onClose();
  };

  const duplicate = () => {
    dispatch({ type: "asset/duplicate", assetId: asset.id, newId: `lib-${Date.now()}` });
    onClose();
  };

  const remove = () => {
    dispatch({ type: "asset/delete", assetId: asset.id });
    dispatch({ type: "ui/toast", text: "Deleted asset" });
    onClose();
  };

  const board = data.canvas.boards.find((b) => b.id === data.canvas.activeBoardId) ?? data.canvas.boards[0];
  const dropOnCanvas = () => {
    if (!board) return;
    dispatch({
      type: "canvas/addNodeFromAsset",
      boardId: board.id,
      assetId: asset.id,
      nodeId: `node-${Date.now()}`,
      x: 240,
      y: 180,
    });
    onClose();
  };

  const openInStudio = () => {
    const slotMap: Record<string, "pic" | "vid" | "aud" | "mus"> = {
      picture: "pic", video: "vid", audio: "aud", music: "mus",
    };
    dispatch({ type: "asset/toStudio", assetId: asset.id, slot: slotMap[asset.type] ?? "pic" });
    dispatch({ type: "nav/set", nav: "studio" });
    onClose();
  };

  const schedule = () => {
    dispatch({ type: "ui/openDialog", id: "calendarDialog", payload: { presetAssetId: asset.id } });
  };

  /// CV-75 D19（D-12 选项 A）：Replace Image 真写回 —— data URL + naturalWidth/Height
  /// 写 imageSrc/w/h + updated='Just now' + toast；非图片 / 空选择 no-op（零网络）。
  const replaceImage = (file: File | undefined | null) => {
    if (!file) return;
    if (!String(file.type || "").startsWith("image/")) return;
    const apply = (url: string, w: number, h: number) => {
      dispatch({
        type: "asset/update",
        assetId: asset.id,
        patch: { imageSrc: url, w, h, updated: "Just now" },
      });
      dispatch({ type: "ui/toast", text: "Replaced asset image" });
      setReplaceName(file.name);
    };
    if (typeof FileReader === "undefined") return;
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result ?? "");
      if (!url) return;
      try {
        const img = new Image();
        img.onload = () => apply(url, img.naturalWidth || img.width || 960, img.naturalHeight || img.height || 720);
        img.onerror = () => apply(url, 960, 720);
        img.src = url;
      } catch {
        apply(url, 960, 720);
      }
    };
    reader.readAsDataURL(file);
  };

  return (
    <Modal id="assetDetailDialog" title={DIALOG_TITLES.assetDetailDialog} wide onClose={onClose}>
      <div
        data-testid="asset-detail-preview"
        style={{ aspectRatio: "16 / 10", background: asset.imageSrc || colors.mediaEmpty, borderRadius: radius.inner }}
      />
      <div data-testid="asset-detail-meta" style={{ display: "grid", gap: spacing.sm, marginTop: spacing.md }}>
        <DialogRow id="asset-detail-author" label="Author" value={asset.author} />
        <DialogRow id="asset-detail-size" label="Size" value={`${asset.w} × ${asset.h}`} />
      </div>
      <div style={{ display: "grid", gap: spacing.md, marginTop: spacing.md }}>
        <DialogSelect id="asset-detail-type" label="Type" value={type} options={TYPE_OPTIONS} onChange={setType} />
        <DialogSelect
          id="asset-detail-project"
          label="Project"
          value={projectId}
          options={data.projects.map((p) => ({ value: p.id, label: p.name }))}
          onChange={setProjectId}
        />
        <DialogInput id="asset-detail-title" label="Title" value={title} onChange={setTitle} />
        <DialogInput id="asset-detail-body" label="Copy / Prompt / Notes" value={body} onChange={setBody} multiline />
        <DialogInput id="asset-detail-tags" label="Tags (comma separated)" value={tags} onChange={setTags} />
        <div style={{ display: "grid", gap: spacing.xs }}>
          <label htmlFor="asset-replace-image" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            Replace Image (local demo only)
          </label>
          <input
            id="asset-replace-image"
            data-testid="asset-replace-image"
            type="file"
            accept="image/*"
            onChange={(event) => {
              // CV-75 D19（D-12 选项 A）：有 onChange 即改素材（原型 :9812-9817）。
              replaceImage(event.target.files?.[0]);
            }}
            style={{ fontSize: 12 }}
          />
          <div data-testid="asset-replace-status" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            {replaceName ? `Replaced: ${replaceName}` : "No replacement selected"}
          </div>
        </div>
      </div>
      <div data-testid="asset-detail-actions" style={{ display: "flex", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.lg }}>
        <button type="button" data-testid="asset-detail-save" onClick={save}>Save Changes</button>
        <button type="button" data-testid="asset-detail-duplicate" onClick={duplicate}>Duplicate</button>
        <ArmedButton testId="asset-detail-delete" label="Delete Asset" onArmed={remove} />
        <button type="button" data-testid="asset-detail-schedule" onClick={schedule}>Schedule</button>
        <button type="button" data-testid="asset-detail-drop-canvas" onClick={dropOnCanvas}>Drop on Canvas</button>
        <button type="button" data-testid="asset-detail-open-studio" onClick={openInStudio}>Open in Studio</button>
      </div>
    </Modal>
  );
}
