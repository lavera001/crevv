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

import { useState } from "react";
import { MOCK_CALENDAR, MOCK_WORKBENCH, type LibraryAsset } from "../../bridge-contract.draft";
import { PageStates } from "../ui/PageStates";
import { DialogTrigger } from "../dialogs/Trigger";
import { UiIcon } from "../icons";
import { projectIcon } from "./project";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "素材库加载失败：请重试或重启核心";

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
function assetSchedule(assetId: string, events: typeof MOCK_CALENDAR.events, todayIso: string) {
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
function CardStage({ item, playing = false }: { item: LibraryAsset; playing?: boolean }) {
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
            {idleLbl}
          </span>
        </div>
        <div className="od-row" style={{ gap: "8px" }}>
          <button type="button" className={`pill-btn ${playing ? "pill-sky" : "pill-dark"} pill-sm`} style={{ padding: "7px 11px" }} aria-label={playing ? "Pause audio" : "Preview audio"}>
            <UiIcon name={playing ? "pause" : "play"} size={12} />
          </button>
          <div className="lib-wave-mini" style={{ flex: 1 }}>
            {wave.slice(0, 14).map((v, wi) => (
              <span key={wi} style={{ height: `${Math.max(20, v)}%`, opacity: playing ? (wi <= 0 ? "1" : "0.32") : "0.72" }} />
            ))}
          </div>
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", fontSize: "11px", color: "var(--ink-muted)" }}>
          <span>{item.duration || "0:45"}</span>
          <span>Click Play to audition</span>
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
  const wb = MOCK_WORKBENCH;
  const library = wb.library;
  const cats = ["all", "write", "picture", "video", "audio", "music"];
  const counts: Record<string, number> = { all: library.length };
  cats.slice(1).forEach((c) => {
    counts[c] = library.filter((x) => x.type === c).length;
  });
  const cal = MOCK_CALENDAR;

  const populated = (
    <div className="od-stack lib-shell" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="card lib-mode-card" data-testid="lib-mode-card">
        <div className="seg-tabs">
          <button type="button" className="seg-tab active" data-lib-tab="assets">Assets ({library.length})</button>
          <button type="button" className="seg-tab" data-lib-tab="setups">
            Workflow &amp; adapter setups ({wb.workflows.length + wb.settings.platformClis.length})
          </button>
        </div>
      </div>
      <div className="card lib-toolbar lib-assets-only" data-testid="lib-toolbar">
        <div className="lib-toolbar-row">
          <div className="seg-tabs">
            {cats.map((c) => (
              <button type="button" key={c} className={`seg-tab${(wb.libraryFilter ?? "all") === c ? " active" : ""}`} data-lib-filter={c}>
                {c === "all" ? "All" : typeLabel(c)} ({counts[c]})
              </button>
            ))}
          </div>
          <div className="lib-toolbar-tools">
            <input className="input" id="libSearchInput" type="search" value={wb.librarySearch ?? ""} placeholder="Search assets" style={{ padding: "7px 11px" }} readOnly />
            <select className="select" id="libProjectFilterSelect" aria-label="Filter by project" defaultValue="all">
              <option value="all">All Projects</option>
              {wb.projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
              <option value="unassigned">Unassigned</option>
            </select>
            <select className="select" id="libSortSelect" aria-label="Sort assets" defaultValue="recent">
              <option value="recent">Recent</option>
              <option value="pinned">Pinned First</option>
              <option value="alpha">Title A–Z</option>
              <option value="type">By Modality</option>
            </select>
            <div className="seg-tabs lib-view-toggle" role="group" aria-label="Layout">
              <button type="button" className="seg-tab active" data-lib-view="grid" aria-label="Grid view" title="Grid view">
                <UiIcon name="grid" size={13} />
              </button>
              <button type="button" className="seg-tab" data-lib-view="list" aria-label="List view" title="List view">
                <UiIcon name="rows" size={13} />
              </button>
            </div>
            <button type="button" className="pill-btn pill-outline pill-sm lib-filter-btn" aria-expanded="false" aria-controls="libFilterPanel">
              <UiIcon name="filter" size={12} /> Filters
            </button>
            <button type="button" className="pill-btn pill-light pill-sm" id="libUploadBtn">
              <UiIcon name="upload" size={13} /> Upload
            </button>
            <DialogTrigger id="assetDialog" testid="libNewAssetBtn" className="pill-btn pill-dark pill-sm">
              <UiIcon name="plus" size={13} /> New Asset
            </DialogTrigger>
          </div>
        </div>
        <div className="lib-filter-panel" id="libFilterPanel" hidden>
          <div className="lib-filter-group">
            <span className="lib-filter-label">Status</span>
            <div className="seg-tabs">
              {([["any", "Any"], ["scheduled", "Scheduled"], ["draft", "Draft slots"], ["published", "Published"], ["none", "Unscheduled"]] as const).map(([k, lbl]) => (
                <button type="button" key={k} className={`seg-tab${k === "any" ? " active" : ""}`} style={{ padding: "4px 9px", fontSize: "11.5px" }}>
                  {lbl} ({k === "any" ? library.length : library.filter((it) => assetSchedule(it.id, cal.events, cal.todayIso).kind === k).length})
                </button>
              ))}
            </div>
            <button type="button" className="pill-btn pill-light pill-sm" style={{ marginLeft: "auto" }} aria-pressed="false">
              <UiIcon name="pin" size={12} /> Pinned only
            </button>
          </div>
        </div>
      </div>
      <div className="lib-hint-row lib-assets-only" data-testid="lib-hint-row">
        <span>Drop images, audio, video or text anywhere here to import.</span>
        <button type="button" className="pill-btn pill-light pill-sm">Select visible</button>
      </div>
      <div className="cards-3col lib-assets-only" id="libCardsGrid" data-testid="libCardsGrid">
        {library.map((item, idx) => {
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
                    <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "3px 8px", fontSize: "11px" }} aria-label="Select asset">○</button>
                    <span className="badge-pill badge-neutral">{typeLabel(item.type)}</span>
                    {prj ? (
                      <button type="button" className="badge-pill badge-neutral" style={{ cursor: "pointer", gap: "4px" }}>
                        <UiIcon name={projectIcon(prj)} size={10} /> {prj.name.slice(0, 18)}
                      </button>
                    ) : null}
                    <ScheduleChip sched={sched} />
                  </div>
                  <button type="button" className={`pill-btn ${item.pinned ? "pill-sky" : "pill-light"} pill-sm`} style={{ padding: "3px 8px", fontSize: "11px" }} aria-label="Pin favorite">
                    <UiIcon name="pin" size={11} />
                  </button>
                </div>
                <CardStage item={item} />
                <div>
                  <h3 style={{ fontSize: "15px", fontWeight: 700, cursor: "pointer", lineHeight: 1.3 }}>{item.title}</h3>
                  <div style={{ fontSize: "11px", color: "var(--ink-subtle)", marginTop: "2px" }}>
                    {item.author} · {item.updated}
                  </div>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  {(item.tags || []).slice(0, 3).map((tag) => (
                    <button type="button" key={tag} className="badge-pill badge-neutral" style={{ cursor: "pointer" }}>
                      #{tag.replace(/^#/, "")}
                    </button>
                  ))}
                </div>
              </div>
              <div className="od-row" style={{ justifyContent: "space-between", paddingTop: "8px", borderTop: "1px solid var(--rule-soft)" }}>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  <button type="button" className="pill-btn pill-light pill-sm">Inspect</button>
                  {sched.kind === "none" ? (
                    <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "5px 8px" }} title="Schedule this asset">
                      <UiIcon name="calendar" size={12} />
                    </button>
                  ) : (
                    <button type="button" className={`pill-btn ${sched.kind === "scheduled" ? "pill-sky" : "pill-light"} pill-sm`} style={{ padding: "5px 8px" }} title={`${sched.label} — open in Calendar`}>
                      <UiIcon name="calendar" size={12} />
                    </button>
                  )}
                </div>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  <button type="button" className="pill-btn pill-outline pill-sm">+ Canvas</button>
                  <button type="button" className="pill-btn pill-dark pill-sm">Studio</button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );

  return (
    <PageFrame id="library" title="Library" subtitle="Full-frame assets, live audio audition & multi-asset Studio bundles">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="素材库还是空的，上传文件或新建素材即可开始。"
        emptyBody="当前筛选下没有匹配素材。"
        emptyActions={
          <>
            <ActionButton id="lib-empty-new">新建素材</ActionButton>
            <ActionButton id="lib-reset-filters">清除筛选</ActionButton>
          </>
        }
        skeleton={<SkeletonLibrary />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
