import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { v1App } from "@/app/v1/[...route]/route";
import { ProxyForwarder } from "@/app/v1/_lib/proxy/forwarder";
import { ProxyMessageService } from "@/app/v1/_lib/proxy/message-service";
import { ProxyProviderResolver } from "@/app/v1/_lib/proxy/provider-selector";
import { ProxyRateLimitGuard } from "@/app/v1/_lib/proxy/rate-limit-guard";
import { ByteViews } from "@/app/v1/_lib/proxy/raw-json-model";
import type { ProxySession } from "@/app/v1/_lib/proxy/session";
import { ProxySessionGuard } from "@/app/v1/_lib/proxy/session-guard";
import { requestFilterEngine } from "@/lib/request-filter-engine";
import { type ApiKeyAuthOutcome, resolveApiKeyAuthOutcome } from "@/repository/key";
import type { Provider } from "@/types/provider";

vi.mock("@/repository/key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/repository/key")>()),
  resolveApiKeyAuthOutcome: vi.fn(),
}));
vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getCachedSystemSettings: vi.fn(async () => ({
    enableHighConcurrencyMode: true,
    fakeStreamingWhitelist: ["ocr-public", "ocr-upstream", "stt", "embed"].map((model) => ({
      model,
      groupTags: [],
    })),
  })),
  isHttp2Enabled: vi.fn(async () => false),
}));
vi.mock("@/lib/ip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ip")>()),
  getClientIpWithFreshSettings: vi.fn(async () => "192.0.2.1"),
}));
vi.mock("@/lib/session-tracker", () => ({
  SessionTracker: { initialize: vi.fn(async () => {}) },
}));
vi.mock("@/lib/sensitive-word-detector", () => ({
  sensitiveWordDetector: { reload: vi.fn(async () => {}), isEmpty: () => true },
}));
vi.mock("@/repository/system-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/repository/system-config")>()),
  getSystemSettings: vi.fn(async () => ({ billingModelSource: "original" })),
}));
vi.mock("@/repository/model-price", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/repository/model-price")>()),
  findLatestPriceByModel: vi.fn(async () => null),
}));
vi.mock("@/lib/request-filter-engine", () => ({
  requestFilterEngine: {
    applyGlobal: vi.fn(async (_session: ProxySession) => {}),
    applyForProvider: vi.fn(async () => {}),
    prepareFinal: vi.fn(async () => undefined),
  },
}));
vi.mock("@/app/v1/_lib/proxy/request-body-codec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/v1/_lib/proxy/request-body-codec")>()),
  MAX_DECOMPRESSED_REQUEST_BYTES: 256 * 1024,
}));

const publicHost = "https://hub.example.test";
const ocrPayload = String.raw`{
  "model" : "ocr-public",
  "document" : {"type":"document_url","document_url":"data:application/pdf;base64,JVBERg==","_marker":"déjà"},
  "options" : {"large_number":9007199254740993, "model":"do not redirect nested value"},
  "include_image_base64" : true,
  "stream" : true,
  "messages" : [{"role":"user","content":"count"}],
  "input" : ["opaque extension"]
}
`;
const ocrResult = {
  pages: [{ index: 0, markdown: "Example" }],
  usage_info: { pages_processed: 1 },
};
const layerOneProvider = {
  id: 1,
  name: "proxy hop",
  url: "https://layer-one.example.test/v1",
  key: "inter-layer-key",
  providerType: "openai-compatible",
  mcpPassthroughType: "custom",
  mcpPassthroughUrl: "https://wrong-mcp.example.test/tools",
  modelRedirects: [{ matchType: "exact", source: "ocr-public", target: "ocr-upstream" }],
  requestTimeoutNonStreamingMs: 2000,
} as Provider;
const workerProvider = {
  ...layerOneProvider,
  id: 2,
  url: "https://worker.example.test/gateway/v1/ocr",
  key: "worker-key",
  modelRedirects: null,
} as Provider;
type UpstreamInit = Omit<RequestInit, "body"> & { body?: BodyInit | ByteViews | null };
const forwarder = ProxyForwarder as unknown as {
  doForward(session: ProxySession, provider: Provider, baseUrl: string): Promise<Response>;
  fetchWithoutAutoDecode(url: string, init: UpstreamInit): Promise<Response>;
};

/** The request as the provider receives it: the body is the bytes on the wire. */
function upstreamRequest(url: string, init: UpstreamInit) {
  const { body } = init;
  return new Request(url, {
    ...init,
    body: body instanceof ByteViews ? Buffer.concat(body.parts) : body,
  });
}

function post(
  pathname: string,
  body: BodyInit,
  options?: { key?: string | null; encoding?: string }
) {
  const headers = new Headers({ "content-type": "application/json" });
  const key = options?.key === undefined ? "client-key" : options.key;
  if (key) headers.set("authorization", `Bearer ${key}`);
  if (options?.encoding) headers.set("content-encoding", options.encoding);
  return v1App.request(`${publicHost}${pathname}`, { method: "POST", headers, body });
}

describe("native OCR public API", () => {
  beforeEach(() => {
    vi.mocked(resolveApiKeyAuthOutcome).mockImplementation(async (key) => {
      if (key !== "client-key" && key !== "inter-layer-key") {
        return { ok: false, reason: "not_found" };
      }
      return {
        ok: true,
        key: { id: 1 },
        user: {
          id: 1,
          isEnabled: true,
          allowedModels: ["ocr-public", "ocr-upstream", "stt", "embed"],
        },
      } as ApiKeyAuthOutcome;
    });
    vi.spyOn(ProxySessionGuard, "ensure").mockResolvedValue();
    vi.spyOn(ProxyRateLimitGuard, "ensure").mockResolvedValue();
    vi.spyOn(ProxyProviderResolver, "ensure").mockImplementation(async (session) => {
      session.setProvider(
        session.requestUrl.hostname === "layer-one.example.test" ? workerProvider : layerOneProvider
      );
      return null;
    });
    vi.spyOn(ProxyMessageService, "ensureContext").mockResolvedValue();
    vi.spyOn(ProxyForwarder, "send").mockImplementation((session) => {
      const provider = session.provider!;
      return forwarder.doForward(session, provider, provider.url);
    });
    vi.spyOn(forwarder, "fetchWithoutAutoDecode").mockImplementation(async () => {
      throw new Error("Unexpected upstream request");
    });
  });

  it("keeps native JSON intact across two proxy hops with a provider model alias", async () => {
    // These are admin filters which would ordinarily mutate Chat bodies.
    vi.mocked(requestFilterEngine.applyGlobal).mockImplementation(async (session) => {
      delete session.request.message.document;
    });
    const outgoing: Array<{ url: string; body: string; headers: Headers }> = [];
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      const request = upstreamRequest(url, init);
      outgoing.push({
        url,
        body: await request.clone().text(),
        headers: new Headers(init.headers),
      });
      if (new URL(url).hostname === "layer-one.example.test") {
        return v1App.fetch(request);
      }
      return Response.json(ocrResult);
    });

    const result = await post(
      "/v1/OCR/?trace=one%2Ftwo&key=client-key",
      Uint8Array.from(gzipSync(ocrPayload)),
      { encoding: "gzip", key: null }
    );

    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(ocrResult);
    expect(outgoing.map(({ url }) => url)).toEqual([
      "https://layer-one.example.test/v1/ocr?trace=one%2Ftwo",
      "https://worker.example.test/gateway/v1/ocr?trace=one%2Ftwo",
    ]);
    expect(outgoing.map(({ body }) => body)).toEqual(
      Array(2).fill(ocrPayload.replace('"ocr-public"', '"ocr-upstream"'))
    );
    expect(outgoing.map(({ headers }) => headers.get("authorization"))).toEqual([
      "Bearer inter-layer-key",
      "Bearer worker-key",
    ]);
    for (const { headers } of outgoing) {
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("content-encoding")).toBeNull();
      expect(headers.get("content-length")).toBe(
        String(Buffer.byteLength(ocrPayload.replace('"ocr-public"', '"ocr-upstream"')))
      );
    }
  });

  it("forwards a document as received, without decoding it", async () => {
    const document = `data:application/pdf;base64,${"JVBERi0xLjcK".repeat(16 * 1024)}`;
    const text = `{"model":"ocr-public","document":{"type":"document_url","document_url":"${document}"}}`;
    let sent: Buffer | undefined;
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (_url, init) => {
      if (!(init.body instanceof ByteViews)) throw new Error("Expected views of the request");
      sent = Buffer.concat(init.body.parts);
      return Response.json(ocrResult);
    });
    const parse = vi.spyOn(JSON, "parse");
    try {
      const response = await post("/v1/ocr", text);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(ocrResult);
      expect(Math.max(...parse.mock.calls.map(([input]) => String(input).length))).toBeLessThan(
        document.length
      );
    } finally {
      parse.mockRestore();
    }
    expect(sent?.toString()).toBe(text.replace('"ocr-public"', '"ocr-upstream"'));
  });

  it.each(["GET", "HEAD", "PUT", "DELETE"])("does not dispatch %s to OCR", async (method) => {
    const response = await v1App.request(`${publicHost}/v1/ocr`, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
  });

  it.each(["/v1/ocr/jobs", "/v1/%6fcr", "/v1/ocr//", "/v1//ocr"])(
    "does not fall back to generic proxying for %s",
    async (pathname) => {
      const response = await post(pathname, ocrPayload);
      expect(response.status).toBe(404);
      expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
    }
  );

  it("requires authentication and checks the requested model on the OCR path", async () => {
    const missingKey = await post("/v1/ocr", ocrPayload, { key: null });
    expect(missingKey.status).toBe(401);
    const deniedModel = await post("/v1/ocr", ocrPayload.replace('"ocr-public"', '"restricted"'));
    expect(deniedModel.status).toBe(400);
    expect(await deniedModel.json()).toMatchObject({
      error: { message: expect.stringMatching(/not allowed/i) },
    });
    expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
  });

  it.each([
    ["{}", /model is required/],
    ['{"model":"ocr-public","document":null}', /document must be an object/],
    [String.raw`{"model":"restricted","\u006dodel":"ocr-public","document":{}}`, /repeat a top/],
    ['["ocr-public"]', /JSON object/],
  ])("rejects malformed or ambiguously routed OCR bodies: %s", async (body, error) => {
    const response = await post("/v1/ocr", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringMatching(error) },
    });
    expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
  });

  it("sees a document held as received for what it is: a string is not a document", async () => {
    const response = await post(
      "/v1/ocr",
      JSON.stringify({ model: "ocr-public", document: "a".repeat(80 * 1024) })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: "document must be an object" },
    });
    expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
  });

  it.each(["identity", "gzip"])(
    "enforces the body limit for %s before dispatch",
    async (encoding) => {
      const largeBody = JSON.stringify({
        model: "ocr-public",
        document: { document_url: "a".repeat(256 * 1024) },
      });
      const body = encoding === "gzip" ? Uint8Array.from(gzipSync(largeBody)) : largeBody;
      const response = await post("/v1/ocr", body, { encoding });
      expect(response.status).toBe(413);
      expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
    }
  );

  it("does not run a whitelisted multimodal embedding request through fake chat streaming", async () => {
    const body = {
      model: "embed",
      input: [
        "a text passage",
        { text: "image caption", image_url: "data:image/png;base64,AAECAw==", longest_edge: 1540 },
      ],
      dimensions: 1024,
      input_type: "document",
    };
    const embedding = {
      object: "list",
      data: [{ embedding: [0.12], index: 0 }],
      usage: { prompt_tokens: 9 },
    };
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementationOnce(async (url, init) => {
      const outgoing = upstreamRequest(url, init);
      if (new URL(url).pathname !== "/v1/embeddings") throw new Error("Wrong embedding path");
      expect(await outgoing.json()).toEqual(body);
      return Response.json(embedding);
    });
    const response = await post("/v1/embeddings", JSON.stringify(body));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(embedding);
  });

  it("continues to forward transcriptions as multipart form-data without JSON conversion", async () => {
    const form = new FormData();
    const file = new Uint8Array([0x00, 0xfd, 0x80, 0x11]);
    form.append("model", "stt");
    form.append("file", new Blob([file], { type: "audio/wav" }), "speech.wav");
    form.append("timestamp_granularities[]", "word");
    form.append("transcript", "texte à aligner");
    const request = new Request(`${publicHost}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: "Bearer client-key" },
      body: form,
    });
    const original = await request.clone().arrayBuffer();
    let captured: { url: string; headers: Headers; body: ArrayBuffer } | undefined;
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementationOnce(async (url, init) => {
      const outgoing = upstreamRequest(url, init);
      captured = { url, headers: outgoing.headers, body: await outgoing.arrayBuffer() };
      return Response.json({ text: "texte à aligner", duration: 1.25 });
    });
    const response = await v1App.fetch(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "texte à aligner", duration: 1.25 });
    expect(captured?.url).toBe("https://layer-one.example.test/v1/audio/transcriptions");
    expect(captured?.headers.get("content-type")).toBe(request.headers.get("content-type"));
    expect(captured?.body).toEqual(original);
  });
});
