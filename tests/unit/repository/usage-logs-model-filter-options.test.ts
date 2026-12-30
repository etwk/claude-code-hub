import { afterEach, describe, expect, test, vi } from "vitest";
import { getFilterOptions, getModelList } from "@/actions/usage-logs";

const { execute, session } = vi.hoisted(() => ({ execute: vi.fn(), session: vi.fn() }));
vi.mock("@/drizzle/db", () => ({ db: { execute } }));
vi.mock("@/lib/auth", () => ({ getSession: session }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@/lib/redis/redis-kv-store", () => ({ RedisKVStore: class {} }));

afterEach(() => vi.useRealTimers());

describe("usage log filter options", () => {
  test("retries a failed load, shares cold menus, expires old values and authenticates cache hits", async () => {
    vi.useFakeTimers();
    session.mockResolvedValue({ user: { role: "admin" } });
    execute.mockRejectedValueOnce(new Error("unavailable"));
    expect(await getModelList()).toMatchObject({ ok: false });
    execute
      .mockResolvedValueOnce([{ value: null }, { value: "" }, { value: "   " }, { value: "first" }])
      .mockResolvedValueOnce([{ value: 200 }])
      .mockResolvedValueOnce([{ value: "/v1/messages" }]);
    const [models, all] = await Promise.all([getModelList(), getFilterOptions()]);
    expect(models).toEqual({ ok: true, data: ["first"] });
    expect(all).toEqual({
      ok: true,
      data: { models: ["first"], statusCodes: [200], endpoints: ["/v1/messages"] },
    });
    session.mockResolvedValueOnce(null);
    expect(await getModelList()).toMatchObject({ ok: false });
    expect(await getModelList()).toEqual({ ok: true, data: ["first"] });
    vi.advanceTimersByTime(5 * 60 * 1000);
    execute.mockResolvedValueOnce([{ value: "next" }]);
    expect(await getModelList()).toEqual({ ok: true, data: ["next"] });
  });
});
