/**
 * pickerDialog.tsx — Select Asset from Library（施工图 §3 #15，宽版；CV-49 D13–D14）
 * 负责：按 payload.pickerTarget 过滤素材、点选后关弹窗并按 target 写回
 * （home 去重附加 / canvas 建节点 / studio-pic 写图库 / vid/aud/mus 写媒体 id）。
 * 不负责：真实文件上传与 bridge；不负责外壳与关闭路径。
 */
import { spacing } from "../../tokens";
import { colors, radius } from "../../tokens";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogEmpty, type DialogProps } from "./bits";

const MODALITY_SLOTS = ["pic", "vid", "aud", "mus"] as const;

export function PickerDialog({ onClose, empty, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const target =
    typeof payload?.pickerTarget === "string" ? payload.pickerTarget : "home";
  const modality = target.startsWith("studio-") ? target.slice(7) : "";
  const board = data.canvas.boards.find((b) => b.id === data.canvas.activeBoardId) ?? data.canvas.boards[0];

  // 原型 openAssetPicker：studio 模式按 modality 过滤；home/canvas 显示全部。
  // studio 模式按 modality 过滤：pickerTarget 用紧凑 slot（pic/vid/aud/mus），
  // 而 LibraryAsset.type 用完整类型（picture/video/audio/music）。
  const typeForSlot: Record<string, string> = {
    pic: "picture", vid: "video", aud: "audio", mus: "music",
  };
  const assets = empty
    ? []
    : typeForSlot[modality]
      ? data.library.filter((asset) => asset.type === typeForSlot[modality])
      : data.library;

  const pick = (assetId: string) => {
    onClose();
    if (target === "home") {
      dispatch({ type: "asset/attachToChat", assetId });
    } else if (target === "canvas") {
      if (!board) return;
      dispatch({
        type: "canvas/addNodeFromAsset",
        boardId: board.id,
        assetId,
        nodeId: `node-${Date.now()}`,
        x: 240,
        y: 180,
      });
    } else if ((MODALITY_SLOTS as readonly string[]).includes(modality)) {
      dispatch({ type: "asset/toStudio", assetId, slot: modality as (typeof MODALITY_SLOTS)[number] });
    }
  };

  return (
    <Modal id="pickerDialog" title={DIALOG_TITLES.pickerDialog} wide onClose={onClose}>
      {assets.length ? (
        <div data-testid="picker-grid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
          {assets.map((asset, i) => (
            <button
              key={asset.id}
              type="button"
              data-testid={`picker-asset-${i}`}
              data-pick-lib-item={asset.id}
              onClick={() => pick(asset.id)}
              style={{
                display: "grid",
                gap: spacing.xs,
                textAlign: "left",
                background: "transparent",
                border: "1px solid transparent",
                borderRadius: radius.inner,
                color: "var(--ink-ui)",
                cursor: "pointer",
              }}
            >
              <div
                style={{ aspectRatio: "16 / 10", background: asset.imageSrc || colors.mediaEmpty, borderRadius: radius.inner }}
              />
              <div style={{ fontSize: 12 }}>{asset.title}</div>
            </button>
          ))}
        </div>
      ) : (
        <DialogEmpty id="picker-empty">素材库为空，请先新建素材</DialogEmpty>
      )}
    </Modal>
  );
}
