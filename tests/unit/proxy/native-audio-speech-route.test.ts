import { beforeEach, describe, expect, it, vi } from "vitest";
import { v1App } from "@/app/v1/[...route]/route";
import { ProxyForwarder } from "@/app/v1/_lib/proxy/forwarder";
import { ProxyMessageService } from "@/app/v1/_lib/proxy/message-service";
import { ProxyProviderResolver } from "@/app/v1/_lib/proxy/provider-selector";
import { ProxyRateLimitGuard } from "@/app/v1/_lib/proxy/rate-limit-guard";
import { ByteViews } from "@/app/v1/_lib/proxy/raw-json-model";
import type * as RequestBodyCodec from "@/app/v1/_lib/proxy/request-body-codec";
import type { ProxySession } from "@/app/v1/_lib/proxy/session";
import { ProxySessionGuard } from "@/app/v1/_lib/proxy/session-guard";
import type * as CircuitBreaker from "@/lib/circuit-breaker";
import type * as Config from "@/lib/config";
import type * as Ip from "@/lib/ip";
import { requestFilterEngine } from "@/lib/request-filter-engine";
import { type ApiKeyAuthOutcome, resolveApiKeyAuthOutcome } from "@/repository/key";
import type * as KeyRepository from "@/repository/key";
import type { Provider } from "@/types/provider";

vi.mock("@/repository/key", async (importOriginal) => ({
  ...(await importOriginal<typeof KeyRepository>()),
  resolveApiKeyAuthOutcome: vi.fn(),
}));
vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof Config>()),
  getCachedSystemSettings: vi.fn(async () => ({
    discoveryEnabled: true,
    fakeStreamingWhitelist: ["tts-public", "tts-upstream"].map((model) => ({
      model,
      groupTags: [],
    })),
  })),
  isHttp2Enabled: vi.fn(async () => false),
}));
vi.mock("@/lib/ip", async (importOriginal) => ({
  ...(await importOriginal<typeof Ip>()),
  getClientIpWithFreshSettings: vi.fn(async () => "192.0.2.1"),
}));
vi.mock("@/lib/session-tracker", () => ({
  SessionTracker: { initialize: vi.fn(async () => {}) },
}));
vi.mock("@/lib/sensitive-word-detector", () => ({
  sensitiveWordDetector: { reload: vi.fn(async () => {}), isEmpty: () => true },
}));
vi.mock("@/lib/circuit-breaker", async (importOriginal) => ({
  ...(await importOriginal<typeof CircuitBreaker>()),
  recordSuccess: vi.fn(),
  getCircuitState: vi.fn(() => "closed"),
}));
vi.mock("@/lib/request-filter-engine", () => {
  const applyFinal = vi.fn(
    async (_session: ProxySession, body: Record<string, unknown>, headers: Headers) => {
      body.input = String(body.input).replace("words", "syllables");
      body.speed = 1.25;
      headers.set("x-final-filter", "applied");
    }
  );
  return {
    requestFilterEngine: {
      applyGlobal: vi.fn(async (session: ProxySession) => {
        if (typeof session.request.message.input === "string") {
          session.request.message.input = session.request.message.input.replace("Déjà", "filtered");
        }
        session.headers.set("x-global-filter", "applied");
      }),
      applyForProvider: vi.fn(async (session: ProxySession) => {
        session.request.message.input = String(session.request.message.input).replace(
          "Two",
          "Three"
        );
        session.headers.set("x-provider-filter", "applied");
      }),
      applyFinal,
      prepareFinal: async (session: ProxySession) => ({
        mutatesBody: true,
        apply: (body: Record<string, unknown>, headers: Headers) =>
          applyFinal(session, body, headers),
      }),
    },
  };
});
vi.mock("@/app/v1/_lib/proxy/request-body-codec", async (importOriginal) => ({
  ...(await importOriginal<typeof RequestBodyCodec>()),
  MAX_DECOMPRESSED_REQUEST_BYTES: 4 * 1024 * 1024,
}));

const endpoint = "https://hub.example.test/v1/audio/speech";
const payload = {
  model: "tts-public",
  input: "  Déjà 音\n\nTwo\twords.  ",
  voice: "narrator",
  reference: { data: "data:audio/wav;base64,AAECAw==", _option: "opaque" },
  stream: true,
};
const timestamped = { ...payload, timestamp_granularities: ["word"] };
const refusal = {
  error: {
    message: "Expected binary speech audio",
    type: "bad_gateway_error",
    code: "bad_gateway_error",
  },
};
const layerOneProvider = {
  id: 1,
  name: "proxy hop",
  url: "https://layer-one.example.test/v1",
  key: "inter-layer-key",
  providerType: "openai-compatible",
  mcpPassthroughType: "custom",
  mcpPassthroughUrl: "https://wrong-mcp.example.test/tools",
  modelRedirects: [{ matchType: "exact", source: "tts-public", target: "tts-upstream" }],
  firstByteTimeoutStreamingMs: 2000,
} as Provider;
const workerProvider = {
  ...layerOneProvider,
  id: 2,
  url: "https://worker.example.test/gateway/v1/audio/speech",
  key: "worker-key",
  modelRedirects: null,
} as Provider;
type UpstreamInit = Omit<RequestInit, "body"> & { body?: BodyInit | ByteViews | null };
const forwarder = ProxyForwarder as unknown as {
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

function post(body = JSON.stringify(payload), key: string | null = "client-key") {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (key) headers.set("authorization", `Bearer ${key}`);
  return v1App.request(endpoint, { method: "POST", headers, body });
}

beforeEach(() => {
  vi.mocked(resolveApiKeyAuthOutcome).mockImplementation(async (key) => {
    if (key !== "client-key" && key !== "inter-layer-key") {
      return { ok: false, reason: "not_found" };
    }
    return {
      ok: true,
      key: { id: 1 },
      user: { id: 1, isEnabled: true, allowedModels: ["tts-public", "tts-upstream"] },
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
  vi.spyOn(forwarder, "fetchWithoutAutoDecode").mockRejectedValue(new Error("Unexpected request"));
});

describe("native audio speech public API", () => {
  it("streams binary bytes across two guarded hops and meters the filtered input", async ({
    onTestFinished,
  }) => {
    const first = new Uint8Array([0x00, 0xfd, 0x80, 0x11]);
    const last = new Uint8Array([0xde, 0xad]);
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const audio = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(first);
      },
    });
    onTestFinished(() => source.error(new Error("Speech test ended")));
    const mediaType = "audio/pcm;rate=24000";
    const outgoing: Array<{ url: string; body: unknown; headers: Headers }> = [];
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      const request = upstreamRequest(url, init);
      outgoing.push({ url, body: await request.clone().json(), headers: request.headers });
      if (new URL(url).hostname === "layer-one.example.test") {
        return v1App.fetch(request);
      }
      return new Response(audio, { headers: { "content-type": mediaType } });
    });

    const result = await v1App.request(
      "https://hub.example.test/v1/Audio/Speech/?x=1&key=client-key",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": "client-key" },
        body: JSON.stringify(payload),
      }
    );
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe(mediaType);
    const reader = result.body!.getReader();
    // The client must receive bytes before the producer finishes, not after text/buffer inspection.
    expect(await reader.read()).toEqual({ value: first, done: false });
    source.enqueue(last);
    source.close();
    expect(await reader.read()).toEqual({ value: last, done: false });
    expect((await reader.read()).done).toBe(true);

    expect(outgoing.map(({ url }) => url)).toEqual([
      "https://layer-one.example.test/v1/audio/speech?x=1",
      "https://worker.example.test/gateway/v1/audio/speech?x=1",
    ]);
    expect(outgoing.map(({ headers }) => headers.get("authorization"))).toEqual([
      "Bearer inter-layer-key",
      "Bearer worker-key",
    ]);
    const filtered = "  filtered 音\n\nThree\tsyllables.  ";
    for (const { body, headers } of outgoing) {
      expect(body).toEqual({ ...payload, input: filtered, model: "tts-upstream", speed: 1.25 });
      expect(headers.get("x-goog-api-key")).toBeNull();
      for (const phase of ["global", "provider", "final"]) {
        expect(headers.get(`x-${phase}-filter`)).toBe("applied");
      }
    }
    for (const [session] of vi.mocked(requestFilterEngine.applyFinal).mock.calls) {
      expect(session.request.message.input).toBe(filtered);
      expect(session.forwardedRequestBody).not.toContain(payload.reference.data);
    }
  });

  it("forwards voice recordings as received across two hops, and never decodes them", async () => {
    // 1 MiB each: far more than any field the hub reads.
    const recording = `data:audio/wav;base64,${"UklGRiQAAABXQVZF".repeat(64 * 1024)}`;
    const text = `{"model":"tts-public", "input":"Two words.",\n "ref_audio":${JSON.stringify(
      recording
    )},\n "references":[{"audio":${JSON.stringify(recording)},"text":"hi"}]}`;
    const wire: Array<{ body: Buffer; length: string | null }> = [];
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      if (!(init.body instanceof ByteViews)) throw new Error("Expected views of the request");
      wire.push({
        body: Buffer.concat(init.body.parts),
        length: new Headers(init.headers).get("content-length"),
      });
      if (new URL(url).hostname === "layer-one.example.test") {
        const reply = await v1App.fetch(upstreamRequest(url, init));
        // Without a request record each hop names its reply task by the clock, and a task
        // registered in the same millisecond cancels the other: keep the hops a tick apart.
        await new Promise((resolve) => setTimeout(resolve, 2));
        return reply;
      }
      return new Response(new Uint8Array([0x52, 0x49]), {
        headers: { "content-type": "audio/wav" },
      });
    });
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const parse = vi.spyOn(JSON, "parse");
    const largest = (calls: unknown[][]) =>
      Math.max(0, ...calls.map(([input]) => (input as { length?: number })?.length ?? 0));
    try {
      const response = await post(text);
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0x52, 0x49]));
      expect(decode).toHaveBeenCalled();
      expect(largest(decode.mock.calls)).toBeLessThan(recording.length);
      expect(largest(parse.mock.calls)).toBeLessThan(recording.length);
    } finally {
      decode.mockRestore();
      parse.mockRestore();
    }
    // Filters and the model redirect changed small fields; every other byte is as sent.
    const sent = `${text
      .replace('"tts-public"', '"tts-upstream"')
      .replace('"Two words."', '"Three syllables."')
      .slice(0, -1)},"speed":1.25}`;
    expect(wire).toHaveLength(2);
    for (const { body, length } of wire) {
      expect(body.toString()).toBe(sent);
      expect(length).toBe(String(Buffer.byteLength(sent)));
    }
  });

  it("forwards bytes a last-wins decoder reads as the model and input the hub routed and billed", async () => {
    // Escaped keys are the fields they decode to; the same names nested are not top-level fields.
    const recording = `data:audio/wav;base64,${"UklGRiQAAABXQVZF".repeat(8 * 1024)}`;
    const text =
      `{"options":{"model":"restricted","input":"nested"},"m\\u006fdel":"tts-public",` +
      `"list":[{"model":"restricted"},{"input":"nested"}],"inp\\u0075t":"Two words.",` +
      `"ref_audio":${JSON.stringify(recording)}}`;
    const wire: Buffer[] = [];
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      if (!(init.body instanceof ByteViews)) throw new Error("Expected views of the request");
      wire.push(Buffer.concat(init.body.parts));
      if (new URL(url).hostname === "layer-one.example.test") {
        const reply = await v1App.fetch(upstreamRequest(url, init));
        await new Promise((resolve) => setTimeout(resolve, 2)); // as above
        return reply;
      }
      return new Response(new Uint8Array([0x52, 0x49]), {
        headers: { "content-type": "audio/wav" },
      });
    });
    const response = await post(text);
    expect(response.status).toBe(200);
    await response.arrayBuffer();

    const hops = vi.mocked(requestFilterEngine.applyFinal).mock.calls.map(([session]) => session);
    expect(hops).toHaveLength(2);
    expect(wire).toHaveLength(2);
    for (const [index, bytes] of wire.entries()) {
      const read = JSON.parse(bytes.toString());
      // What each hop routed to and billed for is what the next hop reads.
      expect(hops[index].request.model).toBe("tts-upstream");
      expect(read.model).toBe(hops[index].request.model);
      expect(read.input).toBe("Three syllables.");
      expect(read.input).toBe(hops[index].request.message.input);
      expect(read.options).toEqual({ model: "restricted", input: "nested" });
      expect(read.list).toEqual([{ model: "restricted" }, { input: "nested" }]);
      expect(read.ref_audio).toBe(recording);
    }
  });

  it.each([400, 413, 422])(
    "tells the client why its speech input was rejected with %i, across two hops and without retrying",
    async (status) => {
      const reason = "reference must be 1 to 30 seconds of speech.";
      vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) =>
        new URL(url).hostname === "layer-one.example.test"
          ? v1App.fetch(upstreamRequest(url, init))
          : Response.json(
              {
                error: { message: reason, type: "invalid_request_error", param: "reference" },
                received: payload.reference.data,
              },
              { status }
            )
      );
      const response = await post();
      expect(response.status).toBe(status);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: { message: reason } });
      expect(text).not.toContain(payload.reference.data);
      expect(forwarder.fetchWithoutAutoDecode).toHaveBeenCalledTimes(2);
    }
  );

  it("takes a speech request too large for the provider, and relays the provider's refusal", async () => {
    // 3.5 MiB: a 27 s voice sample as 16-bit mono WAV at 44.1 kHz, in base64.
    const sample = { data: `data:audio/wav;base64,${"A".repeat(3.5 * 1024 * 1024)}` };
    const reason = "Request body is larger than 2 MB.";
    let forwarded: { reference?: unknown } = {};
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      forwarded = await upstreamRequest(url, init).json();
      return Response.json({ error: { message: reason } }, { status: 413 });
    });
    const response = await post(JSON.stringify({ ...payload, reference: sample }));
    expect(forwarded.reference).toEqual(sample);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { message: reason } });
  });

  it("relays a word-timestamp JSON reply byte for byte as it arrives", async ({
    onTestFinished,
  }) => {
    // Split inside a multibyte character: decoding either chunk as text would corrupt it.
    const reply = new TextEncoder().encode(
      '{"audio":"SUQzBAAAAAAA","media_type":"audio/mpeg","words":[{"text":"音","start":0.04,"end":0.31}]}'
    );
    const split = reply.indexOf(0xe9) + 1;
    const [first, last] = [reply.slice(0, split), reply.slice(split)];
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(first);
      },
    });
    onTestFinished(() => source.error(new Error("Speech test ended")));
    let forwarded: unknown;
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      forwarded = await upstreamRequest(url, init).json();
      return new Response(upstream, { headers: { "content-type": "application/json" } });
    });

    const response = await post(JSON.stringify(timestamped));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const reader = response.body!.getReader();
    expect(await reader.read()).toEqual({ value: first, done: false });
    source.enqueue(last);
    source.close();
    expect(await reader.read()).toEqual({ value: last, done: false });
    expect((await reader.read()).done).toBe(true);
    expect(forwarded).toMatchObject({ timestamp_granularities: ["word"] });
  });

  it("pulls a large word-timestamp reply only as fast as the client reads it", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x41);
    const chunks = 64;
    let pulled = 0;
    const upstream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled === chunks) return controller.close();
          pulled++;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(
      async () => new Response(upstream, { headers: { "content-type": "application/json" } })
    );

    const response = await post(JSON.stringify(timestamped));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let received = (await reader.read()).value!.byteLength;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pulled).toBeLessThan(4);
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      received += next.value.byteLength;
    }
    expect(received).toBe(chunks * chunk.byteLength);
  });

  it("decides by the timestamps actually forwarded after request filters", async () => {
    vi.spyOn(ProxyProviderResolver, "pickRandomProviderWithExclusion").mockResolvedValue(null);
    vi.mocked(requestFilterEngine.applyFinal).mockImplementation(async (_session, body) => {
      delete body.timestamp_granularities;
    });
    const forwarded: unknown[] = [];
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
      forwarded.push(await upstreamRequest(url, init).json());
      return Response.json({ error: { message: "speech unavailable" } });
    });
    const response = await post(JSON.stringify(timestamped));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual(refusal);
    expect(forwarded).not.toHaveLength(0);
    for (const body of forwarded) expect(body).not.toHaveProperty("timestamp_granularities");
  });

  it.each([
    ["application/json", "no timestamps", payload],
    ["application/json", "empty timestamps", { ...payload, timestamp_granularities: [] }],
    ["application/json", "a non-array value", { ...payload, timestamp_granularities: "word" }],
    ["text/plain; charset=utf-8", "timestamps", timestamped],
    ["application/xml", "timestamps", timestamped],
  ])("refuses a successful %s reply to a request with %s", async (type, _, body) => {
    vi.spyOn(ProxyProviderResolver, "pickRandomProviderWithExclusion").mockResolvedValue(null);
    let cancelled = false;
    vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("speech unavailable"));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": type } }
        )
    );
    const response = await post(JSON.stringify(body));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual(refusal);
    expect(cancelled).toBe(true);
  });

  it("guards the realtime handshake without forwarding or billing a synthetic prompt", async () => {
    const admission = (key?: string) =>
      v1App.request("/v1/realtime", {
        method: "HEAD",
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          "x-cch-internal-secret": "test-local-tunnel",
          "x-cch-responses-ws-forward": "1",
        },
      });
    vi.stubEnv("CCH_RESPONSES_WS_INTERNAL_SECRET", "test-local-tunnel");
    vi.stubEnv("REALTIME_SPEECH_MODEL", "tts-public");
    try {
      expect((await admission()).status).toBe(401);
      const admitted = await admission("client-key");
      expect(admitted.status).toBe(204);
      expect(admitted.headers.get("x-cch-speech-principal")).toBe("1");
      const external = await v1App.request("/v1/realtime", { method: "HEAD" });
      expect(external.status).toBe(426);
      expect(external.headers.has("x-cch-speech-principal")).toBe(false);
      vi.stubEnv("REALTIME_SPEECH_MODEL", "restricted");
      expect((await admission("client-key")).status).toBe(400);
      expect((await v1App.request("/v1/realtime")).status).toBe(426);
      expect((await v1App.request("/v1/realtime", { method: "POST" })).status).toBe(426);
      expect((await v1App.request("/v1/%72ealtime")).status).toBe(404);
      // The separate OpenAI sessions API still reaches normal proxy authentication.
      const sessions = await v1App.request("/v1/realtime/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "tts-public" }),
      });
      expect(sessions.status).toBe(401);
      expect(ProxyMessageService.ensureContext).not.toHaveBeenCalled();
      expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires POST without forwarding unsupported methods or encoded aliases", async () => {
    const notAllowed = await v1App.request(endpoint);
    expect(notAllowed.status).toBe(405);
    expect(notAllowed.headers.get("allow")).toBe("POST");
    const unknown = await v1App.request(endpoint.replace("/speech", "/%73peech"), {
      method: "POST",
    });
    expect(unknown.status).toBe(404);
    expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
  });

  it("requires authentication, an allowed model, and a valid bounded JSON speech request", async () => {
    expect((await post(JSON.stringify(payload), null)).status).toBe(401);
    const multipart = await v1App.request(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer client-key" },
      body: new FormData(),
    });
    expect(multipart.status).toBe(415);
    const cases = [
      [JSON.stringify({ ...payload, model: "restricted" }), 400, /not allowed/i],
      [JSON.stringify({ input: payload.input }), 400, /model is required/],
      [
        JSON.stringify({ ...payload, input: [payload.input] }),
        400,
        /input must be a non-empty string/,
      ],
      ["[]", 400, /JSON object/],
      ['{"model":"tts-public","input":"a","input":"b"}', 400, /repeat a top-level field/],
      ['{"model":"tts-public","m\\u006fdel":"restricted","input":"a"}', 400, /repeat a top-level/],
      ['{"model":"tts-public","input":"a","inp\\u0075t":"b"}', 400, /repeat a top-level field/],
      [
        JSON.stringify({ ...payload, input: "a".repeat(4 * 1024 * 1024) }),
        413,
        /too large|exceed/i,
      ],
    ] as const;
    for (const [body, status, message] of cases) {
      const response = await post(body);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({
        error: { message: expect.stringMatching(message) },
      });
    }
    expect(forwarder.fetchWithoutAutoDecode).not.toHaveBeenCalled();
  });
});
