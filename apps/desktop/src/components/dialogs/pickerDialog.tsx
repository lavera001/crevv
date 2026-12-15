/**
 * pickerDialog.tsx — Select Asset from Library（施工图 §3 #15，宽版）
 * 负责：素材选择网格与「素材库为空，请先新建素材」通用空态。
 * 不负责：真实素材选择写回与 bridge；不负责外壳与关闭路径。
 * 存在理由：Home/Canvas/Studio 多处素材入口共用本 dialog，空素材必须有原型文案。
 */
import { spacing } from "../../tokens";
import { colors, radius } from "../../tokens";
import { MOCK_LIBRARY_ASSET } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogEmpty, type DialogProps } from "./bits";

export function PickerDialog({ onClose, empty }: DialogProps) {
  return (
    <Modal id="pickerDialog" title={DIALOG_TITLES.pickerDialog} wide onClose={onClose}>
      {empty ? (
        <DialogEmpty id="picker-empty">素材库为空，请先新建素材</DialogEmpty>
      ) : (
        <div data-testid="picker-grid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} data-testid={`picker-asset-${i}`} style={{ display: "grid", gap: spacing.xs }}>
              <div style={{ aspectRatio: "16 / 10", background: colors.mediaEmpty, borderRadius: radius.inner }} />
              <div style={{ fontSize: 12 }}>{i === 0 ? MOCK_LIBRARY_ASSET.title : `Asset ${i + 1}`}</div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
