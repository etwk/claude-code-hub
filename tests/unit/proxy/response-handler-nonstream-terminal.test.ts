import { inspect } from "node:util";
import { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiAdapter } from "@/app/v1/_lib/gemini/adapter";
import { ProxyResponseHandler } from "@/app/v1/_lib/proxy/response-handler";
import { ProxySession, type MessageContext } from "@/app/v1/_lib/proxy/session";
import { emitProxyLangfuseTrace } from "@/lib/langfuse/emit-proxy-trace";
import { logger } from "@/lib/logger";
import { SessionManager } from "@/lib/session-manager";
import type { Key } from "@/types/key";
import type { Provider } from "@/types/provider";
import type { User } from "@/types/user";

type TaskOptions = { readonly abortController?: AbortController; readonly taskType?: string };
type TerminalWriterOptions = { readonly onCommitted?: () => void | Promise<void> };

const mocks = vi.hoisted(() => ({
  conditional:
    vi.fn<(id: number, details: object, options?: TerminalWriterOptions) => Promise<boolean>>(),
  durable:
    vi.fn<(id: number, details: object, options?: TerminalWriterOptions) => Promise<boolean>>(),
  recordFailure: vi.fn<(providerId: number, error: Error) => Promise<void>>(),
  recordSuccess: vi.fn(),
  endpointSuccess: vi.fn(),
  endpointFailure: vi.fn(),
  tasks: Array.from<Promise<void>>([]),
  trackerEnd: vi.fn(),
  charge: vi.fn(),
}));

const replayControl = vi.hoisted(() => {
  const state = { enabled: false, terminal: false };
  const spool = {
    observe: vi.fn(),
    completeAfterBilling: vi.fn(async () => {
      state.terminal = true;
    }),
    abort: vi.fn(async () => {
      state.terminal = true;
    }),
  };
  Object.defineProperty(spool, "isTerminal", {
    get: () => state.terminal,
  });
  return {
    state,
    spool,
    create: vi.fn(() => (state.enabled ? spool : null)),
    abortOwnership: vi.fn(async () => undefined),
    releaseOwnership: vi.fn(),
  };
});

vi.mock("@/app/v1/_lib/proxy/response-fixer", () => ({
  ResponseFixer: { process: async (_session: ProxySession, response: Response) => response },
}));
vi.mock("@/lib/async-task-manager", () => ({
  AsyncTaskManager: {
    cancel: vi.fn(),
    cleanup: vi.fn(),
    register: (
      _id: string,
      factory: (signal: AbortSignal) => Promise<void>,
      options: string | TaskOptions = "unknown"
    ) => {
      const controller =
        typeof options === "object" && options.abortController
          ? options.abortController
          : new AbortController();
      const task = Promise.resolve().then(() => factory(controller.signal));
      mocks.tasks.push(task);
      return controller;
    },
    touch: vi.fn(() => true),
  },
}));
vi.mock("@/lib/circuit-breaker", () => ({
  recordFailure: mocks.recordFailure,
  recordSuccess: mocks.recordSuccess,
}));
vi.mock("@/lib/endpoint-circuit-breaker", () => ({
  recordEndpointSuccess: mocks.endpointSuccess,
  recordEndpointFailure: mocks.endpointFailure,
}));
vi.mock("@/lib/config/system-settings-cache", () => ({
  getCachedSystemSettings: vi.fn(async () => ({ billNonSuccessfulRequests: false })),
}));
vi.mock("@/lib/langfuse/emit-proxy-trace", () => ({ emitProxyLangfuseTrace: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: vi.fn(),
  },
}));
vi.mock("@/lib/proxy-status-tracker", () => ({
  ProxyStatusTracker: { getInstance: () => ({ endRequest: mocks.trackerEnd }) },
}));
vi.mock("@/app/v1/_lib/proxy/replay/replay-spool", () => ({
  abortReplayOwnership: replayControl.abortOwnership,
  createReplaySpoolIfOwner: replayControl.create,
  releaseReplayOwnership: replayControl.releaseOwnership,
}));
vi.mock("@/repository/message", () => ({
  addMessageRequestHedgeLoserCost: vi.fn(),
  updateMessageRequestCostWithBreakdown: mocks.charge,
  updateMessageRequestDetails: vi.fn(),
  updateMessageRequestDetailsDurably: mocks.durable,
  updateMessageRequestDetailsIfUnfinalized: mocks.conditional,
  updateMessageRequestDuration: vi.fn(),
  updateMessageRequestWinnerCost: vi.fn(),
}));

const CREATED_AT = new Date(0);
const USER = {
  createdAt: CREATED_AT,
  dailyQuota: null,
  dailyResetMode: "fixed",
  dailyResetTime: "00:00",
  description: "terminal test user",
  id: 11,
  isEnabled: true,
  limit5hResetMode: "fixed",
  name: "terminal-user",
  providerGroup: null,
  role: "user",
  rpm: null,
  updatedAt: CREATED_AT,
} satisfies User;
const KEY = {
  cacheTtlPreference: null,
  canLoginWebUi: false,
  createdAt: CREATED_AT,
  dailyResetMode: "fixed",
  dailyResetTime: "00:00",
  id: 12,
  isEnabled: true,
  key: "sk-terminal",
  limit5hResetMode: "fixed",
  limit5hUsd: null,
  limitConcurrentSessions: 0,
  limitDailyUsd: null,
  limitMonthlyUsd: null,
  limitWeeklyUsd: null,
  name: "terminal-key",
  providerGroup: null,
  updatedAt: CREATED_AT,
  userId: USER.id,
} satisfies Key;
const MESSAGE = {
  apiKey: KEY.key,
  createdAt: CREATED_AT,
  id: 41,
  key: KEY,
  user: USER,
} satisfies MessageContext;

function createProvider(providerType: Provider["providerType"] = "claude"): Provider {
  return {
    activeTimeEnd: null,
    activeTimeStart: null,
    allowedClients: [],
    allowedModels: null,
    anthropicAdaptiveThinking: null,
    anthropicMaxTokensPreference: null,
    anthropicThinkingBudgetPreference: null,
    blockedClients: [],
    cacheTtlPreference: null,
    cc: 0,
    circuitBreakerFailureThreshold: 5,
    circuitBreakerHalfOpenSuccessThreshold: 2,
    circuitBreakerOpenDuration: 1_800_000,
    codexImageGenerationPreference: null,
    codexParallelToolCallsPreference: null,
    codexReasoningEffortPreference: null,
    codexReasoningSummaryPreference: null,
    codexServiceTierPreference: null,
    codexTextVerbosityPreference: null,
    context1mPreference: null,
    costMultiplier: 1,
    createdAt: CREATED_AT,
    customHeaders: null,
    dailyResetMode: "fixed",
    dailyResetTime: "00:00",
    disableSessionReuse: false,
    faviconUrl: null,
    firstByteTimeoutStreamingMs: 0,
    geminiGoogleSearchPreference: null,
    groupPriorities: null,
    groupTag: null,
    id: 7,
    isEnabled: true,
    key: "provider-key",
    limit5hResetMode: "fixed",
    limit5hUsd: null,
    limitConcurrentSessions: 0,
    limitDailyUsd: null,
    limitMonthlyUsd: null,
    limitTotalUsd: null,
    limitWeeklyUsd: null,
    maxRetryAttempts: null,
    mcpPassthroughType: "none",
    mcpPassthroughUrl: null,
    modelRedirects: null,
    name: "nonstream-terminal-provider",
    preserveClientIp: false,
    priority: 1,
    providerType,
    providerVendorId: null,
    proxyFallbackToDirect: false,
    proxyUrl: null,
    requestTimeoutNonStreamingMs: 0,
    rpd: 0,
    rpm: 0,
    streamingIdleTimeoutMs: 0,
    swapCacheTtlBilling: false,
    totalCostResetAt: null,
    tpm: 0,
    updatedAt: CREATED_AT,
    url: "https://provider.test",
    websiteUrl: null,
    weight: 1,
  } satisfies Provider;
}

async function createSession(
  releaseAgent: () => void,
  options: { stream?: boolean; providerType?: Provider["providerType"] } = {}
): Promise<ProxySession> {
  const request = new Request("https://hub.test/v1/messages", {
    body: JSON.stringify({ messages: [], stream: options.stream ?? false }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  const session = await ProxySession.fromContext(new Context(request));
  session.setProvider(createProvider(options.providerType));
  session.setMessageContext(MESSAGE);
  Object.defineProperty(session, "releaseAgent", { value: releaseAgent, writable: true });
  return session;
}

async function speechSession(stream: boolean, fields: Record<string, unknown> = {}) {
  const request = new Request("https://hub.test/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "tts",
      input: "音\u{20000}e\u0301 ",
      voice: "test",
      instructions: "slowly",
      stream,
      ...fields,
    }),
  });
  const session = await ProxySession.fromContext(new Context(request));
  session.setProvider(createProvider("openai-compatible"));
  session.setMessageContext(MESSAGE);
  session.binaryResponseAttempt = {
    endpointId: 17,
    endpointUrl: "https://provider.test",
    attemptNumber: 1,
    retry: false,
    failover: false,
  };
  vi.spyOn(session, "getResolvedPricingByBillingSource").mockResolvedValue({
    resolvedModelName: "tts",
    resolvedPricingProviderKey: "test",
    source: "local_manual",
    priceData: { input_cost_per_character: 0.00002 },
  });
  return session;
}

async function settleTasks(): Promise<PromiseSettledResult<void>[]> {
  const settlements = Array.from<PromiseSettledResult<void>>([]);
  while (mocks.tasks.length > 0) {
    settlements.push(...(await Promise.allSettled(mocks.tasks.splice(0, mocks.tasks.length))));
  }
  return settlements;
}

describe("ProxyResponseHandler.dispatch nonstream terminal behavior", () => {
  beforeEach(() => {
    mocks.tasks.length = 0;
    vi.clearAllMocks();
    mocks.conditional.mockImplementation(async (_id, _details, options) => {
      try {
        const result = options?.onCommitted?.();
        if (result) void Promise.resolve(result).catch(() => undefined);
      } catch {
        // Test mock mirrors the repository's commit-observer boundary.
      }
      return true;
    });
    mocks.durable.mockImplementation(async (_id, _details, options) => {
      try {
        const result = options?.onCommitted?.();
        if (result) void Promise.resolve(result).catch(() => undefined);
      } catch {
        // Test mock mirrors the repository's commit-observer boundary.
      }
      return true;
    });
    mocks.recordFailure.mockResolvedValue(undefined);
    replayControl.state.enabled = false;
    replayControl.state.terminal = false;
  });

  it.each(["audio/mpeg", "audio/pcm;rate=24000", "application/x-wav"])(
    "preserves %s bytes and charges only input code points at EOF",
    async (type) => {
      const session = await speechSession(type.startsWith("audio/pcm"));
      const source = new TransformStream<Uint8Array, Uint8Array>();
      const writer = source.writable.getWriter();
      const upstream = new Response(source.readable, { headers: { "content-type": type } });
      const response = await ProxyResponseHandler.dispatch(session, upstream);
      const reader = response.body!.getReader();
      const bytes = new Uint8Array([0xff, 0x80, 0, 0x0d]);
      await writer.write(bytes);
      expect((await reader.read()).value).toEqual(bytes);
      expect(mocks.charge).not.toHaveBeenCalled();
      expect(mocks.recordSuccess).not.toHaveBeenCalled();
      expect(mocks.endpointSuccess).not.toHaveBeenCalled();
      await writer.close();
      expect((await reader.read()).done).toBe(true);
      await settleTasks();
      await vi.waitFor(() => expect(mocks.recordSuccess).toHaveBeenCalledExactlyOnceWith(7));
      expect(mocks.endpointSuccess).toHaveBeenCalledExactlyOnceWith(17);
      expect(mocks.charge).toHaveBeenCalledExactlyOnceWith(
        41,
        expect.anything(),
        expect.objectContaining({ total: "0.0001" })
      );
      expect(mocks.durable).toHaveBeenCalledWith(
        41,
        expect.objectContaining({ statusCode: 200 }),
        expect.anything()
      );
      expect(replayControl.create).not.toHaveBeenCalled();
    }
  );

  it("bills word-timestamp JSON like audio without logging or storing the reply", async () => {
    const session = await speechSession(false, { timestamp_granularities: ["word"] });
    session.sessionId = "speech-words";
    expect(session.shouldPersistSessionDebugArtifacts()).toBe(true);
    const stores = [
      vi.spyOn(SessionManager, "storeSessionResponseBodySet").mockResolvedValue(undefined),
      vi.spyOn(SessionManager, "storeSessionResponsePhaseSnapshot").mockResolvedValue(undefined),
    ];
    const usage = vi.spyOn(SessionManager, "updateSessionUsage").mockResolvedValue(undefined);
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const writer = source.writable.getWriter();
    const response = await ProxyResponseHandler.dispatch(
      session,
      new Response(source.readable, { headers: { "content-type": "application/json" } })
    );
    const reader = response.body!.getReader();
    const reply = new TextEncoder().encode(
      '{"audio":"UklGRiQAAABXQVZF","media_type":"audio/wav","words":[{"text":"Quokka","start":0.04,"end":0.31}]}'
    );
    await writer.write(reply);
    expect((await reader.read()).value).toEqual(reply);
    expect(mocks.charge).not.toHaveBeenCalled();
    await writer.close();
    expect((await reader.read()).done).toBe(true);
    await settleTasks();

    await vi.waitFor(() => expect(mocks.recordSuccess).toHaveBeenCalledExactlyOnceWith(7));
    expect(mocks.charge).toHaveBeenCalledExactlyOnceWith(
      41,
      expect.anything(),
      expect.objectContaining({ total: "0.0001" })
    );
    expect(usage).toHaveBeenCalledWith(
      "speech-words",
      expect.objectContaining({ status: "completed" })
    );
    expect(mocks.durable).toHaveBeenCalledWith(
      41,
      expect.objectContaining({ statusCode: 200 }),
      expect.anything()
    );
    expect(emitProxyLangfuseTrace).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ responseText: "" })
    );
    for (const store of stores) expect(store).not.toHaveBeenCalled();
    expect(replayControl.create).not.toHaveBeenCalled();
    const recorders = [
      ...Object.values(logger),
      ...Object.values(mocks),
      usage,
      emitProxyLangfuseTrace,
    ];
    const recorded = inspect(
      recorders.filter(vi.isMockFunction).map((recorder) => recorder.mock.calls),
      { depth: 8 }
    );
    expect(recorded).toContain("speech-words");
    expect(recorded).not.toMatch(/UklGRiQAAABXQVZF|Quokka/);
  });

  it("only moves a speech session to its fallback after nonempty EOF", async () => {
    const session = await speechSession(true);
    const bind = vi
      .spyOn(SessionManager, "updateSessionBindingSmart")
      .mockResolvedValue({ updated: true, reason: "bound" });
    const update = vi.spyOn(SessionManager, "updateSessionProvider").mockResolvedValue(undefined);
    vi.spyOn(SessionManager, "updateSessionUsage").mockResolvedValue(undefined);
    session.sessionId = "speech-failover";
    session.setSessionBindingAllowed(true);
    session.binaryResponseAttempt = {
      endpointId: 17,
      endpointUrl: "https://provider.test",
      attemptNumber: 1,
      retry: true,
      failover: true,
    };
    const upstream = new Response(new Uint8Array([0x41, 0x80]), {
      headers: { "content-type": "audio/pcm" },
    });
    const response = await ProxyResponseHandler.dispatch(session, upstream);
    expect(bind).not.toHaveBeenCalled();
    await response.arrayBuffer();
    await settleTasks();
    await vi.waitFor(() =>
      expect(bind).toHaveBeenCalledExactlyOnceWith("speech-failover", 7, 1, false, true, null)
    );
    expect(update).toHaveBeenCalledWith(
      "speech-failover",
      expect.objectContaining({ providerId: 7 })
    );
  });

  it.each([false, true])(
    "charges cancellation only after downstream delivery: %s",
    async (read) => {
      const session = await speechSession(true);
      const source = new TransformStream<Uint8Array, Uint8Array>();
      const writer = source.writable.getWriter();
      const response = await ProxyResponseHandler.dispatch(
        session,
        new Response(source.readable, { headers: { "content-type": "audio/pcm" } })
      );
      const reader = response.body!.getReader();
      await writer.write(new Uint8Array([0x80, 0x11]));
      if (read) await reader.read();
      await reader.cancel();
      await settleTasks();
      expect(mocks.charge).toHaveBeenCalledTimes(read ? 1 : 0);
      expect(mocks.recordFailure).not.toHaveBeenCalled();
      expect(mocks.endpointFailure).not.toHaveBeenCalled();
      expect(mocks.recordSuccess).not.toHaveBeenCalled();
      expect(mocks.endpointSuccess).not.toHaveBeenCalled();
      expect(mocks.durable).toHaveBeenCalledWith(
        41,
        expect.objectContaining({ statusCode: 499 }),
        expect.anything()
      );
    }
  );

  it("does not penalize the provider when the speech consumer stalls", async () => {
    const session = await speechSession(true);
    vi.useFakeTimers();
    try {
      const response = await ProxyResponseHandler.dispatch(
        session,
        new Response(new Uint8Array([0x41, 0x80]), { headers: { "content-type": "audio/pcm" } })
      );
      await vi.advanceTimersByTimeAsync(60_001);
      await expect(response.arrayBuffer()).rejects.toThrow(/not consumed/);
      await settleTasks();
      expect(mocks.durable).toHaveBeenCalledWith(
        41,
        expect.objectContaining({ statusCode: 499 }),
        expect.anything()
      );
      expect(mocks.charge).not.toHaveBeenCalled();
      expect(mocks.recordFailure).not.toHaveBeenCalled();
      expect(mocks.endpointFailure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["empty", "truncated", "error"])("does not charge for %s speech", async (mode) => {
    const session = await speechSession(true);
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const writer = source.writable.getWriter();
    const upstream =
      mode === "error"
        ? Response.json({ error: { message: "invalid voice" } }, { status: 400 })
        : new Response(source.readable, { headers: { "content-type": "audio/pcm" } });
    const response = await ProxyResponseHandler.dispatch(session, upstream);
    const reader = response.body!.getReader();
    if (mode === "empty") await writer.close();
    if (mode === "truncated") await writer.write(new Uint8Array([0x80, 0x11]));
    await reader.read();
    if (mode === "truncated") await writer.abort(new Error("disconnected"));
    await settleTasks();
    if (mode === "empty" || mode === "truncated") {
      await vi.waitFor(() =>
        expect(mocks.recordFailure).toHaveBeenCalledExactlyOnceWith(7, expect.any(Error))
      );
      expect(mocks.endpointFailure).toHaveBeenCalledExactlyOnceWith(17, expect.any(Error));
    }
    expect(mocks.recordSuccess).not.toHaveBeenCalled();
    expect(mocks.endpointSuccess).not.toHaveBeenCalled();
    expect(mocks.charge).not.toHaveBeenCalled();
    expect(mocks.durable).toHaveBeenCalledWith(
      41,
      expect.objectContaining({
        statusCode: mode === "error" ? 400 : 502,
      }),
      expect.anything()
    );
  });

  it("uses conditional persistence before recording a nonstream provider failure", async () => {
    mocks.durable.mockRejectedValueOnce(new Error("primary unavailable"));
    const releaseAgent = vi.fn();
    const session = await createSession(releaseAgent);

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response('{"error":{"message":"unavailable"}}', {
        status: 503,
        headers: { "content-type": "application/json" },
      })
    );
    await returned.text();
    const settlements = await settleTasks();

    expect(settlements.every(({ status }) => status === "fulfilled")).toBe(true);
    expect(mocks.conditional).toHaveBeenCalledWith(
      41,
      expect.objectContaining({ durationMs: expect.any(Number), statusCode: 503 }),
      expect.objectContaining({ onCommitted: expect.any(Function) })
    );
    expect(mocks.recordFailure).toHaveBeenCalledWith(7, expect.any(Error));
    expect(mocks.conditional.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.recordFailure.mock.invocationCallOrder[0]
    );
    expect(releaseAgent).toHaveBeenCalledOnce();
  });

  it("rejects the managed task without mutating the circuit when both writes fail", async () => {
    mocks.durable.mockRejectedValueOnce(new Error("primary unavailable"));
    mocks.conditional.mockRejectedValueOnce(new Error("fallback unavailable"));
    const releaseAgent = vi.fn();
    const session = await createSession(releaseAgent);

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response('{"error":{"message":"unavailable"}}', {
        status: 503,
        headers: { "content-type": "application/json" },
      })
    );
    await returned.text();
    const settlements = await settleTasks();

    expect(settlements.some(({ status }) => status === "rejected")).toBe(true);
    expect(mocks.recordFailure).not.toHaveBeenCalled();
    expect(mocks.trackerEnd).toHaveBeenCalledWith(USER.id, MESSAGE.id);
    expect(releaseAgent).toHaveBeenCalledOnce();
  });

  it("stream 请求收到成功 JSON 时，在 durable terminal commit 后缓存客户端 body", async () => {
    replayControl.state.enabled = true;
    const releaseAgent = vi.fn();
    const session = await createSession(releaseAgent, { stream: true });
    const body = '{"id":"resp_1","status":"completed"}';

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response(body, {
        headers: {
          "content-type": "application/json",
          "x-provider-request-id": "req-1",
        },
      })
    );
    await expect(returned.text()).resolves.toBe(body);
    const settlements = await settleTasks();

    expect(settlements.every(({ status }) => status === "fulfilled")).toBe(true);
    expect(replayControl.create).toHaveBeenCalledWith(session, expect.any(Response), "buffered");
    expect(replayControl.spool.observe).toHaveBeenCalledOnce();
    const observed = replayControl.spool.observe.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(observed)).toBe(body);
    expect(replayControl.spool.completeAfterBilling).toHaveBeenCalledWith(MESSAGE.id);
    expect(mocks.durable.mock.invocationCallOrder[0]).toBeLessThan(
      replayControl.spool.completeAfterBilling.mock.invocationCallOrder[0]
    );
    expect(replayControl.spool.abort).not.toHaveBeenCalled();
  });

  it.each(["application/json", "application/problem+json; charset=utf-8"])(
    "声明为 %s 的 malformed body 不得 completed Replay",
    async (contentType) => {
      replayControl.state.enabled = true;
      const session = await createSession(vi.fn(), { stream: true });
      const body = '{"id":"truncated"';

      const returned = await ProxyResponseHandler.dispatch(
        session,
        new Response(body, { headers: { "content-type": contentType } })
      );
      await expect(returned.text()).resolves.toBe(body);
      await settleTasks();

      expect(replayControl.spool.observe).not.toHaveBeenCalled();
      expect(replayControl.spool.completeAfterBilling).not.toHaveBeenCalled();
      expect(replayControl.spool.abort).toHaveBeenCalledWith("non_stream_malformed_json");
    }
  );

  it("非 JSON buffered body 不做 JSON parse，可正常 completed Replay", async () => {
    replayControl.state.enabled = true;
    const session = await createSession(vi.fn(), { stream: true });
    const body = "{not-json";

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response(body, { headers: { "content-type": "text/plain" } })
    );
    await expect(returned.text()).resolves.toBe(body);
    await settleTasks();

    expect(replayControl.spool.observe).toHaveBeenCalledOnce();
    expect(replayControl.spool.completeAfterBilling).toHaveBeenCalledWith(MESSAGE.id);
    expect(replayControl.spool.abort).not.toHaveBeenCalled();
  });

  it("terminal persistence 全部失败时 abort buffered Replay，绝不 completed", async () => {
    replayControl.state.enabled = true;
    mocks.durable.mockRejectedValueOnce(new Error("primary unavailable"));
    mocks.conditional.mockRejectedValueOnce(new Error("fallback unavailable"));
    const session = await createSession(vi.fn(), { stream: true });

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      })
    );
    await returned.text();
    const settlements = await settleTasks();

    expect(settlements.some(({ status }) => status === "rejected")).toBe(true);
    expect(replayControl.spool.completeAfterBilling).not.toHaveBeenCalled();
    expect(replayControl.spool.abort).toHaveBeenCalledWith("non_stream_finalize_error");
  });

  it("Gemini 转换路径缓存转换后的客户端 body，而不是 upstream body", async () => {
    replayControl.state.enabled = true;
    const session = await createSession(vi.fn(), { stream: true, providerType: "gemini" });
    session.setOriginalFormat("claude");
    const upstreamBody =
      '{"candidates":[{"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP","index":0}],"modelVersion":"gemini-2.5-flash"}';

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response(upstreamBody, {
        headers: { "content-type": "application/json" },
      })
    );
    const returnedBody = await returned.text();
    await settleTasks();

    expect(returned.headers.get("content-type")).toContain("application/json");

    const observed = replayControl.spool.observe.mock.calls[0]?.[0] as Uint8Array;
    const observedBody = new TextDecoder().decode(observed);
    expect(observedBody).toBe(returnedBody);
    expect(observedBody).not.toBe(upstreamBody);
    expect(JSON.parse(observedBody)).toMatchObject({
      object: "chat.completion",
      model: "gemini-2.5-flash",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "hello" },
          finish_reason: "stop",
        },
      ],
    });
    expect(replayControl.spool.completeAfterBilling).toHaveBeenCalledWith(MESSAGE.id);
  });

  it("Gemini 转换失败时返回原响应，但 abort Replay ownership 且不创建缓存", async () => {
    replayControl.state.enabled = true;
    const session = await createSession(vi.fn(), { stream: true, providerType: "gemini" });
    session.setOriginalFormat("claude");
    const upstreamBody = '{"candidates":[]}';
    vi.spyOn(GeminiAdapter, "transformResponse").mockImplementationOnce(() => {
      throw new Error("transform failed");
    });

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response(upstreamBody, {
        headers: { "content-type": "application/json" },
      })
    );
    await expect(returned.text()).resolves.toBe(upstreamBody);
    await settleTasks();

    expect(replayControl.abortOwnership).toHaveBeenCalledWith(
      session,
      "non_stream_transform_error"
    );
    expect(replayControl.create).not.toHaveBeenCalled();
    expect(replayControl.spool.observe).not.toHaveBeenCalled();
    expect(replayControl.spool.completeAfterBilling).not.toHaveBeenCalled();
  });

  it("Gemini passthrough 路径缓存未转换的客户端 body", async () => {
    replayControl.state.enabled = true;
    const session = await createSession(vi.fn(), { stream: true, providerType: "gemini" });
    session.setOriginalFormat("gemini");
    const upstreamBody =
      '{"candidates":[{"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP","index":0}],"modelVersion":"gemini-2.5-flash"}';

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response(upstreamBody, {
        headers: { "content-type": "application/json" },
      })
    );
    await expect(returned.text()).resolves.toBe(upstreamBody);
    await settleTasks();

    const observed = replayControl.spool.observe.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(observed)).toBe(upstreamBody);
    expect(replayControl.spool.completeAfterBilling).toHaveBeenCalledWith(MESSAGE.id);
  });

  it("Gemini passthrough 的 malformed JSON 会 abort Replay 且不发布 chunks", async () => {
    replayControl.state.enabled = true;
    const session = await createSession(vi.fn(), { stream: true, providerType: "gemini" });
    session.setOriginalFormat("gemini");
    const upstreamBody = '{"candidates":[';

    const returned = await ProxyResponseHandler.dispatch(
      session,
      new Response(upstreamBody, { headers: { "content-type": "application/json" } })
    );
    await expect(returned.text()).resolves.toBe(upstreamBody);
    await settleTasks();

    expect(replayControl.spool.observe).not.toHaveBeenCalled();
    expect(replayControl.spool.completeAfterBilling).not.toHaveBeenCalled();
    expect(replayControl.spool.abort).toHaveBeenCalledWith("non_stream_malformed_json");
  });
});
