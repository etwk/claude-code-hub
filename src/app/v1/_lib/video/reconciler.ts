import { logger } from "@/lib/logger";
import { refreshMusic } from "../music/sync";
import { videoProvider } from "./access";
import { pendingJobs, retireMissingJob } from "./jobs";
import { refreshVideo } from "./sync";
import { VideoError, type VideoJob } from "./types";

const BATCH_SIZE = 8;
const CONCURRENCY = 4;
const POLL_TIMEOUT_MS = 10_000;

interface Worker {
  interval: NodeJS.Timeout;
  abort: AbortController;
  running?: Promise<void>;
}
const state = globalThis as typeof globalThis & { __cchVideoReconciler?: Worker };

async function reconcileJob(job: VideoJob, signal: AbortSignal) {
  try {
    const provider = await videoProvider(job.providerId, job.model);
    // A revoked binding is not evidence that the upstream job is missing. Leave
    // its hold intact and never send its upstream ID to a replacement provider.
    if (!provider || signal.aborted) return;
    const refresh = job.kind === "music" ? refreshMusic : refreshVideo;
    await refresh(provider, job, AbortSignal.any([signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]));
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof VideoError && error.status === 404 && error.code === "not_found") {
      await retireMissingJob(job);
    } else {
      throw error;
    }
  }
}

/** Poll a bounded claimed batch of both media kinds without ever retrying submissions. */
export async function reconcileVideos(signal: AbortSignal) {
  if (signal.aborted) return;
  const jobs = await pendingJobs(BATCH_SIZE);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (!signal.aborted && next < jobs.length) {
        const job = jobs[next++];
        try {
          await reconcileJob(job, signal);
        } catch {
          // A failed retirement is also local to one job. Let every runner drain
          // before releasing the tick guard, and keep the error free of upstream data.
          logger.warn("[Videos] Status reconciliation deferred", { jobId: job.id });
        }
      }
    })
  );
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
