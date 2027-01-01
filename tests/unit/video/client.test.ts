// @vitest-environment node
import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

const settings = vi.hoisted(() => ({ passThroughUpstreamErrorMessage: true }));
vi.mock("@/lib/config/system-settings-cache", () => ({
  getCachedSystemSettings: async () => settings,
}));

import { fetchVideo, readVideoJson } from "@/app/v1/_lib/video/client";
import { VideoError } from "@/app/v1/_lib/video/types";
import type { Provider } from "@/types/provider";

const provider = { key: "local-test-caller", name: "video-worker" } as Provider;
const received: string[] = [];
const media = new Uint8Array([0, 0xff, 0, 1, 0x80]);
const server = createServer((req, res) => {
  received.push(`${req.method} ${req.url}`);
  if (req.headers.authorization !== "Bearer local-test-caller") {
    res.writeHead(401).end();
  } else if (req.url === "/v1/videos/retry") {
    res.writeHead(307, { location: "/v1/videos" }).end();
  } else if (req.url === "/v1/videos/offline") {
    req.socket.destroy();
  } else if (req.url === "/v1/videos/too-large") {
    // Refused on Content-Length alone, before the body is read; then the connection closes.
    res.writeHead(413, { "content-type": "application/json", connection: "close" });
    res.end(
      JSON.stringify({ error: { message: "Request body is larger than 1 MB.", code: null } })
    );
  } else if (req.url === "/v1/videos/stream") {
    req.resume();
    req.on("end", () => res.end("{}"));
  } else if (req.url === "/v1/videos/queued/content") {
    res.writeHead(409, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "video_not_ready", message: "Video is queued" } }));
  } else if (
    req.url === "/v1/videos/id/content?variant=thumbnail" &&
    req.headers.range === "bytes=1-3"
  ) {
    res.writeHead(206, {
      "content-type": "image/webp",
      "content-range": "bytes 1-3/5",
      "accept-ranges": "bytes",
      "set-cookie": "private=value",
      "content-disposition": "private",
    });
    res.end(media.subarray(1, 4));
  } else {
    res.writeHead(404).end();
  }
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  provider.url = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.close();
  await once(server, "close");
});

test("preserves a partial thumbnail and only download headers", async () => {
  const response = await fetchVideo(provider, "/v1/videos/id/content?variant=thumbnail", {
    headers: { range: "bytes=1-3" },
  });
  expect(response.status).toBe(206);
  expect(response.headers.get("content-range")).toBe("bytes 1-3/5");
  expect(response.headers.get("accept-ranges")).toBe("bytes");
  expect(response.headers.get("content-type")).toBe("image/webp");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("content-disposition")).toBeNull();
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(media.subarray(1, 4));
});

test("preserves a provider 409 instead of looking for another provider", async () => {
  const response = await fetchVideo(provider, "/v1/videos/queued/content", {});
  await expect(readVideoJson(response, provider)).rejects.toMatchObject({
    status: 409,
    code: "video_not_ready",
    message: "Video is queued",
  });
});

test("relays a provider's reason for a refusal, as every proxied route does", async () => {
  const refusal = (message: string, status = 400) =>
    readVideoJson(
      Response.json({ error: { code: "invalid_prompt", message } }, { status }),
      provider
    );
  await expect(refusal("seconds must be 4, 8 or 12; got 10.")).rejects.toMatchObject({
    status: 400,
    code: "invalid_prompt",
    message: "seconds must be 4, 8 or 12; got 10.",
  });
  // What the sanitizer removes for every route is removed here too.
  await expect(
    refusal("The queue is full at render-7.internal.example.", 503)
  ).rejects.toMatchObject({ status: 503, message: "The queue is full" });
  for (const hidden of [
    "无效输入 data:image/png;base64,private",
    "video-worker refused the prompt",
    "Bearer sk-live-0123456789abcdef0123 was refused",
  ]) {
    await expect(refusal(hidden)).rejects.toMatchObject({
      status: 400,
      message: expect.not.stringMatching(/无效|video-worker|sk-live/),
    });
  }
  await expect(refusal("无效输入 data:image/png;base64,private")).rejects.toMatchObject({
    message: "Video provider request failed.",
  });
  // An operator who turned the relay off gets the gateway's words, as on every route.
  settings.passThroughUpstreamErrorMessage = false;
  try {
    await expect(refusal("seconds must be 4, 8 or 12; got 10.")).rejects.toMatchObject({
      status: 400,
      message: "Video provider request failed.",
    });
  } finally {
    settings.passThroughUpstreamErrorMessage = true;
  }
});

test.each(["retry", "offline"])("does not replay a POST on %s", async (path) => {
  const offset = received.length;
  await expect(fetchVideo(provider, `/v1/videos/${path}`, { method: "POST" })).rejects.toThrow();
  expect(received.slice(offset)).toEqual([`POST /v1/videos/${path}`]);
});

test("a policy rejection in the last upload block aborts the provider request with its own status", async () => {
  const failure = new VideoError(429, "Video spending limit reached.");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    pull(controller) {
      controller.error(failure);
    },
  });
  await expect(
    fetchVideo(provider, "/v1/videos/stream", {
      method: "POST",
      body,
      headers: { "content-length": "2" },
    })
  ).rejects.toMatchObject({ status: 429 });
});

test("a refusal sent before the upload ends reaches the caller with the provider's status", async () => {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        sent += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  const declared = 1024 ** 3;
  const response = await fetchVideo(provider, "/v1/videos/too-large", {
    method: "POST",
    body,
    headers: { "content-length": String(declared) },
  });
  expect(response.status).toBe(413);
  await expect(readVideoJson(response, provider)).rejects.toMatchObject({
    status: 413,
    message: "Request body is larger than 1 MB.",
  });
  await expect.poll(() => cancelled).toBe(true);
  expect(sent).toBeLessThan(declared);
});

test("control messages are bounded and non-JSON or malformed objects are rejected", async () => {
  for (const payload of [
    "[1]",
    "null",
    "<html>",
    JSON.stringify({ prompt: "a".repeat(256 * 1024) }),
  ]) {
    await expect(readVideoJson(new Response(payload), provider)).rejects.toMatchObject({
      status: 502,
    });
  }
  await expect(
    readVideoJson(
      Response.json({ error: { message: "private details" } }, { status: 403 }),
      provider
    )
  ).rejects.toMatchObject({ status: 502, message: "Video provider request failed." });
});

test("only a direct endpoint can receive a video credential", async () => {
  await expect(
    fetchVideo({ ...provider, proxyUrl: "http://proxy.invalid" }, "/v1/videos", {})
  ).rejects.toMatchObject({ status: 503 });
});
