// 共享预设（SPEC-PLUGIN-FIRST16-001 v0.3 §3）：社媒尺寸、英文节日/购物季、
// 系统字体兜底、英文模板。正面排除中文购物节与农历节日，不硬编码中文平台规格。

export interface SizePreset {
  readonly id: string;
  readonly platform: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly aspect: string;
}

export const SOCIAL_SIZE_PRESETS: readonly SizePreset[] = [
  { id: "x-16-9", platform: "X", label: "X 16:9 post", width: 1200, height: 675, aspect: "16:9" },
  { id: "x-1-1", platform: "X", label: "X 1:1 post", width: 1080, height: 1080, aspect: "1:1" },
  { id: "ig-4-5", platform: "Instagram", label: "Instagram 4:5 feed", width: 1080, height: 1350, aspect: "4:5" },
  { id: "ig-1-1", platform: "Instagram", label: "Instagram 1:1 feed", width: 1080, height: 1080, aspect: "1:1" },
  { id: "ig-9-16-reels", platform: "Instagram", label: "Instagram 9:16 Reels", width: 1080, height: 1920, aspect: "9:16" },
  { id: "tiktok-9-16", platform: "TikTok", label: "TikTok/Reels/Shorts 9:16", width: 1080, height: 1920, aspect: "9:16" },
  { id: "youtube-16-9-thumb", platform: "YouTube", label: "YouTube 16:9 thumbnail", width: 1280, height: 720, aspect: "16:9" },
  { id: "linkedin-1-1", platform: "LinkedIn", label: "LinkedIn 1:1 post", width: 1200, height: 1200, aspect: "1:1" },
  { id: "linkedin-4-5-pdf", platform: "LinkedIn", label: "LinkedIn 4:5 PDF carousel", width: 1080, height: 1350, aspect: "4:5" },
  { id: "pinterest-2-3", platform: "Pinterest", label: "Pinterest 2:3 pin", width: 1000, height: 1500, aspect: "2:3" },
];

/** 中文平台旧规格（1080×1440、微信公众号 677px）不得复活。 */
export const LEGACY_CHINESE_PLATFORM_SIZES: readonly (readonly [number, number])[] = [
  [1080, 1440],
  [677, 677],
];

export function findSizePreset(id: string): SizePreset | undefined {
  return SOCIAL_SIZE_PRESETS.find((preset) => preset.id === id);
}

export function presetsForAspect(aspect: string): readonly SizePreset[] {
  return SOCIAL_SIZE_PRESETS.filter((preset) => preset.aspect === aspect);
}

export function isPresetDimensions(width: number, height: number): boolean {
  return SOCIAL_SIZE_PRESETS.some((preset) => preset.width === width && preset.height === height);
}

export interface HolidayPreset {
  readonly id: string;
  readonly name: string;
  readonly season: string;
}

/** 仅英文市场节日/购物季；与 EXCLUDED_CHINESE_HOLIDAYS 完全互斥。 */
export const ENGLISH_HOLIDAY_PRESETS: readonly HolidayPreset[] = [
  { id: "black-friday", name: "Black Friday", season: "Holiday shopping" },
  { id: "cyber-monday", name: "Cyber Monday", season: "Holiday shopping" },
  { id: "christmas", name: "Christmas", season: "Winter" },
  { id: "thanksgiving", name: "Thanksgiving", season: "Autumn" },
  { id: "mothers-day", name: "Mother's Day", season: "Spring" },
  { id: "valentines-day", name: "Valentine's Day", season: "Winter" },
  { id: "back-to-school", name: "Back-to-school", season: "Late summer" },
  { id: "ramadan", name: "Ramadan", season: "Spring" },
  { id: "eid", name: "Eid", season: "Spring" },
];

/** 规格 §1/§3 作废清单：618、双11、双12、年货节、春节、冬至、中秋（含农历）。 */
export const EXCLUDED_CHINESE_HOLIDAYS: readonly string[] = [
  "618", "双11", "双12", "年货节", "春节", "冬至", "中秋",
];

/** 正面命中英文预设才算支持；命中中文购物节/农历节日一律拒绝。 */
export function isSupportedHoliday(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  if (EXCLUDED_CHINESE_HOLIDAYS.some((excluded) => normalized.includes(excluded.toLowerCase()))) {
    return false;
  }
  return ENGLISH_HOLIDAY_PRESETS.some(
    (holiday) => holiday.id === normalized || holiday.name.toLowerCase() === normalized,
  );
}

/** 系统字体兜底，绕开 macOS PingFang.ttc 缺失（调研 F1）。 */
export const SYSTEM_FONT_STACK: readonly string[] = [
  "-apple-system",
  "BlinkMacSystemFont",
  "Segoe UI",
  "Roboto",
  "Helvetica Neue",
  "Arial",
  "sans-serif",
];

export const SYSTEM_FONT_CSS: string = SYSTEM_FONT_STACK.join(", ");

export function usesSystemFontOnly(stack: readonly string[]): boolean {
  return stack.every((font) => !/pingfang|苹方|songti|heiti|simhei|microsoft yahei/i.test(font));
}

export interface TemplatePreset {
  readonly pluginId: string;
  readonly sampleTitle: string;
  readonly sampleBody: string;
}

/** 5 个渲染/报告类模板全部英文，示例文案不含中文平台名。 */
export const ENGLISH_TEMPLATE_PRESETS: readonly TemplatePreset[] = [
  { pluginId: "card-quote", sampleTitle: "A quote worth keeping", sampleBody: "Design is how it works. — S. Jobs" },
  { pluginId: "social-carousel", sampleTitle: "5 ways to ship faster", sampleBody: "Swipe through the carousel for each step." },
  { pluginId: "comparison-card", sampleTitle: "A vs B", sampleBody: "Compare the two options side by side." },
  { pluginId: "poster-hero", sampleTitle: "Join the launch event", sampleBody: "Friday, 6 PM. Register early to save your seat." },
  { pluginId: "data-report", sampleTitle: "Quarterly performance report", sampleBody: "Revenue grew 18% quarter over quarter." },
];

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

export function isEnglishTemplate(template: TemplatePreset): boolean {
  return !CJK.test(template.sampleTitle) && !CJK.test(template.sampleBody);
}

/** 确定性日期引擎（宿主执行，禁止模型心算星期；AC-EC-1 回归 2026-12-22 = Tuesday）。 */
export type Weekday = "Sunday" | "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday" | "Saturday";

const WEEKDAYS: readonly Weekday[] = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/** Howard Hinnant days_from_civil：纯整数运算，不受时区/locale 影响。 */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** days_from_civil 逆运算：排除 2 月 30 日等不存在的日期。 */
function isValidCivilDate(year: number, month: number, day: number): boolean {
  const z = daysFromCivil(year, month, day) + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return m === month && d === day && y + (m <= 2 ? 1 : 0) === year;
}

export function weekdayForDate(year: number, month: number, day: number): Weekday | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (!isValidCivilDate(year, month, day)) return null;
  return WEEKDAYS[((daysFromCivil(year, month, day) + 4) % 7 + 7) % 7];
}

export function weekdayForIsoDate(iso: string): Weekday | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return null;
  return weekdayForDate(Number(match[1]), Number(match[2]), Number(match[3]));
}
