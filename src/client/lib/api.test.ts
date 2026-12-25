import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, get, isUnanswered, post } from "./api";
import { withoutSaved } from "./use-edits";

beforeEach(() => vi.stubGlobal("localStorage", { getItem: () => null }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const failure = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

describe("api", () => {
  it.each([get, post])("gives up on an answer that never comes", async (call) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(5));
    vi.stubGlobal("fetch", (_: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))));
    const error = await failure(call("/x"));
    expect(error).toMatchObject({ code: "TIMEOUT", status: 0 });
    expect(isUnanswered(error)).toBe(true);
  });

  it("explains a connection that drops halfway through the answer", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, text: () => Promise.reject(new TypeError("Load failed")) }));
    const error = await failure(get("/x"));
    expect(error).toMatchObject({ code: "NETWORK", status: 0 });
    expect((error as Error).message).toContain("Could not reach the app");
  });

  it("does not call a refusal unanswered", () => {
    expect(isUnanswered(new ApiError("SCAN_IN_PROGRESS", "Running", 409))).toBe(false);
    expect(isUnanswered(null)).toBe(false);
  });
});

describe("withoutSaved", () => {
  it("drops saved edits and keeps ones changed since", () => {
    expect(withoutSaved({ a: 1, b: 2 }, { a: 1, b: 1 })).toEqual({ b: 2 });
    expect(withoutSaved({ a: 1 }, {})).toEqual({ a: 1 });
    expect(withoutSaved({}, { a: 1 })).toEqual({});
  });
});
