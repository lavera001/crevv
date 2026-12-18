// 阶段 A：共享预设测试（SPEC-PLUGIN-FIRST16-001 v0.3 §3 / AC-EC-1）。
// 断言中文购物节正面排除、英文节日全集、系统字体兜底、星期确定性回归。
import { describe, expect, it } from "vitest";
import {
  ENGLISH_HOLIDAY_PRESETS,
  ENGLISH_TEMPLATE_PRESETS,
  EXCLUDED_CHINESE_HOLIDAYS,
  LEGACY_CHINESE_PLATFORM_SIZES,
  SOCIAL_SIZE_PRESETS,
  SYSTEM_FONT_STACK,
  findSizePreset,
  isEnglishTemplate,
  isPresetDimensions,
  isSupportedHoliday,
  presetsForAspect,
  usesSystemFontOnly,
  weekdayForDate,
  weekdayForIsoDate,
} from "../pluginPresets";

describe("社媒尺寸预设（规格 §3）", () => {
  it("覆盖 X / IG / TikTok / YouTube / LinkedIn / Pinterest 预设", () => {
    expect(findSizePreset("x-16-9")).toMatchObject({ width: 1200, height: 675, aspect: "16:9" });
    expect(findSizePreset("ig-4-5")).toMatchObject({ width: 1080, height: 1350 });
    expect(findSizePreset("ig-9-16-reels")).toMatchObject({ width: 1080, height: 1920 });
    expect(findSizePreset("tiktok-9-16")).toMatchObject({ width: 1080, height: 1920, aspect: "9:16" });
    expect(findSizePreset("youtube-16-9-thumb")?.aspect).toBe("16:9");
    expect(findSizePreset("linkedin-1-1")).toMatchObject({ width: 1200, height: 1200 });
    expect(findSizePreset("linkedin-4-5-pdf")?.aspect).toBe("4:5");
    expect(findSizePreset("pinterest-2-3")).toMatchObject({ width: 1000, height: 1500, aspect: "2:3" });
  });

  it("按宽高判定与按 aspect 过滤都能命中集合", () => {
    expect(isPresetDimensions(1200, 675)).toBe(true);
    expect(isPresetDimensions(1000, 1500)).toBe(true);
    expect(isPresetDimensions(1080, 1440)).toBe(false);
    expect(presetsForAspect("9:16").map((p) => p.platform)).toContain("TikTok");
  });

  it("不复活中文平台旧规格 1080×1440 / 677px", () => {
    for (const [width, height] of LEGACY_CHINESE_PLATFORM_SIZES) {
      expect(SOCIAL_SIZE_PRESETS.some((p) => p.width === width && p.height === height)).toBe(false);
    }
    expect(isPresetDimensions(1080, 1440)).toBe(false);
  });
});

describe("英文节日/购物季预设（正面排除中文购物节）", () => {
  it("9 个英文市场节日/购物季全部可用", () => {
    expect(ENGLISH_HOLIDAY_PRESETS.map((h) => h.name)).toEqual(
      expect.arrayContaining([
        "Black Friday", "Cyber Monday", "Christmas", "Thanksgiving", "Mother's Day",
        "Valentine's Day", "Back-to-school", "Ramadan", "Eid",
      ]),
    );
    for (const holiday of ENGLISH_HOLIDAY_PRESETS) {
      expect(isSupportedHoliday(holiday.name)).toBe(true);
      expect(isSupportedHoliday(holiday.id)).toBe(true);
    }
  });

  it.each(["618", "双11", "双12", "年货节", "春节", "冬至", "中秋"])(
    "中文购物节/农历节日 %s 必须被排除",
    (name) => {
      expect(EXCLUDED_CHINESE_HOLIDAYS).toContain(name);
      expect(isSupportedHoliday(name)).toBe(false);
      expect(isSupportedHoliday(`${name}促销`)).toBe(false);
    },
  );

  it("预设数据本身不含中文节日名，未知节日不被误判为支持", () => {
    const all = JSON.stringify(ENGLISH_HOLIDAY_PRESETS);
    for (const name of EXCLUDED_CHINESE_HOLIDAYS) expect(all).not.toContain(name);
    expect(isSupportedHoliday("")).toBe(false);
    expect(isSupportedHoliday("Chinese New Year")).toBe(false);
  });
});

describe("系统字体兜底与英文模板", () => {
  it("字体栈只用系统字体，不含 PingFang.ttc", () => {
    expect(SYSTEM_FONT_STACK.length).toBeGreaterThan(0);
    expect(usesSystemFontOnly(SYSTEM_FONT_STACK)).toBe(true);
    expect(usesSystemFontOnly(["PingFang.ttc"])).toBe(false);
  });

  it("5 个渲染/报告类模板示例全部英文", () => {
    for (const pluginId of ["card-quote", "social-carousel", "comparison-card", "poster-hero", "data-report"]) {
      const template = ENGLISH_TEMPLATE_PRESETS.find((t) => t.pluginId === pluginId);
      expect(template, pluginId).toBeDefined();
      expect(template && isEnglishTemplate(template)).toBe(true);
    }
  });
});

describe("确定性日期引擎（AC-EC-1 星期回归）", () => {
  it("2026-12-22 = Tuesday（skill 引导曾写错为周三）", () => {
    expect(weekdayForDate(2026, 12, 22)).toBe("Tuesday");
    expect(weekdayForIsoDate("2026-12-22")).toBe("Tuesday");
  });

  it("其它锚点日期同样正确", () => {
    expect(weekdayForIsoDate("1970-01-01")).toBe("Thursday");
    expect(weekdayForIsoDate("2000-02-29")).toBe("Tuesday");
    expect(weekdayForIsoDate("2026-12-25")).toBe("Friday");
  });

  it("非法日期返回 null 而不是心算出一个星期", () => {
    expect(weekdayForIsoDate("2026-02-30")).toBeNull();
    expect(weekdayForIsoDate("not-a-date")).toBeNull();
    expect(weekdayForDate(2026, 13, 1)).toBeNull();
  });
});
