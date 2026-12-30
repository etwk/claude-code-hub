import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionTracker } from "@/lib/session-tracker";

const redis = vi.hoisted(() => ({
  status: "ready",
  eval: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));

const legacyKey = "session:legacy:concurrent_count";
const observedKey = "observed_session:observed:concurrent_count";

describe("SessionTracker concurrent count failures", () => {
  beforeEach(() => {
    redis.status = "ready";
    redis.eval.mockReset();
  });

  it("starts acquisitions together and only releases the acknowledged counter after a timeout", async () => {
    const legacy = Promise.withResolvers<string>();
    redis.eval.mockReturnValueOnce(legacy.promise).mockResolvedValueOnce("observed-generation");
    const acquisition = SessionTracker.acquireConcurrentCounts("legacy", "observed");
    expect(redis.eval.mock.calls.map((call) => call[2])).toEqual([legacyKey, observedKey]);

    legacy.reject(new Error("Command timed out"));
    const release = await acquisition;
    expect(release).toBeDefined();
    await release!();
    expect(redis.eval.mock.calls.map((call) => call[2])).toEqual([
      legacyKey,
      observedKey,
      observedKey,
    ]);
  });

  it("releases both owners together without retrying an ambiguous release", async () => {
    redis.eval
      .mockResolvedValueOnce("legacy-generation")
      .mockResolvedValueOnce("observed-generation");
    const release = await SessionTracker.acquireConcurrentCounts("legacy", "observed");
    expect(release).toBeDefined();
    const legacy = Promise.withResolvers<void>();
    redis.eval.mockReturnValueOnce(legacy.promise).mockResolvedValueOnce(null);

    const releasing = release!();
    expect(redis.eval.mock.calls.map((call) => call[2])).toEqual([
      legacyKey,
      observedKey,
      legacyKey,
      observedKey,
    ]);
    legacy.reject(new Error("Command timed out"));
    await releasing;
    await release!();
    expect(redis.eval).toHaveBeenCalledTimes(4);
  });

  it("does not claim ownership while Redis is unavailable", async () => {
    redis.status = "reconnecting";
    expect(await SessionTracker.acquireConcurrentCounts("legacy", "observed")).toBeUndefined();
    expect(redis.eval).not.toHaveBeenCalled();
  });
});
