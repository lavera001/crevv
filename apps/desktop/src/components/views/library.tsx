/**
 * library.tsx — Library 页（原型 renderLibrary() 默认态的原样移植）
 *
 * 负责：assets/setups 两枚 tab、分类 seg-tabs 与搜索/项目/排序/视图工具条、
 * Filters 折叠面板（默认收起）、导入提示行、8 张素材卡网格（图 / 视频 / 稿 /
 * 音频 / 乐谱四种卡面），以及三态。
 * 不负责：样式（library.css.ts）；setups tab 内容、真实导入与试听 / bridge；
 * 三态机制、路由与外壳。
 * 存在理由：素材卡是 Studio/Canvas/Calendar 的公共选择器来源，DOM 与类名照搬
 * 原型，皮肤级联才一致。
 * 测试契约保留：lib-mode-card / lib-toolbar / lib-hint-row / libCardsGrid /
 * lib-card-0 / library-skeleton / 空态文案。
 * 数据全部来自 bridge-contract.draft.ts 的 mock（wb.library 8 项 + 日历事件）。
 */

import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { type CalendarEvent, type LibraryAsset } from "../../bridge-contract.draft";
import { createInitialWorkbenchData } from "../state/initial";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
} from "../state/WorkbenchProvider";
import type { WorkbenchAction } from "../state/actions";
import { PageStates } from "../ui/PageStates";
import { DarkSelect } from "../ui/DarkSelect";
import { navigateTo } from "../navigate";
import { DialogTrigger } from "../dialogs/Trigger";
import { UiIcon } from "../icons";
import { projectIcon } from "./project";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";
import { isFileDrag } from "../../fileDropGuard";
import { defaultTitleFromText, listAllDrafts } from "../../lib/draftSync";

const ERROR = "Failed to load library: retry or restart the core";
const IMAGE_RESIZE_THRESHOLD_BYTES = 240_000;
const MAX_IMAGE_DATA_URL_BYTES = 2 * 1024 * 1024;
const IMAGE_TOO_LARGE_NOTICE = "Image is too large to store locally; metadata was imported without a preview.";
const handledLibraryDrops = new WeakSet<Event>();

/// CV-75 L12（D-3 选项 A）：原型 formatSec()（`m:ss`）。
function formatSec(sec: number): string {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/// CV-75 L12：模拟试听步进参数（原型 :8753 setInterval 420ms、step 0..13、>13 停）。
const AUDITION_TICK_MS = 420;
const AUDITION_LAST_STEP = 13;

/// CV-75 L07（D-8 选项 A）：MIME / 扩展名 → LibraryAsset.type（原型 importLocalFilesToLibrary）。
function mimeToAssetType(name: string, mime: string): string {
  const m = String(mime || "");
  const n = String(name || "");
  if (m.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(n)) return "picture";
  if (m.startsWith("video/") || /\.(mp4|mov|webm|m4v|mkv)$/i.test(n)) return "video";
  if (m.startsWith("audio/") || /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(n)) return "audio";
  if (m.startsWith("text/") || /\.(md|txt)$/i.test(n)) return "write";
  return "picture";
}

function isImageFile(file: File): boolean {
  return (
    String(file?.type ?? "").startsWith("image/") ||
    /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(String(file?.name ?? ""))
  );
}

function resizeImageElement(img: HTMLImageElement, maxDim: number, quality: number): { dataUrl: string; w: number; h: number } | null {
  const w0 = img.width || 960;
  const h0 = img.height || 720;
  const scale = Math.min(1, maxDim / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));
  try {
    const cvs = document.createElement("canvas");
    cvs.width = w;
    cvs.height = h;
    const ctx = cvs.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    return { dataUrl: cvs.toDataURL("image/jpeg", quality), w, h };
  } catch {
    return null;
  }
}

function readAndResizeLibraryImage(
  file: File,
  onDone: (result: { dataUrl: string; w: number; h: number } | { tooLarge: true }) => void,
): void {
  if (typeof FileReader === "undefined") return;
  try {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      if (!dataUrl) return;
      if (file.size <= IMAGE_RESIZE_THRESHOLD_BYTES || typeof Image === "undefined") {
        if (dataUrl.length > MAX_IMAGE_DATA_URL_BYTES) {
          onDone({ tooLarge: true });
        } else {
          onDone({ dataUrl, w: 960, h: 720 });
        }
        return;
      }
      const img = new Image();
      img.onload = () => {
        const pass1 = resizeImageElement(img, 960, 0.84);
        if (pass1 && pass1.dataUrl.length <= MAX_IMAGE_DATA_URL_BYTES) {
          onDone(pass1);
          return;
        }
        const pass2 = resizeImageElement(img, 640, 0.6);
        if (pass2 && pass2.dataUrl.length <= MAX_IMAGE_DATA_URL_BYTES) {
          onDone(pass2);
          return;
        }
        if (dataUrl.length <= MAX_IMAGE_DATA_URL_BYTES) {
          onDone({ dataUrl, w: img.width || 960, h: img.height || 720 });
        } else {
          onDone({ tooLarge: true });
        }
      };
      img.onerror = () => {
        if (dataUrl.length > MAX_IMAGE_DATA_URL_BYTES) {
          onDone({ tooLarge: true });
        } else {
          onDone({ dataUrl, w: 960, h: 720 });
        }
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file as unknown as Blob);
  } catch {
    // Environment without readAsDataURL: keep empty imageSrc without crashing.
  }
}

/// CV-75 L07：title 去最后一个扩展名（原型 f.name.replace(/\.[^.]+$/, '')）。
function stripExtension(name: string): string {
  const s = String(name || "");
  const stripped = s.replace(/\.[^.]+$/, "");
  return stripped || s;
}

/// CV-75 L15：LibraryAsset.type → studio/setMode 模式（未知类型回落 write）。
function studioModeOf(type: string): "write" | "picture" | "video" | "audio" | "music" {
  return type === "picture" || type === "video" || type === "audio" || type === "music" || type === "write"
    ? type
    : "write";
}

/// CV-75 L15：LibraryAsset.type → studio 槽位（原型 libToStudio 五类分支）。
function studioSlotOf(type: string): "pic" | "vid" | "aud" | "mus" {
  return type === "video" ? "vid" : type === "audio" ? "aud" : type === "music" ? "mus" : "pic";
}

/// 原型 typeLabel()：资产类型展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

/// 原型 countWords()。
function countWords(text: string): number {
  const s = String(text || "").trim();
  if (!s) return 0;
  return s.split(/\s+/).length;
}

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// 原型 isoDayLabel()：今天 / 明天 / 昨天，否则 'Dec 16' 缩写。
function isoDayLabel(iso: string, todayIso: string): string {
  const t = String(iso || "");
  if (!t) return "";
  const shift = (days: number) => {
    const [y, m, d] = todayIso.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + days);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  };
  if (t === todayIso) return "Today";
  if (t === shift(1)) return "Tomorrow";
  if (t === shift(-1)) return "Yesterday";
  const parts = t.split("-").map(Number);
  if (!parts[0] || !parts[1] || !parts[2]) return t;
  return `${MONTH_ABBR[parts[1] - 1]} ${parts[2]}`;
}

/// 原型 assetSchedule()：资产是否已排期、何时、几个渠道。
function assetSchedule(assetId: string, events: CalendarEvent[], todayIso: string) {
  const evs = events.filter((e) => (e.assetIds || []).indexOf(assetId) >= 0);
  if (!evs.length) return { kind: "none", label: "Not scheduled", channels: 0, total: 0 };
  const byTime = (a: typeof evs[number], b: typeof evs[number]) => ((a.date + (a.time || "")) < (b.date + (b.time || "")) ? -1 : 1);
  const live = evs.filter((e) => e.status === "scheduled").sort(byTime);
  const drafts = evs.filter((e) => e.status === "draft").sort(byTime);
  const published = evs.filter((e) => e.status === "published").sort(byTime);
  const ev = live[0] ?? drafts[0] ?? published[0];
  const kind = live.length ? "scheduled" : drafts.length ? "draft" : "published";
  const day = isoDayLabel(ev.date, todayIso);
  const stamp = kind === "published" ? day : `${day}${ev.time && ev.time !== "Now" ? `, ${ev.time}` : ""}`;
  const label = `${kind === "scheduled" ? "Scheduled" : kind === "draft" ? "Draft slot" : "Published"} · ${stamp}`;
  return { kind, label, channels: (ev.platforms || []).length, total: evs.length };
}

/// 原型 libScheduleChipHtml()：卡面的排期徽章。
function ScheduleChip({ sched }: { sched: ReturnType<typeof assetSchedule> }) {
  const cls = sched.kind === "scheduled" ? "badge-sky" : sched.kind === "draft" ? "badge-amber" : sched.kind === "published" ? "badge-active" : "badge-soon";
  const tip =
    sched.kind === "none"
      ? "No calendar slot yet — use the calendar button to add one"
      : `${sched.label} · ${sched.channels} channel${sched.channels === 1 ? "" : "s"}${sched.total > 1 ? ` · ${sched.total} slots` : ""}`;
  return (
    <span className={`badge-pill ${cls}`} style={{ fontSize: "10px", gap: "4px", whiteSpace: "nowrap", maxWidth: "100%" }} title={tip}>
      {sched.kind !== "none" ? <UiIcon name="calendar" size={10} /> : null}
      <span className="od-truncate">{sched.label}</span>
    </span>
  );
}

/// 原型 buildLibraryCardsHtml() 的三种卡面。媒体加载失败回退贴原型脚本行为
/// （L2972 全局 error → img.img-missing + 宿主 media-missing）：stock 相对路径
/// 在本应用内天然 404，落点即原型回退后的空炭底画布形态。
function CardStage({ item, playing = false, step = 0, onPlayToggle }: { item: LibraryAsset; playing?: boolean; step?: number; onPlayToggle?: (id: string) => void }) {
  const [missing, setMissing] = useState(false);
  if (item.imageSrc) {
    return (
      <div className={`lib-media-box${missing ? " media-missing" : ""}`}>
        <img
          src={item.imageSrc}
          width={item.w || 900}
          height={item.h || 600}
          alt={item.alt || item.title}
          className={missing ? "img-missing" : undefined}
          onError={() => setMissing(true)}
        />
        {item.type === "video" ? (
          <span className="lib-video-badge">
            <UiIcon name="play" size={10} /> {item.duration || "0:28"}
          </span>
        ) : null}
      </div>
    );
  }
  if (item.type === "audio" || item.type === "music") {
    const idleLbl = item.bpm ? `${item.bpm} BPM · ${item.mood || "Stem"}` : item.voicePreset || "-16 LUFS";
    const wave = item.waveform ?? [30, 52, 74, 42, 86, 62, 48, 88, 68, 54, 80, 46];
    return (
      <div className="lib-audio-stage">
        <div className="od-row" style={{ justifyContent: "space-between" }}>
          <span className="badge-pill badge-sky" style={{ fontSize: "10.5px" }}>{item.type === "music" ? "Score Stem" : "Voiceover"}</span>
          <span className="lib-audition-status" data-idle={idleLbl} style={{ fontFamily: "var(--font-mono)", fontSize: "10.5px", color: "var(--sky-ink)" }}>
            {playing ? `Playing · ${formatSec(step * 2)}` : idleLbl}
          </span>
        </div>
        <div className="od-row" style={{ gap: "8px" }}>
          {/* CV-50 L12：试听按钮写回顶层 libraryPlayingId（原型 libAuditionId
              单实例语义）；playing 由父层按 id 传入，未接线时按钮静默。 */}
          <button
            type="button"
            className={`pill-btn ${playing ? "pill-sky" : "pill-dark"} pill-sm`}
            style={{ padding: "7px 11px" }}
            aria-label={playing ? "Pause audio" : "Preview audio"}
            data-testid={`libAudition-${item.id}`}
            onClick={onPlayToggle ? () => onPlayToggle(item.id) : undefined}
          >
            <UiIcon name={playing ? "pause" : "play"} size={12} />
          </button>
          <div className="lib-wave-mini" style={{ flex: 1 }}>
            {wave.slice(0, 14).map((v, wi) => (
              <span key={wi} style={{ height: `${Math.max(20, v)}%`, opacity: playing ? (wi <= step ? "1" : "0.32") : "0.72" }} />
            ))}
          </div>
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", fontSize: "11px", color: "var(--ink-muted)" }}>
          <span>{item.duration || "0:45"}</span>
          {/* CV-75 L12（D-3 选项 A）：原型 .lib-audition-status 的播放态文案。 */}
          <span data-testid={`libAuditionStatus-${item.id}`}>{playing ? `Playing · ${formatSec(step * 2)}` : "Click Play to audition"}</span>
        </div>
      </div>
    );
  }
  const wCount = countWords(item.body);
  return (
    <div className="lib-write-stage">
      <div className="od-row" style={{ justifyContent: "space-between" }}>
        <span className="badge-pill badge-neutral" style={{ fontSize: "10px" }}>Editorial Draft</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: "10.5px", color: "var(--ink-subtle)" }}>
          {wCount}w · {Math.max(1, Math.ceil(wCount / 180))}m read
        </span>
      </div>
      <div className="od-clamp-3" style={{ fontSize: "12.5px", color: "var(--ink-ui)", lineHeight: 1.5, whiteSpace: "pre-line" }}>{item.body}</div>
      <div style={{ fontSize: "11px", color: "var(--sky-ink)", fontWeight: 600 }}>Inspect or load into Studio ›</div>
    </div>
  );
}

function SkeletonLibrary() {
  return (
    <div data-testid="library-skeleton" className="od-stack" style={{ gap: 16 }}>
      <div className="seg-tabs">
        <Block w={120} h={28} />
        <Block w={120} h={28} />
      </div>
      <div className="cards-3col" data-testid="library-skeleton-grid">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} data-testid={`library-skeleton-card-${i}`} className="od-stack" style={{ gap: 8 }}>
            <Block w="100%" h={150} />
            <Block w="70%" h={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function LibraryView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider（纯视觉单测）降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const library = wb.library;
  /// CV-50 L12：试听状态在 store 顶层（libraryPlayingId，单实例）；未接线
  /// （无 Provider）时回退本地 useState，外观零漂移。
  const [localPlayingId, setLocalPlayingId] = useState<string | null>(null);
  const playingId = store ? (store.libraryPlayingId ?? null) : localPlayingId;
  const togglePlaying = (id: string) =>
    store ? act({ type: "library/togglePlaying", assetId: id }) : setLocalPlayingId((cur) => (cur === id ? null : id));
  const [libTab, setLibTab] = useState<"assets" | "setups">("assets");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [scheduleFilter, setScheduleFilter] = useState("any");
  /// CV-75 L05（D-6 选项 A）：排序下拉写回 store.librarySort（原型 #libSortSelect）；
  /// 无 Provider（纯视觉单测）时回落本地 state，外观零漂移。
  const [localSort, setLocalSort] = useState("recent");
  const sortMode = store ? (wb.librarySort ?? "recent") : localSort;
  const changeSort = (next: string) =>
    store ? act({ type: "library/setSort", sort: next }) : setLocalSort(next);
  /// CV-75 L05：视图模式（grid / list）。
  const viewMode = wb.libraryViewMode ?? "grid";
  /// CV-75 L12（D-3 选项 A）：模拟试听步进（原型 libAuditionStep 0..13）。
  const [auditionStep, setAuditionStep] = useState(0);
  const storeRef = useRef(store);
  storeRef.current = store;
  /// CV-75 L09：批量删除 armed 两步（原型 #libBulkDeleteBtn 3.2s 自动复原）。
  const [bulkArmed, setBulkArmed] = useState(false);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const bulkArmTimerRef = useRef<number | null>(null);
  const clearBulkArmTimer = () => {
    if (bulkArmTimerRef.current !== null) window.clearTimeout(bulkArmTimerRef.current);
    bulkArmTimerRef.current = null;
  };
  const cats = ["all", "write", "picture", "video", "audio", "music"];
  const counts: Record<string, number> = { all: library.length };
  cats.slice(1).forEach((c) => {
    counts[c] = library.filter((x) => x.type === c).length;
  });
  const cal = wb.calendar;

  /// CV-50：筛选/搜索写回共享 store 后，卡片区必须随之变化（默认全 all/false 时零漂移）。
  const q = (wb.librarySearch ?? "").trim().toLowerCase();
  const filterMatched = library.filter((item) => {
    if ((wb.libraryFilter ?? "all") !== "all" && item.type !== wb.libraryFilter) return false;
    if (q && !`${item.title} ${item.body} ${(item.tags || []).join(" ")}`.toLowerCase().includes(q)) return false;
    const pf = wb.libraryProjectFilter ?? "all";
    if (pf === "unassigned" ? item.projectId : pf !== "all" && item.projectId !== pf) return false;
    if (wb.libraryPinnedOnly && !item.pinned) return false;
    if ((wb.libraryScheduleFilter ?? "any") !== "any" && assetSchedule(item.id, cal.events, cal.todayIso).kind !== wb.libraryScheduleFilter) return false;
    return true;
  });
  /// CV-75 L05（D-6 选项 A）：排序参与可见列表（原型 :5667-5669，recent 保持原序）。
  const visibleLibrary = (() => {
    if (sortMode === "alpha") return [...filterMatched].sort((a, b) => a.title.localeCompare(b.title));
    if (sortMode === "type") return [...filterMatched].sort((a, b) => String(a.type).localeCompare(String(b.type)));
    if (sortMode === "pinned") return [...filterMatched].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    return filterMatched;
  })();

  /// CV-75 L12（D-3 选项 A）：确定性模拟试听 —— 正在播时每 420ms 步进 0..13，
  /// 超 13 步自动回 idle；切 id / 卸载时清理计时器（INV-75-05）。
  useEffect(() => {
    if (!playingId) {
      setAuditionStep(0);
      return;
    }
    let step = 0;
    setAuditionStep(0);
    const timer = window.setInterval(() => {
      step += 1;
      if (step > AUDITION_LAST_STEP) {
        window.clearInterval(timer);
        setAuditionStep(AUDITION_LAST_STEP);
        if (storeRef.current && dispatch) dispatch({ type: "library/togglePlaying", assetId: playingId });
        else setLocalPlayingId(null);
        return;
      }
      setAuditionStep(step);
    }, AUDITION_TICK_MS);
    return () => window.clearInterval(timer);
  }, [playingId, dispatch]);

  useEffect(() => () => clearBulkArmTimer(), []);

  useEffect(() => {
    if (!dispatch || state !== "populated") return;
    let alive = true;
    void listAllDrafts()
      .then((drafts) => {
        if (!alive || !drafts.length) return;
        const existingIds = new Set((storeRef.current?.library ?? []).map((x) => x.id));
        for (const d of drafts) {
          const libId = `draft-${d.draft_id}`;
          if (existingIds.has(libId)) continue;
          const body = (d.text || d.one_liner || "").trim();
          if (!body) continue;
          dispatch({
            type: "asset/create",
            asset: {
              id: libId,
              title: defaultTitleFromText(body, d.one_liner || d.draft_id),
              type: "write",
              body,
              projectId: storeRef.current?.activeProjectId ?? "",
              author: "Draft",
              updated: "Synced",
              tags: ["draft"],
              pinned: false,
              imageSrc: "",
              w: 0,
              h: 0,
              alt: "",
            },
          });
        }
      })
      .catch(() => {
        // Offline / unmocked bridge: silently skip draft auto-indexing.
      });
    return () => {
      alive = false;
    };
  }, [dispatch, state]);

  /// CV-75 L07（D-8 选项 A）：换文件导入与拖放共用同源（原型 importLocalFilesToLibrary）。
  const importLocalFiles = (files: File[], source: "upload" | "drop") => {
    if (!files.length) return;
    const ts = Date.now();
    files.forEach((file, i) => {
      const name = String(file?.name ?? "");
      if (!name) return;
      const type = mimeToAssetType(name, String(file?.type ?? ""));
      const title = stripExtension(name);
      const id = `lib-${source}-${ts}-${i}`;
      act({
        type: "asset/create",
        asset: {
          id, title, type, body: "", projectId: "", author: "You", updated: "Just now",
          imageSrc: "", w: 0, h: 0, alt: "", tags: [], pinned: false,
        },
      });
      // 文本类读前 2400 字写 body（不写 imageSrc / 不生成 blob:，避免坏档）。
      if (type === "write" && typeof FileReader !== "undefined") {
        try {
          const reader = new FileReader();
          reader.onload = () => {
            const text = String(reader.result ?? "").trim();
            if (text) act({ type: "asset/update", assetId: id, patch: { body: text.slice(0, 2400) } });
          };
          reader.readAsText(file as unknown as Blob);
        } catch {
          // 环境无 readAsText：保持空 body，不崩。
        }
      } else if (type === "picture" && isImageFile(file)) {
        readAndResizeLibraryImage(file, (result) => {
          if ("tooLarge" in result) {
            act({ type: "ui/toast", text: IMAGE_TOO_LARGE_NOTICE });
            return;
          }
          act({
            type: "asset/update",
            assetId: id,
            patch: { imageSrc: result.dataUrl, w: result.w, h: result.h, alt: name },
          });
        });
      }
    });
    act({ type: "ui/toast", text: `Imported ${files.length} file(s) to Library` });
  };

  const importLocalFilesRef = useRef(importLocalFiles);
  importLocalFilesRef.current = importLocalFiles;

  useEffect(() => {
    const isLibraryVisible = () => {
      const el = document.querySelector('[data-testid="page-library"]') as HTMLElement | null;
      return Boolean(el && !el.hidden);
    };

    const handleDragEnter = (e: globalThis.DragEvent) => {
      if (!isFileDrag(e) || !isLibraryVisible()) return;
      dragDepthRef.current += 1;
      setIsFileDragOver(true);
    };

    const handleDragOver = (e: globalThis.DragEvent) => {
      if (!isFileDrag(e) || !isLibraryVisible()) return;
      e.preventDefault();
      setIsFileDragOver(true);
    };

    const handleDragLeave = (e: globalThis.DragEvent) => {
      if (!isFileDrag(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0 || !e.relatedTarget) {
        dragDepthRef.current = 0;
        setIsFileDragOver(false);
      }
    };

    const handleDrop = (e: globalThis.DragEvent) => {
      dragDepthRef.current = 0;
      setIsFileDragOver(false);
      if (handledLibraryDrops.has(e)) return;
      if (!isLibraryVisible()) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!isFileDrag(e) && files.length === 0) return;
      e.preventDefault();
      handledLibraryDrops.add(e);
      importLocalFilesRef.current(files, "drop");
    };

    window.addEventListener("dragenter", handleDragEnter);
    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("dragleave", handleDragLeave);
    window.addEventListener("drop", handleDrop);
    return () => {
      window.removeEventListener("dragenter", handleDragEnter);
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("dragleave", handleDragLeave);
      window.removeEventListener("drop", handleDrop);
    };
  }, []);

  /// CV-75 L15（D-9 选项 A）：+Canvas —— 落在 active board（原型 140+offset / 120+offset），
  /// 写回后切页（INV-75-07）。
  const sendToCanvas = (item: LibraryAsset) => {
    const board =
      wb.canvas.boards.find((b) => b.id === wb.canvas.activeBoardId) ??
      wb.canvas.boards[0];
    if (!board) {
      act({ type: "ui/toast", text: "Could not connect: no canvas board found" });
      return;
    }
    act({ type: "canvas/addNodeFromAsset", boardId: board.id, assetId: item.id, nodeId: `node-${Date.now()}`, x: 140, y: 120 });
    act({ type: "canvas/setActiveBoard", boardId: board.id });
    act({ type: "ui/toast", text: `Added to "${board.name}"` });
    act({ type: "nav/set", nav: "canvas" });
    navigateTo("canvas");
  };
  /// CV-75 L15（D-9 选项 A）：+Studio 的落点写回（原型 libToStudio :8874-8885）。
  const applyAssetToStudio = (item: LibraryAsset) => {
    const mode = studioModeOf(item.type);
    if (item.type === "write") act({ type: "studio/setContent", title: item.title, body: item.body });
    act({ type: "asset/toStudio", assetId: item.id, slot: studioSlotOf(item.type) });
    act({ type: "studio/setLayer", layer: mode, value: true });
    return mode;
  };
  const sendToStudio = (item: LibraryAsset) => {
    const mode = applyAssetToStudio(item);
    act({ type: "studio/setMode", mode });
    act({ type: "nav/set", nav: "studio" });
    navigateTo("studio");
  };

  /// CV-75 L09（D-7 选项 A）：批量条四动作（原型 :8766-8810）。
  const selectedIds = wb.librarySelectedIds ?? [];
  const bulkToCanvas = () => {
    const board =
      wb.canvas.boards.find((b) => b.id === wb.canvas.activeBoardId) ??
      wb.canvas.boards[0];
    const ids = [...selectedIds];
    if (!board) {
      act({ type: "ui/toast", text: "Could not connect: no canvas board found" });
      return;
    }
    ids.forEach((id, idx) => {
      act({
        type: "canvas/addNodeFromAsset", boardId: board.id, assetId: id,
        nodeId: `node-bulk-${Date.now()}-${idx}`,
        x: 120 + (idx % 3) * 300, y: 120 + Math.floor(idx / 3) * 240,
      });
    });
    act({ type: "canvas/setActiveBoard", boardId: board.id });
    act({ type: "ui/toast", text: `Added ${ids.length} item(s) to "${board.name}"` });
    act({ type: "library/clearSelection" });
    act({ type: "nav/set", nav: "canvas" });
    navigateTo("canvas");
  };
  const bulkToStudio = () => {
    const items = selectedIds
      .map((id) => library.find((a) => a.id === id))
      .filter(Boolean) as LibraryAsset[];
    if (!items.length) return;
    act({ type: "history/checkpoint", label: "Load Library Bundle" });
    (["write", "picture", "video", "audio", "music"] as const).forEach((layer) =>
      act({ type: "studio/setLayer", layer, value: false }),
    );
    let lastMode: "write" | "picture" | "video" | "audio" | "music" = "write";
    items.forEach((it) => {
      lastMode = applyAssetToStudio(it);
    });
    act({ type: "studio/setMode", mode: lastMode });
    act({ type: "library/clearSelection" });
    act({ type: "nav/set", nav: "studio" });
    navigateTo("studio");
  };
  const bulkDeleteClick = () => {
    if (!bulkArmed) {
      setBulkArmed(true);
      clearBulkArmTimer();
      bulkArmTimerRef.current = window.setTimeout(() => {
        setBulkArmed(false);
        bulkArmTimerRef.current = null;
      }, 3200);
      return;
    }
    clearBulkArmTimer();
    setBulkArmed(false);
    act({ type: "library/bulkDelete", ids: [...selectedIds] });
  };

  const populated = (
    <div className="od-stack lib-shell" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="card lib-mode-card" data-testid="lib-mode-card">
        <div className="seg-tabs">
          <button type="button" className={`seg-tab${libTab === "assets" ? " active" : ""}`} data-lib-tab="assets" onClick={() => setLibTab("assets")}>Assets ({library.length})</button>
          <button type="button" className={`seg-tab${libTab === "setups" ? " active" : ""}`} data-lib-tab="setups" onClick={() => setLibTab("setups")}>
            Workflow &amp; adapter setups ({wb.workflows.length + wb.settings.platformClis.length})
          </button>
        </div>
      </div>
      <div className="card lib-toolbar lib-assets-only" data-testid="lib-toolbar">
        <div className="lib-toolbar-row">
          <div className="seg-tabs">
            {cats.map((c) => (
              <button type="button" key={c} className={`seg-tab${(wb.libraryFilter ?? "all") === c ? " active" : ""}`} data-lib-filter={c} onClick={() => act({ type: "library/setFilter", key: "type", value: c })}>
                {c === "all" ? "All" : typeLabel(c)} ({counts[c]})
              </button>
            ))}
          </div>
          <div className="lib-toolbar-tools">
            <input className="input" id="libSearchInput" type="search" value={wb.librarySearch ?? ""} placeholder="Search assets" style={{ padding: "7px 11px" }} data-testid="libSearchInput" onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "library/setSearch", text: e.target.value })} />
            <DarkSelect className="select" id="libProjectFilterSelect" aria-label="Filter by project" value={wb.libraryProjectFilter ?? "all"} data-testid="libProjectFilterSelect" onChange={(e: ChangeEvent<HTMLSelectElement>) => act({ type: "library/setProjectFilter", projectId: e.target.value })}>
              <option value="all">All Projects</option>
              {wb.projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
              <option value="unassigned">Unassigned</option>
            </DarkSelect>
            <DarkSelect className="select" id="libSortSelect" aria-label="Sort assets" value={sortMode} data-testid="libSortSelect" onChange={(e: ChangeEvent<HTMLSelectElement>) => changeSort(e.target.value)}>
              <option value="recent">Recent</option>
              <option value="pinned">Pinned First</option>
              <option value="alpha">Title A–Z</option>
              <option value="type">By Modality</option>
            </DarkSelect>
            <div className="seg-tabs lib-view-toggle" role="group" aria-label="Layout">
              <button type="button" className={`seg-tab${wb.libraryViewMode === "grid" ? " active" : ""}`} data-lib-view="grid" data-testid="libViewGrid" aria-label="Grid view" title="Grid view" onClick={() => act({ type: "library/setViewMode", mode: "grid" })}>
                <UiIcon name="grid" size={13} />
              </button>
              <button type="button" className={`seg-tab${wb.libraryViewMode === "list" ? " active" : ""}`} data-lib-view="list" data-testid="libViewList" aria-label="List view" title="List view" onClick={() => act({ type: "library/setViewMode", mode: "list" })}>
                <UiIcon name="rows" size={13} />
              </button>
            </div>
            <button type="button" className="pill-btn pill-outline pill-sm lib-filter-btn" aria-expanded={filtersOpen} aria-controls="libFilterPanel" data-testid="libFiltersBtn" onClick={() => setFiltersOpen(!filtersOpen)}>
              <UiIcon name="filter" size={12} /> Filters
            </button>
            <button type="button" className="pill-btn pill-light pill-sm" id="libUploadBtn" data-testid="libUploadBtn" onClick={() => document.getElementById("libLocalFileInput")?.click()}>
              <UiIcon name="upload" size={13} /> Upload
            </button>
            <input type="file" id="libLocalFileInput" data-testid="libLocalFileInput" multiple hidden onChange={(e) => {
              // CV-75 L07（D-8 选项 A）：与拖放共用 importLocalFiles（MIME→type / 去扩展名 / toast）。
              importLocalFiles(Array.from(e.target.files ?? []), "upload");
              e.target.value = "";
            }} />
            <DialogTrigger id="assetDialog" testid="libNewAssetBtn" className="pill-btn pill-dark pill-sm">
              <UiIcon name="plus" size={13} /> New Asset
            </DialogTrigger>
          </div>
        </div>
        <div className="lib-filter-panel" id="libFilterPanel" hidden={!filtersOpen} data-testid="libFilterPanel">
          <div className="lib-filter-group">
            <span className="lib-filter-label">Status</span>
            <div className="seg-tabs">
              {([["any", "Any"], ["scheduled", "Scheduled"], ["draft", "Draft slots"], ["published", "Published"], ["none", "Unscheduled"]] as const).map(([k, lbl]) => (
                <button type="button" key={k} className={`seg-tab${scheduleFilter === k ? " active" : ""}`} style={{ padding: "4px 9px", fontSize: "11.5px" }} data-testid={`libStatusFilter-${k}`} onClick={() => { setScheduleFilter(k); act({ type: "library/setFilter", key: "schedule", value: k }); }}>
                  {lbl} ({k === "any" ? library.length : library.filter((it) => assetSchedule(it.id, cal.events, cal.todayIso).kind === k).length})
                </button>
              ))}
            </div>
            <button type="button" className="pill-btn pill-light pill-sm" style={{ marginLeft: "auto" }} aria-pressed={wb.libraryPinnedOnly ?? false} data-testid="libPinnedOnly" onClick={() => act({ type: "library/setPinnedOnly", value: !wb.libraryPinnedOnly })}>
              <UiIcon name="pin" size={12} /> Pinned only
            </button>
          </div>
        </div>
      </div>
      <div className="lib-hint-row lib-assets-only" data-testid="lib-hint-row" onDragOver={(e: DragEvent<HTMLDivElement>) => e.preventDefault()} onDrop={(e: DragEvent<HTMLDivElement>) => {
        e.preventDefault();
        if (handledLibraryDrops.has(e.nativeEvent)) return;
        handledLibraryDrops.add(e.nativeEvent);
        dragDepthRef.current = 0;
        setIsFileDragOver(false);
        // CV-75 L07（D-8 选项 A）：拖放与上传同源导入。
        importLocalFiles(Array.from(e.dataTransfer?.files ?? []), "drop");
      }}>
        <span>Drop images, audio, video or text anywhere here to import.</span>
        <button type="button" className="pill-btn pill-light pill-sm" data-testid="libSelectVisible" onClick={() => act({ type: "library/selectVisible", ids: visibleLibrary.map((it) => it.id) })}>Select visible</button>
        <button type="button" className="pill-btn pill-light pill-sm" data-testid="libClearSelection" onClick={() => act({ type: "library/clearSelection" })}>Clear selection</button>
      </div>
      {/* CV-75 L09（D-7 选项 A）：原型 :5895-5906 批量条（有选中才渲染）。 */}
      {selectedIds.length > 0 ? (
        <div
          className="card-subtle od-row"
          data-testid="libBulkBar"
          style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", padding: "8px 12px", borderColor: "var(--sky-selected)", background: "var(--sky-soft)" }}
        >
          <strong style={{ fontSize: "12.5px", color: "var(--sky-ink)" }}>{selectedIds.length} asset(s) selected</strong>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="libBulkStudioBtn" onClick={bulkToStudio}>Load into Studio Bundle</button>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="libBulkCanvasBtn" onClick={bulkToCanvas}>Drop All onto Canvas</button>
            <button type="button" className="pill-btn pill-danger pill-sm" data-testid="libBulkDeleteBtn" data-armed={bulkArmed ? "true" : "false"} onClick={bulkDeleteClick}>
              {bulkArmed ? `Confirm (${selectedIds.length})?` : "Delete Selected"}
            </button>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="libBulkClearBtn" onClick={() => { clearBulkArmTimer(); setBulkArmed(false); act({ type: "library/clearSelection" }); }}>Clear</button>
          </div>
        </div>
      ) : null}
      {viewMode === "list" ? (
        <div className="lib-assets-only" id="libCardsGrid" data-testid="libCardsGrid" style={{ display: libTab === "setups" ? "none" : undefined }}>
          <div className="lib-list-stack" data-testid="libListStack">
            {visibleLibrary.map((item, idx) => {
              const prj = item.projectId ? wb.projects.find((p) => p.id === item.projectId) : null;
              const sched = assetSchedule(item.id, cal.events, cal.todayIso);
              const isSelected = Boolean(wb.librarySelectedIds?.includes(item.id));
              return (
                <article key={item.id} className={`card lib-card lib-list-row${isSelected ? " selected-card" : ""}`} data-testid={`lib-card-${idx}`}>
                  <div className="od-row" style={{ gap: "12px", flex: "1 1 320px", minWidth: 0 }}>
                    <button type="button" className={`pill-btn ${isSelected ? "pill-sky" : "pill-light"} pill-sm`} style={{ padding: "3px 8px", fontSize: "11px" }} aria-label="Select asset" data-testid={`libSelect-${item.id}`} onClick={() => act({ type: "library/toggleSelect", assetId: item.id })}>{isSelected ? "✓" : "○"}</button>
                    <span className="badge-pill badge-neutral" style={{ flexShrink: 0 }}>{typeLabel(item.type)}</span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                        <strong
                          style={{ fontSize: "14.5px", cursor: "pointer" }}
                          className="od-truncate"
                          onClick={() => act({ type: "ui/openDialog", id: "assetDetailDialog", payload: { assetId: item.id } })}
                        >{item.title}</strong>
                        {prj ? (
                          <button type="button" className="badge-pill badge-sky" style={{ fontSize: "10px", cursor: "pointer" }} data-testid={`libProjectBadge-${item.id}`} onClick={() => act({ type: "library/setProjectFilter", projectId: item.projectId! })}>
                            <UiIcon name={projectIcon(prj)} size={10} /> {prj.name.slice(0, 18)}
                          </button>
                        ) : null}
                        {item.pinned ? <span className="badge-pill badge-amber" style={{ fontSize: "10px" }}>Pinned</span> : null}
                        <ScheduleChip sched={sched} />
                      </div>
                      <div className="od-truncate" style={{ fontSize: "12px", color: "var(--ink-muted)" }}>{item.author} · {item.updated}</div>
                    </div>
                  </div>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                    <button type="button" className={`pill-btn ${item.pinned ? "pill-sky" : "pill-light"} pill-sm`} aria-label="Pin favorite" data-testid={`libPin-${item.id}`} onClick={() => act({ type: "library/togglePin", assetId: item.id })}>
                      <UiIcon name="pin" size={11} />
                    </button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`libInspect-${item.id}`} onClick={() => act({ type: "ui/openDialog", id: "assetDetailDialog", payload: { assetId: item.id } })}>Inspect</button>
                    <button type="button" className={`pill-btn ${sched.kind === "scheduled" ? "pill-sky" : "pill-light"} pill-sm`} title={sched.kind === "none" ? "Schedule this asset" : `${sched.label} — open in Calendar`} data-testid={`libSchedule-${item.id}`} onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { assetId: item.id } })}>
                      <UiIcon name="calendar" size={12} /> {sched.kind === "none" ? "" : "Open slot"}
                    </button>
                    <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`libCanvas-${item.id}`} onClick={() => sendToCanvas(item)}>+ Canvas</button>
                    <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`libStudio-${item.id}`} onClick={() => sendToStudio(item)}>Studio</button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      ) : (
      <div className="cards-3col lib-assets-only" id="libCardsGrid" data-testid="libCardsGrid" style={{ display: libTab === "setups" ? "none" : undefined }}>
        {visibleLibrary.map((item, idx) => {
          const prj = item.projectId ? wb.projects.find((p) => p.id === item.projectId) : null;
          const sched = assetSchedule(item.id, cal.events, cal.todayIso);
          return (
            <article
              key={item.id}
              className="card lib-card od-stack"
              style={{ "--od-gap": "10px", justifyContent: "space-between" } as React.CSSProperties}
              data-testid={`lib-card-${idx}`}
            >
              <div className="od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties}>
                <div className="od-row" style={{ justifyContent: "space-between", gap: "6px" }}>
                  <div className="od-cluster" style={{ "--od-gap": "5px", flexWrap: "wrap", minWidth: 0 } as React.CSSProperties}>
                    <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "3px 8px", fontSize: "11px" }} aria-label="Select asset" data-testid={`libSelect-${item.id}`} onClick={() => act({ type: "library/toggleSelect", assetId: item.id })}>{wb.librarySelectedIds?.includes(item.id) ? "●" : "○"}</button>
                    <span className="badge-pill badge-neutral">{typeLabel(item.type)}</span>
                    {prj ? (
                  <button type="button" className="badge-pill badge-neutral" style={{ cursor: "pointer" }} data-testid={`libProjectBadge-${item.id}`} onClick={() => act({ type: "library/setProjectFilter", projectId: item.projectId! })}>
                    <UiIcon name={projectIcon(prj)} size={10} /> {prj.name.slice(0, 18)}
                  </button>
                    ) : null}
                    <ScheduleChip sched={sched} />
                  </div>
                  <button type="button" className={`pill-btn ${item.pinned ? "pill-sky" : "pill-light"} pill-sm`} style={{ padding: "3px 8px", fontSize: "11px" }} aria-label="Pin favorite" data-testid={`libPin-${item.id}`} onClick={() => act({ type: "library/togglePin", assetId: item.id })}>
                    <UiIcon name="pin" size={11} />
                  </button>
                </div>
                <CardStage item={item} playing={playingId === item.id} step={playingId === item.id ? auditionStep : 0} onPlayToggle={togglePlaying} />
                <div>
                  <h3
                    style={{ fontSize: "15px", fontWeight: 700, cursor: "pointer", lineHeight: 1.3 }}
                    onClick={() => act({ type: "ui/openDialog", id: "assetDetailDialog", payload: { assetId: item.id } })}
                  >{item.title}</h3>
                  <div style={{ fontSize: "11px", color: "var(--ink-subtle)", marginTop: "2px" }}>
                    {item.author} · {item.updated}
                  </div>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  {(item.tags || []).slice(0, 3).map((tag) => (
                    <button type="button" key={tag} className="badge-pill badge-neutral" style={{ cursor: "pointer" }} data-testid={`libTag-${item.id}-${tag}`} onClick={() => act({ type: "library/setSearch", text: tag })}>
                      #{tag.replace(/^#/, "")}
                    </button>
                  ))}
                </div>
              </div>
              <div className="od-row" style={{ justifyContent: "space-between", paddingTop: "8px", borderTop: "1px solid var(--rule-soft)" }}>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid={`libInspect-${item.id}`} onClick={() => act({ type: "ui/openDialog", id: "assetDetailDialog", payload: { assetId: item.id } })}>Inspect</button>
                  {sched.kind === "none" ? (
                    <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "5px 8px" }} title="Schedule this asset" data-testid={`libSchedule-${item.id}`} onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { assetId: item.id } })}>
                      <UiIcon name="calendar" size={12} />
                    </button>
                  ) : (
                    <button type="button" className={`pill-btn ${sched.kind === "scheduled" ? "pill-sky" : "pill-light"} pill-sm`} style={{ padding: "5px 8px" }} title={`${sched.label} — open in Calendar`} data-testid={`libSchedule-${item.id}`} onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { assetId: item.id } })}>
                      <UiIcon name="calendar" size={12} />
                    </button>
                  )}
                </div>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`libCanvas-${item.id}`} onClick={() => sendToCanvas(item)}>+ Canvas</button>
                  <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`libStudio-${item.id}`} onClick={() => sendToStudio(item)}>Studio</button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
      )}
      {/* CV-50 L16：setups tab 内容面板（原型 L5915 libSetupsGrid + L5796
          buildLibrarySetupsHtml）——workflow 卡（Open workflow / Use as template）
          与平台 CLI 卡。Use as template 走现有 workflow/create 复制语义（原型
          L8765-8773：新 id、": Copy" 后缀、lastRun 归零、awaitingApproval false）。 */}
      {libTab === "setups" ? (
        <div className="cards-3col" id="libSetupsGrid" data-testid="libSetupsGrid">
          {wb.workflows.map((wf) => (
            <article key={wf.id} className="card od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties}>
              <div className="od-row" style={{ justifyContent: "space-between", gap: "8px" }}>
                <span className="badge-pill badge-sky">Workflow setup</span>
                <span className={`badge-pill ${wf.autoApprove ? "badge-amber" : "badge-active"}`}>{wf.autoApprove ? "Auto-approve on" : "Manual approval"}</span>
              </div>
              <strong style={{ fontSize: "14px" }}>{wf.name}</strong>
              <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{wf.steps.length} steps · {wf.schedule}</span>
              <div className="od-row" style={{ justifyContent: "space-between", paddingTop: "8px", borderTop: "1px solid var(--rule-soft)" }}>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid={`libOpenWf-${wf.id}`} onClick={() => { act({ type: "workflow/setActive", workflowId: wf.id }); act({ type: "nav/set", nav: "workflows" }); navigateTo("workflows"); }}>Open workflow</button>
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`libUseTemplate-${wf.id}`} onClick={() => {
                  const copyId = `wf-copy-${Date.now()}`;
                  act({
                    type: "workflow/create",
                    workflow: {
                      ...wf,
                      id: copyId,
                      name: `${wf.name.split(":")[0].trim() || wf.name}: Copy`,
                      lastRun: "Never",
                      lastRunRecord: undefined,
                      approvedAt: undefined,
                      lastRunReceipt: undefined,
                      blockedNoGate: undefined,
                      awaitingApproval: false,
                      steps: wf.steps.map((st, si) => ({ ...st, id: `${copyId}-st-${si}` })),
                    },
                  });
                  act({ type: "nav/set", nav: "workflows" });
                  navigateTo("workflows");
                }}>Use as template</button>
              </div>
            </article>
          ))}
          {wb.settings.platformClis.map((cli) => {
            const isConnectable = cli.destination === "bluesky" || cli.destination === "x";
            const statusLabel = isConnectable ? (cli.status === "connected" ? "Connected" : "") : "Coming soon";
            return (
              <article key={cli.id} className="card od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties}>
                <div className="od-row" style={{ justifyContent: "space-between", gap: "8px" }}>
                  <span className="badge-pill badge-neutral">Adapter setup</span>
                  {statusLabel ? (
                    <span className={`badge-pill ${isConnectable ? "badge-active" : "badge-soon"}`}>{statusLabel}</span>
                  ) : null}
                </div>
                <strong style={{ fontSize: "14px" }}>{cli.name}</strong>
                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{cli.destination}</span>
                <div className="od-row" style={{ paddingTop: "8px", borderTop: "1px solid var(--rule-soft)" }}>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid={`libOpenAdapter-${cli.id}`} onClick={() => { act({ type: "settings/setSection", section: "mcp" }); navigateTo("settings"); }}>Open in Settings</button>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );

  return (
    <PageFrame id="library" title="Library" subtitle="Full-frame assets, live audio audition & multi-asset Studio bundles">
      {isFileDragOver ? (
        <div className="lib-drop-overlay" data-testid="library-drop-overlay" aria-live="polite">
          <div className="lib-drop-overlay-card">
            <UiIcon name="upload" size={20} />
            <strong>Drop files to import into Library</strong>
            <span>Images, audio, video, and text files are supported</span>
          </div>
        </div>
      ) : null}
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="Your library is empty. Upload a file or add an asset to get started."
        emptyBody="No assets match the current filters."
        emptyActions={
          <>
            <ActionButton id="lib-empty-new">New asset</ActionButton>
            <ActionButton id="lib-reset-filters">Clear filters</ActionButton>
          </>
        }
        skeleton={<SkeletonLibrary />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
