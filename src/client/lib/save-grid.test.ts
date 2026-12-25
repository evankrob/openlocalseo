import { describe, expect, it, vi } from "vitest";
import { saveGrid } from "./save-grid";

describe("saveGrid", () => {
  it("saves without scanning when no scan is asked for", async () => {
    expect(await saveGrid(async () => ({ id: "t1" }))).toEqual({ id: "t1", scanError: null });
  });
  it("starts the scan on the grid it just saved", async () => {
    const start = vi.fn(async () => undefined);
    expect(await saveGrid(async () => ({ id: "t1" }), start)).toEqual({ id: "t1", scanError: null });
    expect(start).toHaveBeenCalledWith("t1");
  });
  it("still returns the saved grid when the scan cannot start, so nobody saves it twice", async () => {
    const create = vi.fn(async () => ({ id: "t1" }));
    const result = await saveGrid(create, async () => { throw new Error("Not enough credits"); });
    expect(result).toEqual({ id: "t1", scanError: "Not enough credits" });
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("throws when the grid itself was not saved", async () => {
    const start = vi.fn(async () => undefined);
    await expect(saveGrid(async () => { throw new Error("Keyword is required"); }, start)).rejects.toThrow("Keyword is required");
    expect(start).not.toHaveBeenCalled();
  });
});
