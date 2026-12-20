/**
 * historyUi.ts — Undo/Redo 表现层共享 helper（CV-53 P1 A 组）
 *
 * 负责：把 history/undo|redo 的 dispatch 与 ui/toast 反馈打包成一处，供顶栏
 * 按钮与全局快捷键共用；空栈给出原型同款提示。
 * 不负责：reducer 内的快照迁移（reducer.ts 的 history/* 分支不动）、持久化。
 * 存在理由：按钮与热键若各自拼装 toast，反馈语义会分叉（一个有提示一个静默）。
 * 原型对应：performUndo / performRedo（参考原型 L2703–L2745）。
 */

import type { WorkbenchAction } from "./actions";
import { canRedo, canUndo } from "./selectors";
import type { WorkbenchStore } from "./types";

type Dispatch = (action: WorkbenchAction) => void;

/** 撤销一步并 toast；空栈只提示，不改历史栈。 */
export function undoWithToast(store: WorkbenchStore, dispatch: Dispatch): void {
  if (!canUndo(store)) {
    dispatch({ type: "ui/toast", text: "Nothing to undo" });
    return;
  }
  const label = store.past[store.past.length - 1].label;
  dispatch({ type: "history/undo" });
  dispatch({ type: "ui/toast", text: `Undid: ${label}` });
}

/** 重做一步并 toast；空栈只提示，不改历史栈。 */
export function redoWithToast(store: WorkbenchStore, dispatch: Dispatch): void {
  if (!canRedo(store)) {
    dispatch({ type: "ui/toast", text: "Nothing to redo" });
    return;
  }
  const label = store.future[0].label;
  dispatch({ type: "history/redo" });
  dispatch({ type: "ui/toast", text: `Redid: ${label}` });
}
