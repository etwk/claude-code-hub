import { PassThrough, Readable } from "node:stream";
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { ProxyForwarder } from "@/app/v1/_lib/proxy/forwarder";

const undiciMocks = vi.hoisted(() => {
  return {
    Agent: vi.fn(),
    ProxyAgent: vi.fn(),
    setGlobalDispatcher: vi.fn(),
    request: vi.fn(),
    fetch: vi.fn(),
  };
});

vi.mock("undici", () => undiciMocks);

describe("ProxyForwarder - HTTP response framing", () => {
  // biome-ignore lint/complexity/useLiteralKeys: Exercise the private HTTP boundary directly.
  const dispatch = ProxyForwarder["fetchWithoutAutoDecode"];
  const send = (method = "POST") =>
    dispatch("https://example.com/v1/messages/count_tokens", { method }, 1, "test");

  it.each([
    ["gzip", gzipSync],
    ["br", brotliCompressSync],
    ["deflate", deflateSync],
    ["deflate", deflateRawSync],
    ["deflate, br,", (data: Buffer) => brotliCompressSync(deflateSync(data))],
    [
      "zstd",
      (data: Buffer) =>
        Buffer.concat([zstdCompressSync(data.subarray(0, 3)), zstdCompressSync(data.subarray(3))]),
    ],
    ["zstd", zstdCompressSync],
  ] as const)("decodes %s before Next strips the encoding header", async (encoding, compress) => {
    const text = JSON.stringify({ input_tokens: 1234 });
    const data = compress(Buffer.from(text));
    undiciMocks.request.mockResolvedValueOnce({
      statusCode: 200,
      headers: {
        "content-encoding": encoding,
        "content-length": String(data.length),
        "content-digest": "encoded",
      },
      body: Readable.from([data.subarray(0, 3), data.subarray(3)]),
    });
    const response = await send();
    expect(await response.text()).toBe(text);
    expect(response.headers.has("content-encoding")).toBe(false);
    expect(response.headers.has("content-length")).toBe(false);
    expect(response.headers.has("content-digest")).toBe(false);
  });

  it.each([204, 205, 304, 200])(
    "does not manufacture a body for a bodyless %s response",
    async (statusCode) => {
      undiciMocks.request.mockResolvedValueOnce({
        statusCode,
        headers: { "content-encoding": "br" },
        body: Readable.from([]),
      });
      const response = await send(statusCode === 200 ? "HEAD" : "POST");
      expect(response.status).toBe(statusCode);
      expect(response.body).toBeNull();
    }
  );

  it("rejects a compressed partial representation rather than relabelling its offsets", async () => {
    const body = Readable.from([Buffer.from("part")]);
    undiciMocks.request.mockResolvedValueOnce({
      statusCode: 206,
      headers: { "content-encoding": "br", "content-range": "bytes 4-7/20" },
      body,
    });
    await expect(send()).rejects.toMatchObject({ statusCode: 502 });
    expect(body.destroyed).toBe(true);
  });
  it("checks both zlib header bytes before choosing wrapped over raw DEFLATE", async () => {
    const data = Buffer.from("080200fdff7b7d010000ffff", "hex");
    const body = Readable.from([data.subarray(0, 1), data.subarray(1)]);
    undiciMocks.request.mockResolvedValueOnce({
      statusCode: 200,
      headers: { "content-encoding": "deflate" },
      body,
    });
    expect(await (await send()).text()).toBe("{}");
  });

  it.each([true, false])("rejects every truncated second Zstd frame (split=%s)", async (split) => {
    const first = zstdCompressSync("first");
    const second = zstdCompressSync("second");
    for (let length = 1; length <= second.length; length++) {
      const parts = [first, second.subarray(0, length)];
      const body = Readable.from(split ? parts : [Buffer.concat(parts)]);
      undiciMocks.request.mockResolvedValueOnce({
        statusCode: 200,
        headers: { "content-encoding": "zstd" },
        body,
      });
      const text = (await send()).text();
      if (length === second.length) await expect(text).resolves.toBe("firstsecond");
      else await expect(text).rejects.toThrow();
    }
  });
  it("tears down a stalled decoder on client cancellation", async () => {
    const body = new PassThrough();
    undiciMocks.request.mockResolvedValueOnce({
      statusCode: 200,
      headers: { "content-encoding": "zstd" },
      body,
    });
    const response = await send();
    body.write(zstdCompressSync("some data").subarray(0, 3));
    await response.body!.cancel();
    await vi.waitFor(() => expect(body.destroyed).toBe(true));
  });

  it.each([deflateSync, deflateRawSync])(
    "rejects trailing DEFLATE input without waiting for a second end event",
    async (compress) => {
      const body = Readable.from([Buffer.concat([compress("hi"), Buffer.from("junk")])]);
      undiciMocks.request.mockResolvedValueOnce({
        statusCode: 200,
        headers: { "content-encoding": "deflate" },
        body,
      });
      const response = await send();
      await expect(response.text()).rejects.toThrow();
    }
  );
  it("surfaces invalid deflate instead of a successful truncated response", async () => {
    const body = Readable.from([Buffer.from([255, 255, 255])]);
    undiciMocks.request.mockResolvedValueOnce({
      statusCode: 200,
      headers: { "content-encoding": "deflate" },
      body,
    });
    const response = await send();
    await expect(response.text()).rejects.toThrow();
  });
  it("rejects unsupported encodings instead of sending corrupt bytes", async () => {
    const body = Readable.from([Buffer.from("encoded")]);
    undiciMocks.request.mockResolvedValueOnce({
      statusCode: 200,
      headers: { "content-encoding": "unknown" },
      body,
    });
    await expect(send()).rejects.toMatchObject({ statusCode: 502 });
    expect(body.destroyed).toBe(true);
  });
});
describe("ProxyForwarder - statusText", () => {
  it("标准状态码应写入对应的 statusText（例如 200 -> OK）", async () => {
    undiciMocks.request.mockResolvedValue({
      statusCode: 200,
      headers: { "content-type": "text/plain" },
      body: Readable.from(["ok"]),
    });

    const fetchWithoutAutoDecode = (ProxyForwarder as any).fetchWithoutAutoDecode as (
      url: string,
      init: RequestInit,
      providerId: number,
      providerName: string
    ) => Promise<Response>;

    const response = await fetchWithoutAutoDecode(
      "https://example.com/test",
      { method: "GET" },
      1,
      "test-provider"
    );

    expect(response.status).toBe(200);
    expect(response.statusText).toBe("OK");
  });

  it("未知/非标准状态码不应兜底为 OK（避免误导）", async () => {
    undiciMocks.request.mockResolvedValue({
      statusCode: 499,
      headers: { "content-type": "text/plain" },
      body: Readable.from(["unknown"]),
    });

    const fetchWithoutAutoDecode = (ProxyForwarder as any).fetchWithoutAutoDecode as (
      url: string,
      init: RequestInit,
      providerId: number,
      providerName: string
    ) => Promise<Response>;

    const response = await fetchWithoutAutoDecode(
      "https://example.com/test",
      { method: "GET" },
      1,
      "test-provider"
    );

    expect(response.status).toBe(499);
    expect(response.statusText).toBe("");
  });
});
