import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { request } from "undici";
import type { Provider } from "@/types/provider";
import { VideoError } from "./types";

// Only control responses are JSON. Neither uploads nor media downloads enter this reader.
const CONTROL_LIMIT = 256 * 1024;

export function invalidVideoResponse(): VideoError {
  return new VideoError(502, "Invalid response from the video provider.", "invalid_video_response");
}

/** A direct, single dispatch. Never hand a one-shot body to Next's patched fetch or to a retry handler. */
export async function fetchVideo(
  provider: Provider,
  path: string,
  init: RequestInit
): Promise<Response> {
  const url = new URL(provider.url);
  if (
    provider.proxyUrl ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["http:", "https:"].includes(url.protocol)
  ) {
    throw new VideoError(503, "A direct video provider URL is required.");
  }
  const base = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  const target = new URL(path, url.origin);
  url.pathname = base + target.pathname;
  url.search = target.search;
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${provider.key}`);
  headers.set("accept-encoding", "identity");
  const result = await request(url, {
    method: init.method === "POST" ? "POST" : init.method === "DELETE" ? "DELETE" : "GET",
    signal: init.signal,
    headers: Object.fromEntries(headers),
    body:
      init.body instanceof ReadableStream
        ? Readable.fromWeb(init.body as NodeReadableStream<Uint8Array>, {
            highWaterMark: 64 * 1024,
          })
        : undefined,
    headersTimeout: 330_000,
    bodyTimeout: 60_000,
    idempotent: false,
  });
  if ((result.statusCode >= 300 && result.statusCode < 400) || result.statusCode === 204) {
    result.body.destroy();
    throw invalidVideoResponse();
  }
  const responseHeaders = new Headers({ "cache-control": "private, no-store" });
  for (const name of [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "retry-after",
  ]) {
    const value = result.headers[name];
    if (typeof value === "string") responseHeaders.set(name, value);
  }
  const stream = Readable.toWeb(result.body, {
    strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
  });
  return new Response(stream as ReadableStream<Uint8Array>, {
    status: result.statusCode,
    headers: responseHeaders,
  });
}

export async function readVideoJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw invalidVideoResponse();
  let length = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let data: unknown;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > CONTROL_LIMIT) throw invalidVideoResponse();
      text += decoder.decode(value, { stream: true });
    }
    data = JSON.parse(text + decoder.decode());
  } catch {
    await reader.cancel().catch(() => undefined);
    throw invalidVideoResponse();
  } finally {
    reader.releaseLock();
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalidVideoResponse();
  const record = data as Record<string, unknown>;
  if (!response.ok) {
    const error = record.error as { message?: unknown; code?: unknown } | null;
    // Never echo provider auth failures, arbitrary server diagnostics or a large reflected input.
    const code =
      typeof error?.code === "string" && /^[a-z0-9_]{1,64}$/.test(error.code)
        ? error.code
        : undefined;
    const status = [401, 403].includes(response.status) ? 502 : response.status;
    const message =
      status < 500 && typeof error?.message === "string" && error.message.length <= 512
        ? error.message
        : "Video provider request failed.";
    throw new VideoError(status, message, code);
  }
  return record;
}
