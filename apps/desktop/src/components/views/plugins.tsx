/**
 * plugins.tsx — Plugins 页（原型 renderPlugins() 默认态的原样移植）
 *
 * 负责：筛选卡（seg-tabs 5 分类 + 搜索框）与 15 张插件卡（badge 行：分类 +
 * lastPing + Enabled/Paused/Not Installed；名称/描述；key 绑定行；Configure /
 * Install / Disable|Enable 按钮组），外加 1 条平台能力说明（doc-convert 不进卡片网格）。不负责：样式（pill/badge/card/od 系/seg-tab/
 * input 原语在 shell.css.ts）；真安装/probe、筛选搜索交互、bridge、路由与三态。
 * 存在理由：populated 的 DOM 与类名照搬原型（L6659-6686），皮肤级联才一致；
 * keyObj 查找与 accessOk 派生逐字（keyId 空串 → 'No key bound — add your own'）。
 * 测试契约：page-plugins / plugins-filters / pluginsGridBox；空态文案与三态骨架
 * 保留（§2 施工图）。
 * 数据全部来自 bridge-contract.draft.ts 的 MOCK_PLUGINS（原型 defaultState()
 * plg-xhs/x/flux/tt/an/whisper 逐字）与 MOCK_SETTINGS.apiKeys（key-1..3）。
 * CV-60：按钮/筛选/搜索经 useWorkbenchData/useWorkbenchUi/useWorkbenchDispatch
 * 接进 CV-47 store；不发网络、不持久化，全部同步本地状态。
 */

import { type PluginEntry } from "../../bridge-contract.draft";
import { createDefaultPlugins } from "../state/initial";
import { PLUGIN_BY_ID } from "../../lib/plugins";
import {
  useWorkbenchDataOptional,
  useWorkbenchUiOptional,
  useWorkbenchDispatchOptional,
} from "../state/WorkbenchProvider";
import { PageStates } from "../ui/PageStates";
import { UiIcon } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load plugins: retry or restart the core";
const CATS = ["all", "Social Publishing", "AI Creation", "Automation", "Analytics"];

function SkeletonPlugins() {
  return (
    <div data-testid="plugins-skeleton" style={{ display: "grid", gap: "16px" }}>
      <div style={{ display: "flex", gap: "8px" }}>
        {CATS.map((c) => <Block key={c} w={92} h={24} />)}<Block w={200} h={24} />
      </div>
      <div data-testid="plugins-skeleton-grid" style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: "14px" }}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} data-testid={`plugins-skeleton-card-${i}`} style={{ display: "grid", gap: "10px", background: "var(--ground-white)", border: "1px solid var(--rule-light)", borderRadius: "12px", padding: "16px" }}>
            <Block w={80} h={20} /><Block w="70%" h={16} /><Block w="100%" h={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

/// 原型 buildPluginsGridHtml()（L6659）：filter（all/category + 搜索）→ 卡片列表。
/// keyObj 派生逐字：keyId 空串 find 不到 → 'No key bound — add your own'。
function pluginsGrid(
  plugins: PluginEntry[],
  apiKeys: Array<{ id: string; name: string; access?: string[] }>,
  dispatch: React.Dispatch<import("../state/actions").WorkbenchAction>,
) {
  return plugins.map((p: PluginEntry, idx: number) => {
    const keyObj = apiKeys.find((k) => k.id === p.keyId);
    const accessOk = !p.requiresAccess || (keyObj && (keyObj.access || []).includes(p.requiresAccess));
    const def = PLUGIN_BY_ID[p.canonicalId ?? ""];
    // 前 6 张保留原型 testid 契约；新增卡片用规范 id 作为稳定钩子。
    const cardTestId = idx < 6 ? `plugin-card-${idx}` : `plugin-card-${p.canonicalId ?? p.id}`;
    return (
      <article className="card od-stack" key={p.id} data-testid={cardTestId} style={{ "--od-gap": "10px" } as React.CSSProperties}>
        <div className="od-row" style={{ justifyContent: "space-between" }}>
          <span className="badge-pill badge-sky">{p.category}</span>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            {def?.lowPriority ? <span className="badge-pill badge-neutral" data-testid={`plugin-low-priority-${p.canonicalId}`}>Low priority</span> : null}
            {p.lastPing ? <span className="badge-pill badge-neutral">{p.lastPing}</span> : null}
            <span className={`badge-pill ${p.enabled ? "badge-active" : "badge-neutral"}`}>{p.enabled ? "Enabled" : p.installed ? "Paused" : "Not Installed"}</span>
          </div>
        </div>
        <div>
          <h3 style={{ fontSize: "15.5px", fontWeight: 700, marginBottom: "3px" }}>{p.name}</h3>
          <p style={{ fontSize: "13px", color: "var(--ink-muted)" }}>{p.desc}</p>
        </div>
        {def?.key === "image" ? (
          <div className="badge-pill badge-amber" data-testid={`plugin-byok-hint-${p.canonicalId}`}>BYOK: configure an image key in Settings → Your API keys</div>
        ) : null}
        {!accessOk && p.installed ? (
          <div className="badge-pill badge-amber">Needs a key with {p.requiresAccess} access — add yours in Settings → Your API keys</div>
        ) : null}
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", paddingTop: "10px", borderTop: "1px solid var(--rule-soft)" }}>
          <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>{keyObj ? `Runs on: ${keyObj.name}` : "No key bound — add your own"}</span>
          <div className="od-cluster">
            {p.installed ? (
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`pluginConfigure-${p.canonicalId ?? p.id}`} onClick={() => dispatch({ type: "ui/openDialog", id: "pluginConfigDialog", payload: { pluginId: p.id } })}>
                <UiIcon name="sliders" size={12} /> Configure
              </button>
            ) : null}
            {p.installed ? (
              <button type="button" className="pill-btn pill-light pill-sm" data-testid={`pluginPing-${p.canonicalId ?? p.id}`} onClick={() => {
                dispatch({ type: "plugin/ping", pluginId: p.id, lastPing: "12ms" });
                dispatch({ type: "ui/toast", text: `Ping ${p.name} · 12ms` });
              }}>Ping</button>
            ) : null}
            {!p.installed ? (
              <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`pluginInstall-${p.canonicalId ?? p.id}`} onClick={() => dispatch({ type: "plugin/install", pluginId: p.id })}>Install</button>
            ) : (
              <button type="button" className={`pill-btn ${p.enabled ? "pill-light" : "pill-dark"} pill-sm`} data-testid={`pluginToggle-${p.canonicalId ?? p.id}`} onClick={() => dispatch({ type: "plugin/setEnabled", pluginId: p.id, value: !p.enabled })}>{p.enabled ? "Disable" : "Enable"}</button>
            )}
          </div>
        </div>
      </article>
    );
  }) || [];
}

export function PluginsView({ state = "populated" }: { state?: ViewState }) {
  const dataOpt = useWorkbenchDataOptional();
  const uiOpt = useWorkbenchUiOptional();
  const dispatchOpt = useWorkbenchDispatchOptional();
  // 无 Provider 时（如纯视觉单测）降级到 mock 静态渲染，保持既有测试契约。
  const plugins = dataOpt?.plugins ?? createDefaultPlugins();
  const apiKeys = dataOpt?.settings?.apiKeys ?? [];
  const dispatch = dispatchOpt ?? (() => {});
  const filter = uiOpt?.pluginsFilter || "all";
  const search = uiOpt?.pluginsSearch || "";
  const term = search.trim().toLowerCase();
  // 平台能力（doc-convert）不占独立卡片网格，但在页面单独可见。
  const platformPlugins = (plugins || []).filter((p) => p.platformCapability);
  const visible = (plugins || []).filter((p) => {
    if (p.platformCapability) return false;
    if (filter !== "all" && p.category !== filter) return false;
    if (!term) return true;
    return [p.name, p.desc, p.category].some((v) => (v || "").toLowerCase().includes(term));
  });

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="card" style={{ padding: "14px 16px" }}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div className="seg-tabs" data-testid="plugins-filters">
            {CATS.map((cat) => (
              <button type="button" key={cat} className={`seg-tab${cat === filter ? " active" : ""}`} aria-pressed={cat === filter} data-active={cat === filter ? "true" : "false"} data-plg-filter={cat} data-testid={`pluginsFilter-${cat}`} onClick={() => dispatch({ type: "plugins/setFilter", filter: cat })}>
                {cat === "all" ? "All Plugins" : cat}
              </button>
            ))}
          </div>
          <input className="input" id="pluginSearchInput" type="search" data-testid="pluginSearchInput" placeholder="Search plugins..." value={search} onChange={(e) => dispatch({ type: "plugins/setSearch", text: e.target.value })} style={{ width: "200px", padding: "7px 11px" }} />
        </div>
      </div>
      <div className="cards-2col" id="pluginsGridBox" data-testid="pluginsGridBox">{pluginsGrid(visible, apiKeys, dispatch)}</div>
      {platformPlugins.length ? (
        <div className="card-subtle" data-testid="plugin-platform-capability" style={{ padding: "12px 16px" }}>
          <strong style={{ fontSize: "13px" }}>Platform capabilities</strong>
          {platformPlugins.map((p) => (
            <div key={p.id} data-testid={`platform-capability-${p.canonicalId}`} style={{ fontSize: "13px", color: "var(--ink-muted)" }}>
              {p.name} — built-in export, not a separate plugin card.
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );

  const effectiveState: ViewState =
    state === "populated" && visible.length === 0 ? "empty" : state;

  return (
    <PageFrame id="plugins" title="Plugins" subtitle="Channel adapters, AI tools & which of your keys each one runs on">
      <PageStates
        {...stateFlags(effectiveState, ERROR)}
        emptyTitle="No matching plugins."
        emptyBody="No plugins installed yet. Pick one from a category to get started."
        emptyActions={<><ActionButton id="plugin-clear-search" onClick={() => { dispatch({ type: "plugins/setSearch", text: "" }); dispatch({ type: "plugins/setFilter", filter: "all" }); }}>Clear search</ActionButton><ActionButton id="plugin-browse" onClick={() => dispatch({ type: "plugins/setFilter", filter: "all" })}>Browse categories</ActionButton></>}
        skeleton={<SkeletonPlugins />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
