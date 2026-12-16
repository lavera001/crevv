/**
 * studio.tsx — Studio 页（原型 renderStudio() 默认态的原样移植）
 *
 * 负责：顶部 mode pills 与动作行、Format/Layers habit 条、左侧 write 舞台
 * （scenario seg-tabs / gen drawer / 标题与正文 / Craft·Clear 行）、右侧
 * Distribute tab（Distribution plan 头、渠道 chips、已选目的地行、Coming soon、
 * auto-approve 与发布动作），以及三态。
 * 不负责：样式（studio.css.ts）；其它 mode（picture/video/audio/music）与右 tab
 * 的非默认渲染、真实的生成 / 发布 / bridge；三态机制、路由与外壳。
 * 存在理由：Studio 默认落在 write + distribute，DOM 与类名照搬原型，皮肤级联才一致。
 * 测试契约保留：studio-mode-pills / studio-habit-bar / studio-grid / studio-seg-tabs /
 * studio-skeleton / 空态文案；触发器：studioScheduleBtn（calendarDialog）、
 * studioPromoteWorkflowBtn（promoteWorkflowDialog）。
 * 数据全部来自 bridge-contract.draft.ts 的 mock。
 */

import { MOCK_CALENDAR, MOCK_DESTINATIONS, MOCK_WORKBENCH } from "../../bridge-contract.draft";
import { PageStates } from "../ui/PageStates";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PLATFORM_SHORT, PlatformMark, UiIcon } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "工作台草稿加载失败：请重试或重启核心";

/// 原型 typeLabel()：Studio 模式的展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

/// 原型 WRITE_SCENARIOS()：write 模式的草稿体裁。
const WRITE_SCENARIOS = [
  { id: "article", label: "Article / Essay" },
  { id: "novel", label: "Novel Chapter" },
  { id: "film-script", label: "Film / Anim Script" },
  { id: "short-video", label: "Short-Video Script" },
];

/// 原型 POST_HABITS()：格式惯性预设。
const POST_HABITS = [
  { id: "text-only", label: "Text only" },
  { id: "text-pics", label: "Text + photos" },
  { id: "text-video", label: "Text + video" },
  { id: "article-media", label: "Article + photos + video" },
  { id: "audio-mix", label: "Audio / music" },
];

/// 原型 countWords()。
function countWords(text: string): number {
  const s = String(text || "").trim();
  if (!s) return 0;
  return s.split(/\s+/).length;
}

/// 原型 resolvePostHabit()：按 bundleLayers 精确匹配惯性预设。
function resolvePostHabit(layers: Record<string, boolean>): string {
  const hit = POST_HABITS.find((hb) => {
    const l = LAYER_IDS.map((id) => (HABIT_LAYERS[hb.id] as Record<string, boolean> | undefined)?.[id]);
    return LAYER_IDS.every((id, i) => l[i] === Boolean(layers[id]));
  });
  return hit?.id ?? "custom";
}

const LAYER_IDS = ["write", "picture", "video", "audio", "music"];
const HABIT_LAYERS: Record<string, Record<string, boolean>> = {
  "text-only": { write: true, picture: false, video: false, audio: false, music: false },
  "text-pics": { write: true, picture: true, video: false, audio: false, music: false },
  "text-video": { write: true, picture: false, video: true, audio: false, music: true },
  "article-media": { write: true, picture: true, video: true, audio: false, music: true },
  "audio-mix": { write: true, picture: false, video: false, audio: true, music: true },
};

/// 原型 renderPlatformIcon()/分发行的平台名（PLATFORM_NAME 已对齐原型 PLATFORMS 全表）。
const PLATFORM_TITLE = PLATFORM_NAME;

/// 原型 fmtChevron：habit chip / Craft 按钮的下拉箭头（内联 svg，10/11px 两档）。
function Chevron({ size, rotated = false }: { size: number; rotated?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ marginLeft: 1, transition: "transform .15s", ...(rotated ? { transform: "rotate(180deg)" } : {}) }}
    >
      <polyline points="18 15 12 9 6 15" />
    </svg>
  );
}

function SkeletonStudio() {
  return (
    <div data-testid="studio-skeleton" className="studio-grid">
      <Block w="100%" h={320} id="skeleton-studio-stage" />
      <Block w="100%" h={320} id="skeleton-studio-tabs" />
    </div>
  );
}

export function StudioView({ state = "populated" }: { state?: ViewState }) {
  const wb = MOCK_WORKBENCH;
  const s = wb.studio;
  const per = wb.personas.find((p) => p.id === wb.activePersonaId) ?? wb.personas[0];
  const personaAccounts = per.accounts ?? {};
  const layers: Record<string, boolean> = s.bundleLayers;
  const activeLayerCount = Object.values(layers).filter(Boolean).length;
  const gallery = s.pictureGallery;
  const genPrompts = s.genPrompts ?? { write: "", picture: "", video: "", audio: "", music: "" };

  // 原型 syncPostHabitFromLayers + derivedFormat()：prj-1 无已发布事件 → 落到项目惯性。
  const postHabit = resolvePostHabit(layers);
  const isCustomHabit = postHabit === "custom";
  const curFmt = !isCustomHabit ? POST_HABITS.find((hb) => hb.id === postHabit) ?? null : null;
  const fmtLabel = curFmt ? curFmt.label : "Custom mix";
  // 原型 habitFormatStats(prj-1) 无 published 事件，prj-1.habit = 'text-pics' 命中。
  const fmtNote = isCustomHabit
    ? "No preset matches these layers — pick a format to keep it reusable."
    : s.formatPinned
      ? "Pinned to this format. Switch back to Auto to follow your posts again."
      : "Matches this project's usual format.";

  // 原型 buildDistributePanelHtml() 的目的地数据。
  const readyClis = new Set(wb.settings.platformClis.filter((c) => c.status === "Ready").map((c) => c.destination));
  const hasAdapter = (id: string) => {
    const d = MOCK_DESTINATIONS.find((x) => x.id === id);
    return Boolean(d?.adapter || d?.byo || readyClis.has(id));
  };
  const connectedChannels = MOCK_DESTINATIONS.filter((d) => personaAccounts[d.id]?.connected);
  const selected = s.selectedPlatforms.filter((id) => connectedChannels.some((c) => c.id === id));
  const reachable = MOCK_DESTINATIONS.filter((d) => !personaAccounts[d.id]?.connected && hasAdapter(d.id));
  const soon = MOCK_DESTINATIONS.filter((d) => !personaAccounts[d.id]?.connected && !hasAdapter(d.id));

  const planName = `${(s.title || "Untitled post").slice(0, 34)} · distribution`;
  const auto = false; // 原型 distributionPlan 默认 autoApprove: false

  /// 原型 distributeStatusFor()：标题命中日历事件才升级状态。
  const distributeStatusFor = (pid: string): { state: string; label: string } => {
    const title = String(s.title || "").trim();
    const hit = MOCK_CALENDAR.events.find((ev) => String(ev.title || "").trim() === title && (ev.platforms || []).includes(pid));
    if (!hit) return { state: "preview", label: "Preview only" };
    if (hit.status === "published") return { state: "published", label: "Published" };
    if (hit.status === "scheduled") return { state: "scheduled", label: "Scheduled" };
    return { state: "draft", label: "Draft slot" };
  };

  const wc = countWords(s.body);
  const readMin = Math.max(1, Math.ceil(wc / 180));
  const scenarioLabel = WRITE_SCENARIOS.find((x) => x.id === s.writeScenario) ?? WRITE_SCENARIOS[0];

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="card" style={{ padding: "12px 16px" }}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div className="mode-pills" data-testid="studio-mode-pills">
            {([
              { id: "write", icon: "edit" },
              { id: "picture", icon: "image" },
              { id: "video", icon: "film" },
              { id: "audio", icon: "mic" },
              { id: "music", icon: "music" },
            ] as const).map((m) => (
              <button
                type="button"
                key={m.id}
                className={`mode-pill${s.mode === m.id ? " active" : ""}`}
                data-testid={`studio-mode-${m.id}`}
              >
                {layers[m.id] ? <span className="mode-layer-dot" title="Included in bundle"></span> : null}
                <UiIcon name={m.icon} size={14} /> {m.id === "picture" ? `${typeLabel(m.id)} (${gallery.length})` : typeLabel(m.id)}
              </button>
            ))}
          </div>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            <span className="badge-pill badge-neutral" style={{ fontSize: "11px" }}>
              {activeLayerCount} layer{activeLayerCount === 1 ? "" : "s"} · {s.selectedPlatforms.length} ch
            </span>
            <button type="button" className="pill-btn pill-sky pill-sm">
              <UiIcon name="plug" size={13} /> Distribute · {s.selectedPlatforms.length} target{s.selectedPlatforms.length === 1 ? "" : "s"}
            </button>
            <button type="button" className="pill-btn pill-outline pill-sm">
              <UiIcon name="folder" size={13} /> Save to Library
            </button>
            <DialogTrigger id="calendarDialog" testid="studioScheduleBtn" className="pill-btn pill-sky pill-sm">
              <UiIcon name="calendar" size={13} /> Schedule
            </DialogTrigger>
            <button type="button" className="pill-btn pill-dark pill-sm">
              <UiIcon name="bolt" size={13} /> Confirm &amp; Publish
            </button>
          </div>
        </div>
        <div className="habit-bar" data-testid="studio-habit-bar">
          <div className="habit-group">
            <span className="habit-label">Format</span>
            <button
              type="button"
              className={`pill-btn pill-sm habit-chip${s.formatPinned || isCustomHabit ? " pill-light" : " pill-outline"}`}
              aria-expanded={Boolean(s.formatsOpen)}
            >
              {isCustomHabit ? null : (
                <>
                  <span className="habit-format-prefix">{s.formatPinned ? "Pinned" : "Auto"}</span>
                  <span className="habit-format-dot">·</span>
                </>
              )}
              {fmtLabel}
              <Chevron size={11} rotated={Boolean(s.formatsOpen)} />
            </button>
            <span className="habit-note">{fmtNote}</span>
          </div>
          <div className="habit-group">
            <span className="habit-label">Layers</span>
            {LAYER_IDS.map((lk) => (
              <button
                type="button"
                key={lk}
                className={`pill-btn pill-sm habit-layer-chip${layers[lk] ? " pill-sky" : " pill-outline"}`}
                aria-pressed={Boolean(layers[lk])}
              >
                {layers[lk] ? "✓ " : ""}
                {typeLabel(lk)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="studio-grid" data-testid="studio-grid">
        <div className="od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
          {/* 原型 write 模式舞台（默认态；picture/video/audio/music 见回报的非默认残留） */}
          <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
            <div className="write-scenario-bar">
              <div className="seg-tabs" role="tablist" aria-label="Draft format">
                {WRITE_SCENARIOS.map((sc) => (
                  <button
                    type="button"
                    key={sc.id}
                    role="tab"
                    aria-selected={s.writeScenario === sc.id}
                    className={`seg-tab${s.writeScenario === sc.id ? " active" : ""}`}
                    data-testid={`studio-scenario-${sc.id}`}
                  >
                    {sc.label}
                  </button>
                ))}
              </div>
              <span id="studioWordCount" className="badge-pill badge-neutral" style={{ fontFamily: "var(--font-mono)" }}>
                {wc} words · {readMin} min
              </span>
            </div>
            <div className="gen-drawer-card">
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <strong style={{ fontSize: "12.5px" }}>
                  <UiIcon name="sparkles" size={13} /> Generate {scenarioLabel.label} from Scratch
                </strong>
                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Persona: {per.name}</span>
              </div>
              <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                <input
                  className="input"
                  id="studioWriteGenPrompt"
                  type="text"
                  value={genPrompts.write}
                  placeholder="Topic, premise, or scene (e.g. 'Rainy Kyoto walk with one 35mm prime')..."
                  style={{ flex: 1, minWidth: 210 }}
                />
                <button type="button" className="pill-btn pill-dark pill-sm" id="studioWriteGenBtn">
                  <UiIcon name="bolt" size={12} /> Generate Draft
                </button>
              </div>
            </div>
            <div>
              <label className="field-label" htmlFor="studioTitleInput">Title / Hook</label>
              <input className="input" id="studioTitleInput" type="text" value={s.title} readOnly />
            </div>
            <div>
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", marginBottom: "6px" }}>
                <label className="field-label" htmlFor="studioBodyInput" style={{ marginBottom: 0 }}>Draft Copy</label>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    style={{ padding: "2px 8px", fontSize: "11px" }}
                    aria-expanded={Boolean(s.writeCraftOpen)}
                  >
                    <UiIcon name="sparkles" size={11} /> Craft
                    <Chevron size={10} rotated={Boolean(s.writeCraftOpen)} />
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    style={{ padding: "2px 8px", fontSize: "11px", color: "var(--red-ink)" }}
                    title="Clear title & draft body (undoable with ⌘Z)"
                  >
                    Clear
                  </button>
                </div>
              </div>
              <textarea className="textarea" id="studioBodyInput" rows={8} placeholder="Write directly or generate a draft above..." readOnly value={s.body} />
            </div>
          </div>
        </div>

        <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
          <div className="seg-tabs" style={{ width: "100%" }} data-testid="studio-seg-tabs">
            <button type="button" className={`seg-tab${s.rightTab !== "previews" ? " active" : ""}`} style={{ flex: 1 }}>Distribute</button>
            <button type="button" className={`seg-tab${s.rightTab === "previews" ? " active" : ""}`} style={{ flex: 1 }}>Previews</button>
            <button type="button" className="seg-tab" style={{ flex: 1 }}>Checks</button>
            <button type="button" className="seg-tab" style={{ flex: 1 }}>Copilot</button>
          </div>
          {/* 原型 buildDistributePanelHtml()（默认 distribute tab） */}
          <div className="od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
            <div className="dist-plan-head">
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <div>
                  <strong style={{ fontSize: "14px" }}>Distribution plan</strong>
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>One plan, one finalise. Nothing sends on its own.</div>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                  {Boolean(selected.length) && !auto ? <span className="badge-pill badge-amber">Needs your confirmation</span> : null}
                  <span className={`badge-pill ${auto ? "badge-amber" : "badge-active"}`} title="Approval mode for this plan">
                    <UiIcon name={auto ? "bolt" : "lock"} size={10} /> {auto ? "Auto-approve on" : "Manual approval"}
                  </span>
                </div>
              </div>
              <input className="input" type="text" value={planName} readOnly aria-label="Distribution plan name" style={{ fontSize: "12.5px", fontWeight: 600 }} />
              <div className="dist-plan-meta">
                <span>
                  <UiIcon name="calendar" size={11} />{" "}
                  {selected.length
                    ? `${selected.length} item${selected.length === 1 ? "" : "s"} · 1 per destination · today`
                    : "No destinations picked yet"}
                </span>
                <span>
                  <UiIcon name="plug" size={11} /> {connectedChannels.length} connected · {reachable.length} ready to connect · {soon.length} coming soon
                </span>
              </div>
            </div>

            <div className="od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <div className="field-label" style={{ margin: 0 }}>Destinations ({per.name})</div>
              <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                {connectedChannels.map((d) => {
                  const on = s.selectedPlatforms.includes(d.id);
                  return (
                    <button
                      type="button"
                      key={d.id}
                      className={`pill-btn pill-sm ${on ? "pill-dark" : "pill-light"}`}
                      style={{ padding: "4px 9px", fontSize: "11.5px" }}
                      title={PLATFORM_TITLE[d.id] ?? d.id}
                      aria-label={PLATFORM_TITLE[d.id] ?? d.id}
                    >
                      <PlatformMark id={d.id} size={11} /> {PLATFORM_SHORT[d.id] ?? d.id}
                    </button>
                  );
                })}
                <button type="button" className="pill-btn pill-outline pill-sm" style={{ padding: "4px 9px", fontSize: "11.5px" }}>
                  <UiIcon name="plus" size={11} /> Add platform
                </button>
              </div>
            </div>

            <div className="od-stack" style={{ "--od-gap": "7px" } as React.CSSProperties}>
              {selected.length ? (
                selected.map((id) => {
                  const acc = personaAccounts[id] ?? {};
                  const st = distributeStatusFor(id);
                  const badgeCls = st.state === "published" ? "badge-active" : st.state === "scheduled" ? "badge-sky" : "badge-neutral";
                  return (
                    <div className="card-subtle od-stack" style={{ "--od-gap": "4px" } as React.CSSProperties} key={id}>
                      <div className="od-row" style={{ justifyContent: "space-between", gap: "8px" }}>
                        <div className="od-row" style={{ "--od-gap": "8px", minWidth: 0 } as React.CSSProperties}>
                          <PlatformMark id={id} size={12} />
                          <div style={{ minWidth: 0 }}>
                            <div className="od-truncate" style={{ fontSize: "12.5px", fontWeight: 700 }}>{PLATFORM_TITLE[id] ?? id}</div>
                            <div className="od-truncate" style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{acc.handle || "no handle"}</div>
                          </div>
                        </div>
                        <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                          <span className="badge-pill badge-active">Connected</span>
                          <span className={`badge-pill ${badgeCls}`}>{st.label}</span>
                        </div>
                      </div>
                      <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                        <UiIcon name="plug" size={10} /> runs through the {PLATFORM_TITLE[id] ?? id} account you connected
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="card-subtle section-sub" style={{ fontSize: "12px" }}>Pick at least one destination above.</div>
              )}
            </div>

            {soon.length ? (
              <div className="od-stack" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                <div className="od-row" style={{ justifyContent: "space-between" }}>
                  <span className="field-label" style={{ margin: 0 }}>Coming soon ({soon.length})</span>
                  <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "2px 8px", fontSize: "11px" }}>
                    See all platforms
                  </button>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  {soon.slice(0, 10).map((d) => (
                    <span className="badge-pill badge-soon" style={{ fontSize: "10.5px" }} key={d.id}>
                      <PlatformMark id={d.id} size={10} /> {PLATFORM_SHORT[d.id] ?? d.id}
                    </span>
                  ))}
                  {soon.length > 10 ? (
                    <span className="badge-pill badge-neutral" style={{ fontSize: "10.5px" }}>+{soon.length - 10} more</span>
                  ) : null}
                </div>
                <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                  No adapter connected yet — connect a platform CLI in Settings, or add your own webhook, and the channel moves up into Ready.
                </span>
              </div>
            ) : null}

            <label className="card-subtle od-row" style={{ justifyContent: "space-between", gap: "10px", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "12.5px" }}>Auto-approve this plan</strong>
                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                  Off by default. When on, this plan may send without the extra click — the badge above says so.
                </span>
              </span>
              <input type="checkbox" checked={auto} readOnly />
            </label>

            <div className="od-stack" style={{ "--od-gap": "7px", paddingTop: "10px", borderTop: "1px solid var(--rule-soft)" } as React.CSSProperties}>
              <button type="button" className="pill-btn pill-dark" style={{ justifyContent: "center" }} disabled={selected.length === 0}>
                <UiIcon name="bolt" size={13} /> Confirm &amp; Publish
              </button>
              <div className="od-row" style={{ gap: "6px", justifyContent: "center", flexWrap: "wrap" }}>
                <button type="button" className="pill-btn pill-light pill-sm">Dry run</button>
                <button type="button" className="pill-btn pill-light pill-sm">
                  <UiIcon name="calendar" size={12} /> Prepare as drafts
                </button>
                <button type="button" className="pill-btn pill-light pill-sm">
                  <UiIcon name="calendar" size={12} /> Schedule instead
                </button>
                <DialogTrigger id="promoteWorkflowDialog" testid="studioPromoteWorkflowBtn" className="pill-btn pill-sky pill-sm">
                  <UiIcon name="workflow" size={12} /> Save as Workflow
                </DialogTrigger>
              </div>
              <div style={{ fontSize: "11px", color: "var(--ink-subtle)", textAlign: "center" }}>
                Confirm &amp; Publish is the only live action{auto ? " · Auto-approve on" : ""}.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame
      id="studio"
      title="Studio"
      subtitle="Draft and preview per destination · nothing goes live until you confirm"
      badge={MOCK_WORKBENCH.projects.find((p) => p.id === MOCK_WORKBENCH.activeProjectId)?.name}
    >
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="这里还没有创作层：选一个模式开始写稿、生成图片或分镜。"
        emptyBody="尚未连接渠道。前往 Persona 连接渠道后即可发布。"
        emptyActions={<ActionButton id="studio-empty-persona">前往 Persona 连接渠道</ActionButton>}
        skeleton={<SkeletonStudio />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
