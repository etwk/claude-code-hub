import { createHash, randomUUID } from "node:crypto";
import {
  normalizeConcurrentSessionLimit,
  resolveKeyUserConcurrentSessionLimits,
} from "@/lib/rate-limit/concurrent-session-limit";
import { fetchVideo, invalidVideoResponse, readVideoJson } from "./client";
import { JOB_WORDS, type JobKind, type VideoActor, VideoError } from "./types";

// HTTP pieces both job APIs share: replies, job IDs, transport slots, media streams and errors.

// Worker-local bounds on transport resources, independent of job and chat session counts.
// Polls and downloads of every job kind count against the same worker, user and key slots;
// a provider's own limit counts only the operations sent to it.
export interface Operation {
  userId: number;
  keyId: number;
  providerId: number;
}
export const operations = new Set<Operation>();
const MAX_OPERATIONS = 8;
const MAX_USER_OPERATIONS = 4;
const MAX_KEY_OPERATIONS = 2;
const DOWNLOAD_MS = 300_000;
const DOWNLOAD_IDLE_MS = 30_000;

export const privateHeaders = { "cache-control": "private, no-store" };

export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: privateHeaders });
}

export function submissionId(actor: VideoActor, request: Request) {
  const key = request.headers.get("idempotency-key") ?? randomUUID();
  if (!/^[!-~]{1,255}$/.test(key) || key.includes(",")) {
    throw new VideoError(400, "Expected one valid Idempotency-Key.");
  }
  // Different databases can issue identical sequence IDs. The namespace must
  // be stable across replicas, and distinct for hubs sharing a provider account.
  // It names jobs of every kind; a kind other than video adds itself to the hash.
  const scope = process.env.VIDEO_IDEMPOTENCY_NAMESPACE || actor.key.createdAt;
  const parts = [scope, actor.user.id, actor.key.id, key];
  const hash = createHash("sha256")
    .update(JSON.stringify(actor.kind === "video" ? parts : [actor.kind, ...parts]))
    .digest("hex");
  return `${JOB_WORDS[actor.kind].prefix}${hash.slice(0, 32)}`;
}

export function acquireOperation({ kind, user, key, provider }: VideoActor, content: boolean) {
  const { effectiveKeyLimit, normalizedUserLimit } = resolveKeyUserConcurrentSessionLimits(
    key.limitConcurrentSessions,
    user.limitConcurrentSessions
  );
  // Each job kind's dedicated provider serves all its content. Configured limits can only
  // tighten the caps.
  const providerLimit = normalizeConcurrentSessionLimit(provider.limitConcurrentSessions);
  let byUser = 0;
  let byKey = 0;
  let byProvider = 0;
  for (const active of operations) {
    if (active.userId === user.id) byUser++;
    if (active.keyId === key.id) byKey++;
    if (active.providerId === provider.id) byProvider++;
  }
  if (
    operations.size >= MAX_OPERATIONS ||
    byProvider >= Math.min(MAX_OPERATIONS, providerLimit || MAX_OPERATIONS) ||
    byUser >= Math.min(MAX_USER_OPERATIONS, normalizedUserLimit || MAX_USER_OPERATIONS) ||
    byKey >= Math.min(MAX_KEY_OPERATIONS, effectiveKeyLimit || MAX_KEY_OPERATIONS)
  ) {
    const { service } = JOB_WORDS[kind];
    if (content)
      throw new VideoError(
        429,
        `${service} download capacity reached. Try again later.`,
        "download_busy"
      );
    throw new VideoError(
      429,
      `${service} request capacity reached. Try again later.`,
      `${kind}_busy`
    );
  }
  const slot = { userId: user.id, keyId: key.id, providerId: provider.id };
  operations.add(slot);
  return slot;
}

export interface Media {
  /** The provider's path for these bytes. */
  path: string;
  mime: string;
  filename: string;
}

/** Stream one job's bytes from its provider, passing a valid Range through. */
export async function streamContent(
  actor: VideoActor,
  request: Request,
  media: Media,
  slot: Operation
) {
  const { kind } = actor;
  const { service } = JOB_WORDS[kind];
  const headers = new Headers();
  const range = request.headers.get("range");
  if (range) {
    if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new VideoError(416, "Invalid byte range.");
    headers.set("range", range);
  }
  if (request.signal.aborted) throw new VideoError(400, `${service} download cancelled.`);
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
    finish(new VideoError(400, `${service} download cancelled.`));
  }

  function timeout() {
    finish(new VideoError(504, `${service} download timed out.`, "download_timeout"));
  }

  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await fetchVideo(
      actor.provider,
      media.path,
      { headers, signal: transport.signal },
      kind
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
    if (!response.ok) await readVideoJson(response, actor.provider, kind);
    if (
      !response.body ||
      ![200, 206].includes(response.status) ||
      response.headers.get("content-type")?.split(";")[0] !== media.mime
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw invalidVideoResponse(kind);
    }
    response.headers.set("content-disposition", `attachment; filename="${media.filename}"`);

    // Hold the slot past headers, even if the caller never pulls. No tee, prefetch or
    // second media queue. Upstream errors must also release an idle consumer's slot.
    const source = response.body.getReader();
    reader = source;
    void source.closed.catch(() => finish(invalidVideoResponse(kind)));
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
            finish(invalidVideoResponse(kind));
          }
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    return new Response(body, { status: response.status, headers: response.headers });
  } catch (error) {
    transport.signal.throwIfAborted();
    finish(error instanceof VideoError ? error : invalidVideoResponse(kind));
    throw error;
  }
}

/** No raw transport errors: these can include a signed URI or an input fragment. */
export function errorResponse(error: unknown, kind: JobKind): Response {
  const failure =
    error instanceof VideoError
      ? error
      : error instanceof Error && error.cause instanceof VideoError
        ? error.cause
        : new VideoError(
            502,
            `${JOB_WORDS[kind].service} request failed.`,
            `${kind}_request_failed`
          );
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
