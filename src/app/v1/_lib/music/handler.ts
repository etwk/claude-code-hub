import type { Context } from "hono";
import { authorizeJob, checkVideoPrompt } from "../video/access";
import { fetchVideo, invalidVideoResponse, readVideoJson } from "../video/client";
import { quoteMusic } from "../video/costs";
import {
  acquireOperation,
  errorResponse,
  json,
  operations,
  streamContent,
  submissionId,
} from "../video/http";
import {
  beginDelete,
  findJob,
  MAX_OUTSTANDING_JOBS,
  rejectSubmission,
  releaseSubmission,
  removeJob,
  reserveJob,
  restoreDelete,
} from "../video/jobs";
import {
  notCancellable,
  rethrowCancelRefusal,
  type VideoActor,
  VideoError,
  type VideoJob,
} from "../video/types";
import { MUSIC_FORMATS, type MusicFormat, musicRules, resolveMusicRequest } from "./rules";
import { refreshMusic, syncMusic } from "./sync";

// Two texts of a few thousand characters, every one escaped as \uXXXX, and the small fields.
const MAX_BODY = 128 * 1024;
// A provider answers a submission once it is queued, not when the song is made.
const SUBMIT_MS = 60_000;
// Failures before a connection exists: no byte of the submission reached the provider.
const UNSENT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

// Admission closed, or no worker left to make the song.
const REFUSED_503 = new Set(["not_accepting", "service_unavailable"]);

function neverSent(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && UNSENT.has(code)) return true;
  }
  return false;
}

/** Refuse a submission without reading its body, and let its connection go. */
function discard(request: Request, error: VideoError): never {
  void request.body?.cancel().catch(() => undefined);
  throw error;
}

async function readBody(request: Request, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  ) {
    discard(request, new VideoError(415, "Send the song as application/json."));
  }
  const length = request.headers.get("content-length");
  if (!length || !/^\d+$/.test(length)) {
    discard(request, new VideoError(411, "Content-Length is required."));
  }
  if (Number(length) > MAX_BODY) {
    discard(request, new VideoError(413, `Request body is larger than ${MAX_BODY >> 10} KB.`));
  }
  const reader = request.body?.getReader();
  if (!reader) throw new VideoError(400, "Request body must be a JSON object.");
  const late = () => new VideoError(408, "Request body was not received in time.", "body_timeout");
  // A stalled body must not outlive the submission: cancelling ends the pending read.
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  // An abort before the listener existed (the caller left during authorization) is not replayed.
  if (signal.aborted) stop();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw late();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY)
        throw new VideoError(413, `Request body is larger than ${MAX_BODY >> 10} KB.`);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof VideoError) throw error;
    throw signal.aborted ? late() : new VideoError(400, "Request body could not be read.");
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new VideoError(400, "Request body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new VideoError(400, "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

// Submissions in progress per user, from before the body is read. A user can hold no more
// songs than this (reserveJob), so a body beyond it would only be refused once read.
const submitting = new Map<number, number>();

async function submit(actor: VideoActor, request: Request) {
  const id = submissionId(actor, request);
  const user = actor.user.id;
  const active = submitting.get(user) ?? 0;
  if (active >= MAX_OUTSTANDING_JOBS) {
    discard(request, new VideoError(429, "Too many outstanding songs.", "queue_full"));
  }
  submitting.set(user, active + 1);
  const timer = new AbortController();
  const deadline = setTimeout(() => timer.abort(), SUBMIT_MS);
  try {
    return await send(actor, request, id, AbortSignal.any([request.signal, timer.signal]));
  } finally {
    clearTimeout(deadline);
    const left = (submitting.get(user) ?? 1) - 1;
    if (left) submitting.set(user, left);
    else submitting.delete(user);
  }
}

async function send(actor: VideoActor, request: Request, id: string, signal: AbortSignal) {
  // The whole body is read and checked before anything is held or sent.
  const body = await readBody(request, signal);
  if (body.model !== actor.model) throw new VideoError(400, "Unsupported music model.");
  const asked = resolveMusicRequest(await musicRules(actor, signal), body);
  await checkVideoPrompt(actor, asked.prompt);
  await checkVideoPrompt(actor, asked.lyrics);
  signal.throwIfAborted();
  const quote = () => quoteMusic(actor, asked.max_seconds, asked.output_format);
  // A retry is compared with what its first attempt was held for before anything is priced.
  const admission = request.headers.has("idempotency-key")
    ? { seconds: asked.max_seconds, size: asked.output_format, quote }
    : await quote();
  signal.throwIfAborted();
  const reservation = reserveJob(actor, id, admission);
  let sent = false;
  let refused = false;
  try {
    const job = await reservation;
    signal.throwIfAborted();
    // Explicit defaults: the provider makes exactly the song that was held for.
    const payload = new TextEncoder().encode(JSON.stringify({ model: actor.model, ...asked }));
    sent = true;
    const response = await fetchVideo(
      actor.provider,
      "/v1/music",
      {
        method: "POST",
        // The transport sends only streams: a string body would be dropped.
        body: new Blob([payload]).stream(),
        signal,
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          "idempotency-key": id,
        },
      },
      "music"
    ).catch((error: unknown) => {
      if (neverSent(error)) sent = false;
      throw error;
    });
    const data = await readVideoJson(response, actor.provider, "music").catch((error: unknown) => {
      // The provider answers these before it stores a song.
      refused =
        error instanceof VideoError &&
        ([400, 411, 413, 415, 422, 429].includes(error.status) ||
          (error.status === 503 && REFUSED_503.has(error.code ?? "")));
      throw error;
    });
    return json(await syncMusic(job, data));
  } finally {
    // An unsent or definitely refused attempt held nothing upstream. After a send that may
    // have been accepted, the hold stays for the retry or the stale-submission sweep.
    const job = await reservation.catch(() => undefined);
    if (job) {
      try {
        if (!sent || refused) await rejectSubmission(job);
      } finally {
        await releaseSubmission(job);
      }
    }
  }
}

async function cancelMusic(actor: VideoActor, job: VideoJob, signal: AbortSignal) {
  if (job.status === "failed" && job.cancelled)
    return json(await refreshMusic(actor.provider, job, signal));
  if (job.status !== "queued") throw notCancellable("music");
  // The provider decides atomically whether its worker already started the song.
  // A refusal, timeout or lost reply must never release the reservation here.
  const response = await fetchVideo(
    actor.provider,
    `/v1/music/${job.upstreamId}/cancel`,
    { method: "POST", signal },
    "music"
  );
  const data = await readVideoJson(response, actor.provider, "music").catch(
    rethrowCancelRefusal("music")
  );
  if (data.status !== "cancelled") throw invalidVideoResponse("music");
  return json(await syncMusic(job, data));
}

async function deleteMusic(actor: VideoActor, job: VideoJob, signal: AbortSignal) {
  // Deleting a song the provider is still making could erase its completion unbilled.
  if (job.status === "queued" || job.status === "in_progress") {
    const current = await refreshMusic(actor.provider, job, signal);
    if (current.status === "queued" || current.status === "in_progress") {
      throw new VideoError(
        409,
        "Cancel the song, or wait for it to finish, before deleting it.",
        "music_in_progress"
      );
    }
  }
  const locked = await beginDelete(job);
  try {
    const result = await fetchVideo(
      actor.provider,
      `/v1/music/${locked.upstreamId}`,
      { method: "DELETE", signal },
      "music"
    );
    const deleted = await readVideoJson(result, actor.provider, "music");
    if (deleted.id !== locked.upstreamId || deleted.deleted !== true)
      throw invalidVideoResponse("music");
    await removeJob(locked);
    return json({ id: job.id, object: "music.deleted", deleted: true });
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
  const create = path === "/v1/music" && req.method === "POST";
  const actor = await authorizeJob(c, "music", create);
  if (actor instanceof Response) return actor;
  if (create) return submit(actor, req);
  const match = /^\/v1\/music\/(music_[0-9a-f]{32})(?:\/(content|cancel))?$/.exec(path);
  const operation = match?.[2];
  const slot = acquireOperation(actor, operation === "content");
  let streaming = false;
  try {
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
    signal.throwIfAborted();
    if (req.method === "GET" && path === `/v1/models/${encodeURIComponent(actor.model)}`) {
      return json({ id: actor.model, object: "model", music: await musicRules(actor, signal) });
    }
    const allowed =
      operation === "cancel"
        ? req.method === "POST"
        : req.method === "GET" || (!operation && req.method === "DELETE");
    if (!match || !allowed) throw new VideoError(404, "Song not found.", "not_found");
    const job = await findJob(actor, match[1]);
    if (!job?.upstreamId || job.providerId !== actor.provider.id || job.model !== actor.model) {
      throw new VideoError(404, "Song not found.", "not_found");
    }
    signal.throwIfAborted();
    if (operation === "cancel") return await cancelMusic(actor, job, signal);
    if (operation === "content") {
      // Settle before the bytes leave: a completion this hub has not seen yet is observed first.
      if (job.status !== "completed") {
        const current = await refreshMusic(actor.provider, job, signal);
        if (current.status !== "completed") {
          throw new VideoError(409, `The song is ${current.status}.`, "music_not_ready");
        }
      }
      const format = job.size as MusicFormat;
      const response = await streamContent(
        actor,
        req,
        {
          path: `/v1/music/${job.upstreamId}/content`,
          mime: MUSIC_FORMATS[format],
          filename: `${job.id}.${format}`,
        },
        slot
      );
      streaming = response.ok;
      return response;
    }
    if (req.method === "DELETE") return await deleteMusic(actor, job, signal);
    return json(await refreshMusic(actor.provider, job, signal));
  } finally {
    // Only successful content responses transfer ownership to the outgoing stream.
    if (!streaming) operations.delete(slot);
  }
}

export async function handleMusic(c: Context): Promise<Response> {
  try {
    return await dispatch(c);
  } catch (error) {
    return errorResponse(error, "music");
  }
}
