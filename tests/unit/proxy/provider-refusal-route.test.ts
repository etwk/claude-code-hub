import { beforeEach, describe, expect, it, vi } from "vitest";
import { v1App } from "@/app/v1/[...route]/route";
import { ProxyForwarder } from "@/app/v1/_lib/proxy/forwarder";
import { ProxyMessageService } from "@/app/v1/_lib/proxy/message-service";
import { ProxyProviderResolver } from "@/app/v1/_lib/proxy/provider-selector";
import { ProxyRateLimitGuard } from "@/app/v1/_lib/proxy/rate-limit-guard";
import { ProxySessionGuard } from "@/app/v1/_lib/proxy/session-guard";
import { recordFailure } from "@/lib/circuit-breaker";
import type * as CircuitBreaker from "@/lib/circuit-breaker";
import type * as Config from "@/lib/config";
import type * as Ip from "@/lib/ip";
import { type ApiKeyAuthOutcome, resolveApiKeyAuthOutcome } from "@/repository/key";
import type * as KeyRepository from "@/repository/key";
import type { Provider } from "@/types/provider";

// What a provider's refusal costs and what of it reaches the caller, through the whole
// pipeline, with a gateway in front of a gateway as in a two-layer deployment.

vi.mock("@/repository/key", async (importOriginal) => ({
  ...(await importOriginal<typeof KeyRepository>()),
  resolveApiKeyAuthOutcome: vi.fn(),
}));
vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof Config>()),
  getCachedSystemSettings: vi.fn(async () => ({ passThroughUpstreamErrorMessage: true })),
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
  recordFailure: vi.fn(async () => {}),
  getCircuitState: vi.fn(() => "closed"),
}));
vi.mock("@/lib/request-filter-engine", () => ({
  requestFilterEngine: {
    applyGlobal: vi.fn(async () => {}),
    applyForProvider: vi.fn(async () => {}),
    applyFinal: vi.fn(async () => {}),
    prepareFinal: async () => ({ mutatesBody: false, apply: async () => {} }),
  },
}));

const provider = (id: number, host: string, name: string) =>
  ({
    id,
    name,
    url: `https://${host}/v1`,
    key: `key-${id}`,
    providerType: "openai-compatible",
    firstByteTimeoutStreamingMs: 2000,
  }) as Provider;
// The outer gateway's provider is the inner gateway; the inner gateway's is the backend.
const innerGateway = provider(1, "inner.example.test", "inner hop");
const backend = provider(2, "backend.example.test", "backend");
const spare = provider(3, "spare.example.test", "spare");
const forwarder = ProxyForwarder as unknown as {
  fetchWithoutAutoDecode(url: string, init: RequestInit): Promise<Response>;
};

const speech = {
  model: "tts",
  input: "Hello.",
  edit: { audio: "data:audio/wav;base64,AAECAw==", before: "Hi.", after: "Bye." },
};

function send(path: string, init: RequestInit & { body?: BodyInit }) {
  const headers = new Headers(init.headers);
  headers.set("authorization", "Bearer client-key");
  return v1App.request(`https://outer.example.test${path}`, { ...init, headers });
}

const postSpeech = (body: unknown = speech) =>
  send("/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** A body as fetch takes it. A gateway may send views of the bytes it received. */
function sendable(body: RequestInit["body"]): RequestInit["body"] {
  const parts = (body as { parts?: unknown } | null | undefined)?.parts;
  return Array.isArray(parts) ? Buffer.concat(parts as Uint8Array[]) : body;
}

/** Plays the backend; every hop's requests go through the real gateway. */
function backendAnswers(answer: (url: URL) => Response | Promise<Response>) {
  const asked: string[] = [];
  vi.mocked(forwarder.fetchWithoutAutoDecode).mockImplementation(async (url, init) => {
    const target = new URL(url);
    asked.push(target.hostname);
    return target.hostname === "inner.example.test"
      ? v1App.fetch(new Request(url, { ...init, body: sendable(init.body) }))
      : answer(target);
  });
  return asked;
}

const refusal = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json(
    { error: { message, type: "invalid_request_error", echo: speech.edit.audio } },
    { status, headers }
  );

beforeEach(() => {
  vi.mocked(resolveApiKeyAuthOutcome).mockResolvedValue({
    ok: true,
    key: { id: 1 },
    user: { id: 1, isEnabled: true, allowedModels: [] },
  } as unknown as ApiKeyAuthOutcome);
  vi.spyOn(ProxySessionGuard, "ensure").mockResolvedValue();
  vi.spyOn(ProxyRateLimitGuard, "ensure").mockResolvedValue();
  vi.spyOn(ProxyProviderResolver, "ensure").mockImplementation(async (session) => {
    session.setProvider(
      session.requestUrl.hostname === "inner.example.test" ? backend : innerGateway
    );
    return null;
  });
  vi.spyOn(ProxyProviderResolver, "pickRandomProviderWithExclusion").mockResolvedValue(null);
  vi.spyOn(ProxyMessageService, "ensureContext").mockResolvedValue();
  vi.spyOn(forwarder, "fetchWithoutAutoDecode").mockRejectedValue(new Error("Unexpected request"));
  vi.mocked(recordFailure).mockClear();
});

describe("a provider's refusal", () => {
  it("reaches the caller word for word across two gateways, with the caller's own field names", async () => {
    for (const reason of [
      "edit.after must be left out when no audio is kept after the span.",
      "input with edit.before and edit.after is at most 2,000 bytes of UTF-8, as they are read.",
      "references[0].text must be a non-empty string.",
      "The speech is too long: split the text; one that repeats itself may never end.",
    ]) {
      backendAnswers(() => refusal(400, reason));
      const response = await postSpeech();
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(JSON.parse(text).error.message).toBe(reason);
      expect(text).not.toContain(speech.edit.audio);
    }
  });

  it("names no field the caller did not send, in a body with a large value", async () => {
    // The recording makes `edit` larger than a gateway may parse; it has no `type`.
    const audio = `data:audio/wav;base64,${"A".repeat(96 * 1024)}`;
    backendAnswers(() => refusal(400, "edit.type must be an object."));
    const response = await postSpeech({ ...speech, edit: { ...speech.edit, audio } });
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe("must be an object.");
  });

  it("names the fields of a value forwarded unread that the caller sent, and nothing inside them", async () => {
    // With a recording in them, `edit` and `references` are forwarded as received. Of the object
    // the gateway knows its members' names, not what they hold; of the list, nothing.
    const audio = `data:audio/wav;base64,${"A".repeat(96 * 1024)}`;
    const held = {
      ...speech,
      edit: { ...speech.edit, audio },
      references: [{ text: "One.", audio }],
    };
    const both = "input with edit.before and edit.after is at most 2,000 bytes of UTF-8.";
    for (const [reason, read] of [
      ["edit.after must be a non-empty string.", "edit.after must be a non-empty string."],
      [both, both],
      // Not sent, past a member, or in a list: not known to be the caller's.
      ["edit.start must be a second of the take.", "must be a second of the take."],
      ["edit.audio.format must be wav.", "must be wav."],
      ["references.0.text must be a non-empty string.", "must be a non-empty string."],
      // Not host-shaped, so never removed.
      [
        "references[0].audio must be a WAV data URL.",
        "references[0].audio must be a WAV data URL.",
      ],
    ] as const) {
      const asked = backendAnswers(() => refusal(400, reason));
      const response = await postSpeech(held);
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toBe(read);
      expect(asked).toEqual(["inner.example.test", "backend.example.test"]);
    }
  });

  it("keeps hiding what the sanitizer hides for every provider", async () => {
    backendAnswers(() =>
      refusal(
        400,
        "edit.after was refused by node-7.internal.example:8443 for sk-live-0123456789abcdef."
      )
    );
    const text = await (await postSpeech()).text();
    expect(JSON.parse(text).error.message).toMatch(/^edit\.after was refused by for \S+\.$/);
    for (const hidden of ["node-7", "internal.example", "8443", "sk-live"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it.each([408, 429, 503])(
    "said with x-should-retry: false (%i) is asked once across two gateways, which say so too",
    async (status) => {
      const reason = "The service is busy; retry later.";
      const asked = backendAnswers(() => refusal(status, reason, { "x-should-retry": "false" }));
      const response = await postSpeech();
      expect(response.status).toBe(status);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect((await response.json()).error.message).toBe(reason);
      expect(asked).toEqual(["inner.example.test", "backend.example.test"]);
      // Counted once against the provider, as a retried failure is counted once.
      expect(vi.mocked(recordFailure).mock.calls.map(([id]) => id)).toEqual([2, 1]);
    }
  );

  it("without the header is asked again as before, on each gateway", async () => {
    const asked = backendAnswers(() => refusal(503, "The service is busy; retry later."));
    const response = await postSpeech();
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBeNull();
    // 2 attempts on the outer gateway, each of which is 2 on the inner one.
    expect(asked.filter((host) => host === "backend.example.test")).toHaveLength(4);
    expect(asked.filter((host) => host === "inner.example.test")).toHaveLength(2);
  });

  it("said with x-should-retry: false still moves a model on to its other provider", async () => {
    vi.mocked(ProxyProviderResolver.pickRandomProviderWithExclusion).mockImplementation(
      async (session, excluded) =>
        session.requestUrl.hostname === "inner.example.test" && !excluded.includes(spare.id)
          ? spare
          : null
    );
    const asked = backendAnswers((url) =>
      url.hostname === "spare.example.test"
        ? new Response(new Uint8Array([1, 2]), { headers: { "content-type": "audio/mpeg" } })
        : refusal(503, "The service is busy; retry later.", { "x-should-retry": "false" })
    );
    const response = await postSpeech();
    expect(response.status).toBe(200);
    expect(asked).toEqual(["inner.example.test", "backend.example.test", "spare.example.test"]);
  });

  it("of a chat request keeps its retries, and honors the header the same way", async () => {
    const chat = () =>
      send("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "Hi" }] }),
      });
    const rateLimited = (headers: Record<string, string>) =>
      Response.json({ error: { message: "Rate limit reached." } }, { status: 429, headers });
    let asked = backendAnswers(() => rateLimited({}));
    expect((await chat()).status).toBe(429);
    expect(asked.filter((host) => host === "backend.example.test")).toHaveLength(4);

    asked = backendAnswers(() => rateLimited({ "x-should-retry": "false" }));
    const told = await chat();
    expect(told.status).toBe(429);
    expect(told.headers.get("x-should-retry")).toBe("false");
    expect(asked).toEqual(["inner.example.test", "backend.example.test"]);
  });

  it("of an image upload carries its reason, and none of the upload", async () => {
    const image = new Blob([new Uint8Array(1024).fill(7)], { type: "image/png" });
    const reason = "image must be a PNG of at most 4 MB.";
    const upload = () => {
      const form = new FormData();
      form.set("model", "image-edit");
      form.set("prompt", "Add a hat.");
      form.set("image", image, "cat.png");
      return send("/v1/images/edits", { method: "POST", body: form });
    };
    backendAnswers(() => refusal(400, reason));
    const response = await upload();
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text).error.message).toBe(reason);
    expect(text).not.toContain(speech.edit.audio);
  });

  it("of a download carries its reason, and a media reply stays unread", async () => {
    const download = () => send("/v1/files/file-abc/content", { method: "GET" });
    const reason = "file-abc has expired.";
    backendAnswers(() =>
      Response.json(
        { error: { message: reason } },
        { status: 404, headers: { "content-disposition": 'attachment; filename="a.bin"' } }
      )
    );
    const told = await download();
    expect(told.status).toBe(404);
    expect((await told.json()).error.message).toBe(reason);

    let pulled = 0;
    backendAnswers(
      () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                pulled++;
                controller.enqueue(new Uint8Array(1024));
              },
            },
            { highWaterMark: 0 }
          ),
          { status: 404, headers: { "content-type": "application/octet-stream" } }
        )
    );
    const opaque = await download();
    expect(opaque.status).toBe(404);
    await opaque.text();
    expect(pulled).toBe(0);
  });
});
