import type Redis from "ioredis";
import { logger } from "@/lib/logger";
import {
  acquireLeaderLock,
  type LeaderLock,
  releaseLeaderLock,
  renewLeaderLock,
  startLeaderLockKeepAlive,
} from "@/lib/provider-endpoints/leader-lock";
import { getRedisClient } from "@/lib/redis";
import { readCurrentInternalPublicStatusConfigSnapshot } from "./config-snapshot";
import {
  acknowledgePublicStatusHint,
  listPublicStatusHints,
  readPublicStatusHint,
} from "./pending-hints";
import { rebuildPublicStatusProjection } from "./rebuild-worker";
import { buildPublicStatusManifestKey } from "./redis-contract";

const LOCK_KEY = "locks:public-status-rebuild-scheduler";
const TICK_INTERVAL_MS = 30_000;
const LOCK_TTL_MS = 30_000;

const schedulerState = globalThis as unknown as {
  __CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STARTED__?: boolean;
  __CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_INTERVAL_ID__?: ReturnType<typeof setInterval>;
  __CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_RUNNING__?: boolean;
  __CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__?: LeaderLock;
  __CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STOP_REQUESTED__?: boolean;
  __CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_CURRENT_PROMISE__?: Promise<void>;
};

async function ensureLeaderLock(): Promise<boolean> {
  const current = schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__;
  if (current) {
    const ok = await renewLeaderLock(current, LOCK_TTL_MS);
    if (ok) {
      return true;
    }

    schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__ = undefined;
    await releaseLeaderLock(current);
  }

  const acquired = await acquireLeaderLock(LOCK_KEY, LOCK_TTL_MS);
  if (!acquired) {
    return false;
  }

  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__ = acquired;
  return true;
}

async function collectTargets(redis: Redis) {
  const targets = new Map<
    string,
    { intervalMinutes: number; rangeHours: number; hintKey?: string; needsDefaultRebuild?: boolean }
  >();
  const configSnapshot = await readCurrentInternalPublicStatusConfigSnapshot({ redis });
  if (configSnapshot && configSnapshot.groups.length > 0) {
    const manifestKey = buildPublicStatusManifestKey({
      configVersion: "current",
      intervalMinutes: configSnapshot.defaultIntervalMinutes,
      rangeHours: configSnapshot.defaultRangeHours,
    });
    const manifestRaw = await redis.get(manifestKey);
    type ManifestFreshness = { freshUntil?: string; configVersion?: string };
    let manifest: ManifestFreshness | null = null;
    if (manifestRaw) {
      try {
        manifest = JSON.parse(manifestRaw) as ManifestFreshness | null;
      } catch {
        // 视为 manifest 损坏，按缺失/过期处理。
      }
    }
    if (
      manifest?.configVersion !== configSnapshot.configVersion ||
      !manifest.freshUntil ||
      Date.now() >= Date.parse(manifest.freshUntil)
    ) {
      targets.set(`${configSnapshot.defaultIntervalMinutes}:${configSnapshot.defaultRangeHours}`, {
        intervalMinutes: configSnapshot.defaultIntervalMinutes,
        rangeHours: configSnapshot.defaultRangeHours,
        needsDefaultRebuild: true,
      });
    }
  }

  for (const target of await listPublicStatusHints(redis)) {
    const key = `${target.intervalMinutes}:${target.rangeHours}`;
    targets.set(key, { ...targets.get(key), ...target });
  }

  return [...targets.values()];
}

async function runCycle(): Promise<void> {
  if (schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_RUNNING__) {
    return;
  }

  if (schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STOP_REQUESTED__) {
    return;
  }

  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_RUNNING__ = true;
  let stopKeepAlive: (() => void) | undefined;
  let leadershipLost = false;

  try {
    const redis = getRedisClient({ allowWhenRateLimitDisabled: true });
    if (redis?.status !== "ready") {
      logger.warn("[PublicStatusScheduler] Redis not ready, skipping cycle");
      return;
    }

    if (!(await ensureLeaderLock())) {
      return;
    }
    const lock = schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__;
    if (!lock) return;

    stopKeepAlive = startLeaderLockKeepAlive({
      getLock: () => schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__,
      clearLock: () => {
        schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__ = undefined;
      },
      ttlMs: LOCK_TTL_MS,
      logTag: "PublicStatusScheduler",
      onLost: () => {
        leadershipLost = true;
        logger.warn("[PublicStatusScheduler] Lost leader lock");
      },
    }).stop;

    const stopped = () =>
      leadershipLost || schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STOP_REQUESTED__;
    const targets = await collectTargets(redis);
    for (const target of targets) {
      if (stopped()) break;

      const observed = target.hintKey ? await readPublicStatusHint(redis, target.hintKey) : null;
      if (stopped()) break;
      if (!observed && !target.needsDefaultRebuild) continue;

      const result = await rebuildPublicStatusProjection({
        intervalMinutes: target.intervalMinutes,
        rangeHours: target.rangeHours,
        redis,
      });
      if (stopped()) break;
      if (result.status === "updated" && target.hintKey && observed) {
        await acknowledgePublicStatusHint(redis, target.hintKey, observed, lock);
      }
    }
  } catch (error) {
    logger.warn("[PublicStatusScheduler] Cycle failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    stopKeepAlive?.();
    schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_RUNNING__ = false;
  }
}

function launchCycle(): void {
  if (schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_CURRENT_PROMISE__) return;
  const current = runCycle().finally(() => {
    if (schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_CURRENT_PROMISE__ === current) {
      schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_CURRENT_PROMISE__ = undefined;
    }
  });
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_CURRENT_PROMISE__ = current;
}

export function startPublicStatusRebuildScheduler(): void {
  if (schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STARTED__) {
    return;
  }

  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STOP_REQUESTED__ = false;
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STARTED__ = true;
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_INTERVAL_ID__ = setInterval(() => {
    launchCycle();
  }, TICK_INTERVAL_MS);

  const timer = schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_INTERVAL_ID__ as
    | { unref?: () => void }
    | undefined;
  timer?.unref?.();

  launchCycle();
}

export async function stopPublicStatusRebuildScheduler(): Promise<void> {
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STOP_REQUESTED__ = true;

  const intervalId = schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_INTERVAL_ID__;
  if (intervalId) {
    clearInterval(intervalId);
  }

  await schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_CURRENT_PROMISE__;

  const currentLock = schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__;
  if (currentLock) {
    await releaseLeaderLock(currentLock);
  }

  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STARTED__ = false;
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_INTERVAL_ID__ = undefined;
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_RUNNING__ = false;
  schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_LOCK__ = undefined;
}

export function getPublicStatusRebuildSchedulerStatus() {
  return {
    started: schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_STARTED__ === true,
    running: schedulerState.__CCH_PUBLIC_STATUS_REBUILD_SCHEDULER_RUNNING__ === true,
    tickIntervalMs: TICK_INTERVAL_MS,
  };
}
