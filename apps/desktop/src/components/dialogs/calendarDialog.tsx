/**
 * calendarDialog.tsx — Schedule & Publish（施工图 §3 #8）
 * 负责：排期日期/时间/标题字段、平台选择与「发布需人工确认」提示。
 * 不负责：真实发布与排期写回、bridge；不负责外壳与关闭路径。
 * 存在理由：日历/项目/Studio/Library 多处入口共用本 dialog，避免各自拼表单。
 */
import { spacing } from "../../tokens";
import { MOCK_CALENDAR } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, DialogNote, type DialogProps } from "./bits";

export function CalendarDialog({ onClose }: DialogProps) {
  const event = MOCK_CALENDAR.events[0];
  return (
    <Modal id="calendarDialog" title={DIALOG_TITLES.calendarDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="calendar-date" label="Date" value={event.date} />
        <DialogField id="calendar-time" label="Time" value={event.time} />
        <DialogField id="calendar-title" label="Title" value={event.title} />
        <DialogNote id="calendar-confirm-note">最终发布仍需你人工确认。</DialogNote>
      </div>
      <button type="button" data-testid="calendar-schedule">Schedule</button>
    </Modal>
  );
}
