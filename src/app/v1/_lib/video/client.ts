import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { request } from "undici";
import { getCachedSystemSettings } from "@/lib/config/system-settings-cache";
import type { Provider } from "@/types/provider";
import { deriveClientSafeUpstreamErrorMessage } from "../proxy/client-error-message";
import { JOB_WORDS, type JobKind, VideoError } from "./types";

// Only control responses are JSON. Neither uploads nor media downloads enter this reader.
const CONTROL_LIMIT = 256 * 1024;

export function invalidVideoResponse(kind: JobKind = "video"): VideoError {
  const { service } = JOB_WORDS[kind];
  return new VideoError(
    502,
    `Invalid response from the ${service.toLowerCase()} provider.`,
    `invalid_${kind}_response`
  );
}

/** A direct, single dispatch. Never hand a one-shot body to Next's patched fetch or to a retry handler. */
export async function fetchVideo(
  provider: Provider,
  path: string,
  init: RequestInit,
  kind: JobKind = "video"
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
    const service = JOB_WORDS[kind].service.toLowerCase();
    throw new VideoError(503, `A direct ${service} provider URL is required.`);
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
    throw invalidVideoResponse(kind);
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

export async function readVideoJson(
  response: Response,
  provider: Pick<Provider, "name">,
  kind: JobKind = "video"
): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw invalidVideoResponse(kind);
  let length = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let data: unknown;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > CONTROL_LIMIT) throw invalidVideoResponse(kind);
      text += decoder.decode(value, { stream: true });
    }
    data = JSON.parse(text + decoder.decode());
  } catch {
    await reader.cancel().catch(() => undefined);
    throw invalidVideoResponse(kind);
  } finally {
    reader.releaseLock();
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalidVideoResponse(kind);
  const record = data as Record<string, unknown>;
  if (!response.ok) {
    const error = record.error as { code?: unknown; message?: unknown } | null;
    const code =
      typeof error?.code === "string" && /^[a-z0-9_]{1,64}$/.test(error.code)
        ? error.code
        : undefined;
    // A refusal of the gateway's own credential is the gateway's to explain, not the caller's.
    const credential = [401, 403].includes(response.status);
    // Provider messages can contain submitted media, credentials or non-English diagnostics:
    // the reason reaches the caller through the sanitizer every proxied route uses.
    const settings = await getCachedSystemSettings().catch(() => null);
    const reason =
      !credential &&
      (settings?.passThroughUpstreamErrorMessage ?? true) &&
      typeof error?.message === "string"
        ? deriveClientSafeUpstreamErrorMessage({
            candidateMessage: error.message,
            providerName: provider.name,
          })
        : null;
    throw new VideoError(
      credential ? 502 : response.status,
      reason ?? `${JOB_WORDS[kind].service} provider request failed.`,
      code
    );
  }
  return record;
}
