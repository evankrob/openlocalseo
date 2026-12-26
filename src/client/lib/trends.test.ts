import { describe, expect, it } from "vitest";
import { trendNote } from "./trends";

const NOW = new Date("2027-01-01T02:00:00Z");
const note = (completed: number, coming?: Parameters<typeof trendNote>[1]) => trendNote(completed, coming, "scan", NOW);

describe("trendNote", () => {
  it("names the next scheduled scan by its own (UTC) date, wherever the reader is", () => {
    const zone = process.env.TZ;
    try {
      for (const tz of ["America/Los_Angeles", "Pacific/Kiritimati", "UTC"]) {
        process.env.TZ = tz;
        expect(note(1, { nextRunAt: "2027-01-05T00:00:00.000Z", canRun: true }), tz).toMatch(/scheduled for .*\b5\b/);
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
  it("does not promise a date that has passed", () => {
    expect(note(0, { nextRunAt: "2027-01-01T00:00:00.000Z" })).toBe("A trend needs two completed scans. The next scan is due and starts with the next daily run.");
  });
  it("puts a running scan first, and does not promise a trend from the first one", () => {
    expect(note(0, { running: true, nextRunAt: "2027-01-05T00:00:00.000Z" })).toBe("A trend needs two completed scans. The scan running now will be the first.");
    expect(note(1, { running: true })).toBe("There is one scan so far, and a trend needs two. It appears here when the scan running now completes.");
  });
  it("says what to do when nothing is coming, and only what is needed when it cannot know", () => {
    expect(note(0, { canRun: true, nextRunAt: null })).toContain("after you run two scans");
    expect(note(1, { canRun: true })).toContain("after you run another scan");
    expect(note(0)).toBe("A trend needs two completed scans.");
  });
});
