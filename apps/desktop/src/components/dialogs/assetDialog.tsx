/**
 * assetDialog.tsx — New Creative Asset（施工图 §3 #6）
 * 负责：新建素材的标题/类型/标签字段与创建按钮。
 * 不负责：真实文件上传、存储与 bridge；不负责外壳与关闭路径。
 * 存在理由：Library 工具栏的新建入口复用本 dialog，字段与原型一致。
 */
import { spacing } from "../../tokens";
import { MOCK_LIBRARY_ASSET } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, type DialogProps } from "./bits";

export function AssetDialog({ onClose }: DialogProps) {
  return (
    <Modal id="assetDialog" title={DIALOG_TITLES.assetDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="asset-title" label="Title" value={MOCK_LIBRARY_ASSET.title} />
        <DialogField id="asset-type" label="Type" value={MOCK_LIBRARY_ASSET.type} />
        <DialogField id="asset-tags" label="Tags" value={MOCK_LIBRARY_ASSET.tags.join(", ")} />
      </div>
      <button type="button" data-testid="asset-create">Create asset</button>
    </Modal>
  );
}
