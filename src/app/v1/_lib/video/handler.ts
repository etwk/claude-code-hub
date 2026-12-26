import { createHash, randomUUID } from "node:crypto";
import type { Context } from "hono";
import {
  normalizeConcurrentSessionLimit,
  resolveKeyUserConcurrentSessionLimits,
} from "@/lib/rate-limit/concurrent-session-limit";
import { authorizeVideo, checkVideoPrompt } from "./access";
import { fetchVideo, invalidVideoResponse, readVideoJson } from "./client";
import { quoteVideo } from "./costs";
import {
  beginDelete,
  findJob,
  listJobs,
  rejectSubmission,
  releaseSubmission,
  removeJob,
  reserveJob,
  restoreDelete,
} from "./jobs";
import { resolveVideoSpec, videoRules } from "./rules";
import { isCancelledVideo, publicVideo, refreshVideo, syncVideo } from "./sync";
import { type VideoActor, VideoError, type VideoJob } from "./types";
import { createUpload } from "./upload";

// Bound first-byte waits separately so idle senders cannot reserve streaming slots.
// A user can own only one slot across both sets. No waiting queue for promotion.
const preflighting = new Set<number>();
const uploading = new Set<number>();
const MAX_PREFLIGHT = 8;
const MAX_UPLOADING = 2;

// Worker-local bounds on transport resources, independent of job and chat session counts.
interface Operation {
  userId: number;
  keyId: number;
}
const operations = new Set<Operation>();
const MAX_OPERATIONS = 8;
const MAX_USER_OPERATIONS = 4;
const MAX_KEY_OPERATIONS = 2;
const DOWNLOAD_MS = 300_000;
const DOWNLOAD_IDLE_MS = 30_000;

const privateHeaders = { "cache-control": "private, no-store" };

function uploadBusy(request: Request): never {
  // Before preflight there is no upload reader to cancel in the submission's finally block.
  if (!request.bodyUsed) void request.body?.cancel().catch(() => undefined);
  throw new VideoError(429, "Video upload capacity reached. Try again later.", "upload_busy");
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: privateHeaders });
}

function submissionId(actor: VideoActor, request: Request) {
  const key = request.headers.get("idempotency-key") ?? randomUUID();
  if (!/^[!-~]{1,255}$/.test(key) || key.includes(",")) {
    throw new VideoError(400, "Expected one valid Idempotency-Key.");
  }
  // Different databases can issue identical sequence IDs. The namespace must
  // be stable across replicas, and distinct for hubs sharing a provider account.
  const scope = process.env.VIDEO_IDEMPOTENCY_NAMESPACE || actor.key.createdAt;
  const hash = createHash("sha256")
    .update(JSON.stringify([scope, actor.user.id, actor.key.id, key]))
    .digest("hex");
  return `video_${hash.slice(0, 32)}`;
}

async function submit(actor: VideoActor, request: Request) {
  const id = submissionId(actor, request);
  if (
    preflighting.size >= MAX_PREFLIGHT ||
    preflighting.has(actor.user.id) ||
    uploading.size >= MAX_UPLOADING ||
    uploading.has(actor.user.id)
  ) {
    uploadBusy(request);
  }
  preflighting.add(actor.user.id);
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(330_000)]);
  let reservation: Promise<VideoJob> | undefined;
  let handedOff = false;
  let refused = false;
  try {
    // Pin the destination before reading any bytes. The provider requires the
    // exact Content-Length before enqueueing; the last block stays here until
    // the *entire* metadata, prompt policy and quota reservation have passed.
    const body = await createUpload(
      request,
      async (metadata) => {
        if (metadata.model !== actor.model) throw new VideoError(400, "Unsupported video model.");
        await checkVideoPrompt(actor, metadata.prompt);
        signal.throwIfAborted();
        // The upload is forwarded byte-for-byte. Omitted values will use the
        // provider's current defaults, not necessarily those of a prior POST.
        const defaults =
          metadata.seconds == null || !metadata.size ? await videoRules(actor, signal) : null;
        const quote = async () => {
          const spec = resolveVideoSpec(defaults ?? (await videoRules(actor, signal)), metadata);
          const price = await quoteVideo(actor, spec.seconds, spec.size, spec.tier);
          signal.throwIfAborted();
          return price;
        };
        const admission = request.headers.has("idempotency-key")
          ? {
              seconds: metadata.seconds ?? defaults!.seconds.default,
              size: metadata.size || defaults!.default_size,
              quote,
            }
          : await quote();
        // Do not start a DB operation after cleanup has already observed no reservation.
        signal.throwIfAborted();
        reservation = reserveJob(actor, id, admission);
        await reservation;
        signal.throwIfAborted();
      },
      signal,
      actor.model,
      {
        interrupt: (error) => stop.abort(error),
        handoff() {
          handedOff = true;
        },
      }
    );
    // Other requests may have started streaming during the bounded first read.
    if (uploading.size >= MAX_UPLOADING) uploadBusy(request);
    preflighting.delete(actor.user.id);
    uploading.add(actor.user.id);
    const response = await fetchVideo(actor.provider, "/v1/videos", {
      method: "POST",
      body,
      signal,
      headers: {
        "content-type": request.headers.get("content-type")!,
        "content-length": request.headers.get("content-length")!,
        "idempotency-key": id,
      },
    });
    const data = await readVideoJson(response).catch((error: unknown) => {
      refused =
        error instanceof VideoError &&
        ([400, 411, 413, 415, 422, 429].includes(error.status) ||
          (error.status === 503 && error.code === "not_accepting"));
      throw error;
    });
    if (!handedOff || !reservation) throw invalidVideoResponse();
    return json(await syncVideo(await reservation, data));
  } catch (error) {
    // A transport abort can wrap or replace the upload timeout with a generic error.
    if (stop.signal.reason instanceof VideoError) throw stop.signal.reason;
    throw error;
  } finally {
    stop.abort();
    preflighting.delete(actor.user.id);
    uploading.delete(actor.user.id);
    // Reservation can finish after the request was cancelled. Before the final enqueue
    // the provider cannot have a complete body. After it, preserve ambiguous holds.
    // rejectSubmission also protects prior attempts on same-key retries.
    const job = await reservation?.catch(() => undefined);
    if (job) {
      try {
        if (!handedOff || refused) await rejectSubmission(job);
      } finally {
        await releaseSubmission(job);
      }
    }
  }
}

async function list(actor: VideoActor, params: URLSearchParams) {
  const order = params.get("order") ?? "desc";
  const limit = Number(params.get("limit") ?? 20);
  if (
    (order !== "desc" && order !== "asc") ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new VideoError(400, "Expected order asc or desc and a limit from 1 to 100.");
  }
  const jobs = await listJobs(actor, params.get("after"), limit + 1, order);
  const data = jobs.slice(0, limit).map((job) => publicVideo(job));
  return json({
    object: "list",
    data,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
    has_more: jobs.length > limit,
  });
}

function acquireOperation({ user, key, provider }: VideoActor, content: boolean) {
  const { effectiveKeyLimit, normalizedUserLimit } = resolveKeyUserConcurrentSessionLimits(
    key.limitConcurrentSessions,
    user.limitConcurrentSessions
  );
  // One dedicated provider serves all content. Configured limits can only tighten the caps.
  const providerLimit = normalizeConcurrentSessionLimit(provider.limitConcurrentSessions);
  let byUser = 0;
  let byKey = 0;
  for (const active of operations) {
    if (active.userId === user.id) byUser++;
    if (active.keyId === key.id) byKey++;
  }
  if (
    operations.size >= Math.min(MAX_OPERATIONS, providerLimit || MAX_OPERATIONS) ||
    byUser >= Math.min(MAX_USER_OPERATIONS, normalizedUserLimit || MAX_USER_OPERATIONS) ||
    byKey >= Math.min(MAX_KEY_OPERATIONS, effectiveKeyLimit || MAX_KEY_OPERATIONS)
  ) {
    if (content)
      throw new VideoError(
        429,
        "Video download capacity reached. Try again later.",
        "download_busy"
      );
    throw new VideoError(429, "Video request capacity reached. Try again later.", "video_busy");
  }
  const slot = { userId: user.id, keyId: key.id };
  operations.add(slot);
  return slot;
}

async function download(
  actor: VideoActor,
  job: VideoJob,
  request: Request,
  params: URLSearchParams,
  slot: Operation
) {
  const variant = params.get("variant") ?? "video";
  if (variant !== "video" && variant !== "thumbnail") {
    throw new VideoError(400, "Expected variant video or thumbnail.");
  }
  const headers = new Headers();
  const range = request.headers.get("range");
  if (range) {
    if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new VideoError(416, "Invalid byte range.");
    headers.set("range", range);
  }
  if (request.signal.aborted) throw new VideoError(400, "Video download cancelled.");
  const transport = new AbortController();
  const deadline = setTimeout(timeout, DOWNLOAD_MS);
  let idle: NodeJS.Timeout | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;

  function finish(error?: VideoError) {
    if (!operations.delete(slot)) return;
    clearTimeout(deadline);
    clearTimeout(idle);
    request.signal.removeEventListener("abort", cancel);
    if (error) {
      output?.error(error);
      void reader?.cancel().catch(() => undefined);
      transport.abort(error);
    }
    reader?.releaseLock();
  }

  function cancel() {
    finish(new VideoError(400, "Video download cancelled."));
  }

  function timeout() {
    finish(new VideoError(504, "Video download timed out.", "download_timeout"));
  }

  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await fetchVideo(
      actor.provider,
      `/v1/videos/${job.upstreamId}/content?variant=${variant}`,
      { headers, signal: transport.signal }
    );
    if (transport.signal.aborted || response.status === 416) {
      void response.body?.cancel().catch(() => undefined);
      transport.signal.throwIfAborted();
      finish();
      const result = new Headers(privateHeaders);
      const contentRange = response.headers.get("content-range");
      if (contentRange) result.set("content-range", contentRange);
      return new Response(null, { status: 416, headers: result });
    }
    if (!response.ok) await readVideoJson(response);
    const mime = variant === "video" ? "video/mp4" : "image/webp";
    if (
      !response.body ||
      ![200, 206].includes(response.status) ||
      response.headers.get("content-type")?.split(";")[0] !== mime
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw invalidVideoResponse();
    }
    response.headers.set(
      "content-disposition",
      `attachment; filename="${job.id}.${variant === "video" ? "mp4" : "webp"}"`
    );

    // Hold the slot past headers, even if the caller never pulls. No tee, prefetch or
    // second media queue. Upstream errors must also release an idle consumer's slot.
    const source = response.body.getReader();
    reader = source;
    void source.closed.catch(() => finish(invalidVideoResponse()));
    const idleDeadline = setTimeout(timeout, DOWNLOAD_IDLE_MS);
    idle = idleDeadline;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller;
        },
        async pull(controller) {
          try {
            const { done, value } = await source.read();
            if (transport.signal.aborted) return;
            if (done) {
              controller.close();
              finish();
              return;
            }
            idleDeadline.refresh();
            controller.enqueue(value);
          } catch {
            finish(invalidVideoResponse());
          }
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    return new Response(body, { status: response.status, headers: response.headers });
  } catch (error) {
    transport.signal.throwIfAborted();
    finish(error instanceof VideoError ? error : invalidVideoResponse());
    throw error;
  }
}

async function cancelVideo(actor: VideoActor, job: VideoJob, signal: AbortSignal) {
  if (job.cancelled) return json(publicVideo(job));
  if (job.status !== "queued") {
    throw new VideoError(409, "Only queued videos can be cancelled.", "video_not_cancellable");
  }
  // The provider decides atomically whether a worker already claimed the job.
  // A refusal, timeout or lost reply must never release the reservation here.
  const response = await fetchVideo(actor.provider, `/v1/videos/${job.upstreamId}/cancel`, {
    method: "POST",
    signal,
  });
  const data = await readVideoJson(response);
  if (!isCancelledVideo(data)) throw invalidVideoResponse();
  return json(await syncVideo(job, data));
}

async function deleteVideo(actor: VideoActor, job: VideoJob, signal: AbortSignal) {
  // The upstream DELETE only returns a boolean. Deleting a queued job could
  // erase a concurrent completion without ever recording the charge.
  if (job.status === "queued" || job.status === "in_progress") {
    const current = await refreshVideo(actor.provider, job, signal);
    if (current.status !== "completed" && current.status !== "failed") {
      throw new VideoError(
        409,
        "Wait for the video to finish before deleting it.",
        "video_in_progress"
      );
    }
  }
  const locked = await beginDelete(job);
  try {
    const result = await fetchVideo(actor.provider, `/v1/videos/${locked.upstreamId}`, {
      method: "DELETE",
      signal,
    });
    const deleted = await readVideoJson(result);
    if (deleted.id !== locked.upstreamId || deleted.deleted !== true) throw invalidVideoResponse();
    await removeJob(locked);
    return json({ id: job.id, object: "video.deleted", deleted: true });
  } catch (error) {
    if (error instanceof VideoError && error.status === 409) await restoreDelete(locked);
    throw error;
  } finally {
    await releaseSubmission(locked);
  }
}

async function dispatch(c: Context) {
  const req = c.req.raw;
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/$/, "");
  const create = path === "/v1/videos" && req.method === "POST";
  const actor = await authorizeVideo(c, create);
  if (actor instanceof Response) return actor;
  if (create) return submit(actor, req);
  const match = /^\/v1\/videos\/(video_[0-9a-f]{32})(?:\/(content|cancel))?$/.exec(path);
  const operation = match?.[2];
  const slot = acquireOperation(actor, operation === "content");
  let streaming = false;
  try {
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
    signal.throwIfAborted();
    if (req.method === "GET") {
      if (path === `/v1/models/${encodeURIComponent(actor.model)}`) {
        return json({ id: actor.model, object: "model", video: await videoRules(actor, signal) });
      }
      if (path === "/v1/videos") return await list(actor, url.searchParams);
    }
    const allowed =
      operation === "cancel"
        ? req.method === "POST"
        : req.method === "GET" || (!operation && req.method === "DELETE");
    if (!match || !allowed) {
      throw new VideoError(404, "Video not found.", "not_found");
    }
    const job = await findJob(actor, match[1]);
    if (!job?.upstreamId || job.providerId !== actor.provider.id || job.model !== actor.model) {
      throw new VideoError(404, "Video not found.", "not_found");
    }
    signal.throwIfAborted();
    if (operation === "cancel") return await cancelVideo(actor, job, signal);
    if (operation === "content") {
      const response = await download(actor, job, req, url.searchParams, slot);
      streaming = response.ok;
      return response;
    }
    if (req.method === "DELETE") return await deleteVideo(actor, job, signal);
    return json(await refreshVideo(actor.provider, job, signal));
  } finally {
    // Only successful content responses transfer ownership to the outgoing stream.
    if (!streaming) operations.delete(slot);
  }
}

export async function handleVideo(c: Context): Promise<Response> {
  try {
    return await dispatch(c);
  } catch (error) {
    // No raw transport errors: these can include a signed URI or an input fragment.
    const failure =
      error instanceof VideoError
        ? error
        : error instanceof Error && error.cause instanceof VideoError
          ? error.cause
          : new VideoError(502, "Video request failed.", "video_request_failed");
    return json(
      {
        error: {
          message: failure.message,
          code: failure.code ?? null,
          type:
            failure.status >= 500
              ? "server_error"
              : failure.status === 429
                ? "rate_limit_error"
                : "invalid_request_error",
        },
      },
      failure.status
    );
  }
}
