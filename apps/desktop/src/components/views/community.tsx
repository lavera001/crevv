/**
 * community.tsx — Community 页（原型 renderCommunity() 默认态的原样移植）
 *
 * 负责：筛选卡（seg-tabs 6 分类 + 搜索/排序/Saved/Share）与 5 张社区卡
 * （badge 行 + lib-media-box 占位 thumb + 标题/作者/remixes + stack kbd-chip +
 * Inspect/Remix 底行）。不负责：样式（community.css.ts，lib-media-box 复用
 * library.css.ts）；筛选/排序/Saved 的真交互、Remix 写入、bridge、路由与三态。
 * 存在理由：populated 的 DOM 与类名照搬原型（L6606-6657），皮肤级联才一致；
 * 默认态 communitySort='remixes' 的排序逻辑逐字保留（mock 已按降序排列，
 * 结果顺序不变）。
 * 测试契约：page-community / community-filters / comCardsGrid / com-thumb-N；
 * 空态文案与三态骨架保留（§2 施工图）。
 * 数据全部来自 bridge-contract.draft.ts 的 MOCK_COMMUNITY（原型 defaultState()
 * com-1..com-5 逐字，b4 随批挂载）。
 */

import { type CommunityTemplate } from "../../bridge-contract.draft";
import { createDefaultCommunity, createEmptyStudio } from "../state/initial";
import { PageStates } from "../ui/PageStates";
import { DarkSelect } from "../ui/DarkSelect";
import { UiIcon } from "../icons";
import { useWorkbenchDataOptional, useWorkbenchDispatchOptional } from "../state/WorkbenchProvider";
import type { WorkbenchAction } from "../state/actions";
import { navigateTo } from "../navigate";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load community templates: retry or restart the core";
const CATS = ["all", "write", "picture", "video", "audio", "music"];

/// 原型 formatTypeLabel() = typeLabel()（write→Draft…，L2058 TYPE_LABELS）。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

function SkeletonCommunity() {
  return (
    <div data-testid="community-skeleton" style={{ display: "grid", gap: "16px" }}>
      <div style={{ display: "flex", gap: "8px" }}>
        {CATS.map((c) => <Block key={c} w={64} h={22} />)}<Block w={140} h={22} />
      </div>
      <div data-testid="community-skeleton-grid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: "14px" }}>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} data-testid={`community-skeleton-card-${i}`} style={{ display: "grid", gap: "8px" }}>
            <div style={{ aspectRatio: "16 / 10", background: "var(--ground-subtle)", borderRadius: "10px" }} />
            <Block w="75%" h={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

/// 原型 communityThumbHtml()（L6606）：imageSrc 有则 <img>，否则 com-thumb 占位结构
/// （icon 按 type：write→edit / picture→image / video→film / audio→mic / 其余 music）。
function communityThumb(c: CommunityTemplate, idx: number) {
  if (c.imageSrc) {
    return <img src={c.imageSrc} width={c.w || 900} height={c.h || 600} alt={c.title} />;
  }
  const icon = c.type === "write" ? "edit" : c.type === "picture" ? "image" : c.type === "video" ? "film" : c.type === "audio" ? "mic" : "music";
  return (
    <div className={`com-thumb com-thumb-${c.type}`} data-testid={`com-thumb-${idx}`}>
      <span className="com-thumb-icon"><UiIcon name={icon} size={20} /></span>
      <span className="com-thumb-meta">{(c.steps || []).length}-step workflow</span>
    </div>
  );
}

/// 原型 buildCommunityCardsHtml()（L6619）：filter（all/type + saved + 搜索）→
/// remixes 降序 → 卡片列表；无结果时空态卡。默认态下全量 5 卡。
/// CV-50 M01–M04：列表由共享筛选态派生，卡片按钮接真实写回。
function communityCards(
  list: CommunityTemplate[],
  act: (a: WorkbenchAction) => void,
  go: (nav: Parameters<typeof navigateTo>[0]) => void,
  hasAny = list.length > 0,
) {
  if (!list.length) {
    return (
      <div className="card" style={{ gridColumn: "1/-1", textAlign: "center", padding: "30px" }}>
        <p className="section-sub">{hasAny ? "No community workflows match this filter." : "No community workflows yet."}</p>
      </div>
    );
  }
  return list.map((c, idx) => (
    <article className="card od-stack" key={c.id} data-testid={`com-card-${idx}`} style={{ "--od-gap": "10px", justifyContent: "space-between" } as React.CSSProperties}>
      <div className="od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties}>
        <div className="od-row" style={{ justifyContent: "space-between" }}>
          <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
            <span className="badge-pill badge-sky">{typeLabel(c.type)}</span>
            <span className="badge-pill badge-neutral">{(c.steps || []).length} steps</span>
          </div>
          <button type="button" className="pill-btn pill-light pill-sm" data-testid={`comSave-${c.id}`} onClick={() => {
            act({ type: "community/toggleSaved", communityId: c.id });
            act({ type: "ui/toast", text: c.saved ? `Removed "${c.title}" from Saved` : `Saved "${c.title}"` });
          }}>
            <UiIcon name="bookmark" size={12} /> {c.saved ? "Saved" : "Save"}
          </button>
        </div>
        <div className="lib-media-box">{communityThumb(c, idx)}</div>
        <h3 style={{ fontSize: "15px", fontWeight: 700, cursor: "pointer" }} data-testid={`comTitle-${c.id}`} onClick={() => act({ type: "ui/openDialog", id: "communityDialog", payload: { communityId: c.id } })}>{c.title}</h3>
        <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>By {c.author} · {c.remixes} remixes</div>
        {(c.stack && c.stack.length) ? (
          <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
            {c.stack.map((s) => <span className="kbd-chip" key={s}>{s}</span>)}
          </div>
        ) : null}
      </div>
      <div className="od-row" style={{ justifyContent: "space-between", paddingTop: "8px", borderTop: "1px solid var(--rule-soft)" }}>
        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`comInspect-${c.id}`} onClick={() => act({ type: "ui/openDialog", id: "communityDialog", payload: { communityId: c.id } })}>Inspect workflow</button>
        <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`comRemix-${c.id}`} onClick={() => {
          // CV-76 M04（D-3 A）：newId 确定性派生（源 id + 时间戳），reducer 建真实副本。
          act({ type: "community/remix", communityId: c.id, newId: `com-remix-${c.id}-${Date.now()}` });
          act({ type: "ui/toast", text: `Remixed "${c.title}"` });
          go("studio");
        }}>Remix</button>
      </div>
    </article>
  ));
}

export function CommunityView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const go = (nav: Parameters<typeof navigateTo>[0]) => {
    act({ type: "nav/set", nav });
    navigateTo(nav);
  };
  const community = store?.community ?? createDefaultCommunity();
  const filter = store?.communityFilter ?? "all";
  const search = store?.communitySearch ?? "";
  const savedOnly = store?.communitySavedOnly ?? false;
  const sort = store?.communitySort ?? "remixes";
  // 原型 L6619 buildCommunityCardsHtml 的筛选/搜索/排序派生。
  const q = search.trim().toLowerCase();
  const visible = community.filter((c) =>
    (filter === "all" || c.type === filter) &&
    (!savedOnly || c.saved) &&
    (!q || `${c.title} ${c.author} ${c.sampleTitle ?? ""}`.toLowerCase().includes(q)),
  );
  const list = sort === "newest"
    ? [...visible].reverse()
    : [...visible].sort((a, b) => b.remixes - a.remixes);
  const shareStudio = () => {
    const s = store?.studio ?? createEmptyStudio();
    const stamp = Date.now();
    act({
      type: "community/share",
      template: {
        id: `com-share-${stamp}`,
        type: s.mode || "write",
        title: s.title || "Untitled workflow",
        author: "@you",
        remixes: 1,
        saved: false,
        stack: [],
        steps: [],
        platforms: [...(s.selectedPlatforms ?? [])],
        sampleTitle: s.title,
        sampleBody: s.body,
      },
    });
    // CV-76 M05（D-4 A）：本地可断言分享 marker（零真实外部 API）。
    act({
      type: "settings/setLocalMeta",
      patch: {
        lastShare: {
          id: `com-share-${stamp}`,
          description: `Shared "${s.title || "Untitled workflow"}" to Community (local)`,
          at: new Date(stamp).toISOString(),
        },
      },
    });
    act({ type: "ui/toast", text: "Shared this workflow to Community (local only)" });
  };
  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="card" style={{ padding: "14px 16px" }}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div className="seg-tabs" data-testid="community-filters">
            {CATS.map((c) => (
              <button type="button" key={c} className={`seg-tab${c === filter ? " active" : ""}`} data-com-filter={c} data-testid={`comFilter-${c}`} onClick={() => act({ type: "community/setFilter", filter: c })}>
                {c === "all" ? "All" : typeLabel(c)}
              </button>
            ))}
          </div>
          <div className="od-cluster">
            <input className="input" id="comSearchInput" type="search" value={search} onChange={(e) => act({ type: "community/setSearch", text: e.target.value })} placeholder="Search workflows & CLI setups..." style={{ width: "170px", padding: "7px 11px" }} data-testid="comSearchInput" />
            <DarkSelect className="select" id="comSortSelect" aria-label="Sort community" style={{ width: "auto", padding: "7px 10px" }} value={sort} onChange={(e) => act({ type: "community/setSort", sort: e.target.value as "remixes" | "newest" })} data-testid="comSortSelect">
              <option value="remixes">Most Remixed</option>
              <option value="newest">Newest</option>
            </DarkSelect>
            <button type="button" className={`pill-btn ${savedOnly ? "pill-sky" : "pill-light"} pill-sm`} id="comSavedFilterBtn" data-testid="comSavedFilterBtn" onClick={() => act({ type: "community/setSavedOnly", value: !savedOnly })}>
              <UiIcon name="bookmark" size={12} /> Saved
            </button>
            <button type="button" className="pill-btn pill-dark pill-sm" id="comShareStudioBtn" data-testid="comShareStudioBtn" onClick={shareStudio}>Share a workflow</button>
          </div>
        </div>
      </div>
      <div className="cards-3col" id="comCardsGrid" data-testid="comCardsGrid">{communityCards(list, act, go, community.length > 0)}</div>
    </div>
  );

  return (
    <PageFrame id="community" title="Community" subtitle="Workflows & CLI setups you can inspect, remix in Studio, or fork into Workflows">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No community workflows match the current filters."
        emptyBody="Clear category, search, or Saved filters and try again."
        emptyActions={<ActionButton id="com-reset-filters">Clear filters</ActionButton>}
        skeleton={<SkeletonCommunity />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
