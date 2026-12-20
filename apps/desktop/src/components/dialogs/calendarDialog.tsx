/**
 * calendarDialog.tsx — Schedule & Publish（施工图 §3 #8；CV-49 D08–D12）
 * 负责：日期/时间/人设/状态/标题/正文/标签受控表单、Import Active Studio、
 * 人设联动目标渠道、渠道开关、Save（空标题拒绝 / 时间校验 / hashtag 归一 /
 * library 回填 / published 二次确认闸门）、Delete（忠于原型直接删除）。
 * 不负责：真实发布出网（CV-54）；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { MOCK_DESTINATIONS } from "../../bridge-contract.draft";
import type { CalendarEvent } from "../../bridge-contract.draft";
import type { PageId } from "../../nav";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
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
  const existing = data.calendar.events.find((e) => e.id === editingId);

  const payloadTitle = typeof payload?.title === "string" ? payload.title : undefined;
  const payloadBody = typeof payload?.body === "string" ? payload.body : undefined;
  const payloadHashtags = Array.isArray(payload?.hashtags)
    ? payload.hashtags.filter((t): t is string => typeof t === "string")
    : undefined;
  const payloadPlatforms = Array.isArray(payload?.platforms)
    ? payload.platforms.filter((p): p is string => typeof p === "string")
    : undefined;

  const [date, setDate] = useState(existing?.date ?? data.calendar.todayIso);
  const [time, setTime] = useState(existing?.time ?? "18:00");
  const [personaId, setPersonaId] = useState(existing?.personaId ?? data.activePersonaId);
  const [status, setStatus] = useState(existing?.status ?? "scheduled");
  const [title, setTitle] = useState(existing?.title ?? payloadTitle ?? data.studio.title);
  const [body, setBody] = useState(existing?.body ?? payloadBody ?? data.studio.body);
  const [tags, setTags] = useState((existing?.hashtags ?? payloadHashtags ?? data.studio.hashtags).join(" "));
  const [channels, setChannels] = useState<string[]>(
    existing?.platforms ?? (payloadPlatforms ? [...payloadPlatforms] : [...data.studio.selectedPlatforms]),
  );
  const [armed, setArmed] = useState(false);

  const persona = data.personas.find((p) => p.id === personaId);
  const connected = MOCK_DESTINATIONS.filter((p) => persona?.accounts?.[p.id]?.connected);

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
    const event: CalendarEvent = {
      id: existing?.id ?? `ev-${Date.now()}`,
      date,
      time: sanitizeTimeHHMM(time, "18:00"),
      title: trimmed,
      body,
      status,
      personaId,
      platforms: channels.length ? channels : [...data.studio.selectedPlatforms],
      hashtags,
      bundleSummary: "Bundle",
      projectId: data.activeProjectId,
      assetIds: existing?.assetIds ?? [],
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
        status === "published"
          ? "Published after your confirm"
          : existing
            ? "Schedule updated — the Library asset follows this slot"
            : "Saved to Calendar and Library — nothing sent",
    });
    onClose();
  };

  const save = () => {
    if (status !== "published") {
      performSave();
      return;
    }
    // 原型 liveGate L9012：published 第一次点击只进入确认态，第二次才写回。
    if (!armed) {
      setArmed(true);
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

  return (
    <Modal id="calendarDialog" title={DIALOG_TITLES.calendarDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <div data-testid="calendar-studio-sync" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
          Syncs directly with Studio, Personas &amp; Stage 05 Analytics
        </div>
        <button type="button" data-testid="calendar-import-studio" onClick={importStudio}>
          Import Active Studio
        </button>
        <DialogInput id="calendar-date" label="Date" type="date" value={date} onChange={setDate} />
        <DialogInput id="calendar-time" label="Time" type="time" value={time} onChange={setTime} />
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
        <div style={{ display: "grid", gap: spacing.xs }}>
          <span style={{ color: "var(--ink-muted)", fontSize: 12 }}>Target Channels ({persona?.name ?? "—"})</span>
          <div data-testid="calendar-channels" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {connected.length ? (
              connected.map((platform) => {
                const active = channels.includes(platform.id);
                return (
                  <button
                    key={platform.id}
                    type="button"
                    data-testid={`calendar-channel-${platform.id}`}
                    data-cal-modal-plat={platform.id}
                    data-active={active ? "1" : "0"}
                    onClick={() => toggleChannel(platform.id)}
                    style={{
                      border: `1px solid ${active ? "var(--accent)" : "var(--rule-mid)"}`,
                      borderRadius: 999,
                      padding: "4px 10px",
                      background: active ? "var(--accent-soft)" : "transparent",
                      color: "var(--ink-ui)",
                      cursor: "pointer",
                    }}
                  >
                    {platform.id}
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
        <DialogInput id="calendar-body" label="Caption / Notes" value={body} onChange={setBody} multiline />
        <DialogInput id="calendar-tags" label="Hashtags" value={tags} onChange={setTags} />
        <div data-testid="calendar-confirm-note" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
          最终发布仍需你人工确认。
        </div>
      </div>
      <div style={{ display: "flex", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          data-testid="calendar-schedule"
          data-armed={armed ? "true" : "false"}
          onClick={save}
          style={{
            border: "none",
            borderRadius: 6,
            padding: `${spacing.sm} ${spacing.lg}`,
            background: armed ? "var(--danger)" : "var(--accent)",
            color: "#050505",
            cursor: "pointer",
          }}
        >
          {status === "published" && armed ? "Confirm: go live?" : "Save Schedule"}
        </button>
        {existing ? (
          <button
            type="button"
            data-testid="calendar-delete"
            onClick={remove}
            style={{
              border: "1px solid var(--danger)",
              borderRadius: 6,
              padding: `${spacing.sm} ${spacing.lg}`,
              background: "transparent",
              color: "var(--danger)",
              cursor: "pointer",
            }}
          >
            Delete
          </button>
        ) : null}
      </div>
      {/* 供 cmdk/picker 等调用方跳转用；本卡不改页面组件本体。 */}
      <button type="button" data-testid="calendar-nav-studio" hidden onClick={() => dispatch({ type: "nav/set", nav: "studio" as PageId })} />
    </Modal>
  );
}
