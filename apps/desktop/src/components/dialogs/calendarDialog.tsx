/**
 * calendarDialog.tsx — Schedule & Publish（施工图 §3 #8；CV-49 D08–D12）
 * 负责：日期/时间/人设/状态/标题/正文/标签受控表单、Import Active Studio、
 * 人设联动目标渠道、渠道开关、Save（空标题拒绝 / 时间校验 / hashtag 归一 /
 * library 回填 / published 二次确认闸门）、Delete（忠于原型直接删除）。
 * 不负责：真实发布出网（CV-54）；不负责外壳与关闭路径。
 */
import { useRef, useState, type CSSProperties } from "react";
import { colors } from "../../tokens";
import { MOCK_DESTINATIONS, addDaysLocalIso } from "../../bridge-contract.draft";
import type { CalendarEventWithDraft, WorkbenchData } from "../state/types";
import type { PageId } from "../../nav";
import { navigateTo, navigateWithStore } from "../navigate";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { createInitialWorkbenchUi } from "../state/initial";
import { persistWorkbenchNow } from "../state/localSave";
import { workbenchReducer } from "../state/reducer";
import type { WorkbenchAction } from "../state/actions";
import {
  LOCKED_SCHEDULE_MESSAGE,
  buildExecutingTransition,
  buildPublishErrorTransition,
  buildReconcileBlockedTransition,
  buildReconcileConfirmedFailedTransition,
  formatScheduleRunBadge,
  hasScheduleAffectingChange,
  isScheduleRunLocked,
  makeScheduleIdempotencyKey,
  reconcileCalendarScheduleRun,
} from "../../lib/calendarScheduler";
import {
  isPlatformLiveConnectable,
  isPlatformLiveConnected,
  useBlueskyState,
  useSocialStatusOptional,
  useXState,
} from "../state/socialStatus";
import { Modal } from "../ui/Modal";
import { PublishConfirmModal, type PublishErrorInfo } from "../ui/PublishConfirmModal";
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
  const dataRef = useRef<WorkbenchData>(data);
  dataRef.current = data;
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
  const payloadSourceBoardId = typeof payload?.sourceBoardId === "string" && payload.sourceBoardId ? payload.sourceBoardId : undefined;
  const payloadWorkflowId = typeof payload?.workflowId === "string" && payload.workflowId ? payload.workflowId : undefined;
  const payloadPlanId = typeof payload?.planId === "string" && payload.planId ? payload.planId : undefined;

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
  const [pendingIdempotencyKey, setPendingIdempotencyKey] = useState<string | undefined>(undefined);

  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const xState = useXState();
  const persona = data.personas.find((p) => p.id === personaId);
  const connected = MOCK_DESTINATIONS.filter((p) => isPlatformLiveConnected(p.id, bluesky, xState, socialCtx?.accounts));
  const scheduleLocked = isScheduleRunLocked(existing?.scheduleRun);
  const scheduleBadge = existing && existing.status !== "published" ? formatScheduleRunBadge(existing.scheduleRun) : null;

  const applyAndPersist = async (action: WorkbenchAction): Promise<{ ok: boolean; error?: string }> => {
    const nextStore = workbenchReducer(
      {
        data: dataRef.current,
        ui: createInitialWorkbenchUi(),
        past: [],
        future: [],
        dirty: false,
        hydrated: true,
      },
      action,
    );
    dataRef.current = nextStore.data;
    dispatch(action);
    return persistWorkbenchNow(nextStore.data);
  };

  const handleReconcile = async () => {
    if (!existing) return;
    const result = await reconcileCalendarScheduleRun(existing);
    const nowIso = new Date().toISOString();
    const existingLog = existing.scheduleRun
      ? (dataRef.current.calendar.scheduleRuns ?? []).find((r) => r.runId === existing.scheduleRun?.runId)
      : undefined;
    if (result.status === "published") {
      await applyAndPersist({
        type: "calendar/scheduleMarkPublished",
        eventId: existing.id,
        nowIso,
        publishedUrl: result.publishedUrl,
        recordId: result.record.record_id,
        idempotencyKey: result.record.idempotency_key,
      });
      dispatch({ type: "ui/toast", text: `Verified "${existing.title}" is already published on ${result.record.platform === "x" ? "X" : "Bluesky"}.` });
      return;
    }
    if (result.status === "confirmed_failed") {
      const cleared = buildReconcileConfirmedFailedTransition({
        ev: existing,
        existingLog,
        recordId: result.record.record_id,
        nowIso,
      });
      await applyAndPersist({
        type: "calendar/scheduleUpdate",
        eventId: existing.id,
        runState: cleared.runState,
        logEntry: cleared.logEntry,
      });
      dispatch({ type: "ui/toast", text: `Confirmed previous attempt failed for "${existing.title}". You can retry now.` });
      return;
    }
    const blocked = buildReconcileBlockedTransition({
      ev: existing,
      existingLog,
      result,
      nowIso,
    });
    await applyAndPersist({
      type: "calendar/scheduleUpdate",
      eventId: existing.id,
      runState: blocked.runState,
      logEntry: blocked.logEntry,
    });
    dispatch({ type: "ui/toast", text: result.message });
  };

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
      projectId: existing?.projectId ?? data.activeProjectId,
      assetIds: existing?.assetIds ?? (presetAsset ? [presetAsset.id] : []),
      ...(existing?.draftId ? { draftId: existing.draftId } : {}),
      ...(existing?.planId ?? payloadPlanId ? { planId: existing?.planId ?? payloadPlanId } : {}),
      ...(existing?.sourceBoardId ?? payloadSourceBoardId ? { sourceBoardId: existing?.sourceBoardId ?? payloadSourceBoardId } : {}),
      ...(existing?.workflowId ?? payloadWorkflowId ? { workflowId: existing?.workflowId ?? payloadWorkflowId } : {}),
    };
    if (existing && scheduleLocked && hasScheduleAffectingChange(existing, event)) {
      dispatch({ type: "ui/toast", text: LOCKED_SCHEDULE_MESSAGE });
      return;
    }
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
    if (scheduleLocked) {
      dispatch({ type: "ui/toast", text: LOCKED_SCHEDULE_MESSAGE });
      return;
    }
    dispatch({ type: "calendar/deleteEvent", eventId: existing.id });
    onClose();
  };

  const duplicate = () => {
    if (!existing) return;
    const { scheduleRun: _stripped, ...base } = existing;
    const copy: CalendarEventWithDraft = {
      ...base,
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
    const targetProjectExists = Boolean(existing.projectId && data.projects.some((p) => p.id === existing.projectId));
    const targetProjectId = targetProjectExists ? existing.projectId : data.activeProjectId;
    if (targetProjectExists && existing.projectId !== data.activeProjectId) {
      dispatch({ type: "project/switch", projectId: existing.projectId, nav: "studio" as PageId });
    }
    if (existing.draftId) {
      dispatch({
        type: "studio/bindDraft",
        draftId: existing.draftId,
        projectId: targetProjectId,
        title: existing.title,
        body: existing.body,
      });
    } else {
      dispatch({ type: "studio/clearDraftBinding" });
      dispatch({ type: "studio/setTitle", title: existing.title });
      dispatch({ type: "studio/setBody", body: existing.body });
    }
    const types = new Set(
      (existing.assetIds ?? []).map((id) => data.library.find((a) => a.id === id)?.type).filter(Boolean) as string[],
    );
    const summary = String(existing.bundleSummary || "").toLowerCase();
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
    if (isScheduleRunLocked(existing.scheduleRun)) {
      void handleReconcile();
      return;
    }
    if (existing.draftId && (existing.platforms ?? []).some((p) => isPlatformLiveConnectable(p))) {
      setPendingIdempotencyKey(existing.scheduleRun?.idempotencyKey ?? makeScheduleIdempotencyKey(existing.id));
      setPublishModalOpen(true);
      return;
    }
    dispatch({
      type: "ui/toast",
      text: "Not yet published — open in Studio to save a draft and publish to Bluesky or X.",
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

        {scheduleBadge ? (
          <div className="card-subtle od-row" data-testid="calendar-schedule-status" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6, padding: "8px 10px" }}>
            <div className="od-stack" style={{ "--od-gap": "2px" } as CSSProperties}>
              <span className="badge-pill badge-amber" style={{ alignSelf: "flex-start", fontSize: 10.5 }}>{scheduleBadge}</span>
              {existing?.scheduleRun?.reason ? (
                <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{existing.scheduleRun.reason}</span>
              ) : null}
              {scheduleLocked ? (
                <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{LOCKED_SCHEDULE_MESSAGE}</span>
              ) : null}
            </div>
            {scheduleLocked ? (
              <button
                type="button"
                className="pill-btn pill-outline pill-sm"
                data-testid="calendar-dialog-check-history"
                onClick={() => void handleReconcile()}
              >
                Check publish history
              </button>
            ) : null}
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
      <button type="button" data-testid="calendar-nav-studio" hidden onClick={() => navigateWithStore(dispatch, "studio" as PageId)} />
      {publishModalOpen && existing ? (
        <PublishConfirmModal
          id="calendarDialogPublishConfirm"
          title="Confirm & Publish"
          platforms={existing.platforms}
          draftId={existing.draftId}
          postTitle={existing.title}
          previewText={existing.body}
          idempotencyKey={pendingIdempotencyKey ?? existing.scheduleRun?.idempotencyKey}
          onClose={() => setPublishModalOpen(false)}
          onBeforePost={async (idempotencyKey) => {
            const latest = dataRef.current.calendar.events.find((x) => x.id === existing.id) ?? existing;
            const prevRun = latest.scheduleRun;
            const existingLog = prevRun
              ? (dataRef.current.calendar.scheduleRuns ?? []).find((r) => r.runId === prevRun.runId)
              : undefined;
            const exec = buildExecutingTransition({
              ev: latest,
              existingLog,
              idempotencyKey,
              nowIso: new Date().toISOString(),
            });
            const persisted = await applyAndPersist({
              type: "calendar/scheduleUpdate",
              eventId: latest.id,
              runState: exec.runState,
              logEntry: exec.logEntry,
            });
            if (!persisted.ok) {
              dispatch({
                type: "calendar/scheduleUpdate",
                eventId: latest.id,
                runState: prevRun,
                logEntry: existingLog,
              });
              return { ok: false, error: persisted.error };
            }
            return { ok: true };
          }}
          onPublished={(res) => {
            const label = res.platform === "x" ? "X" : "Bluesky";
            void applyAndPersist({
              type: "calendar/scheduleMarkPublished",
              eventId: existing.id,
              nowIso: new Date().toISOString(),
              publishedUrl: res.url ?? undefined,
              recordId: res.record_id,
              idempotencyKey: pendingIdempotencyKey ?? existing.scheduleRun?.idempotencyKey,
            });
            dispatch({ type: "ui/toast", text: `Published "${existing.title}" to ${label}` });
            setPublishModalOpen(false);
            onClose();
          }}
          onPlatformPublished={(platform, res) => {
            const label = platform === "x" ? "X" : "Bluesky";
            void applyAndPersist({
              type: "calendar/scheduleMarkPublished",
              eventId: existing.id,
              nowIso: new Date().toISOString(),
              publishedUrl: res.url ?? undefined,
              recordId: res.record_id,
              idempotencyKey: pendingIdempotencyKey ?? existing.scheduleRun?.idempotencyKey,
            });
            dispatch({ type: "ui/toast", text: `Published "${existing.title}" to ${label}` });
          }}
          onError={(info: PublishErrorInfo) => {
            const latest = dataRef.current.calendar.events.find((x) => x.id === existing.id) ?? existing;
            const existingLog = latest.scheduleRun
              ? (dataRef.current.calendar.scheduleRuns ?? []).find((r) => r.runId === latest.scheduleRun?.runId)
              : undefined;
            const errTx = buildPublishErrorTransition({
              ev: latest,
              existingLog,
              error: info,
              nowIso: new Date().toISOString(),
            });
            const action: WorkbenchAction = {
              type: "calendar/scheduleUpdate",
              eventId: latest.id,
              runState: errTx.runState,
              logEntry: errTx.logEntry,
            };
            if (errTx.needsImmediatePersist) {
              void applyAndPersist(action);
            } else {
              dispatch(action);
            }
          }}
        />
      ) : null}
    </Modal>
  );
}
