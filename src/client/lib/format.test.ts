import { describe, expect, it } from "vitest";
import { chargeLabel, scanBreakdown } from "./format";

const quote = { points: 49, queueMode: "standard", chargedUsd: 0.0294 };

describe("scan cost labels", () => {
  it("shows the USD estimate", () => {
    expect(chargeLabel({ chargedUsd: 0.0294 })).toBe("~$0.0294");
  });
  it("breakdown is flagged as an upper bound", () => {
    expect(scanBreakdown(quote)).toContain("Upper-bound DataForSEO estimate");
  });
  it("wording does not claim the real cost is lower", () => {
    expect(scanBreakdown(quote)).toBe("49 points (7x7) on the standard queue. Upper-bound DataForSEO estimate; the real cost is recorded per call.");
  });
  it("mock data mode says nothing is charged", () => {
    expect(scanBreakdown(quote, "mock")).toMatch(/ Mock data: nothing is charged\.$/);
    expect(scanBreakdown(quote, "live")).not.toContain("Mock");
  });
  it("skip-aware quote counts only scanned points and names the skipped ones", () => {
    const skipQuote = { points: 16, gridPoints: 49, skippedPoints: 33, queueMode: "standard", chargedUsd: 0.0096 };
    expect(scanBreakdown(skipQuote)).toBe("16 of 49 points (7x7) on the standard queue; 33 skipped and not charged. Upper-bound DataForSEO estimate; the real cost is recorded per call.");
    expect(scanBreakdown({ ...quote, gridPoints: 49, skippedPoints: 0 })).toContain("49 points (7x7)");
  });
});
