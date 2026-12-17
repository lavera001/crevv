import { describe, expect, it } from "vitest";
import {
  DEFAULT_SELECTION,
  effectiveRegions,
  formatSelection,
  parseSelection,
  type CalendarSelection,
} from "../src/marketingCalendarSelection";

// AC-MCAL-8: fixed vectors shared with the Rust `encode`/`decode` test.
describe("marketingCalendarSelection mirrors Rust encode/decode (AC-MCAL-8)", () => {
  const vectors: Array<{ selection: CalendarSelection; encoded: string }> = [
    { selection: { default_region: "US", manual_regions: [] }, encoded: "default=US|manual=" },
    { selection: { default_region: "AU", manual_regions: [] }, encoded: "default=AU|manual=" },
    {
      selection: { default_region: "US", manual_regions: ["UK", "CA"] },
      encoded: "default=US|manual=UK,CA",
    },
    // The duplicate-code vector is a PARSE case: with_manual()/decode() drop
    // duplicates in first-seen order. encode() maps whatever is in the list,
    // so a normalized selection formats back to the deduplicated form.
    {
      selection: { default_region: "UK", manual_regions: ["CA", "AU"] },
      encoded: "default=UK|manual=CA,AU",
    },
  ];

  it("formats selections exactly like CalendarSelection::encode()", () => {
    for (const { selection, encoded } of vectors) {
      expect(formatSelection(selection)).toEqual(encoded);
    }
  });

  it("parses valid vectors exactly like CalendarSelection::decode()", () => {
    expect(parseSelection("default=US|manual=")).toEqual({
      default_region: "US",
      manual_regions: [],
    });
    expect(parseSelection("default=AU|manual=")).toEqual({
      default_region: "AU",
      manual_regions: [],
    });
    expect(parseSelection("default=US|manual=UK,CA")).toEqual({
      default_region: "US",
      manual_regions: ["UK", "CA"],
    });
    expect(parseSelection("default=UK|manual=CA,AU,CA")).toEqual({
      default_region: "UK",
      manual_regions: ["CA", "AU"],
    });
  });

  it("rejects malformed / unknown-region vectors with null (UI falls back)", () => {
    for (const bad of ["garbage", "default=ZZ|manual=", "default=US|manual=ZZ"]) {
      expect(parseSelection(bad)).toBeNull();
    }
  });

  it("manual regions win; empty manual falls back to default", () => {
    expect(effectiveRegions({ default_region: "US", manual_regions: ["UK", "CA"] })).toEqual([
      "UK",
      "CA",
    ]);
    expect(effectiveRegions(DEFAULT_SELECTION)).toEqual(["US"]);
  });
});
