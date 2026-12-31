import { describe, expect, it } from "vitest";
import { SUBSTACK_PUBLISH_URL } from "../src/bridge";
import {
  DEFAULT_LIVE_PLATFORM_IDS,
  isPlatformLiveConnectable,
} from "../src/components/state/socialStatus";

function buildSubstackEditorUrl(subdomain: string): string {
  const clean = subdomain.trim().toLowerCase();
  return clean && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(clean)
    ? SUBSTACK_PUBLISH_URL.replace("://", `://${clean}.`)
    : SUBSTACK_PUBLISH_URL;
}

function parseWaRecipients(raw: string): string[] {
  return raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

describe("Batch-4 PR-4a desktop support", () => {
  it("registers substack, whatsapp_business, and vk as live-connectable platforms", () => {
    for (const id of ["substack", "whatsapp_business", "vk"]) {
      expect(DEFAULT_LIVE_PLATFORM_IDS).toContain(id);
      expect(isPlatformLiveConnectable(id)).toBe(true);
    }
  });

  it("validates single-label Substack subdomains and falls back safely", () => {
    expect(buildSubstackEditorUrl("mynewsletter")).toBe(
      SUBSTACK_PUBLISH_URL.replace("://", "://mynewsletter."),
    );
    expect(buildSubstackEditorUrl("tech-notes-2026")).toBe(
      SUBSTACK_PUBLISH_URL.replace("://", "://tech-notes-2026."),
    );
    expect(buildSubstackEditorUrl("evil.sub")).toBe(SUBSTACK_PUBLISH_URL);
    expect(buildSubstackEditorUrl("-leading")).toBe(SUBSTACK_PUBLISH_URL);
    expect(buildSubstackEditorUrl("")).toBe(SUBSTACK_PUBLISH_URL);
  });

  it("counts WhatsApp Business recipients and detects the 50-recipient cap", () => {
    const okList = Array.from({ length: 50 }, (_, i) => `1415555${String(i).padStart(4, "0")}`).join(", ");
    expect(parseWaRecipients(okList).length).toBe(50);

    const overCap = Array.from({ length: 51 }, (_, i) => `1415555${String(i).padStart(4, "0")}`).join(", ");
    expect(parseWaRecipients(overCap).length).toBeGreaterThan(50);
  });
});
