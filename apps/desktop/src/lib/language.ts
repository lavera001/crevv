export type LanguageCode = "en" | "zh-Hant" | "zh-Hans";

export const LANGUAGE_OPTIONS: ReadonlyArray<{ value: LanguageCode; label: string }> = [
  { value: "en", label: "English" },
  { value: "zh-Hant", label: "Traditional Chinese" },
  { value: "zh-Hans", label: "Simplified Chinese" },
];

export function normalizeLanguageCode(raw?: string): LanguageCode {
  if (!raw) return "en";
  if (raw === "zh-Hant" || raw.includes("Traditional Chinese")) return "zh-Hant";
  if (raw === "zh-Hans" || raw.includes("Simplified Chinese")) return "zh-Hans";
  return "en";
}
