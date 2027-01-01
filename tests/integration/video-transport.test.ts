// @vitest-environment node
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, test } from "vitest";
import { fetchVideo, readVideoJson } from "@/app/v1/_lib/video/client";
import type { VideoMetadata } from "@/app/v1/_lib/video/types";
import { createUpload } from "@/app/v1/_lib/video/upload";
import type { Provider } from "@/types/provider";

const MiB = 1024 * 1024;
const maxBytes = 200 * MiB;
const provider = { id: 8, key: "test-video-provider" } as Provider;
// Vitest may run unrelated files in sibling threads. RSS covers the entire
// process; heap and external memory (including Buffer storage) are per worker.
function allocated() {
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}
let peak = 0;
let peakRss = 0;
const server = createServer(async (req, res) => {
  const hash = createHash("sha256");
  let length = 0;
  try {
    for await (const chunk of req) {
      hash.update(chunk);
      length += chunk.byteLength;
      peak = Math.max(peak, allocated());
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
    }
  } catch {
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      hash: hash.digest("hex"),
      length,
      contentType: req.headers["content-type"],
      path: req.url,
    })
  );
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  provider.url = `http://127.0.0.1:${address.port}/prefix/v1`;
});

afterAll(async () => {
  server.close();
  await once(server, "close");
});

// Generate in constant space: five ~30 MiB (decoded) data URLs, or seven ~29 MiB
// binary parts. Control fields follow the last large part in both encodings.
async function sendMaximum(multipart: boolean) {
  const contentType = multipart ? "multipart/form-data; boundary=media" : "application/json";
  const pieces: (Buffer | number)[] = [];
  let remaining = maxBytes;
  const put = (text: string) => {
    const bytes = Buffer.from(text);
    remaining -= bytes.length;
    pieces.push(bytes);
  };
  if (multipart) {
    const references = Array.from({ length: 7 }, (_, i) => ({
      type: "image",
      role: "reference",
      uri: `upload:f${i}`,
    }));
    for (let i = 0; i < references.length; i++) {
      put(
        `--media\r\nContent-Disposition: form-data; name="f${i}"; filename="part.png"\r\nContent-Type: image/png\r\n\r\n`
      );
      pieces.push(i);
      put("\r\n");
    }
    for (const [name, value] of [
      ["model", "video-test"],
      ["prompt", "snow"],
      ["seed", "9223372036854775807"],
      ["conditions", JSON.stringify(references)],
    ]) {
      put(`--media\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    }
    put("--media--\r\n");
  } else {
    put('{"conditions":[');
    for (let i = 0; i < 5; i++) {
      put(`${i ? "," : ""}{"role":"reference","type":"image","uri":"data:image/png;base64,`);
      pieces.push(i);
      put('"}');
    }
    put('],"seed":9223372036854775807,"model":"video-test","prompt":"snow"}');
    put(" ".repeat(remaining % 4));
  }
  const chunk = Buffer.alloc(64 * 1024, multipart ? 0xff : 65);
  const expected = createHash("sha256");
  const piecesCount = multipart ? 7 : 5;
  const partSize = Math.floor(remaining / piecesCount / 4) * 4;
  let toSend = 0;
  let offset = 0;
  let committed: VideoMetadata | undefined;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!toSend) {
        const piece = pieces[offset++];
        if (piece === undefined) {
          controller.close();
          return;
        }
        if (typeof piece !== "number") {
          expected.update(piece);
          controller.enqueue(piece);
          return;
        }
        toSend = piece === piecesCount - 1 ? remaining - partSize * (piecesCount - 1) : partSize;
      }
      const bytes = chunk.subarray(0, Math.min(toSend, chunk.length));
      expected.update(bytes);
      controller.enqueue(bytes);
      toSend -= bytes.length;
    },
  });
  const headers = { "content-length": String(maxBytes), "content-type": contentType };
  const init: RequestInit & { duplex: "half" } = {
    body: source,
    method: "POST",
    duplex: "half",
    headers,
  };
  const inner = new Hono().post("/v1/videos", async (c) => {
    const body = await createUpload(c.req.raw, async (metadata) => {
      expect(metadata).toEqual(committed);
    });
    return fetchVideo(provider, "/v1/videos", { method: "POST", headers, body });
  });
  const outer = new Hono().post("/v1/videos", async (c) => {
    const body = await createUpload(c.req.raw, async (metadata) => {
      committed = metadata;
    });
    return inner.request(c.req.url, { ...init, body });
  });
  const response = await outer.request("http://localhost/v1/videos", init);
  expect(await readVideoJson(response, provider)).toEqual({
    length: maxBytes,
    hash: expected.digest("hex"),
    contentType,
    path: "/prefix/v1/videos",
  });
  expect(committed).toMatchObject({ model: "video-test", prompt: "snow" });
}

test("two simultaneous 200 MiB requests retain bytes and extract late metadata without full-body copies", async () => {
  const baseline = allocated();
  const rss = process.memoryUsage.rss();
  peakRss = rss;
  peak = baseline;
  await Promise.all([sendMaximum(false), sendMaximum(true)]);
  // Includes both senders, the CCH upload + HTTP transports, and both receivers.
  console.info(
    `Concurrent 200 MiB uploads: worker heap + external delta ${((peak - baseline) / MiB).toFixed(1)} MiB, process RSS delta ${((peakRss - rss) / MiB).toFixed(1)} MiB`
  );
  expect(peak - baseline).toBeLessThan(maxBytes);
}, 60_000);
