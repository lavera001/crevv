/**
 * settings.tsx — Settings 页（原型 renderSettings() 默认态的原样移植 + 功能行为 A）
 *
 * 负责：230px 左导航（‹ Back to Home + 8 分区）+ 右侧 content-card；八个分区
 * （models / general / instructions / memory / media / mcp / privacy / about）
 * 的右栏内容照搬原型（L7065-7173 与四个 pane builder L6737-7062），左栏点击
 * 真切换（active 类迁移 + 右栏内容切换，功能行为 A）。
 * 不负责：样式（settings.css.ts；accounts-grid 复用 persona.css.ts）；保存写入、
 * probe、bridge、路由与三态机制。
 * 存在理由：原型切 section 只换右卡、左导航不重绘（点击处理 L9432），React 侧
 * 用 useState 承载 section（初始 MOCK_SETTINGS.section）；providerTab 与
 * Available CLIs 展开同为此页内可见交互，一并做成真切换。
 * 测试契约：page-settings / settings-shell / settings-nav-pane /
 * settings-nav-<section> / settings-content-card；分区切换断言（b4）。
 * 数据全部来自 bridge-contract.draft.ts（MOCK_SETTINGS + b4 目录常量）。
 */

import { useState, type CSSProperties } from "react";
import {
  AVAILABLE_CLI_CATALOG,
  BYOK_PROVIDERS,
  MARKETING_CALENDAR_REGIONS,
  MARKETING_CALENDAR_STORAGE_KEY,
  MEDIA_COMING_SOON,
  MEDIA_PROVIDERS,
  MOCK_SETTINGS,
  MOCK_WORKBENCH,
  type SettingsState,
} from "../../bridge-contract.draft";
import {
  formatSelection,
  parseSelection,
  type RegionCode,
} from "../../marketingCalendarSelection";
import { PageStates } from "../ui/PageStates";
import { DarkSelect } from "../ui/DarkSelect";
import { PLATFORM_NAME, PlatformMark, UiIcon, type UiIconName } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";
import { useWorkbenchDataOptional, useWorkbenchDispatchOptional, useWorkbenchStoreOptional } from "../state/WorkbenchProvider";
import type { WorkbenchAction } from "../state/actions";
import type { SettingsStateExtra } from "../state/types";
import { hydrateWorkbench, serializeWorkbench } from "../state/persist";
import { navigateTo } from "../navigate";
// CV-54 T5 BYOK 接线：唯一经 bridge 的 engine 通道；零 key 字面量、零直调 invoke。
import { engineConfigSave, engineList, engineSecretSet } from "../../bridge";

/// CV-54 AC-CV54-10 SSRF 前端门禁：仅 HTTPS 或 loopback 明文 HTTP；
/// 禁 userinfo / query / fragment 携带 key。真正的信任边界在 core 的
/// validate_draft_endpoint，这里只做「显然不安全」的前置拦截 + 友好文案。
export function engineEndpointAllowed(baseUrl: string): boolean {
  if (!baseUrl.trim()) return false;
  let u: URL;
  try { u = new URL(baseUrl); } catch { return false; }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") {
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "::1" || host === "localhost";
  }
  return false;
}

/// CV-54 AC-CV54-9：cli 免 key，base_url/key_ref 必为 None（不传）；
/// api 仅带 base_url/model，模型 ID 由 EngineEntry.model 提供，零硬编码。
export function buildEngineConfig(input: {
  kind: "cli" | "api";
  engine_id: string;
  base_url?: string;
  model?: string;
}) {
  if (input.kind === "cli") return { kind: "cli" as const, engine_id: input.engine_id };
  return {
    kind: "api" as const,
    engine_id: input.engine_id,
    base_url: input.base_url,
    model: input.model,
  };
}

/// CV-54 T5 Save 流程：SSRF 前置门禁 → engineConfigSave →（有 key 才）engineSecretSet
/// 写一次 → engineList 刷新（零 key 字段）。所有写操作经 bridge，错误只回友好文案，
/// 绝不回显 key / passphrase / raw 报文。notify 回调隔离 store 写入以便单测。
export async function saveApiProvider(
  sel: string,
  label: string,
  draft: { baseUrl?: string; model?: string; secret?: string },
  passphrase: string,
  clearPassphrase: () => void,
  notify: (action: WorkbenchAction) => void,
): Promise<void> {
  const baseUrl = String(draft.baseUrl ?? "");
  const secret = String(draft.secret ?? "");
  if (!engineEndpointAllowed(baseUrl)) {
    notify({ type: "ui/toast", text: "端点未通过安全门禁：仅允许 HTTPS 或本机 loopback HTTP" });
    return;
  }
  if (secret && !passphrase.trim()) {
    notify({ type: "ui/toast", text: "请先填写本地 keyring 口令后再保存 key" });
    return;
  }
  const engineId = `byok-${sel}`;
  try {
    await engineConfigSave(buildEngineConfig({ kind: "api", engine_id: engineId, base_url: baseUrl || undefined, model: draft.model }));
    if (secret) {
      // key 写一次，返回恰 {stored:true}；key 与口令都不回显。
      await engineSecretSet({ engine_id: engineId, key: secret, passphrase });
    }
    await engineList();
    notify({ type: "settings/setProvider", providerId: sel, patch: { name: label } });
    notify({ type: "ui/toast", text: secret ? `Saved ${label} · key stored locally` : `Saved ${label}` });
    clearPassphrase();
  } catch {
    // 友好文案，绝不回显 raw key / 对端报文。
    notify({ type: "ui/toast", text: "保存失败：请检查引擎配置与本地口令" });
  }
}

const ERROR = "设置读取失败：请确认 crevv-core 正在运行";
const SECTIONS = ["models", "memory", "mcp", "media", "instructions", "privacy", "about", "backup"];

/// 原型 renderSettings 的 navItems（L7067-7076，icon/label 逐字）。
const NAV_ITEMS: Array<{ id: string; label: string; icon: UiIconName }> = [
  { id: "models", label: "Models & providers", icon: "bolt" },
  { id: "general", label: "General", icon: "edit" },
  { id: "instructions", label: "Instructions & rules", icon: "shield" },
  { id: "memory", label: "Memory", icon: "radar" },
  { id: "media", label: "Media providers", icon: "film" },
  { id: "mcp", label: "Crevv MCP", icon: "plug" },
  { id: "privacy", label: "Privacy & Backup", icon: "lock" },
  { id: "about", label: "About", icon: "sparkles" },
];

/// 原型 STUDIO_TYPE_KEYS（write/picture/video/audio/music）与 typeLabel（L2050-2064）。
const STUDIO_TYPE_KEYS = ["write", "picture", "video", "audio", "music"];
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

/// 原型 formatBytes()（L1737 逐字）。
function formatBytes(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/// 原型 providerFor()：BYOK 表内查找，缺省第一条。
function providerFor(pid: string) {
  return BYOK_PROVIDERS.find((x) => x.id === pid) ?? BYOK_PROVIDERS[0];
}

/// 原型 providerDraftFor() 的纯派生版（不改 mock state；默认态字段 L6733 逐字）。
function providerDraftFor(s: SettingsState, pid: string) {
  const saved = (s as SettingsState & { providerDrafts?: Record<string, { baseUrl: string; maxTokens: string; model: string; memoryModel: string }> }).providerDrafts?.[pid];
  if (saved) return saved;
  const p = providerFor(pid);
  return { baseUrl: p.baseUrl, maxTokens: "", model: p.models[0], memoryModel: "same" };
}

/// 原型 cliLogoBox()（L6713）：tint 按首字符奇偶。
function CliLogoBox({ name, size }: { name: string; size: number }) {
  const tint = ["sky-soft", "ground-rail"][name.charCodeAt(0) % 2];
  return (
    <span
      className="cli-logo-box"
      style={{ width: `${size}px`, height: `${size}px`, borderRadius: "8px", fontSize: `${Math.round(size * 0.46)}px`, background: `var(--${tint})`, color: "var(--ink-ui)" }}
    >
      {name.slice(0, 1)}
    </span>
  );
}

function SkeletonSettings() {
  return (
    <div data-testid="settings-skeleton" className="settings-shell">
      <div style={{ display: "grid", gap: "4px" }}>
        {SECTIONS.map((s) => <Block key={s} w="100%" h={30} id={`settings-skeleton-nav-${s}`} />)}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: "12px" }}>
        {[0, 1, 2, 3, 4, 5].map((i) => <Block key={i} w="100%" h={58} id={`settings-skeleton-row-${i}`} />)}
      </div>
    </div>
  );
}

export function SettingsView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const fullStore = useWorkbenchStoreOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const s: SettingsStateExtra = store?.settings ?? MOCK_SETTINGS;
  const [section, setSectionLocal] = useState(s.section ?? "models");
  const [providerTab, setProviderTabLocal] = useState(s.providerTab ?? "local-cli");
  const [showAvailableClis, setShowAvailableClis] = useState(s.showAvailableClis ?? true);
  const [cliCmdDraft, setCliCmdDraft] = useState("");
  const [baseUrlUnlocked, setBaseUrlUnlocked] = useState(false);
  // CV-54 T5：本地 keyring 口令（core engineSecretSet 要求非空，空口令 -32602）。
  // 仅内存态，不写 store / 不入日志 / 不随 key 一起回显。
  const [providerPassphrase, setProviderPassphrase] = useState("");
  const [mediaDraft, setMediaDraft] = useState<Record<string, string>>({});
  const [mediaKeyShown, setMediaKeyShown] = useState(false);
  const [rulesDraft, setRulesDraft] = useState<string | null>(null);
  const [memDraft, setMemDraft] = useState({ scope: "", title: "", text: "" });
  /// CV-50 E15：Add MCP 表单草稿（原型 newMcpNameInput / newMcpEndpointInput /
  /// newMcpDescInput 受控化；空名按原型静默不添加）。
  const [mcpDraft, setMcpDraft] = useState({ name: "", endpoint: "", desc: "" });
  const patchDraft = (pid: string, key: string, value: string) => act({ type: "settings/updateProviderDraft", providerId: pid, patch: { [key]: value } });
  const setSection = (next: string) => { setSectionLocal(next); act({ type: "settings/setSection", section: next }); };
  const setProviderTab = (next: string) => { setProviderTabLocal(next); act({ type: "settings/setSection", section: section, providerTab: next }); };
  const installedClis = s.installedClis ?? [];
  const apiKeys = s.apiKeys ?? [];

  // CV-58: marketing calendar regions. Stored as the raw encode() string in
  // an independent localStorage key; malformed values fall back to the default.
  const [mktDefault, setMktDefault] = useState<RegionCode>(() => {
    const stored =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)
        : null;
    return (stored && parseSelection(stored)?.default_region) || "US";
  });
  const [mktManual, setMktManual] = useState<RegionCode[]>(() => {
    const stored =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)
        : null;
    return (stored && parseSelection(stored)?.manual_regions) || [];
  });
  const [mktSaved, setMktSaved] = useState(false);
  const saveMarketingRegions = () => {
    const encoded = formatSelection({
      default_region: mktDefault,
      manual_regions: mktManual,
    });
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, encoded);
    }
    // CV-76 E12：地区选择写入 store（可往返读回），重复点不产生重复键。
    act({
      type: "settings/setLocalMeta",
      patch: { marketingRegions: { defaultRegion: mktDefault, manualRegions: [...mktManual] } },
    });
    setMktSaved(true);
  };
  const toggleManualRegion = (code: RegionCode) => {
    setMktSaved(false);
    setMktManual((current) =>
      current.includes(code) ? current.filter((r) => r !== code) : [...current, code],
    );
  };

  // ---- Settings → Models: local-cli pane（原型 buildLocalCliPaneHtml L6737-6825）----
  const localCliPane = () => {
    const installedIds = new Set(installedClis.map((c) => c.id));
    const qCli = (s.cliSearch ?? "").trim().toLowerCase();
    const availCount = AVAILABLE_CLI_CATALOG.filter((c) => !installedIds.has(c.id)).length;
    const modelOptions = Array.from(new Set(["CLI default", "claude-sonnet-4-5", "gpt-5.2", "gemini-4-hydrogen", "deepseek-v4.1-flash"]));
    return (
      <>
        <p className="section-sub" style={{ marginBottom: "14px" }}>Choose which CLI runs your prompts.</p>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
          <strong style={{ fontSize: "13px" }}>Installed CLIs ({installedClis.length})</strong>
          <div className="od-cluster">
            {s.rescanMessage ? <span className="badge-pill badge-active">{s.rescanMessage}</span> : null}
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="setCliRescan" onClick={() => { act({ type: "settings/cliAction", cliId: "__all__", action: "rescan" }); act({ type: "ui/toast", text: "Rescanned installed CLIs" }); }}><UiIcon name="refresh" size={12} /> Rescan</button>
          </div>
        </div>
        <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
          {installedClis.map((cli) => {
            const active = s.activeCliId === cli.id;
            return (
              <div className={`cli-provider-card${active ? " selected" : ""}`} key={cli.id}>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
                  <div className="od-row" style={{ "--od-gap": "11px", minWidth: 0 } as CSSProperties}>
                    <span className="cli-logo-box" style={{ background: active ? "var(--sky-accent)" : "var(--ground-rail)", color: active ? "#0a0a0a" : "var(--ink-ui)" }}>{cli.name.slice(0, 1)}</span>
                    <div style={{ minWidth: 0 }}>
                      <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                        <strong>{cli.name}</strong>
                        <span className="badge-pill badge-sky">Official</span>
                        <span className="badge-pill badge-neutral">Many models</span>
                        <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>v{cli.ver}</span>
                      </div>
                      <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                        Model <span style={{ color: "var(--ink-ui)", fontFamily: "var(--font-mono)" }}>{cli.model || "CLI default"}</span>
                      </div>
                    </div>
                  </div>
                  <div className="od-cluster">
                    {cli.status ? <span className="badge-pill badge-active">{cli.status}</span> : null}
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`setCliTest-${cli.id}`} onClick={() => act({ type: "settings/cliAction", cliId: cli.id, action: "test" })}>Test</button>
                    <button type="button" className={`pill-btn ${active ? "pill-dark" : "pill-light"} pill-sm`} data-testid={`setCliUse-${cli.id}`} onClick={() => act({ type: "settings/cliAction", cliId: cli.id, action: "use" })}>{active ? "Active" : "Use"}</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Uninstall CLI" data-testid={`setCliUninstall-${cli.id}`} onClick={() => act({ type: "settings/cliAction", cliId: cli.id, action: "uninstall" })}><UiIcon name="trash" size={12} /></button>
                  </div>
                </div>
                <div className="od-row" style={{ gap: "8px", alignItems: "flex-end", marginTop: "10px", flexWrap: "wrap" }}>
                  <div style={{ flex: 1, minWidth: "200px" }}>
                    <label className="field-label" htmlFor={`cliModel-${cli.id}`}>MODEL · Built-in list</label>
                    <DarkSelect className="select" id={`cliModel-${cli.id}`} value={cli.model || "CLI default"} data-testid={`setCliModel-${cli.id}`} onChange={(e) => act({ type: "settings/setCliModel", cliId: cli.id, model: e.target.value })}>
                      {modelOptions.map((m) => <option value={m} key={m}>{m}</option>)}
                    </DarkSelect>
                  </div>
                  <span style={{ fontSize: "11px", color: "var(--ink-subtle)", paddingBottom: "8px" }}>{cli.cmd ? `binary: ${cli.cmd}` : "runs in-process"}</span>
                </div>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="cli-provider-card od-row"
          style={{ justifyContent: "space-between", textAlign: "left", width: "100%", marginTop: "14px" }}
          data-testid="setAvailableClisToggle"
          aria-expanded={showAvailableClis}
          data-expanded={showAvailableClis ? "true" : "false"}
          onClick={() => setShowAvailableClis((v) => !v)}
        >
          <strong style={{ fontSize: "13px" }}>{showAvailableClis ? "▾" : "▸"} Available CLIs ({availCount})</strong>
          <span className="badge-pill badge-neutral">{showAvailableClis ? "Hide" : "Browse"}</span>
        </button>
        {showAvailableClis ? (
          <div className="card-subtle od-stack" style={{ "--od-gap": "10px", marginTop: "10px" } as CSSProperties}>
            <input className="input" id="settingsCliSearchInput" type="search" placeholder="Filter CLIs..." value={s.cliSearch ?? ""} data-testid="setCliSearch" onChange={(e) => act({ type: "settings/setCliSearch", text: e.target.value })} />
            <div className="cli-avail-grid" id="settingsAvailCliList">
              {AVAILABLE_CLI_CATALOG.filter((c) => !installedIds.has(c.id) && (!qCli || `${c.name} ${c.org}`.toLowerCase().includes(qCli))).map((c) => (
                <div className="cli-avail-card" key={c.id}>
                  <div className="od-row" style={{ "--od-gap": "9px" } as CSSProperties}>
                    <CliLogoBox name={c.name} size={26} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: "12.5px", fontWeight: 700 }}>{c.name}</div>
                      <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{c.org}</div>
                    </div>
                  </div>
                  <div className="path-pill">
                    {c.broken
                      ? `${c.name} was found but could not be launched — its wrapper or shim points at a missing target.`
                      : <>{c.name} (<code>{c.cmd}</code>) was not found on your PATH.</>}
                  </div>
                  <div className="od-row" style={{ justifyContent: "space-between" }}>
                    <button type="button" className="pill-btn pill-light pill-sm" aria-label="Copy install command" data-testid={`setCliCopy-${c.id}`} onClick={() => { act({ type: "settings/cliAction", cliId: c.id, action: "copy" }); act({ type: "ui/toast", text: `Copied install command for ${c.name}` }); }}><UiIcon name="copy" size={12} /></button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`setCliInstall-${c.id}`} onClick={() => act({ type: "settings/cliAction", cliId: c.id, action: "install" })}>Install</button>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Crevv only probes your PATH. It never downloads a vendor CLI or creates an account for you.</div>
          </div>
        ) : null}

        <div className="card-subtle od-stack" style={{ "--od-gap": "10px", marginTop: "14px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div>
              <strong style={{ fontSize: "13px" }}>Platform CLIs</strong>
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Adapters that talk to one destination. Install each CLI and authorize it with your own credentials.</div>
            </div>
            <button type="button" className="pill-btn pill-light pill-sm"><UiIcon name="plus" size={12} /> Connect platform CLI…</button>
          </div>
          {(s.platformClis || []).map((pc) => {
            const ready = pc.status === "Ready";
            return (
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", background: "var(--ground-subtle)", padding: "9px 11px", borderRadius: "10px", border: "1px solid var(--rule-light)" }} key={pc.id}>
                <div className="od-row" style={{ "--od-gap": "9px" } as CSSProperties}>
                  <PlatformMark id={pc.destination} size={12} />
                  <div>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                      <strong style={{ fontSize: "12.5px" }}>{pc.name}</strong>
                      <span className="badge-pill badge-neutral">Platform CLI</span>
                    </div>
                    <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>→ {PLATFORM_NAME[pc.destination] ?? pc.destination} · {pc.note}</div>
                  </div>
                </div>
                <div className="od-cluster">
                  <span className={`badge-pill ${ready ? "badge-active" : "badge-neutral"}`}>{pc.status}</span>
                  {ready
                    ? <button type="button" className="pill-btn pill-light pill-sm" data-testid={`setPlatDisconnect-${pc.id}`} onClick={() => act({ type: "settings/togglePlatformCli", cliId: pc.id })}>Disconnect</button>
                    : <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`setPlatConnect-${pc.id}`} onClick={() => act({ type: "settings/togglePlatformCli", cliId: pc.id })}>Connect</button>}
                </div>
              </div>
            );
          })}
          <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>No adapter ships with keys. Each one signs in as the account you authorize, on this device.</div>
        </div>

        <div className="card-subtle od-stack" style={{ "--od-gap": "6px", marginTop: "14px" } as CSSProperties}>
          <strong style={{ fontSize: "13px" }}>▾ Memory model</strong>
          <label className="field-label" htmlFor="memoryModelSelect">Memory model</label>
          <DarkSelect className="select" id="memoryModelSelect" defaultValue={s.memoryModel}>
            {["Same as chat (antigravity)", "Same as chat (crevv)", "claude-sonnet-4-5", "deepseek-v4.1-flash", "gpt-5.2"].map((m) => <option value={m} key={m}>{m}</option>)}
          </DarkSelect>
          <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Optional. Uses the selected Local CLI when supported; choose a model only to override the default.</span>
        </div>

        <div style={{ background: "#0a0a0a", border: "1px solid var(--rule-light)", color: "#e8e8e8", borderRadius: "12px", padding: "14px", fontFamily: "var(--font-mono)", fontSize: "12px", lineHeight: 1.6, marginTop: "14px" }}>
          <div style={{ maxHeight: "110px", overflowY: "auto", marginBottom: "10px" }} id="settingsCliConsoleLog">
            {(MOCK_WORKBENCH.cliLogs ?? []).map((line, i) => <div key={i}>&gt; {line}</div>)}
          </div>
          <div className="od-row">
            <input id="settingsCliCmdInput" type="text" value={cliCmdDraft} onChange={(e) => setCliCmdDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && cliCmdDraft.trim()) { act({ type: "settings/cliAction", cliId: "cli-console", action: "run", value: cliCmdDraft.trim() }); setCliCmdDraft(""); } }} placeholder="Try: crevv status | crevv keys | help" style={{ flex: 1, background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.16)", borderRadius: "8px", padding: "7px 10px", color: "#fff", fontFamily: "var(--font-mono)", fontSize: "12px" }} data-testid="setCliCmdInput" />
            <button type="button" className="pill-btn pill-sky pill-sm" data-testid="setCliRunBtn" onClick={() => { if (cliCmdDraft.trim()) { act({ type: "settings/cliAction", cliId: "cli-console", action: "run", value: cliCmdDraft.trim() }); setCliCmdDraft(""); } }}>Run</button>
          </div>
        </div>
      </>
    );
  };

  // ---- Settings → Models: api-providers pane（原型 buildApiProvidersPaneHtml L6827-6916）----
  const apiProvidersPane = () => {
    const sel = s.selectedProviderId || "anthropic";
    const p = providerFor(sel);
    const d = providerDraftFor(s, sel);
    const saved = apiKeys.filter((k) => k.provider === sel);
    const hasKey = saved.length > 0;
    const models = p.models && p.models.length ? p.models : ["custom-model"];
    return (
      <>
        <div className="prov-chip-grid">
          {BYOK_PROVIDERS.map((x) => (
            <button type="button" className={`prov-chip${x.id === sel ? " active" : ""}`} key={x.id} data-testid={`setProviderChip-${x.id}`} onClick={() => { setProviderTab("api-providers"); act({ type: "settings/setProvider", providerId: x.id, patch: {} }); }}>
              {x.label}
              {apiKeys.some((k) => k.provider === x.id) ? <span className="prov-chip-dot" /> : null}
            </button>
          ))}
        </div>

        <div className="cli-provider-card od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
              <strong style={{ fontSize: "14px" }}>{p.label} API</strong>
              <span className="badge-pill badge-neutral" title="Endpoint type">OpenAI-compatible</span>
            </div>
            <span className={`badge-pill ${hasKey ? "badge-active" : "badge-neutral"}`}>{hasKey ? "Key saved on this device" : "Not configured yet"}</span>
          </div>
          <div className="prov-warn">
            Complete the required fields to save this provider. Your current setup will remain active.{hasKey ? " A key for this provider is already on this device — saving again replaces it." : ""}
          </div>

          <div>
            <label className="field-label" htmlFor="providerPresetSelect">Provider preset</label>
            <DarkSelect className="select" id="providerPresetSelect" value={(d as Record<string, string>).preset || sel} data-testid="setProviderPreset" onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { preset: e.target.value } })}>
              {BYOK_PROVIDERS.map((x) => <option value={x.id} key={x.id}>{x.preset}</option>)}
            </DarkSelect>
          </div>

          <div>
            <label className="field-label" htmlFor="providerApiKey">API key <span className="req">*</span></label>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap" }}>
              <input className="input" id="providerApiKey" type={(apiKeys.find((k) => k.id === sel)?.revealed) ? "text" : "password"} placeholder={p.hint} value={(d as Record<string, string>).secret ?? ""} onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { secret: e.target.value } })} style={{ flex: 1, minWidth: "180px" }} autoComplete="off" spellCheck={false} aria-label="Your API key" data-testid="setProviderApiKey" />
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setProviderKeyShow" onClick={() => act({ type: "settings/toggleKeyReveal", providerId: sel })}>Show</button>
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setProviderGetKey" onClick={() => act({ type: "ui/toast", text: `Get key: ${p.label}` })}>Get key ↗</button>
            </div>
            <div className="field-hint">Stored locally on this device.</div>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap", marginTop: "6px" }}>
              <input className="input" id="providerPassphrase" type="password" placeholder="Local keyring passphrase" value={providerPassphrase} onChange={(e) => setProviderPassphrase(e.target.value)} aria-label="Local keyring passphrase" data-testid="setProviderPassphrase" style={{ flex: 1, minWidth: "180px" }} autoComplete="off" spellCheck={false} />
            </div>
            <div className="field-hint">Required to store the key in this device's keyring; never uploaded.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="providerBaseUrl">Base URL <span className="req">*</span></label>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap" }}>
              <input className="input" id="providerBaseUrl" type="text" value={(d as Record<string, string>).baseUrl ?? d.baseUrl} readOnly={!baseUrlUnlocked} onChange={(e) => patchDraft(sel, "baseUrl", e.target.value)} style={{ flex: 1, minWidth: "180px", fontFamily: "var(--font-mono)", fontSize: "12px" }} aria-label="Base URL" data-testid="setProviderBaseUrl" />
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setProviderBaseUrlUnlock" onClick={() => setBaseUrlUnlocked((v) => !v)}>Customize URL</button>
            </div>
            <div className="field-hint">Change this only if you use a proxy or compatible gateway.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="providerMaxTokens">Max tokens (optional)</label>
            <input className="input" id="providerMaxTokens" type="number" value={(d as Record<string, string>).maxTokens ?? ""} onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { maxTokens: e.target.value } })} placeholder="64000" data-testid="setProviderMaxTokens" />
            <div className="field-hint">Maximum response length. Leave blank to use the model default.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="providerModelSelect">Model <span className="req">*</span></label>
            <DarkSelect className="select" id="providerModelSelect" value={(d as Record<string, string>).model ?? d.model} data-testid="setProviderModel" onChange={(e) => patchDraft(sel, "model", e.target.value)}>
              {models.map((m) => <option value={m} key={m}>{m}</option>)}
            </DarkSelect>
          </div>

          <div className="card-subtle od-stack" style={{ "--od-gap": "6px", padding: "11px 12px" } as CSSProperties}>
            <strong style={{ fontSize: "12.5px" }}>▾ Memory model</strong>
            <label className="field-label" htmlFor="providerMemoryModelSelect">Memory model</label>
            <DarkSelect className="select" id="providerMemoryModelSelect" value={(d as Record<string, string>).memoryModel || d.memoryModel} data-testid="setProviderMemoryModel" onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { memoryModel: e.target.value } })}>
              <option value="same">Same as chat ({sel})</option>
              {models.map((m) => <option value={m} key={m}>{m}</option>)}
            </DarkSelect>
            <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Memory uses a separate model from chat. Defaults to your chat model.</span>
          </div>

          <div className="od-row" style={{ justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>No shared pool, no demo token. A blank key saves nothing.</span>
            <div className="od-cluster">
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setProviderTest" onClick={() => { act({ type: "ui/toast", text: `Tested ${p.label}` }); }}>Test</button>
              <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setProviderSave" onClick={() => { void saveApiProvider(sel, p.label, d, providerPassphrase, () => setProviderPassphrase(""), act); }}>{hasKey ? "Update provider" : "Save provider"}</button>
            </div>
          </div>
        </div>

        <div style={{ marginTop: "16px" }}>
          <div className="field-label">Saved on this device ({apiKeys.length})</div>
          <div className="od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
            {apiKeys.map((k) => {
              const prov = providerFor(k.provider);
              return (
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", background: "var(--ground-subtle)", padding: "9px 11px", borderRadius: "10px", border: "1px solid var(--rule-light)" }} key={k.id}>
                  <div style={{ minWidth: 0 }}>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                      <strong style={{ fontSize: "12.5px" }}>{k.name}</strong>
                      <span className="badge-pill badge-neutral">{prov.label}</span>
                      {(k.access || []).map((a) => <span className="badge-pill badge-sky" key={a}>{a}</span>)}
                      {k.lastTest ? <span className="badge-pill badge-active">{k.lastTest}</span> : null}
                    </div>
                    <div style={{ fontFamily: "var(--font-mono)", fontSize: "11.5px", color: "var(--ink-muted)", marginTop: "2px" }}>{k.revealed ? k.secret : k.mask}{k.model ? ` · ${k.model}` : ""}</div>
                  </div>
                  <div className="od-cluster">
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`setKeyReveal-${k.id}`} onClick={() => act({ type: "settings/toggleKeyReveal", providerId: k.id })}>{k.revealed ? "Hide" : "Reveal"}</button>
                    <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`setKeyTest-${k.id}`} onClick={() => act({ type: "ui/toast", text: `Tested ${k.name}` })}>Test</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" data-testid={`setKeyRemove-${k.id}`} onClick={() => act({ type: "settings/removeApiKey", providerId: k.id })}>Remove</button>
                  </div>
                </div>
              );
            }) || <div className="card-subtle section-sub" style={{ fontSize: "12px" }}>No keys yet. Pick a provider above and paste your own key.</div>}
          </div>
          <div style={{ fontSize: "11px", color: "var(--ink-subtle)", marginTop: "8px" }}><UiIcon name="lock" size={10} /> Keys stay on this device.</div>
        </div>
      </>
    );
  };

  // ---- Settings → Media pane（原型 buildMediaProvidersPaneHtml L6955-7062）----
  const mediaPane = () => {
    const sel = s.selectedMediaProviderId || MEDIA_PROVIDERS[0].id;
    const m = MEDIA_PROVIDERS.find((x) => x.id === sel) ?? MEDIA_PROVIDERS[0];
    const cfg = (MOCK_WORKBENCH.mediaConfigs ?? []).find((c) => c.provider === sel);
    const configuredCount = (MOCK_WORKBENCH.mediaConfigs ?? []).length;
    return (
      <>
        <div className="od-row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
          <div>
            <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "6px" }}>Media providers</h2>
            <p className="section-sub" style={{ margin: 0 }}>Connect providers for image, video, audio, and search.</p>
          </div>
          <button type="button" className="pill-btn pill-light pill-sm"><UiIcon name="refresh" size={12} /> Refresh providers</button>
        </div>

        <div className="media-prov-row">
          <span className="media-prov-label">Providers</span>
          <div className="prov-chip-grid" style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
            {MEDIA_PROVIDERS.map((x) => (
              <button type="button" className={`prov-chip${x.id === sel ? " active" : ""}`} key={x.id} data-testid={`setMediaProviderChip-${x.id}`} onClick={() => act({ type: "settings/setMediaProvider", patch: { selectedMediaProviderId: x.id } })}>
                <span className="media-chip-avatar">{x.name.slice(0, 1)}</span>
                {x.name}
                {(MOCK_WORKBENCH.mediaConfigs ?? []).some((c) => c.provider === x.id) ? <span className="media-chip-saved" title="Configured on this device" /> : null}
              </button>
            ))}
          </div>
        </div>

        <div className="cli-provider-card od-stack" style={{ "--od-gap": "13px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap" }}>
            <div>
              <strong style={{ fontSize: "15px", display: "block" }}>{m.name}</strong>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>{m.sub}</span>
            </div>
            <span className={`badge-pill ${cfg ? "badge-active" : "badge-sky"}`} title="Modalities and configuration type">{m.kinds.join(" · ")} · {m.cfg}</span>
          </div>

          <div>
            <label className="field-label" htmlFor="mediaApiKey">API key <span className="req">*</span></label>
            <div className="key-field">
              <input className="input" id="mediaApiKey" type={mediaKeyShown ? "text" : "password"} placeholder="Paste API key" value={mediaDraft.apiKey ?? ""} onChange={(e) => setMediaDraft((d) => ({ ...d, apiKey: e.target.value }))} style={{ paddingRight: "38px" }} autoComplete="off" spellCheck={false} aria-label={`${m.name} API key`} data-testid="setMediaApiKey" />
              <button type="button" className="key-eye" id="mediaKeyShowBtn" aria-label="Show key" data-testid="setMediaKeyShow" onClick={() => setMediaKeyShown((v) => !v)}><UiIcon name="eye" size={14} /></button>
            </div>
            <div className="field-hint">{cfg ? `A key for ${m.name} is already on this device (${cfg.mask}) — saving again replaces it.` : "Stored on this device."}</div>
          </div>

          <div>
            <label className="field-label" htmlFor="mediaBaseUrl">Base URL <span className="req">*</span></label>
            <input className="input" id="mediaBaseUrl" type="text" value={mediaDraft.baseUrl ?? m.base} onChange={(e) => setMediaDraft((d) => ({ ...d, baseUrl: e.target.value }))} style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }} aria-label="Base URL" placeholder={m.base} data-testid="setMediaBaseUrl" />
            <div className="field-hint">Change this only for a proxy or a compatible gateway in front of {m.name}.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="mediaModelInput">Model</label>
            <input className="input" id="mediaModelInput" type="text" value={mediaDraft.model ?? ""} onChange={(e) => setMediaDraft((d) => ({ ...d, model: e.target.value }))} placeholder={m.models.length > 1 ? `${m.models[0]} or ${m.models[1]}` : m.models[0]} list="mediaModelOptions" style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }} data-testid="setMediaModel" />
            <datalist id="mediaModelOptions">{m.models.map((md) => <option value={md} key={md} />)}</datalist>
            <div className="field-hint">Suggested for this provider: {m.models.map((md, i) => <span style={{ fontFamily: "var(--font-mono)" }} key={md}>{i > 0 ? " · " : ""}{md}</span>)}</div>
          </div>

          <div className="media-docs-strip">
            <div>
              <strong style={{ fontSize: "12.5px", display: "block" }}>Documentation</strong>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>View setup instructions for this provider.</span>
            </div>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="setMediaDocs" onClick={() => act({ type: "ui/toast", text: `Docs for ${m.name}` })}>View docs <UiIcon name="external" size={11} /></button>
          </div>

          <div className="media-foot">
            <span className="media-foot-note">Changes are not saved until you select Save.</span>
            <div className="od-cluster">
              <button type="button" className="pill-btn pill-light pill-sm" disabled={!s.mediaConfigured && !cfg} data-testid="setMediaClear" onClick={() => {
                // CV-76 E11-2（D-2 A）：清配置同步清 masked 标记；明文只在内存，无需清 store。
                act({ type: "settings/setMediaProvider", patch: { selectedMediaProviderId: sel, showMediaDefaults: false, mediaConfigured: false, mediaKeyMask: "" } });
                setMediaDraft((d) => ({ ...d, apiKey: "" }));
                act({ type: "ui/toast", text: "Cleared media configuration" });
              }}>Clear configuration</button>
              <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setMediaSave" onClick={() => {
                // CV-76 E11（D-2 A，Victoria 裁定）：明文 mediaDraft.apiKey 只留组件内存；
                // 派发 patch 绝不含明文，只写掩码尾号 + 配置标记 + 非敏感字段（INV-76-10）。
                const key = mediaDraft.apiKey ?? "";
                const mask = key ? `••••${key.slice(-4)}` : "";
                act({ type: "settings/setMediaProvider", patch: {
                  selectedMediaProviderId: sel,
                  showMediaDefaults: true,
                  mediaConfigured: true,
                  mediaKeyMask: mask,
                  mediaBaseUrl: mediaDraft.baseUrl ?? "",
                  mediaModel: mediaDraft.model ?? "",
                } });
                act({ type: "ui/toast", text: `Saved ${m.name}` });
              }}>{s.mediaConfigured || cfg ? "Save changes" : "Save"}</button>
            </div>
          </div>
        </div>

        <button type="button" className="cli-provider-card od-row" style={{ justifyContent: "space-between", textAlign: "left", width: "100%", marginTop: "14px" }} data-testid="setMediaComingSoon" onClick={() => act({ type: "settings/setMediaProvider", patch: { showComingSoonMedia: !s.showComingSoonMedia } })}>
          <strong style={{ fontSize: "13px" }}>{s.showComingSoonMedia ? "▾" : "▸"} Coming soon ({MEDIA_COMING_SOON.length})</strong>
          <span className="badge-pill badge-neutral">{s.showComingSoonMedia ? "Hide" : "Show"}</span>
        </button>
        {s.showComingSoonMedia ? (
          <div className="card-subtle od-stack" style={{ "--od-gap": 0, marginTop: "10px" } as CSSProperties}>
            <p className="section-sub" style={{ fontSize: "12px", marginBottom: "4px" }}>Planned adapters — nothing to configure yet. {configuredCount ? `${configuredCount} provider${configuredCount === 1 ? "" : "s"} configured on this device.` : "No media provider configured on this device yet."}</p>
            {MEDIA_COMING_SOON.map((cs) => (
              <div className="cs-row" key={cs.id}>
                <div>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}><strong style={{ fontSize: "12.5px" }}>{cs.name}</strong></div>
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{cs.sub}</div>
                </div>
                <button type="button" className="pill-btn pill-light pill-sm">View docs ↗</button>
              </div>
            ))}
          </div>
        ) : null}

        <button type="button" className="cli-provider-card od-row" style={{ justifyContent: "space-between", textAlign: "left", width: "100%", marginTop: "14px" }}>
          <strong style={{ fontSize: "13px" }}>{s.showMediaDefaults ? "▾" : "▸"} Studio defaults</strong>
          <span className="badge-pill badge-neutral">{s.showMediaDefaults ? "Hide" : "Show"}</span>
        </button>
        {s.showMediaDefaults ? (
          <div className="card-subtle od-stack" style={{ "--od-gap": "14px", marginTop: "10px" } as CSSProperties}>
            <div>
              <strong style={{ fontSize: "13px", display: "block" }}>Engine routing</strong>
              <p className="section-sub" style={{ fontSize: "12px", margin: "3px 0 0" }}>One provider per slot, in any combination you like. Nothing is pre-selected and Crevv ranks nothing — pick whichever provider you saved a key for, and this device remembers it.</p>
            </div>
          </div>
        ) : null}
      </>
    );
  };

  // ---- 右栏按 section 切换（原型 L7079-7171 逐字）----
  const rightHtml = () => {
    if (section === "models") {
      return (
        <>
          <div className="card-subtle od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
            <div className="od-stack" style={{ "--od-gap": "3px", flex: "1 1 320px" } as CSSProperties}>
              <div className="od-cluster" style={{ "--od-gap": "7px" } as CSSProperties}>
                <span className="badge-pill badge-sky">BYOK</span>
                <strong style={{ fontSize: "13px" }}>Your own CLIs, your own API keys</strong>
              </div>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Crevv never hosts, mints or shares publishing credentials. Whatever you connect here is stored only on this device.</span>
            </div>
            <button type="button" className="pill-btn pill-outline pill-sm" onClick={() => { setSection("models"); setProviderTab("api-providers"); }}>Manage your keys ›</button>
          </div>
          <div className="seg-tabs" style={{ marginBottom: "16px" }}>
            <button type="button" className={`seg-tab${providerTab === "local-cli" ? " active" : ""}`} data-testid="setProviderTabLocal" onClick={() => setProviderTab("local-cli")}>Local CLI ({installedClis.length})</button>
            <button type="button" className={`seg-tab${providerTab === "api-providers" ? " active" : ""}`} data-testid="setProviderTabApi" onClick={() => setProviderTab("api-providers")}>API providers ({apiKeys.length})</button>
          </div>
          {providerTab === "local-cli" ? localCliPane() : apiProvidersPane()}
        </>
      );
    }
    if (section === "general") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "14px" }}>General Preferences</h2>
          <div className="od-stack" style={{ "--od-gap": "14px" } as CSSProperties}>
            <div className="accounts-grid">
              <div><label className="field-label" htmlFor="setGeneralLang">Interface / Copy Language</label><DarkSelect className="select" id="setGeneralLang" value={s.general?.language} data-testid="setGeneralLang" onChange={(e) => act({ type: "settings/setGeneral", key: "language", value: e.target.value })}>{["English (UI)", "繁體中文 (Traditional Chinese)", "简体中文 (Simplified Chinese)"].map((v) => <option value={v} key={v}>{v}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setDefaultMode">Default Studio Mode</label><DarkSelect className="select" id="setDefaultMode" value={s.general?.defaultMode} data-testid="setDefaultMode" onChange={(e) => act({ type: "settings/setGeneral", key: "defaultMode", value: e.target.value })}>{STUDIO_TYPE_KEYS.map((k) => <option value={k} key={k}>{typeLabel(k)}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setTimezone">Timezone</label><DarkSelect className="select" id="setTimezone" value={s.general?.timezone} data-testid="setTimezone" onChange={(e) => act({ type: "settings/setGeneral", key: "timezone", value: e.target.value })}>{["Asia/Taipei (UTC+8)", "America/Los_Angeles (UTC-8)", "UTC"].map((v) => <option value={v} key={v}>{v}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setDateFormat">Date / Time Format</label><DarkSelect className="select" id="setDateFormat" value={s.general?.dateFormat} data-testid="setDateFormat" onChange={(e) => act({ type: "settings/setGeneral", key: "dateFormat", value: e.target.value })}>{["24-hour (YYYY-MM-DD)", "12-hour (MM/DD/YYYY)"].map((v) => <option value={v} key={v}>{v}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setDensitySelect">Layout Density</label><DarkSelect className="select" id="setDensitySelect" value={s.general?.density === "compact" ? "compact" : "standard"} data-testid="setDensitySelect" onChange={(e) => act({ type: "settings/setDensity", density: e.target.value })}><option value="standard">Standard (Spacious)</option><option value="compact">Compact</option></DarkSelect></div>
              <div><label className="field-label" htmlFor="setFontScaleSelect">Text Size</label><DarkSelect className="select" id="setFontScaleSelect" value={s.general?.fontScale === "large" ? "large" : "standard"} data-testid="setFontScaleSelect" onChange={(e) => act({ type: "settings/setGeneral", key: "fontScale", value: e.target.value })}><option value="standard">Standard (15px)</option><option value="large">Large (16px)</option></DarkSelect></div>
            </div>
            <div className="card-subtle od-stack" style={{ "--od-gap": "7px" } as CSSProperties} data-testid="settings-mkt-regions">
              <strong style={{ fontSize: "13.5px" }}>Marketing Calendar Regions</strong>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Default region is used when no manual regions are selected; manual selections win otherwise.</span>
              <div className="od-cluster" style={{ "--od-gap": "8px" } as CSSProperties}>
                {MARKETING_CALENDAR_REGIONS.map((code) => (
                  <label key={`default-${code}`} className="od-cluster" style={{ "--od-gap": "3px" } as CSSProperties}>
                    <input
                      type="radio"
                      name="settings-mkt-default"
                      value={code}
                      checked={mktDefault === code}
                      onChange={() => {
                        setMktSaved(false);
                        setMktDefault(code);
                      }}
                    />
                    <span style={{ fontSize: "12px" }}>{code} (default)</span>
                  </label>
                ))}
              </div>
              <div className="od-cluster" style={{ "--od-gap": "8px" } as CSSProperties}>
                {MARKETING_CALENDAR_REGIONS.map((code) => (
                  <label key={`manual-${code}`} className="od-cluster" style={{ "--od-gap": "3px" } as CSSProperties}>
                    <input
                      type="checkbox"
                      data-testid={`settings-mkt-region-${code}`}
                      checked={mktManual.includes(code)}
                      onChange={() => toggleManualRegion(code)}
                    />
                    <span style={{ fontSize: "12px" }}>{code}</span>
                  </label>
                ))}
              </div>
              <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                <button
                  type="button"
                  className="pill-btn pill-dark pill-sm"
                  data-testid="settings-mkt-save"
                  onClick={saveMarketingRegions}
                >
                  Save Regions
                </button>
                {mktSaved ? (
                  <span data-testid="settings-mkt-saved" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Saved</span>
                ) : null}
              </div>
            </div>
            <div className="card-subtle od-stack" style={{ "--od-gap": "6px", background: "var(--sky-soft)", borderColor: "var(--sky-selected)" } as CSSProperties}>
              <div className="od-cluster" style={{ "--od-gap": "7px" } as CSSProperties}>
                <span className="badge-pill badge-active"><UiIcon name="lock" size={10} /> Manual approval</span>
                <strong style={{ fontSize: "13.5px" }}>Live publishing always asks you first</strong>
              </div>
              <span style={{ fontSize: "12px", color: "var(--ink-ui)" }}>There is no global “one-click publish” switch. Studio, Quick Post, Calendar and workflow runs each stop for a confirm. If you want a specific plan or workflow to send without the extra click, turn on Auto-approve on that plan or workflow — the badge there will say so.</span>
              <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                <button type="button" className="pill-btn pill-light pill-sm">Review workflow gates ›</button>
                <button type="button" className="pill-btn pill-light pill-sm">Review distribution plans ›</button>
              </div>
            </div>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Auto-save workspace drafts locally</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Keep Canvas, Studio, and Library changes synced continuously</span>
              </span>
              <input type="checkbox" id="setAutoSave" checked={!!s.general?.autoSave} data-testid="setAutoSave" onChange={() => act({ type: "settings/toggleAutoSave" })} />
            </label>
          </div>
        </>
      );
    }
    if (section === "instructions") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "6px" }}>Instructions &amp; Rules</h2>
          <p className="section-sub" style={{ marginBottom: "12px" }}>Optional guidelines injected into Home Chat and Studio drafting. They are prompts for your own models, not Crevv policy.</p>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <div className="od-cluster">
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setRuleAddHype" onClick={() => setRulesDraft((t) => `${t ?? s.instructions ?? ""}\n- Avoid hype claims`.trim())}>+ Avoid hype claims</button>
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setRuleAddContinuity" onClick={() => setRulesDraft((t) => `${t ?? s.instructions ?? ""}\n- Novel Continuity Guard`.trim())}>+ Novel Continuity Guard</button>
            </div>
            <textarea className="textarea" id="setInstructionsInput" rows={5} value={rulesDraft ?? s.instructions} data-testid="setInstructionsInput" onChange={(e) => setRulesDraft(e.target.value)} />
            <div className="od-row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setSaveRules" onClick={() => { const next = rulesDraft ?? s.instructions; if (!(next ?? "").trim()) return; act({ type: "settings/setInstructions", text: next }); act({ type: "ui/toast", text: "Rules saved" }); }}>Save Rules</button>
            </div>
          </div>
        </>
      );
    }
    if (section === "memory") {
      const mq = (s.memorySearch || "").trim().toLowerCase();
      const entries = (s.memoryEntries ?? []).filter((m) => !mq || `${m.scope} ${m.title} ${m.text}`.toLowerCase().includes(mq));
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "12px" }}>Memory</h2>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Enable Persistent Workspace Memory</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Enforces locked character bibles, brand tone &amp; analytics learnings</span>
              </span>
              <input type="checkbox" id="setMemoryEnabled" checked={!!s.memoryEnabled} data-testid="setMemoryEnabled" onChange={() => act({ type: "settings/setMemory", key: "enabled", value: !s.memoryEnabled })} />
            </label>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <input className="input" id="setMemorySearchInput" type="search" value={s.memorySearch ?? ""} data-testid="setMemorySearch" onChange={(e) => act({ type: "settings/setMemory", key: "search", value: e.target.value })} placeholder="Search memory entries..." style={{ maxWidth: "260px" }} />
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setMemoryResetChat" onClick={() => act({ type: "ui/toast", text: "Home chat history reset" })}>Reset Home Chat History</button>
            </div>
            <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties} id="settingsMemoryListBox">
              {entries.map((m) => (
                <div className="cli-provider-card od-stack" style={{ "--od-gap": "6px" } as CSSProperties} key={m.id}>
                  <div className="od-row" style={{ justifyContent: "space-between" }}>
                    <div className="od-cluster">
                      <span className="badge-pill badge-sky">{m.scope}</span>
                      <strong>{m.title}</strong>
                    </div>
                    <div className="od-cluster">
                      <button type="button" className="pill-btn pill-light pill-sm" data-testid={`setMemLock-${m.id}`} onClick={() => act({ type: "settings/toggleMemoryLock", memoryId: m.id })}>{m.locked ? "Locked" : "Unlocked"}</button>
                      <button type="button" className="pill-btn pill-danger pill-sm" data-testid={`setMemRemove-${m.id}`} onClick={() => act({ type: "settings/removeMemory", memoryId: m.id })}>Remove</button>
                    </div>
                  </div>
                  <input className="input" type="text" defaultValue={m.text} data-testid={`setMemText-${m.id}`} onChange={(e) => act({ type: "settings/updateMemoryText", memoryId: m.id, text: e.target.value })} style={{ fontSize: "12.5px", padding: "6px 10px" }} aria-label="Memory rule text" />
                </div>
              )) || <p className="section-sub">No memory entries match your search.</p>}
            </div>
            <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
              <strong style={{ fontSize: "13px" }}>+ Add Memory Rule</strong>
              <div className="accounts-grid">
                <input className="input" id="newMemScopeInput" type="text" placeholder="Scope (e.g. Character Bible)" value={memDraft.scope} data-testid="setNewMemScope" onChange={(e) => setMemDraft((d) => ({ ...d, scope: e.target.value }))} />
                <input className="input" id="newMemTitleInput" type="text" placeholder="Rule title" value={memDraft.title} data-testid="setNewMemTitle" onChange={(e) => setMemDraft((d) => ({ ...d, title: e.target.value }))} />
              </div>
              <div className="od-row">
                <input className="input" id="newMemTextInput" type="text" placeholder="Describe locked visual, outfit, tone, or pacing detail..." value={memDraft.text} data-testid="setNewMemText" onChange={(e) => setMemDraft((d) => ({ ...d, text: e.target.value }))} />
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setAddMemRule" onClick={() => {
                  if (!memDraft.title.trim()) return;
                  // CV-76 E14-2：重复同键（scope+title+text）不产生重复项。
                  if ((s.memoryEntries ?? []).some((m) => m.title === memDraft.title && m.scope === (memDraft.scope || "General") && m.text === memDraft.text)) return;
                  act({ type: "settings/addMemory", memory: { id: `mem-${Date.now()}`, scope: memDraft.scope || "General", title: memDraft.title, text: memDraft.text, locked: false } });
                  setMemDraft({ scope: "", title: "", text: "" });
                }}>Add Rule</button>
              </div>
            </div>
          </div>
        </>
      );
    }
    if (section === "media") {
      return mediaPane();
    }
    if (section === "mcp") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "12px" }}>Crevv MCP Servers</h2>
          <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
            {(s.mcpServers ?? []).map((m) => (
              <div className="cli-provider-card od-stack" style={{ "--od-gap": "8px" } as CSSProperties} key={m.id}>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div className="od-cluster">
                    <strong style={{ fontSize: "14px" }}>{m.name}</strong>
                    <span className={`badge-pill ${m.enabled ? "badge-active" : "badge-neutral"}`}>{m.enabled ? `Connected · ${m.latency || "20ms"}` : "Paused"}</span>
                  </div>
                  <div className="od-cluster">
                    {/* CV-50 E15：原型 L9577-9583——Ping 换延迟徽标（10-28ms 随机）、
                        Enable/Disable 切 enabled、Remove 按 id 删。 */}
                    <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setMcpPing" onClick={() => act({ type: "settings/pingMcp", serverId: m.id, latency: `${10 + Math.floor(Math.random() * 18)}ms` })}>Ping</button>
                    <button type="button" className={`pill-btn ${m.enabled ? "pill-light" : "pill-dark"} pill-sm`} data-testid={`setMcpToggle-${m.id}`} onClick={() => act({ type: "settings/toggleMcp", serverId: m.id })}>{m.enabled ? "Disable" : "Enable"}</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Remove MCP" data-testid={`setMcpRemove-${m.id}`} onClick={() => act({ type: "settings/removeMcp", serverId: m.id })}><UiIcon name="trash" size={12} /></button>
                  </div>
                </div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{m.desc}</div>
                <div className="od-cluster">
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--ink-subtle)" }}>{m.endpoint || "stdio://mcp"}</span>
                  {(m.tools || []).map((tl) => <span className="kbd-chip" key={tl}>{tl}</span>)}
                </div>
              </div>
            ))}
            <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
              <strong style={{ fontSize: "13px" }}>+ Add Custom MCP Server</strong>
              <div className="accounts-grid">
                <input className="input" id="newMcpNameInput" data-testid="newMcpNameInput" type="text" placeholder="Server name" value={mcpDraft.name} onChange={(e) => setMcpDraft((d) => ({ ...d, name: e.target.value }))} />
                <input className="input" id="newMcpEndpointInput" data-testid="newMcpEndpointInput" type="text" placeholder={"stdio://... or http" + "s://..."} value={mcpDraft.endpoint} onChange={(e) => setMcpDraft((d) => ({ ...d, endpoint: e.target.value }))} />
              </div>
              <div className="od-row">
                <input className="input" id="newMcpDescInput" data-testid="newMcpDescInput" type="text" placeholder="Exposed tools or purpose..." value={mcpDraft.desc} onChange={(e) => setMcpDraft((d) => ({ ...d, desc: e.target.value }))} />
                {/* CV-50 E15：原型 L9583-9588——非空名才入列表，id 由调用方生成，
                    默认 endpoint/desc/tools/latency 与原型同。 */}
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setAddMcpBtn" onClick={() => {
                  const name = mcpDraft.name.trim();
                  if (!name) return;
                  act({
                    type: "settings/addMcp",
                    server: {
                      id: `mcp-${Date.now()}`,
                      name,
                      endpoint: mcpDraft.endpoint.trim() || "stdio://custom",
                      desc: mcpDraft.desc.trim() || "Custom MCP",
                      tools: ["custom_tool"],
                      enabled: true,
                      latency: "18ms",
                    },
                  });
                  setMcpDraft({ name: "", endpoint: "", desc: "" });
                }}>Add MCP</button>
              </div>
            </div>
          </div>
        </>
      );
    }
    if (section === "privacy") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "14px" }}>Privacy &amp; Workspace Backup</h2>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Local-first workspace storage</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Drafts, canvases and personas live in this browser on this device — no Crevv account, no server copy</span>
              </span>
              {/* CV-50 E16：复选框写回 settings.privacyLocalFirst（原型 privacyLocalFirst）。 */}
              <input type="checkbox" id="setPrivacyLocal" data-testid="setPrivacyLocal" checked={s.privacyLocalFirst} onChange={(e) => act({ type: "settings/togglePrivacy", key: "privacyLocalFirst", value: e.target.checked })} />
            </label>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Mask API keys &amp; PII before LLM prompts</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Scrubs tokens, emails, and phone numbers in Home, Canvas &amp; Studio prompts</span>
              </span>
              {/* CV-50 E16：复选框写回 settings.privacyRedactPii。 */}
              <input type="checkbox" id="setPrivacyRedact" data-testid="setPrivacyRedact" checked={s.privacyRedactPii} onChange={(e) => act({ type: "settings/togglePrivacy", key: "privacyRedactPii", value: e.target.checked })} />
            </label>
            <div className="card-subtle od-cluster">
              {/* CV-50 E17：Export / Import / Reset 三按钮按 brief 明确标 N——
                  导出/导入涉及 Blob 下载与文件读取、Reset 涉及整树重置，均不在
                  本轮范围；不接 onClick，不做假时间戳。 */}
              <button type="button" className="pill-btn pill-dark pill-sm">Export Workspace JSON</button>
              <button type="button" className="pill-btn pill-light pill-sm">Import Backup JSON</button>
              <input type="file" id="importWorkspaceFileInput" accept=".json,application/json" hidden />
              <button type="button" className="pill-btn pill-danger pill-sm">Reset Demo Defaults</button>
            </div>
          </div>
        </>
      );
    }
    // about（原型 else 分支 L7160-7170）：Storage Footprint 用 React 侧同语义计算
    // （JSON.stringify(workbench).length；与原型数值不同——回报差异清单披露）。
    const bytesApprox = JSON.stringify(MOCK_WORKBENCH).length;
    const activeCli = installedClis.find((c) => c.id === s.activeCliId) ?? installedClis[0];
    const lockedCount = s.memoryEnabled ? (s.memoryEntries ?? []).filter((m) => m.locked).length : 0;
    return (
      <>
        <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "6px" }}>About crevv</h2>
        <p className="section-sub" style={{ marginBottom: "14px" }}>A local-first workbench other people use: connect your own CLIs and your own API keys, create content, send it to the destinations you connected, then automate those steps into a workflow you customize. Keys stay on this device. Publishing always waits for your confirmation.</p>
        <div className="cards-2col">
          <div className="card-subtle od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
            <div><strong>Version:</strong> Crevv Creator Studio</div>
            <div><strong>Active CLI:</strong> {activeCli?.name}</div>
            <div><strong>Storage Footprint:</strong> {formatBytes(bytesApprox)}</div>
          </div>
          <div className="card-subtle od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
            <div><strong>Projects / Boards:</strong> {MOCK_WORKBENCH.projects.length} projects · {MOCK_WORKBENCH.canvas.boards.length} boards</div>
            <div><strong>Memory Rules:</strong> {(s.memoryEntries ?? []).length} ({lockedCount} locked)</div>
            <div><strong>Active Plugins / Calendar:</strong> {MOCK_WORKBENCH.plugins.filter((p) => p.enabled).length}/{MOCK_WORKBENCH.plugins.length} · {MOCK_WORKBENCH.calendar.events.length} events</div>
          </div>
        </div>
        <div className="od-row" style={{ marginTop: "14px", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <span className="section-sub" id="settingsDiagStatus">All 11 views, isolated per-project Studio bundles &amp; closed-loop hooks ready.</span>
          {/* CV-76 E18（D-5 A）：本地自检——校验 store 必要字段/集合无重复/序列化往返非 null，
              结果写入本地 marker 并可见；零真实外部 API。 */}
          <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setRunSelfCheck" onClick={() => {
            let passed = 0;
            let failed = 0;
            const check = (ok: boolean) => { if (ok) passed += 1; else failed += 1; };
            check(!!store && Array.isArray(store.workflows));
            check(Array.isArray(store?.community));
            check(Array.isArray(store?.plugins));
            const ids = (store?.community ?? []).map((c) => c.id);
            check(new Set(ids).size === ids.length);
            let roundTripOk = false;
            try {
              if (fullStore) roundTripOk = hydrateWorkbench(JSON.parse(JSON.stringify(serializeWorkbench(fullStore)))) !== null;
            } catch { roundTripOk = false; }
            check(roundTripOk);
            check(!JSON.stringify(store?.settings ?? {}).includes("sk-test-secret"));
            act({ type: "settings/setLocalMeta", patch: { lastSelfCheck: { passed, failed, at: new Date().toISOString() } } });
            act({ type: "ui/toast", text: `Self-check: ${passed} passed, ${failed} failed (local)` });
          }}>Run Self-Check</button>
          {s.lastSelfCheck ? (
            <span data-testid="setSelfCheckResult" data-passed={s.lastSelfCheck.passed} data-failed={s.lastSelfCheck.failed}>
              {s.lastSelfCheck.passed} passed / {s.lastSelfCheck.failed} failed
            </span>
          ) : null}
        </div>
      </>
    );
  };

  const populated = (
    <div className="settings-shell" data-testid="settings-shell">
      <aside className="settings-nav-pane" aria-label="Settings sections" data-testid="settings-nav-pane">
        {/* CV-50 E18（允许项）：data-nav="home" 接 navigateTo（home.tsx L72 同款 go 语义）。 */}
        <button type="button" className="nav-item" data-nav="home" data-testid="setBackHome" style={{ marginBottom: "6px", color: "var(--ink-muted)" }} onClick={() => { act({ type: "nav/set", nav: "home" }); navigateTo("home"); }}>‹ Back to Home</button>
        {NAV_ITEMS.map((item) => (
          <button
            type="button"
            key={item.id}
            data-testid={`settings-nav-${item.id}`}
            className={`settings-nav-item${section === item.id ? " active" : ""}`}
            data-settings-sec={item.id}
            onClick={() => setSection(item.id)}
          >
            <UiIcon name={item.icon} size={15} />
            <span>{item.label}</span>
          </button>
        ))}
      </aside>
      <div className="settings-content-card" data-testid="settings-content-card">{rightHtml()}</div>
    </div>
  );

  return (
    <PageFrame id="settings" title="Settings" subtitle="Installed CLIs, your own API keys, Memory, Media defaults, MCP & Backup">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="这里还没有记录"
        emptyBody="可用 CLI / 已存 key / MCP / media provider / instructions 均可在此添加。"
        emptyActions={
          <>
            <ActionButton id="settings-add-mcp">Add MCP</ActionButton>
            <ActionButton id="settings-connect-cli">Connect platform CLI</ActionButton>
            <ActionButton id="settings-save-key">Save key</ActionButton>
          </>
        }
        skeleton={<SkeletonSettings />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
