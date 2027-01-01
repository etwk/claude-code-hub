import type { Provider } from "@/types/provider";
import { fetchVideo, invalidVideoResponse, readVideoJson } from "../video/client";
import { updateJob } from "../video/jobs";
import type { VideoJob, VideoUpdate } from "../video/types";

const SEED_LIMIT = 2 ** 32;

function invalid(): never {
  throw invalidVideoResponse("music");
}

function timestamp(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalid();
  return value;
}

/** A provider's song, checked against the job it answers for. The cap a provider reports may be
 * below the one held (a long description leaves less of the context), never above; a completed
 * song delivers more than nothing and no more than that cap. */
export function parseMusic(job: VideoJob, data: Record<string, unknown>) {
  const { id, status, seed, max_seconds: cap, seconds } = data;
  const cancelled = status === "cancelled";
  const state = cancelled ? "failed" : status;
  if (
    data.object !== "music" ||
    data.model !== job.model ||
    data.output_format !== job.size ||
    typeof id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
    (job.upstreamId && job.upstreamId !== id) ||
    (state !== "queued" &&
      state !== "in_progress" &&
      state !== "completed" &&
      state !== "failed") ||
    !Number.isInteger(seed) ||
    (seed as number) < 0 ||
    (seed as number) >= SEED_LIMIT ||
    !Number.isInteger(cap) ||
    (cap as number) < 1 ||
    (cap as number) > job.seconds
  ) {
    invalid();
  }
  let deliveredSeconds: number | undefined;
  if (state === "completed") {
    if (
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds > (cap as number)
    ) {
      invalid();
    }
    deliveredSeconds = seconds;
  } else if (seconds != null) {
    invalid();
  }
  const update: VideoUpdate = {
    id,
    status: state,
    progress: state === "completed" ? 100 : 0,
    cancelled,
    completedAt: timestamp(data.completed_at),
    expiresAt: timestamp(data.expires_at),
    deliveredSeconds,
  };
  return { update, seed: seed as number, cap: cap as number };
}

/** The provider's song as this hub's: its own ID, and a bounded error. */
export function publicMusic(job: VideoJob, reply: { seed: number; cap: number }) {
  return {
    id: job.id,
    object: "music",
    model: job.model,
    status: job.cancelled ? "cancelled" : job.status,
    created_at: job.createdAt,
    completed_at: job.completedAt,
    expires_at: job.expiresAt,
    seed: reply.seed,
    output_format: job.size,
    max_seconds: reply.cap,
    seconds: job.status === "completed" ? (job.deliveredSeconds ?? null) : null,
    error:
      job.status === "failed" && !job.cancelled
        ? { code: "generation_failed", message: "Song generation failed." }
        : null,
  };
}

export async function syncMusic(job: VideoJob, data: Record<string, unknown>) {
  const { update, ...reply } = parseMusic(job, data);
  return publicMusic(await updateJob(job, update), reply);
}

export async function refreshMusic(provider: Provider, job: VideoJob, signal: AbortSignal) {
  if (!job.upstreamId) invalid();
  const response = await fetchVideo(provider, `/v1/music/${job.upstreamId}`, { signal }, "music");
  return syncMusic(job, await readVideoJson(response, provider, "music"));
}
