import type { Provider } from "@/types/provider";
import { fetchVideo, invalidVideoResponse, readVideoJson } from "./client";
import { updateJob } from "./jobs";
import type { VideoJob, VideoUpdate } from "./types";

function timestamp(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw invalidVideoResponse();
  return value;
}

// Some providers have a distinct terminal state; a downstream hub reports
// the same cancellation as a failed video with a specific machine code.
export function isCancelledVideo(data: Record<string, unknown>) {
  return (
    data.status === "cancelled" ||
    (data.status === "failed" &&
      (data.error as { code?: unknown } | null)?.code === "video_cancelled")
  );
}

function parseUpdate(job: VideoJob, data: Record<string, unknown>): VideoUpdate {
  const { id, progress } = data;
  const cancelled = isCancelledVideo(data);
  const status = cancelled ? "failed" : data.status;
  if (
    data.object !== "video" ||
    data.model !== job.model ||
    typeof data.size !== "string" ||
    !/^[1-9]\d{0,8}x[1-9]\d{0,8}$/.test(data.size) ||
    (typeof data.seconds !== "string" && typeof data.seconds !== "number") ||
    !/^[1-9]\d{0,9}$/.test(String(data.seconds)) ||
    typeof id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
    (job.upstreamId && job.upstreamId !== id) ||
    (status !== "queued" &&
      status !== "in_progress" &&
      status !== "completed" &&
      status !== "failed") ||
    typeof progress !== "number" ||
    !Number.isInteger(progress) ||
    progress < 0 ||
    progress > 100
  ) {
    throw invalidVideoResponse();
  }
  return {
    id,
    status,
    progress,
    cancelled,
    completedAt: timestamp(data.completed_at),
    expiresAt: timestamp(data.expires_at),
  };
}

/** Lists come from our own owner-filtered rows; links and prompts only live in direct, authorized replies. */
export function publicVideo(job: VideoJob, data?: Record<string, unknown>) {
  const video: Record<string, unknown> = {
    id: job.id,
    object: "video",
    model: job.model,
    status: job.status,
    progress: job.progress,
    // Defaults can change at the provider after admission. Never lose a valid
    // upstream ID or reprice an accepted job. Polls show the delivered spec,
    // while the durable quote remains the user's agreed billing basis.
    seconds: String(data?.seconds ?? job.seconds),
    size: data?.size ?? job.size,
    created_at: job.createdAt,
    completed_at: job.completedAt,
    expires_at: job.expiresAt,
    remixed_from_video_id: null,
    error: job.cancelled
      ? { code: "video_cancelled", message: "Video generation was cancelled." }
      : job.status === "failed"
        ? { code: "generation_failed", message: "Video generation failed." }
        : null,
  };
  if (typeof data?.prompt === "string") video.prompt = data.prompt;
  if (job.status === "completed") {
    for (const name of ["url", "thumbnail_url"]) {
      const link = data?.[name];
      if (typeof link === "string" && link.startsWith("https://")) video[name] = link;
    }
  }
  return video;
}

export async function syncVideo(job: VideoJob, data: Record<string, unknown>) {
  const updated = await updateJob(job, parseUpdate(job, data));
  return publicVideo(updated, data);
}

export async function refreshVideo(provider: Provider, job: VideoJob, signal: AbortSignal) {
  if (!job.upstreamId) throw invalidVideoResponse();
  const response = await fetchVideo(provider, `/v1/videos/${job.upstreamId}`, { signal });
  return syncVideo(job, await readVideoJson(response));
}
