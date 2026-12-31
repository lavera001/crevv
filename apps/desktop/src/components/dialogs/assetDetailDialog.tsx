/**
 * assetDetailDialog.tsx — Asset Inspector（施工图 §3 #7，宽版；CV-49 D18–D19）
 * 负责：素材字段编辑与 Save Changes、Duplicate（深拷贝置顶）、Delete（armed 两步，
 * 原型唯一入栈删除）、Schedule / Drop on Canvas / Open in Studio 委派。
 * 不负责：真实媒体播放与出网；不负责外壳与关闭路径。
 */
import { useState, type CSSProperties } from "react";
import { UiIcon } from "../icons";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { navigateWithStore } from "../navigate";
import { Modal } from "../ui/Modal";
import { DarkSelect } from "../ui/DarkSelect";
import { DIALOG_TITLES } from "./ids";
import { ArmedButton, DialogInput, DialogSelect, type DialogProps } from "./bits";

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
    if (!board) {
      dispatch({ type: "ui/toast", text: "Could not connect: no canvas board found" });
      return;
    }
    dispatch({
      type: "canvas/addNodeFromAsset",
      boardId: board.id,
      assetId: asset.id,
      nodeId: `node-${Date.now()}`,
      x: 240,
      y: 180,
    });
    dispatch({ type: "canvas/setActiveBoard", boardId: board.id });
    dispatch({ type: "ui/toast", text: `Added to "${board.name}"` });
    onClose();
    navigateWithStore(dispatch, "canvas");
  };

  const openInStudio = () => {
    const slotMap: Record<string, "pic" | "vid" | "aud" | "mus"> = {
      picture: "pic", video: "vid", audio: "aud", music: "mus",
    };
    dispatch({ type: "asset/toStudio", assetId: asset.id, slot: slotMap[asset.type] ?? "pic" });
    onClose();
    navigateWithStore(dispatch, "studio");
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
      <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
        <div
          data-testid="asset-detail-meta"
          className="od-row"
          style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}
        >
          <div className="od-cluster">
            <DarkSelect
              id="asset-detail-type"
              data-testid="asset-detail-type"
              className="select"
              aria-label="Asset modality"
              value={type}
              options={TYPE_OPTIONS}
              onChange={(event) => setType(event.target.value)}
              style={{ width: "auto", padding: "4px 9px", fontSize: 12 }}
            />
            {asset.duration ? (
              <span className="badge-pill badge-neutral" style={{ fontFamily: "var(--font-mono)" }}>
                {asset.duration}
              </span>
            ) : null}
            {asset.bpm ? (
              <span className="badge-pill badge-neutral" style={{ fontFamily: "var(--font-mono)" }}>
                {asset.bpm} BPM
              </span>
            ) : null}
          </div>
          <span data-testid="asset-detail-author" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            By {asset.author} · {asset.updated}
          </span>
        </div>

        <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
          {asset.imageSrc ? (
            <img
              data-testid="asset-detail-preview"
              src={asset.imageSrc}
              width={asset.w || 900}
              height={asset.h || 600}
              alt={asset.title}
              className="od-media"
              style={{ maxHeight: 240, objectFit: "contain", borderRadius: 12, background: "var(--ground-subtle)" }}
            />
          ) : (
            <div
              data-testid="asset-detail-preview"
              className="card-subtle"
              style={{ fontSize: 12.5, color: "var(--ink-muted)", whiteSpace: "pre-line", maxHeight: 160, overflowY: "auto" }}
            >
              {asset.body || "No preview media"}
            </div>
          )}
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <span data-testid="asset-replace-status" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
              {replaceName ? `Replaced: ${replaceName}` : "No replacement selected"}
            </span>
            <label
              htmlFor="asset-replace-image"
              className="pill-btn pill-light pill-sm"
              style={{ cursor: "pointer" }}
            >
              <UiIcon name="upload" size={12} /> Replace Image
            </label>
            <input
              id="asset-replace-image"
              data-testid="asset-replace-image"
              type="file"
              accept="image/*"
              hidden
              onChange={(event) => {
                // CV-75 D19（D-12 选项 A）：有 onChange 即改素材（原型 :9812-9817）。
                replaceImage(event.target.files?.[0]);
              }}
            />
          </div>
        </div>

        <DialogInput id="asset-detail-title" label="Title" value={title} onChange={setTitle} />
        <DialogSelect
          id="asset-detail-project"
          label="Linked Project"
          value={projectId}
          options={[{ value: "", label: "No project" }, ...data.projects.map((p) => ({ value: p.id, label: p.name }))]}
          onChange={setProjectId}
        />
        <DialogInput id="asset-detail-body" label="Content / Notes" value={body} onChange={setBody} multiline rows={4} />
        <DialogInput id="asset-detail-tags" label="Tags (comma separated)" value={tags} onChange={setTags} />

        <div
          data-testid="asset-detail-actions"
          className="od-row"
          style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8, paddingTop: 4 }}
        >
          <div className="od-cluster">
            <ArmedButton testId="asset-detail-delete" label="Delete Asset" className="pill-btn pill-danger pill-sm" onArmed={remove} />
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="asset-detail-duplicate" onClick={duplicate}>
              Duplicate
            </button>
          </div>
          <div className="od-cluster">
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="asset-detail-schedule" onClick={schedule}>
              Schedule
            </button>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="asset-detail-drop-canvas" onClick={dropOnCanvas}>
              Drop on Canvas
            </button>
            <button type="button" className="pill-btn pill-sky pill-sm" data-testid="asset-detail-open-studio" onClick={openInStudio}>
              Open in Studio
            </button>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="asset-detail-save" onClick={save}>
              Save Changes
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
