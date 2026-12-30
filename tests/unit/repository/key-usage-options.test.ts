import { afterEach, describe, expect, it, vi } from "vitest";
import { getDistinctEndpointsForKey, getDistinctModelsForKey } from "@/repository/usage-logs";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/drizzle/db", () => ({ db: { execute } }));

describe("read-only usage filter menus", () => {
  afterEach(() => {
    vi.useRealTimers();
    execute.mockReset();
  });

  it("joins concurrent cold reads only for the same key and refreshes both menus at expiry", async () => {
    vi.useFakeTimers();
    execute
      .mockResolvedValueOnce([{ model: "chat", endpoint: "/messages" }])
      .mockResolvedValueOnce([{ model: "image", endpoint: "/edits" }])
      .mockResolvedValueOnce([{ model: "next", endpoint: "/responses" }]);
    const result = await Promise.all([
      getDistinctEndpointsForKey("first"),
      getDistinctModelsForKey("second"),
      getDistinctModelsForKey("first"),
      getDistinctEndpointsForKey("second"),
    ]);
    expect(result).toEqual([["/messages"], ["image"], ["chat"], ["/edits"]]);
    expect(execute).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(300000);
    expect(await getDistinctModelsForKey("first")).toEqual(["next"]);
    expect(await getDistinctEndpointsForKey("first")).toEqual(["/responses"]);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("evicts errors for all joined callers, then permits a clean retry", async () => {
    const error = new Error("transient database failure");
    execute
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce([{ model: "restored", endpoint: null }]);
    const both = await Promise.allSettled([
      getDistinctModelsForKey("recover"),
      getDistinctEndpointsForKey("recover"),
    ]);
    expect(both).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ]);
    expect(await getDistinctModelsForKey("recover")).toEqual(["restored"]);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
