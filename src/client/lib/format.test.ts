import { describe, expect, it } from "vitest";
import { toKm } from "@/shared/grid";
import { chargeLabel, endOfLocalDay, fmtDateUtc, fmtRadius, scanBreakdown } from "./format";

const quote = { points: 49, queueMode: "standard", chargedUsd: 0.0753, credits: 49 };

describe("scan cost labels", () => {
  it("hosted shows credits and marked-up USD", () => {
    expect(chargeLabel(quote, "hosted")).toBe("49 credits ($0.0753)");
  });
  it("BYOK shows the USD estimate only", () => {
    expect(chargeLabel({ chargedUsd: 0.0294, credits: 0 }, "byok")).toBe("~$0.0294");
  });
  it("breakdown names points, queue and the hosted balance", () => {
    expect(scanBreakdown(quote, "hosted", 1200)).toBe("49 points (7x7) on the standard queue. Held now, settled at the real cost. Balance: 1,200 credits.");
    expect(scanBreakdown(quote, "hosted", null)).not.toContain("Balance");
  });
  it("BYOK breakdown is flagged as an upper bound", () => {
    expect(scanBreakdown(quote, "byok")).toContain("Upper-bound DataForSEO estimate");
  });
  it("BYOK wording does not claim the real cost is lower", () => {
    expect(scanBreakdown(quote, "byok")).toBe("49 points (7x7) on the standard queue. Upper-bound DataForSEO estimate; the real cost is recorded per call.");
  });
  it("mock data mode says nothing is charged", () => {
    expect(scanBreakdown(quote, "byok", null, "mock")).toMatch(/ Mock data: nothing is charged\.$/);
    expect(scanBreakdown(quote, "hosted", 5, "mock")).toMatch(/Balance: 5 credits\.$/);
    expect(scanBreakdown(quote, "hosted", 5, "mock")).not.toContain("Mock");
    expect(scanBreakdown(quote, "byok", null, "live")).not.toContain("Mock");
  });
  it("skip-aware quote counts only scanned points and names the skipped ones", () => {
    const skipQuote = { points: 16, gridPoints: 49, skippedPoints: 33, queueMode: "standard", chargedUsd: 0.0096, credits: 10 };
    expect(scanBreakdown(skipQuote, "byok")).toBe("16 of 49 points (7x7) on the standard queue; 33 skipped and not charged. Upper-bound DataForSEO estimate; the real cost is recorded per call.");
    expect(scanBreakdown({ ...quote, gridPoints: 49, skippedPoints: 0 }, "byok")).toContain("49 points (7x7)");
  });
});

describe("dates and distances", () => {
  it("shows a UTC schedule date as the day that was chosen", () => {
    expect(fmtDateUtc("2026-11-01T00:00:00.000Z")).toMatch(/\b1\b/);
    expect(fmtDateUtc("2026-11-01T00:00:00.000Z")).not.toMatch(/31/);
  });
  it("expires a link at the end of the chosen day, not the start", () => {
    const end = new Date(endOfLocalDay("2027-01-31"));
    expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours(), end.getMinutes()]).toEqual([2027, 0, 31, 23, 59]);
  });
  it("shows a radius in the unit it was entered in", () => {
    expect(fmtRadius(toKm(5, "mi"), "mi")).toBe("5 mi");
    expect(fmtRadius(2.5, "km")).toBe("2.5 km");
  });
});
