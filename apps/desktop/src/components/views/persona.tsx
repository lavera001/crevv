/**
 * persona.tsx — Persona 与渠道页（原型 renderPersona() 默认态的原样移植）
 *
 * 负责：persona 切换 pill 行（chip-dot + Edit/New）、profile 卡（42px 头像、
 * 名称、tagline、8 connected channels 徽章、cards-3col 三块信息）、四个渠道
 * 分组（Connected / Ready to connect / Coming soon · Global / Coming soon ·
 * Chinese，组空即整组不渲染）与目的地卡（PlatformMark 18 + 名称/徽章/handle
 * 行 + Manage/Connect），以及三态。
 * 不负责：样式（persona.css.ts）；真实渠道连接与 probe、bridge、路由与三态。
 * 存在理由：分组为空即不渲染是原型明确规则（renderDestSection L6317），
 * 集中实现可避免空组留下无意义的边框；DOM 与类名照搬原型，皮肤级联才一致。
 * 测试契约保留：persona-chips / persona-profile / persona-info-blocks /
 * persona-group-N / persona-skeleton / 空态文案。
 * 注：TriggerBar（骨架页 dialog 触发 affordance）随 b3 原型化移除——原型入口
 * 按钮在正文 verbatim 落地（L6336 Edit Persona / New Persona），可见触发条
 * 泄漏 innerText 且不在原型 DOM 中（textcheck only-R 实证）。
 * 数据全部来自 bridge-contract.draft.ts 的 mock（personas、MOCK_DESTINATIONS、
 * settings.platformClis），platformHasAdapter 逐字照原型（L1851）。
 */

import { MOCK_DESTINATIONS, type Persona, type SettingsState } from "../../bridge-contract.draft";
import { createInitialWorkbenchData } from "../state/initial";
import { useWorkbenchDataOptional, useWorkbenchDispatchOptional } from "../state/WorkbenchProvider";
import {
  LOCAL_NOTE_BADGE,
  countLiveConnectedChannels,
  isLocalNoteSaved,
  isPlatformLiveConnected,
  useBlueskyState,
  type BlueskyConnectionState,
} from "../state/socialStatus";
import type { WorkbenchAction } from "../state/actions";
import { PageStates } from "../ui/PageStates";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load personas: retry or restart the core";
const GROUPS = ["Connected", "Ready to connect", "Coming soon · Global", "Coming soon · Chinese"];
const GROUP_SUBS = ["publishing here already", "you bring the credential", "no adapter shipped yet", "no adapter shipped yet"];

/// 原型 BYO_PLATFORMS（L1843）：chat 型目的地自带凭据接入。
const BYO_PLATFORMS = new Set(["telegram", "slack", "discord", "whatsapp"]);

type PlatformCliRow = SettingsState["platformClis"][number];

function platformCliFor(platId: string, platformClis: PlatformCliRow[]): boolean {
  return platformClis.some((p) => p.destination === platId && p.status === "Ready");
}

function platformHasAdapter(platId: string, platformClis: PlatformCliRow[]): boolean {
  if (platId === "bluesky") return true;
  const row = MOCK_DESTINATIONS.find((p) => p.id === platId);
  return Boolean(row && (row.adapter || row.byo)) || platformCliFor(platId, platformClis);
}

/// 单张目的地卡：仅 Bluesky 在 real social.status === "connected" 时显示绿 Connected；
/// 非 Bluesky 若保存了本地 handle，一律显示中性 badge-neutral "Local note only · unverified"。
function DestCard({
  per,
  pid,
  bluesky,
  platformClis,
  act,
}: {
  per: Persona;
  pid: string;
  bluesky: BlueskyConnectionState;
  platformClis: PlatformCliRow[];
  act: (a: WorkbenchAction) => void;
}) {
  const acc = per.accounts?.[pid] ?? { connected: false, handle: "", followers: "" };
  const canConnect = platformHasAdapter(pid, platformClis);
  const isBluesky = pid === "bluesky";
  const isLive = isPlatformLiveConnected(pid, bluesky);
  const isNote = isLocalNoteSaved(pid, acc);
  const isByo = BYO_PLATFORMS.has(pid);

  let badgeCls = "badge-soon";
  let badgeText = "Coming soon";
  let sub = "No adapter shipped yet";
  let action: React.ReactNode = (
    <button
      type="button"
      className="pill-btn pill-light pill-sm"
      data-testid={`personaNote-${pid}`}
      onClick={() =>
        act({
          type: "ui/openDialog",
          id: "socialAuthDialog",
          payload: { platformId: pid, personaId: per.id },
        })
      }
    >
      Add note
    </button>
  );

  if (isLive) {
    badgeCls = "badge-active";
    badgeText = "Connected";
    sub = bluesky.handle || acc.handle || "connected";
    action = (
      <button
        type="button"
        className="pill-btn pill-light pill-sm"
        data-testid={`personaManage-${pid}`}
        onClick={() =>
          act({
            type: "ui/openDialog",
            id: "socialAuthDialog",
            payload: { platformId: pid, personaId: per.id, manage: true },
          })
        }
      >
        Manage
      </button>
    );
  } else if (isBluesky && bluesky.status === "unreachable") {
    badgeCls = "badge-neutral";
    badgeText = "Unreachable";
    sub = bluesky.handle ? `${bluesky.handle} · could not verify` : "Could not reach Bluesky";
    action = (
      <button
        type="button"
        className="pill-btn pill-dark pill-sm"
        data-testid={`personaConnect-${pid}`}
        onClick={() =>
          act({
            type: "ui/openDialog",
            id: "socialAuthDialog",
            payload: { platformId: pid, personaId: per.id },
          })
        }
      >
        Reconnect
      </button>
    );
  } else if (isNote) {
    badgeCls = "badge-neutral";
    badgeText = LOCAL_NOTE_BADGE;
    sub = acc.handle || "local note";
    action = (
      <button
        type="button"
        className="pill-btn pill-light pill-sm"
        data-testid={`personaManage-${pid}`}
        onClick={() =>
          act({
            type: "ui/openDialog",
            id: "socialAuthDialog",
            payload: { platformId: pid, personaId: per.id, manage: true },
          })
        }
      >
        Edit note
      </button>
    );
  } else if (canConnect) {
    badgeCls = "badge-neutral";
    badgeText = "Not linked";
    sub = isBluesky
      ? "Connect with your Bluesky handle & app password"
      : isByo
        ? "Local note only — you supply the webhook"
        : "No handle saved yet";
    action = (
      <button
        type="button"
        className="pill-btn pill-dark pill-sm"
        data-testid={`personaConnect-${pid}`}
        onClick={() =>
          act({
            type: "ui/openDialog",
            id: "socialAuthDialog",
            payload: { platformId: pid, personaId: per.id },
          })
        }
      >
        {isBluesky ? "Connect" : "Add note"}
      </button>
    );
  }
  return (
    <div className="card od-row" style={{ justifyContent: "space-between", gap: "12px" }}>
      <div className="od-row" style={{ "--od-gap": "10px", minWidth: 0 } as React.CSSProperties}>
        <PlatformMark id={pid} size={18} />
        <div style={{ minWidth: 0 }}>
          <div className="od-cluster" style={{ "--od-gap": "6px", flexWrap: "wrap" } as React.CSSProperties}>
            <strong>{PLATFORM_NAME[pid] ?? pid}</strong>
            <span className={`badge-pill ${badgeCls}`}>{badgeText}</span>
          </div>
          <div style={{ fontSize: "12px", color: "var(--ink-muted)" }} className="od-truncate">{sub}</div>
        </div>
      </div>
      {action}
    </div>
  );
}

/// 原型 renderDestSection()（L6317）：组头 + accounts-grid；组空即不渲染。
function DestSection({
  label,
  sub,
  list,
  per,
  bluesky,
  platformClis,
  testid,
  act,
}: {
  label: string;
  sub: string;
  list: string[];
  per: Persona;
  bluesky: BlueskyConnectionState;
  platformClis: PlatformCliRow[];
  testid: string;
  act: (a: WorkbenchAction) => void;
}) {
  if (!list.length) return null;
  return (
    <>
      <div className="od-row" style={{ justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: "6px", marginTop: "12px" }}>
        <div>
          <strong style={{ fontSize: "13px" }}>{label}</strong>
          <span style={{ fontSize: "11.5px", color: "var(--ink-subtle)", marginLeft: "7px" }}>{list.length}</span>
        </div>
        <span style={{ fontSize: "11.5px", color: "var(--ink-subtle)" }}>{sub}</span>
      </div>
      <div className="accounts-grid" data-testid={testid}>
        {list.map((pid) => (
          <DestCard key={pid} per={per} pid={pid} bluesky={bluesky} platformClis={platformClis} act={act} />
        ))}
      </div>
    </>
  );
}

function SkeletonPersona() {
  const groupSizes = [1, 3, 6, 4];
  return (
    <div data-testid="persona-skeleton" style={{ display: "grid", gap: "10px" }}>
      <div style={{ display: "flex", gap: "6px" }}>{[0, 1].map((i) => <Block key={i} w={90} h={26} />)}</div>
      <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "10px" }}>
        <Block w={42} h={42} id="skeleton-avatar" />
        <div style={{ display: "grid", gap: "6px" }}><Block w="40%" h={20} /><Block w="60%" h={14} /></div>
      </div>
      {GROUPS.map((g, gi) => (
        <div key={g} data-testid={`persona-skeleton-group-${g}`} style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: "8px" }}>
          {Array.from({ length: Math.max(1, groupSizes[gi]) }).map((_, i) => (
            <Block key={i} w="100%" h={72} />
          ))}
        </div>
      ))}
    </div>
  );
}

/// 原型 PLATFORMS[].group：global 段在前（前 31 项），cn 段在后。
function isGlobal(pid: string): boolean {
  const idx = MOCK_DESTINATIONS.findIndex((p) => p.id === pid);
  return idx < 31;
}

export function PersonaView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const bluesky = useBlueskyState();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const platformClis = wb.settings.platformClis ?? [];
  const personas = store?.personas ?? [];
  const per = personas.find((p) => p.id === wb.activePersonaId) ?? personas[0] ?? null;
  if (!per) {
    return (
      <PageFrame id="persona" title="Persona" subtitle="Creator voices and the destination accounts each persona posts to">
        <PageStates
          {...stateFlags(state, ERROR)}
          emptyTitle="No personas yet: create a creator persona, then connect channels."
          emptyBody="This persona has no connected channels yet."
          emptyActions={<><ActionButton id="persona-empty-new">New persona</ActionButton></>}
          skeleton={<SkeletonPersona />}
        >
          <div className="card od-stack" data-testid="persona-empty-state" style={{ alignItems: "flex-start", gap: "12px", padding: "28px" }}>
            <strong style={{ fontSize: "16px" }}>No personas yet</strong>
            <p className="section-sub" style={{ margin: 0 }}>Create a creator persona to set voice, tone, rules, and publishing channels.</p>
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              id="newPersonaBtn"
              data-testid="personaNewBtn"
              onClick={() => act({ type: "ui/openDialog", id: "personaDialog", payload: { editingId: "__new__" } })}
            >
              <UiIcon name="plus" size={13} /> New Persona
            </button>
          </div>
        </PageStates>
      </PageFrame>
    );
  }
  const linked = MOCK_DESTINATIONS.filter((p) => isPlatformLiveConnected(p.id, bluesky));
  const connectable = MOCK_DESTINATIONS.filter(
    (p) => !isPlatformLiveConnected(p.id, bluesky) && platformHasAdapter(p.id, platformClis),
  );
  const unbuilt = MOCK_DESTINATIONS.filter(
    (p) => !isPlatformLiveConnected(p.id, bluesky) && !platformHasAdapter(p.id, platformClis),
  );
  const unbuiltGlobal = unbuilt.filter((p) => isGlobal(p.id));
  const unbuiltCn = unbuilt.filter((p) => !isGlobal(p.id));
  const liveConnectedCount = countLiveConnectedChannels(bluesky);
  const sections = [
    { testid: "persona-group-0", list: linked.map((p) => p.id) },
    { testid: "persona-group-1", list: connectable.map((p) => p.id) },
    { testid: "persona-group-2", list: unbuiltGlobal.map((p) => p.id) },
    { testid: "persona-group-3", list: unbuiltCn.map((p) => p.id) },
  ];
  const compliance = (
    {
      "cn-xhs": "RedNote / Xiaohongshu",
      "cn-wechat": "WeChat / Channels",
      "cn-douyin": "Douyin / Short Video",
      global: "Global (IG / X / YT / LinkedIn)",
    } as Record<string, string>
  )[per.complianceDefault ?? "cn-xhs"] ?? "RedNote / Xiaohongshu";

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }} data-testid="persona-chips">
        <div className="od-cluster">
          {personas.map((p) => (
            <button type="button" key={p.id} className={`pill-btn ${p.id === per.id ? "pill-dark" : "pill-outline"}`} data-testid={`personaChip-${p.id}`} onClick={() => act({ type: "persona/setActive", personaId: p.id })}>
              <span className="persona-chip-dot">{p.initial ?? p.name.slice(0, 1)}</span>
              <span>{p.name}</span>
            </button>
          ))}
        </div>
        <div className="od-cluster">
          <button type="button" className="pill-btn pill-light pill-sm" id="editCurrentPersonaBtn" data-testid="personaEditBtn" onClick={() => act({ type: "ui/openDialog", id: "personaDialog", payload: { editingId: per.id } })}><UiIcon name="edit" size={13} /> Edit Persona</button>
          <button type="button" className="pill-btn pill-dark pill-sm" id="newPersonaBtn" data-testid="personaNewBtn" onClick={() => act({ type: "ui/openDialog", id: "personaDialog", payload: { editingId: "__new__" } })}><UiIcon name="plus" size={13} /> New Persona</button>
        </div>
      </div>
      <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties} data-testid="persona-profile">
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <div className="od-row">
            <span className="persona-chip-dot" style={{ width: "42px", height: "42px", fontSize: "17px" }} data-testid="persona-avatar">{per.initial ?? per.name.slice(0, 1)}</span>
            <div>
              <h2 style={{ fontSize: "18px", fontWeight: 700 }}>{per.name}</h2>
              <p className="section-sub">{per.tagline}</p>
            </div>
          </div>
          <span className="badge-pill badge-sky">{liveConnectedCount} connected channels</span>
        </div>
        <div className="cards-3col" data-testid="persona-info-blocks">
          <div className="card-subtle">
            <div className="field-label">Voice &amp; Tone</div>
            <div style={{ fontSize: "13px" }}>{per.tone}</div>
          </div>
          <div className="card-subtle">
            <div className="field-label">Target Audience</div>
            <div style={{ fontSize: "13px" }}>{per.audience}</div>
          </div>
          <div className="card-subtle">
            <div className="field-label">Claim checks &amp; drift guard</div>
            <div style={{ fontSize: "13px" }}>
              {compliance}
              {per.driftTopics?.length ? ` · Blocks: ${per.driftTopics.join(", ")}` : ""}
            </div>
          </div>
        </div>
      </div>
      <div className="od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
        {sections.map((s, i) => (
          <DestSection key={GROUPS[i]} label={GROUPS[i]} sub={GROUP_SUBS[i]} list={s.list} per={per} bluesky={bluesky} platformClis={platformClis} testid={s.testid} act={act} />
        ))}
      </div>
    </div>
  );

  return (
    <PageFrame id="persona" title="Persona" subtitle="Creator voices and the destination accounts each persona posts to">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No personas yet: create a creator persona, then connect channels."
        emptyBody="This persona has no connected channels yet."
        emptyActions={<><ActionButton id="persona-empty-new">New persona</ActionButton><ActionButton id="persona-empty-connect">Connect channels</ActionButton></>}
        skeleton={<SkeletonPersona />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
