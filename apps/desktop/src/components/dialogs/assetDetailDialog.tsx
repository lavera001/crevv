/**
 * assetDetailDialog.tsx — Asset Inspector（施工图 §3 #7，宽版）
 * 负责：素材预览区、元数据行与波形/尺寸信息。
 * 不负责：真实媒体播放、编辑写回与 bridge；不负责外壳与关闭路径。
 * 存在理由：Library 卡片与 Workflow 回执都打开本 dialog，宽版预览尺寸固定。
 */
import { spacing } from "../../tokens";
import { colors, radius } from "../../tokens";
import { MOCK_LIBRARY_ASSET } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

export function AssetDetailDialog({ onClose }: DialogProps) {
  const asset = MOCK_LIBRARY_ASSET;
  return (
    <Modal id="assetDetailDialog" title={DIALOG_TITLES.assetDetailDialog} wide onClose={onClose}>
      <div
        data-testid="asset-detail-preview"
        style={{ aspectRatio: "16 / 10", background: colors.mediaEmpty, borderRadius: radius.inner }}
      />
      <div data-testid="asset-detail-meta" style={{ display: "grid", gap: spacing.sm }}>
        <DialogRow id="asset-detail-title" label="Title" value={asset.title} />
        <DialogRow id="asset-detail-author" label="Author" value={asset.author} />
        <DialogRow id="asset-detail-size" label="Size" value={`${asset.w} × ${asset.h}`} />
        <DialogRow id="asset-detail-tags" label="Tags" value={asset.tags.join(", ")} />
      </div>
    </Modal>
  );
}
