/**
 * localSaveHooks.ts — CV-52 落盘调度（React 接线层）
 *
 * 负责：订阅 store.data 引用变化做 trailing 250ms 防抖自动保存（每次变化
 * 重置计时器，写入时取最新 store ref，不写陈旧值）；把 Save Draft / 关闭
 * flush 接到同一个立即通道；按 data.settings.general.autoSave 判定自动保存
 * 开关（只控自动保存通道）；启动时做一次水合恢复；卸载清 timer 与注册。
 *
 * 不负责：任何序列化/剥离/体积/恢复明细（localSave.ts）；文件 I/O（Rust
 * store）；改变冻结的 WorkbenchProvider 既有 hook 语义；auth 状态。
 *
 * 存在理由：规格 §3.3/§3.4/§8.1 要求 250ms 只约束「store 提交 → 写文件」，
 * 且写文件不得进入点击同步路径；用 Provider 内的一个 null-rendering 组件
 * 承载 hook（照 WorkbenchHotkeys 范式），既拿到 store 又不改冻结的 Provider。
 */

import { useEffect, useRef, useState } from "react";
import {
  consumeSkipNextHydrationWrite,
  isAutoSavePaused,
  isPersistenceSuspended,
  loadWorkbench,
  persistWorkbenchNow,
  registerCancelDebounce,
  registerCloseFlush,
  saveWorkbench,
  setNoticeSink,
} from "./localSave";
import {
  SCHEDULE_SCAN_INTERVAL_MS,
  SCHEDULE_WALL_CLOCK_JUMP_MS,
  consumePostImportScanPending,
  createDefaultSchedulerClock,
  scanDueCalendarEvents,
} from "../../lib/calendarScheduler";
import { workbenchReducer } from "./reducer";
import { useWorkbenchDispatch, useWorkbenchStore } from "./WorkbenchProvider";
import type { WorkbenchAction } from "./actions";
import type { WorkbenchStore } from "./types";

/** 250ms trailing 防抖，锁死不开放配置（规格 §10 P2）。 */
export const LOCAL_SAVE_DEBOUNCE_MS = 250;

// Shared hydration & read-error state so views show loading while workbench.read is in flight
// and distinguish read failure from empty/initial state (without stalling standalone test renders).
export type WorkbenchHydrationStatus = "idle" | "loading" | "hydrated" | "error";

type ReadErrorListener = (error: string | null) => void;
type HydrationListener = (status: WorkbenchHydrationStatus) => void;

let currentReadError: string | null = null;
let currentHydrationStatus: WorkbenchHydrationStatus = "idle";
const readErrorListeners = new Set<ReadErrorListener>();
const hydrationListeners = new Set<HydrationListener>();

function setWorkbenchReadError(err: string | null): void {
  if (currentReadError === err) return;
  currentReadError = err;
  readErrorListeners.forEach((fn) => fn(err));
}

function setWorkbenchHydrationStatus(status: WorkbenchHydrationStatus): void {
  if (currentHydrationStatus === status) return;
  currentHydrationStatus = status;
  hydrationListeners.forEach((fn) => fn(status));
}

export function getWorkbenchReadError(): string | null {
  return currentReadError;
}

export function getWorkbenchHydrationStatus(): WorkbenchHydrationStatus {
  return currentHydrationStatus;
}

export function resetWorkbenchReadErrorForTests(): void {
  setWorkbenchReadError(null);
  setWorkbenchHydrationStatus("idle");
}

export function useWorkbenchReadError(): string | null {
  const [error, setError] = useState<string | null>(() => currentReadError);
  useEffect(() => {
    setError(currentReadError);
    readErrorListeners.add(setError);
    return () => {
      readErrorListeners.delete(setError);
    };
  }, []);
  return error;
}

export function useWorkbenchHydrationStatus(): WorkbenchHydrationStatus {
  const [status, setStatus] = useState<WorkbenchHydrationStatus>(() => currentHydrationStatus);
  useEffect(() => {
    setStatus(currentHydrationStatus);
    hydrationListeners.add(setStatus);
    return () => {
      hydrationListeners.delete(setStatus);
    };
  }, []);
  return status;
}

export async function retryWorkbenchLoad(dispatch: React.Dispatch<WorkbenchAction>): Promise<boolean> {
  setWorkbenchHydrationStatus("loading");
  const result = await loadWorkbench();
  if (result.source === "error") {
    setWorkbenchReadError(result.readError ?? "Unable to read local workbench archive");
    setWorkbenchHydrationStatus("error");
    return false;
  }
  setWorkbenchReadError(null);
  setWorkbenchHydrationStatus("hydrated");
  dispatch({ type: "persist/hydrate", data: result.data });
  if (result.notice) dispatch({ type: "ui/toast", text: result.notice });
  return true;
}

/**
 * 在 <WorkbenchProvider> 内调用一次。返回 void；副作用全部在 effect 内。
 */
export function useLocalSave(): void {
  const store = useWorkbenchStore();
  const dispatch = useWorkbenchDispatch();

  // 最新快照 ref：一键多帧变化时，写盘永远取当前值，不写 timer 建立时的旧值。
  const storeRef = useRef<WorkbenchStore>(store);
  storeRef.current = store;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedRef = useRef(false);
  const skipHydrationWriteRef = useRef(false);
  const prevAutoSaveRef = useRef<boolean | null>(null);

  // 用户可见提示走 store 的 ui/toast（读盘恢复、超限、写失败）。
  useEffect(() => {
    setNoticeSink((text) => dispatch({ type: "ui/toast", text }));
    return () => setNoticeSink(null);
  }, [dispatch]);

  // 立即通道：关闭 flush 与 Save Draft 共用「最新快照 + 直接写」，不受开关控制。
  useEffect(() => {
    const cancelDebounce = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const flush = () => {
      cancelDebounce();
      if (isPersistenceSuspended() || currentReadError !== null) return Promise.resolve(null);
      return saveWorkbench(storeRef.current);
    };
    registerCancelDebounce(cancelDebounce);
    registerCloseFlush(flush);
    return () => {
      registerCancelDebounce(null);
      registerCloseFlush(null);
    };
  }, []);

  // 启动水合：任何坏输入都由 loadWorkbench 吸收，dispatch persist/hydrate
  // 会清空 past/future（undo 不持久化，规格 §2.4）。读取失败不得用 mock 覆盖磁盘。
  useEffect(() => {
    let cancelled = false;
    setWorkbenchHydrationStatus("loading");
    void loadWorkbench().then((result) => {
      if (cancelled) return;
      if (result.source === "error") {
        setWorkbenchReadError(result.readError ?? "Unable to read local workbench archive");
        setWorkbenchHydrationStatus("error");
        return;
      }
      setWorkbenchReadError(null);
      setWorkbenchHydrationStatus("hydrated");
      skipHydrationWriteRef.current = true;
      hydratedRef.current = true;
      pendingStartupScanRef.current = true;
      prevAutoSaveRef.current = result.data.settings.general.autoSave;
      dispatch({ type: "persist/hydrate", data: result.data });
      if (result.notice) dispatch({ type: "ui/toast", text: result.notice });
      // Recover residual transient calendar schedule runs immediately and persist (fail-closed).
      const recoveryNow = new Date().toISOString();
      const recovered = workbenchReducer(
        {
          data: result.data,
          ui: storeRef.current.ui,
          past: [],
          future: [],
          dirty: false,
          hydrated: true,
        },
        { type: "calendar/scheduleRecoverStartup", nowIso: recoveryNow },
      );
      if (recovered.data !== result.data) {
        dispatch({ type: "calendar/scheduleRecoverStartup", nowIso: recoveryNow });
        void persistWorkbenchNow(recovered.data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [dispatch]);

  // Calendar scheduled-execution scanner: starts strictly after loadWorkbench hydration.
  const scanLockRef = useRef(false);
  const lastScanWallMsRef = useRef<number | null>(null);
  const pendingStartupScanRef = useRef(false);
  const runScanRef = useRef<((requestedTrigger: "on_time" | "startup_catch_up") => Promise<void>) | null>(null);
  useEffect(() => {
    const clock = createDefaultSchedulerClock();
    const runScan = async (requestedTrigger: "on_time" | "startup_catch_up") => {
      if (!hydratedRef.current || currentReadError !== null || isPersistenceSuspended()) return;
      if (scanLockRef.current) return;
      const nowMs = clock.nowMs();
      const jumped =
        lastScanWallMsRef.current !== null &&
        nowMs - lastScanWallMsRef.current > SCHEDULE_WALL_CLOCK_JUMP_MS;
      lastScanWallMsRef.current = nowMs;
      const trigger: "on_time" | "startup_catch_up" = jumped ? "startup_catch_up" : requestedTrigger;
      const postImportOnly = consumePostImportScanPending();
      scanLockRef.current = true;
      try {
        const snapshot = storeRef.current.data;
        await scanDueCalendarEvents({
          events: snapshot.calendar.events,
          scheduleRuns: snapshot.calendar.scheduleRuns,
          clock,
          trigger,
          postImportOnly,
          dispatch,
          getLatestEvent: (eventId) =>
            storeRef.current.data.calendar.events.find((ev) => ev.id === eventId),
        });
      } finally {
        scanLockRef.current = false;
      }
    };
    runScanRef.current = runScan;

    const timer = setInterval(() => {
      void runScan("on_time");
    }, SCHEDULE_SCAN_INTERVAL_MS);

    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void runScan("startup_catch_up");
      }
    };
    const onFocus = () => {
      void runScan("startup_catch_up");
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }

    return () => {
      runScanRef.current = null;
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
      }
    };
  }, [dispatch]);

  // 自动保存通道：只在 data 引用变化时排程；ui/dirty 变化不触发写盘。
  useEffect(() => {
    if (!hydratedRef.current || currentReadError !== null) return;
    if (pendingStartupScanRef.current) {
      pendingStartupScanRef.current = false;
      void runScanRef.current?.("startup_catch_up");
    }
    const autoSave = store.data.settings.general.autoSave;
    if (isPersistenceSuspended()) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      prevAutoSaveRef.current = autoSave;
      return;
    }
    const skipHydration = consumeSkipNextHydrationWrite();
    if (skipHydrationWriteRef.current || skipHydration) {
      skipHydrationWriteRef.current = false;
      prevAutoSaveRef.current = autoSave;
      return;
    }
    const prevAutoSave = prevAutoSaveRef.current;
    prevAutoSaveRef.current = autoSave;
    if (prevAutoSave === true && autoSave === false) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      void saveWorkbench(storeRef.current).then((res) => {
        if (res.ok) dispatch({ type: "persist/markSaved" });
      });
      return;
    }
    if (isAutoSavePaused()) return;
    if (!autoSave) return;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void saveWorkbench(storeRef.current).then((res) => {
        if (res.ok) dispatch({ type: "persist/markSaved" });
      });
    }, LOCAL_SAVE_DEBOUNCE_MS);
  }, [store.data, dispatch]);

  // 卸载清理：不留悬挂 timer；注册由各自 effect 的 cleanup 注销。
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );
}

/**
 * 生产挂载组件（照 WorkbenchHotkeys 范式：调 hook + return null）。
 * 由 AppWithAuth 在 <WorkbenchProvider> 内挂载；本组件不放业务逻辑。
 */
export function WorkbenchLocalSave() {
  useLocalSave();
  return null;
}
