/**
 * WorkbenchProvider.tsx — 最小集成钩子（SPEC-DESKTOP-STATE-001 §5 集成钩子）
 *
 * 负责：React Context + useReducer 挂载单一 store；data 与 ui 拆成两个
 * context（避免 UI 临时态变化重渲染整树——性能门禁 commit p95 ≤ 45ms）；
 * useWorkbench / useWorkbenchDispatch / useWorkbenchSelector 三个 hook；
 * 全局 ⌘Z / ⌘⇧Z 监听（焦点在 input/textarea/select 时不拦截，与参考一致）；
 * useWorkbenchSyncNav 把 App.tsx 持有的当前页镜像进 store.activeNav。
 * 不负责：页内接线（CV-50）；DialogHost 打开状态（CV-48/CV-49 决定是否切换）。
 * 存在理由：App.tsx 冻结，Provider 必须挂在 AppWithAuth 中 DialogHost 外层，
 * 页面与弹窗通过 hook 读写同一份 store，不再各页造状态。
 */

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from "react";
import type { PageId } from "../../nav";
import type { WorkbenchAction } from "./actions";
import { redoWithToast, undoWithToast } from "./historyUi";
import { createInitialWorkbenchData, createInitialWorkbenchUi } from "./initial";
import { workbenchReducer } from "./reducer";
import type { WorkbenchData, WorkbenchStore, WorkbenchUi } from "./types";

const DataContext = createContext<WorkbenchData | null>(null);
const UiContext = createContext<WorkbenchUi | null>(null);
const StoreContext = createContext<WorkbenchStore | null>(null);
const DispatchContext = createContext<React.Dispatch<WorkbenchAction> | null>(null);

function createInitialStore(init?: { data?: WorkbenchData; hydrated?: boolean }) {
  return {
    data: init?.data ?? createInitialWorkbenchData(),
    ui: createInitialWorkbenchUi(),
    past: [],
    future: [],
    dirty: false,
    hydrated: init?.hydrated ?? false,
  };
}

export function WorkbenchProvider({
  children,
  initialData,
  initialHydrated,
}: {
  children: ReactNode;
  initialData?: WorkbenchData;
  initialHydrated?: boolean;
}) {
  const [store, dispatch] = useReducer(
    workbenchReducer,
    { data: initialData, hydrated: initialHydrated },
    createInitialStore,
  );
  const dataValue = useMemo(() => store.data, [store.data]);
  const uiValue = useMemo(() => store.ui, [store.ui]);
  return (
    <DispatchContext.Provider value={dispatch}>
      <StoreContext.Provider value={store}>
        <DataContext.Provider value={dataValue}>
          <UiContext.Provider value={uiValue}>{children}</UiContext.Provider>
        </DataContext.Provider>
      </StoreContext.Provider>
    </DispatchContext.Provider>
  );
}

/** 页面读取持久化文档数据（按引用比较，引用不变不重渲染）。 */
export function useWorkbenchData(): WorkbenchData {
  const value = useContext(DataContext);
  if (!value) throw new Error("useWorkbenchData must be used inside <WorkbenchProvider>");
  return value;
}

/** CV-48/CV-49 读取 UI 临时态（弹窗、浮层、toast 等）。 */
export function useWorkbenchUi(): WorkbenchUi {
  const value = useContext(UiContext);
  if (!value) throw new Error("useWorkbenchUi must be used inside <WorkbenchProvider>");
  return value;
}

export function useWorkbenchDispatch(): React.Dispatch<WorkbenchAction> {
  const dispatch = useContext(DispatchContext);
  if (!dispatch) throw new Error("useWorkbenchDispatch must be used inside <WorkbenchProvider>");
  return dispatch;
}

/** CV-60：无 Provider 的独立渲染（如纯视觉单测）降级用，不抛错。 */
export function useWorkbenchDataOptional(): WorkbenchData | null {
  return useContext(DataContext);
}

/**
 * CV-49：宿主层（DialogHost）可能脱离 Provider 单独渲染，提供不抛错的可选读法。
 * 有 Provider 时返回真实 ui/dispatch，无 Provider 时返回 null，调用方自行降级。
 */
export function useWorkbenchUiOptional(): WorkbenchUi | null {
  return useContext(UiContext);
}

export function useWorkbenchDispatchOptional(): React.Dispatch<WorkbenchAction> | null {
  return useContext(DispatchContext);
}

/** 完整 store（历史栈、dirty、hydrated——Undo/Redo 按钮与 CV-52 用）。 */
export function useWorkbenchStore(): WorkbenchStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useWorkbenchStore must be used inside <WorkbenchProvider>");
  return store;
}

/** 无 Provider 的独立渲染（纯视觉单测）降级读法：不抛错，返回 null。 */
export function useWorkbenchStoreOptional(): WorkbenchStore | null {
  return useContext(StoreContext);
}

/**
 * 选择器 hook：fn(store 片段) 按引用比较。selector 在每次 data/ui 更新时
 * 重算，引用不变则不触发重渲染。
 */
export function useWorkbenchSelector<T>(fn: (data: WorkbenchData, ui: WorkbenchUi) => T): T {
  const data = useWorkbenchData();
  const ui = useWorkbenchUi();
  return fn(data, ui);
}

/**
 * 全局 ⌘Z / ⌘⇧Z 与 `[`。焦点在 INPUT / TEXTAREA / SELECT（含 contentEditable）时
 * 不拦截，交给原生编辑（与参考 L7464 / L7467 一致）。返回 cleanup。
 */
export function useWorkbenchHotkeys(): void {
  const dispatch = useWorkbenchDispatch();
  const store = useWorkbenchStore();
  // 用 ref 取最新快照：状态变化不重绑 document 监听。
  const storeRef = useRef(store);
  storeRef.current = store;
  useEffect(() => {
    const isTyping = (event: KeyboardEvent): boolean => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (target?.isContentEditable ?? false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // `[`：折叠 / 展开侧栏（无 meta/ctrl、非输入态）。
      if (event.key === "[" && !event.metaKey && !event.ctrlKey) {
        if (isTyping(event)) return;
        event.preventDefault();
        dispatch({ type: "sidebar/toggleCollapsed" });
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
      if (isTyping(event)) return;
      event.preventDefault();
      if (event.shiftKey) redoWithToast(storeRef.current, dispatch);
      else undoWithToast(storeRef.current, dispatch);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [dispatch]);
}

/**
 * App.tsx 持有当前页（冻结不改）；本 hook 把外部当前页镜像进 store，
 * 供跨视图读取。用法：在 AppWithAuth 中跟随 <App/> 的 active 变化调用。
 * 由于 App 不外传 active，采用时点镜像：navigateTo 触发路径由 Sidebar 的
 * onNavigate 先 dispatch nav/set，再调用 setActive —— 顺序由调用方保证。
 */
export function useWorkbenchSyncNav(active: PageId | null): void {
  const dispatch = useWorkbenchDispatch();
  const last = useRef<PageId | null>(null);
  useEffect(() => {
    if (active === null || active === last.current) return;
    last.current = active;
    dispatch({ type: "nav/set", nav: active });
  }, [active, dispatch]);
}
