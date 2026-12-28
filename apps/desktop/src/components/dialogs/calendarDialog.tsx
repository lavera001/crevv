/**
 * calendarDialog.tsx — Schedule & Publish（施工图 §3 #8；CV-49 D08–D12）
 * 负责：日期/时间/人设/状态/标题/正文/标签受控表单、Import Active Studio、
 * 人设联动目标渠道、渠道开关、Save（空标题拒绝 / 时间校验 / hashtag 归一 /
 * library 回填 / published 二次确认闸门）、Delete（忠于原型直接删除）。
 * 不负责：真实发布出网（CV-54）；不负责外壳与关闭路径。
 */
import { useState, type CSSProperties } from "react";
import { colors } from "../../tokens";
import { MOCK_DESTINATIONS, addDaysLocalIso } from "../../bridge-contract.draft";
import type { CalendarEvent } from "../../bridge-contract.draft";
import type { CalendarEventWithDraft } from "../state/types";
import type { PageId } from "../../nav";
import { navigateTo } from "../navigate";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import {
  LOCAL_NOTE_BADGE,
  isLocalNoteSaved,
  isPlatformLiveConnected,
  useBlueskyState,
} from "../state/socialStatus";
import { Modal } from "../ui/Modal";
import { PublishConfirmModal } from "../ui/PublishConfirmModal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogSelect, type DialogProps } from "./bits";

/** 原型 sanitizeTimeHHMM：HH:MM 合法化，非法回落 fallback。 */
export function sanitizeTimeHHMM(raw: string, fallback = "18:00"): string {
  const match = String(raw || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const min = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

const normalizeHashtags = (raw: string): string[] =>
  raw
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => (x.startsWith("#") ? x : `#${x}`));

const STATUS_OPTIONS = [
  { value: "scheduled", label: "Scheduled" },
  { value: "draft", label: "Draft" },
  { value: "published", label: "Published" },
];

export function CalendarDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  // CV-75 D12（D-16 选项 A）：兼容 project.tsx:231 的 {eventId,title} 旧载荷（不改 project.tsx）；
  // 命中同一 existing → Delete 渲染且 Save 走编辑而非新建重复事件。
  const editingId =
    typeof payload?.editingId === "string" ? payload.editingId
    : typeof payload?.eventId === "string" ? payload.eventId
    : "";
  const existing = data.calendar.events.find((e) => e.id === editingId) as CalendarEventWithDraft | undefined;

  const payloadDate =
    typeof payload?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.date)
      ? payload.date
      : undefined;
  const presetAssetId =
    typeof payload?.presetAssetId === "string" ? payload.presetAssetId
    : typeof payload?.assetId === "string" ? payload.assetId
    : "";
  const presetAsset = !existing && presetAssetId ? data.library.find((a) => a.id === presetAssetId) : undefined;
  const payloadTitle = typeof payload?.title === "string" ? payload.title : undefined;
  const payloadBody = typeof payload?.body === "string" ? payload.body : undefined;
  const payloadHashtags = Array.isArray(payload?.hashtags)
    ? payload.hashtags.filter((t): t is string => typeof t === "string")
    : undefined;
  const payloadPlatforms = Array.isArray(payload?.platforms)
    ? payload.platforms.filter((p): p is string => typeof p === "string")
    : undefined;

  const [date, setDate] = useState(existing?.date ?? payloadDate ?? data.calendar.todayIso);
  const [time, setTime] = useState(existing?.time ?? "18:00");
  const [personaId, setPersonaId] = useState(existing?.personaId ?? data.activePersonaId);
  const [status, setStatus] = useState(existing?.status ?? "scheduled");
  const [title, setTitle] = useState(existing?.title ?? payloadTitle ?? presetAsset?.title ?? data.studio.title);
  const [body, setBody] = useState(existing?.body ?? payloadBody ?? presetAsset?.body ?? data.studio.body);
  const [tags, setTags] = useState(
    (
      existing?.hashtags ??
      payloadHashtags ??
      (presetAsset?.tags?.length ? presetAsset.tags.map((t) => (t.startsWith("#") ? t : `#${t}`)) : undefined) ??
      data.studio.hashtags
    ).join(" "),
  );
  const [channels, setChannels] = useState<string[]>(
    existing?.platforms ?? (payloadPlatforms ? [...payloadPlatforms] : [...data.studio.selectedPlatforms]),
  );
  const [armed, setArmed] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);

  const bluesky = useBlueskyState();
  const persona = data.personas.find((p) => p.id === personaId);
  const connected = MOCK_DESTINATIONS.filter((p) => isPlatformLiveConnected(p.id, bluesky));
  const localNotes = MOCK_DESTINATIONS.filter((p) => isLocalNoteSaved(p.id, persona?.accounts?.[p.id]));

  const importStudio = () => {
    setTitle(data.studio.title);
    setBody(data.studio.body);
    setTags(data.studio.hashtags.join(" "));
    setChannels([...data.studio.selectedPlatforms]);
  };

  const toggleChannel = (id: string) => {
    setChannels((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const performSave = () => {
    const trimmed = title.trim();
    if (!trimmed) {
      dispatch({ type: "ui/toast", text: "Enter a post title" });
      return;
    }
    const hashtags = normalizeHashtags(tags);
    const event: CalendarEventWithDraft = {
      id: existing?.id ?? `ev-${Date.now()}`,
      date,
      time: sanitizeTimeHHMM(time, "18:00"),
      title: trimmed,
      body,
      status: status === "published" && existing?.status !== "published" ? "draft" : status,
      personaId,
      platforms: channels.length ? channels : [...data.studio.selectedPlatforms],
      hashtags,
      bundleSummary: "Bundle",
      projectId: data.activeProjectId,
      assetIds: existing?.assetIds ?? (presetAsset ? [presetAsset.id] : []),
      ...(existing?.draftId ? { draftId: existing.draftId } : {}),
    };
    dispatch({
      type: "calendar/upsertEvent",
      event,
      createLibraryAsset: !existing,
      // CV-47：id 由调用方生成，reducer 不生成 id。编辑时指定要同步的 write 素材，
      // 并在无关联 write 素材时提供补建用的新 id（原型 L9074–L9085）。
      linkedAssetId: existing?.assetIds.find((id) => data.library.some((a) => a.id === id && a.type === "write")),
      newAssetId: `lib-${event.id}`,
    });
    dispatch({
      type: "ui/toast",
      text:
        status === "published" && existing?.status !== "published"
          ? "Not yet published — saved as draft. Open in Studio or bind a draft to publish live."
          : existing
            ? "Schedule updated — the Library asset follows this slot"
            : "Saved to Calendar and Library — nothing sent",
    });
    onClose();
  };

  const save = () => {
    if (status === "published" && existing?.status !== "published") {
      setArmed(false);
      performSave();
      return;
    }
    performSave();
  };

  const remove = () => {
    if (!existing) return;
    // 忠于原型 L9091–L9092：排期删除一步到位，无二次确认。
    dispatch({ type: "calendar/deleteEvent", eventId: existing.id });
    onClose();
  };

  const duplicate = () => {
    if (!existing) return;
    const copy: CalendarEvent = {
      ...existing,
      id: `ev-${Date.now()}`,
      date: addDaysLocalIso(existing.date, 1),
      status: "scheduled",
      title: `${existing.title} (Copy)`,
      platforms: [...existing.platforms],
      hashtags: [...existing.hashtags],
      assetIds: [...existing.assetIds],
    };
    dispatch({ type: "calendar/upsertEvent", event: copy, createLibraryAsset: false });
    onClose();
  };

  const openInStudio = () => {
    if (!existing) return;
    const types = new Set(
      (existing.assetIds ?? []).map((id) => data.library.find((a) => a.id === id)?.type).filter(Boolean) as string[],
    );
    const summary = String(existing.bundleSummary || "").toLowerCase();
    dispatch({ type: "studio/setTitle", title: existing.title });
    dispatch({ type: "studio/setBody", body: existing.body });
    dispatch({ type: "studio/setHashtags", hashtags: [...(existing.hashtags ?? [])] });
    dispatch({ type: "studio/setPlatforms", platforms: [...(existing.platforms ?? [])] });
    (["write", "picture", "video", "audio", "music"] as const).forEach((layer) => {
      const bySummary = layer === "video" ? summary.includes("video")
        : layer === "picture" ? summary.includes("pic") || !summary.includes("text only")
        : false;
      dispatch({ type: "studio/setLayer", layer, value: types.has(layer) || bySummary });
    });
    dispatch({ type: "studio/setRightTab", tab: "distribute" });
    dispatch({ type: "studio/setLastChecks", checks: null });
    dispatch({ type: "nav/set", nav: "studio" as PageId });
    navigateTo("studio");
    dispatch({ type: "ui/toast", text: `Loaded "${existing.title}" into Studio › Distribute` });
    onClose();
  };

  const publishNow = () => {
    if (!existing) return;
    if (existing.draftId && (existing.platforms ?? []).includes("bluesky")) {
      setPublishModalOpen(true);
      return;
    }
    dispatch({
      type: "ui/toast",
      text: "Not yet published — open in Studio to save a draft and publish to Bluesky.",
    });
  };

  return (
    <Modal id="calendarDialog" title={DIALOG_TITLES.calendarDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
          <span data-testid="calendar-studio-sync" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            Syncs directly with Studio, Personas &amp; Stage 05 Analytics
          </span>
          <button type="button" className="pill-btn pill-light pill-sm" data-testid="calendar-import-studio" onClick={importStudio}>
            <UiIcon name="edit" size={12} /> Import Active Studio
          </button>
        </div>

        <div className="accounts-grid">
          <DialogInput id="calendar-date" label="Date" type="date" value={date} onChange={setDate} />
          <DialogInput id="calendar-time" label="Time" type="time" value={time} onChange={setTime} />
        </div>

        <div className="accounts-grid">
          <DialogSelect
            id="calendar-persona"
            label="Persona"
            value={personaId}
            options={data.personas.map((p) => ({ value: p.id, label: p.name }))}
            onChange={setPersonaId}
          />
          <DialogSelect
            id="calendar-status"
            label="Status"
            value={status}
            options={STATUS_OPTIONS}
            onChange={(value) => {
              setStatus(value);
              setArmed(false);
            }}
          />
        </div>

        <div style={{ display: "grid", gap: 6 }}>
          <span className="field-label" style={{ marginBottom: 0 }}>Target Channels ({persona?.name ?? "—"})</span>
          <div data-testid="calendar-channels" className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
            {connected.length ? (
              connected.map((platform) => {
                const active = channels.includes(platform.id);
                return (
                  <button
                    key={platform.id}
                    type="button"
                    className={`pill-btn pill-sm ${active ? "pill-dark" : "pill-light"}`}
                    data-testid={`calendar-channel-${platform.id}`}
                    data-cal-modal-plat={platform.id}
                    data-active={active ? "1" : "0"}
                    title={PLATFORM_NAME[platform.id] ?? platform.id}
                    onClick={() => toggleChannel(platform.id)}
                  >
                    <PlatformMark id={platform.id} size={11} /> {PLATFORM_NAME[platform.id] ?? platform.id}
                  </button>
                );
              })
            ) : (
              <span data-testid="calendar-no-channels" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                No connected channels on {persona?.name ?? "this persona"} yet — connect accounts in Persona.
              </span>
            )}
            {localNotes.map((platform) => (
              <span
                key={`note-${platform.id}`}
                className="badge-pill badge-neutral"
                data-testid={`calendar-local-note-${platform.id}`}
              >
                <PlatformMark id={platform.id} size={10} /> {PLATFORM_NAME[platform.id] ?? platform.id} · {LOCAL_NOTE_BADGE}
              </span>
            ))}
          </div>
        </div>

        <DialogInput id="calendar-title" label="Post Title" value={title} onChange={setTitle} />
        <DialogInput id="calendar-body" label="Caption / Notes" value={body} onChange={setBody} multiline rows={3} />
        <DialogInput id="calendar-tags" label="Hashtags" value={tags} onChange={setTags} />

        {existing?.draftId ? (
          <div data-testid="calendar-bound-draft" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            Bound draft: <code>{existing.draftId}</code>
          </div>
        ) : existing ? (
          <div data-testid="calendar-unbound-draft" style={{ fontSize: 12, color: "var(--ink-subtle)" }}>
            No draft bound yet — bind a saved draft in Campaigns or open in Studio to publish.
          </div>
        ) : null}

        <div data-testid="calendar-confirm-note" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
          Final publishing always requires your manual confirmation.
        </div>

        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
            {existing ? (
              <>
                <button type="button" className="pill-btn pill-danger pill-sm" data-testid="calendar-delete" onClick={remove}>
                  Delete
                </button>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="calendar-duplicate" onClick={duplicate}>
                  Duplicate (+1d)
                </button>
                <button type="button" className="pill-btn pill-sky pill-sm" data-testid="calendar-open-studio" onClick={openInStudio}>
                  Open in Studio
                </button>
              </>
            ) : null}
          </div>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
            {existing && existing.status !== "published" ? (
              <button
                type="button"
                className="pill-btn pill-outline pill-sm"
                data-testid="calendar-publish-now"
                onClick={publishNow}
              >
                Publish Now
              </button>
            ) : null}
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              data-testid="calendar-schedule"
              data-armed={armed ? "true" : "false"}
              onClick={save}
              style={armed ? { background: colors.danger, color: "#050505" } : undefined}
            >
              {status === "published" && armed ? "Confirm: go live?" : "Save Schedule"}
            </button>
          </div>
        </div>
      </div>
      {/* 供 cmdk/picker 等调用方跳转用；本卡不改页面组件本体。 */}
      <button type="button" data-testid="calendar-nav-studio" hidden onClick={() => dispatch({ type: "nav/set", nav: "studio" as PageId })} />
      {publishModalOpen && existing ? (
        <PublishConfirmModal
          id="calendarDialogPublishConfirm"
          title="Confirm & Publish"
          platforms={existing.platforms}
          draftId={existing.draftId}
          postTitle={existing.title}
          previewText={existing.body}
          onClose={() => setPublishModalOpen(false)}
          onPublished={() => {
            dispatch({ type: "calendar/publishEvent", eventId: existing.id });
            dispatch({ type: "ui/toast", text: `Published "${existing.title}" to Bluesky` });
            setPublishModalOpen(false);
            onClose();
          }}
        />
      ) : null}
    </Modal>
  );
}
