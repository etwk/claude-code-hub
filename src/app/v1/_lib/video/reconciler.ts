import { logger } from "@/lib/logger";
import { refreshMusic } from "../music/sync";
import { videoProvider } from "./access";
import { pendingJobs, retireMissingJob } from "./jobs";
import { refreshVideo } from "./sync";
import { VideoError } from "./types";

interface Worker {
  interval: NodeJS.Timeout;
  abort: AbortController;
  running?: Promise<void>;
}
const state = globalThis as typeof globalThis & { __cchVideoReconciler?: Worker };

/** A bounded batch of jobs of every kind, one network request at a time. Never retry
 * submissions here. */
export async function reconcileVideos(signal: AbortSignal) {
  const jobs = await pendingJobs(8);
  for (const job of jobs) {
    if (signal.aborted) return;
    try {
      const provider = await videoProvider(job.providerId, job.model);
      // A revoked binding is not evidence that the upstream job is missing. Leave
      // its hold intact and never send its upstream ID to a replacement provider.
      if (!provider) continue;
      const refresh = job.kind === "music" ? refreshMusic : refreshVideo;
      await refresh(provider, job, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof VideoError && error.status === 404 && error.code === "not_found") {
        await retireMissingJob(job);
      } else {
        logger.warn("[Videos] Status reconciliation deferred", { jobId: job.id });
      }
    }
  }
}

export function startVideoReconciler() {
  if (state.__cchVideoReconciler) return;
  const abort = new AbortController();
  const tick = () => {
    if (worker.running || abort.signal.aborted) return;
    worker.running = reconcileVideos(abort.signal)
      .catch(() => {
        logger.warn("[Videos] Could not reconcile video jobs");
      })
      .finally(() => {
        worker.running = undefined;
      });
  };
  const worker: Worker = { interval: setInterval(tick, 15_000), abort };
  worker.interval.unref();
  state.__cchVideoReconciler = worker;
  tick();
}

export async function stopVideoReconciler() {
  const worker = state.__cchVideoReconciler;
  if (!worker) return;
  clearInterval(worker.interval);
  worker.abort.abort();
  await worker.running;
  delete state.__cchVideoReconciler;
}
