import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PUBLIC_STATUS_RANGE_HOURS } from "@/lib/public-status/constants";
import {
  acknowledgePublicStatusHint,
  enqueuePublicStatusHint,
  listPublicStatusHints,
  PUBLIC_STATUS_PENDING_HINTS_KEY,
  readPublicStatusHint,
} from "@/lib/public-status/pending-hints";
import { buildPublicStatusRebuildHintKey } from "@/lib/public-status/redis-contract";

const evalRedis = vi.fn();
const redis = { eval: evalRedis };
const target = { intervalMinutes: 5, rangeHours: 24 };
const hintKey = buildPublicStatusRebuildHintKey(target);
const lease = {
  key: "locks:public-status-rebuild-scheduler",
  lockId: "first-owner",
  lockType: "redis",
} as const;
const legacy = '{"reason":"manifest-missing"}';
const indexed = "1893456300000:first-revision";

beforeEach(() => {
  evalRedis.mockReset();
});

describe("pending public-status hints", () => {
  it("rejects targets outside the bounded interval and range combinations", async () => {
    for (const unsupported of [
      { ...target, intervalMinutes: 10 },
      { ...target, rangeHours: MAX_PUBLIC_STATUS_RANGE_HOURS + 1 },
    ]) {
      await expect(
        enqueuePublicStatusHint(redis, buildPublicStatusRebuildHintKey(unsupported), legacy)
      ).resolves.toBe("unsupported");
    }
    expect(evalRedis).not.toHaveBeenCalled();
  });

  it("distinguishes new and already pending hints and gives repeated updates distinct revisions", async () => {
    evalRedis.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await expect(enqueuePublicStatusHint(redis, hintKey, legacy)).resolves.toBe("new");
    await expect(enqueuePublicStatusHint(redis, hintKey, legacy)).resolves.toBe("pending");

    const [first, second] = evalRedis.mock.calls;
    for (const call of [first, second]) {
      expect(call.slice(1)).toEqual([
        2,
        PUBLIC_STATUS_PENDING_HINTS_KEY,
        hintKey,
        expect.any(String),
        legacy,
        300_000,
      ]);
    }
    expect(first[4]).not.toBe(second[4]);
  });

  it("discovers sparse pending targets using the exact candidate keys at both bounds", async () => {
    const candidates = [
      { intervalMinutes: 5, rangeHours: 1 },
      { intervalMinutes: 15, rangeHours: MAX_PUBLIC_STATUS_RANGE_HOURS },
      { intervalMinutes: 60, rangeHours: MAX_PUBLIC_STATUS_RANGE_HOURS },
    ].map((candidate) => ({ ...candidate, hintKey: buildPublicStatusRebuildHintKey(candidate) }));
    const pending = new Set(candidates.map((candidate) => candidate.hintKey));
    evalRedis.mockImplementationOnce(async (_script, numKeys, indexKey, ...keys: string[]) => {
      expect(indexKey).toBe(PUBLIC_STATUS_PENDING_HINTS_KEY);
      expect(numKeys).toBe(1 + 4 * MAX_PUBLIC_STATUS_RANGE_HOURS);
      expect(keys).toHaveLength(numKeys - 1);
      expect(new Set(keys).size).toBe(keys.length);
      return keys.flatMap((key, index) => (pending.has(key) ? [index + 1] : []));
    });
    await expect(listPublicStatusHints(redis)).resolves.toEqual(candidates);
  });

  it("does not yield any targets or revisions after Redis reports expiry", async () => {
    evalRedis.mockResolvedValueOnce([]).mockResolvedValueOnce([null, null]);
    await expect(listPublicStatusHints(redis)).resolves.toEqual([]);
    await expect(readPublicStatusHint(redis, hintKey)).resolves.toBeNull();
  });

  it.each([
    { indexed, legacy },
    { indexed, legacy: null },
    { indexed: null, legacy },
  ])("retains each revision when the other format may be absent: %j", async (observed) => {
    evalRedis.mockResolvedValueOnce([observed.indexed, observed.legacy]);
    await expect(readPublicStatusHint(redis, hintKey)).resolves.toEqual(observed);
  });

  it("compares the pre-rebuild revision and lease even after a concurrent update and handoff", async () => {
    const nextIndexed = "1893456300000:next-revision";
    const successor = { ...lease, lockId: "new-owner" };
    evalRedis
      .mockResolvedValueOnce([indexed, legacy])
      .mockResolvedValueOnce([nextIndexed, null])
      .mockResolvedValueOnce(0) // Redis rejected the old leader's acknowledgement.
      .mockResolvedValueOnce(1);

    const atStart = await readPublicStatusHint(redis, hintKey);
    const afterHandoff = await readPublicStatusHint(redis, hintKey);
    if (!atStart || !afterHandoff) throw new Error("Expected pending work for both leaders");
    await acknowledgePublicStatusHint(redis, hintKey, atStart, lease);
    await acknowledgePublicStatusHint(redis, hintKey, afterHandoff, successor);

    expect(evalRedis).toHaveBeenNthCalledWith(
      3,
      expect.any(String),
      3,
      PUBLIC_STATUS_PENDING_HINTS_KEY,
      hintKey,
      lease.key,
      lease.lockId,
      indexed,
      legacy
    );
    expect(evalRedis).toHaveBeenNthCalledWith(
      4,
      expect.any(String),
      3,
      PUBLIC_STATUS_PENDING_HINTS_KEY,
      hintKey,
      successor.key,
      successor.lockId,
      nextIndexed,
      ""
    );
  });

  it("can acknowledge the legacy revision without requiring an indexed revision", async () => {
    evalRedis.mockResolvedValueOnce([null, legacy]).mockResolvedValueOnce(1);
    const observed = await readPublicStatusHint(redis, hintKey);
    if (!observed) throw new Error("Expected a legacy-only hint");
    await acknowledgePublicStatusHint(redis, hintKey, observed, lease);
    expect(evalRedis.mock.lastCall?.slice(-2)).toEqual(["", legacy]);
  });

  it("does not allow a process-local lease to acknowledge shared Redis work", async () => {
    await acknowledgePublicStatusHint(
      redis,
      hintKey,
      { indexed, legacy },
      { ...lease, lockType: "memory" }
    );
    expect(evalRedis).not.toHaveBeenCalled();
  });
});
