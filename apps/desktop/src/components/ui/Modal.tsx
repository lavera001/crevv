/**
 * Modal.tsx — 15 个 dialog 共用的模态外壳（施工图 §0.5）
 *
 * 负责：统一的 dialog.modal / modal-wide / modal-head / modal-title /
 * close-x[data-close-dialog] / modal-body 结构与三种关闭路径（点遮罩、点 ×、
 * Esc）；每个具体 dialog 只提供 id / 标题 / body。
 *
 * 不负责：dialog body 的业务字段与提交逻辑（由各 dialog 组件实现）；不负责
 * 开启/关闭的业务状态（调用方决定是否挂载本组件）；不负责页面三态
 * （components/ui/PageStates.tsx）。
 *
 * 存在理由：原型 15 个 <dialog> 共用同一外壳与关闭语义，集中实现可避免某个
 * dialog 漏掉 Esc 或遮罩关闭，也让 1:1 视觉验收只核对一份结构。
 */

import { useEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { colors, fonts, layout, radius, shadow, spacing, type } from "../../tokens";

export interface ModalProps {
  /// 原型 dialog id（如 cmdkDialog），同时用于稳定测试钩子。
  id: string;
  title: string;
  wide?: boolean;
  onClose: () => void;
  children?: ReactNode;
}

const backdropRule = `dialog.modal::backdrop { background: ${colors.modalBackdrop}; }`;

export function Modal({ id, title, wide, onClose, children }: ModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  // 真模态化：浏览器里用 showModal() 才会出现 ::backdrop 与 top-layer。
  // jsdom 未实现 showModal（或实现为抛错）时保留 open 属性，三关闭路径
  // 仍由下面的 click / keydown 处理器覆盖。
  useEffect(() => {
    const node = dialogRef.current;
    if (!node || typeof node.showModal !== "function") return;
    try {
      node.removeAttribute("open");
      node.showModal();
      return () => {
        try {
          node.close();
        } catch {
          // closing an already-closed dialog is harmless
        }
      };
    } catch {
      node.setAttribute("open", "");
      return;
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // 原生 dialog 中点遮罩时 event.target 就是 dialog 本身，点内部则不是。
  const handleClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      open
      className={wide ? "modal modal-wide" : "modal"}
      data-testid={`dialog-${id}`}
      onClick={handleClick}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      style={{
        width: wide ? layout.modalWideWidth : layout.modalWidth,
        maxWidth: "100%",
        padding: 0,
        border: `1px solid ${colors.ruleLight}`,
        borderRadius: radius.card,
        background: colors.surfaceFloat,
        color: colors.inkUi,
        fontFamily: fonts.ui,
        fontSize: type.control,
        boxShadow: shadow.elevated,
      }}
    >
      <style>{backdropRule}</style>
      <div
        className="modal-head"
        data-testid="modal-head"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: spacing["5xl"],
        }}
      >
        <h2 className="modal-title" data-testid="modal-title" style={{ fontSize: type.modalTitle, margin: 0 }}>
          {title}
        </h2>
        <button
          type="button"
          className="close-x"
          data-close-dialog=""
          data-testid="modal-close"
          aria-label="关闭"
          onClick={onClose}
          style={{
            border: "none",
            background: "transparent",
            color: colors.inkMuted,
            cursor: "pointer",
            fontFamily: fonts.ui,
            fontSize: type.body,
          }}
        >
          ×
        </button>
      </div>
      <div className="modal-body" data-testid="modal-body" style={{ padding: spacing["5xl"] }}>
        {children}
      </div>
    </dialog>
  );
}
