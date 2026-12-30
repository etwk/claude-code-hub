import { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProxySession } from "@/app/v1/_lib/proxy/session";
import type { ReleaseConcurrentCount } from "@/lib/session-tracker";

type ProxySettingsFixture = {
  readonly enableHighConcurrencyMode: boolean;
  readonly allowNonConversationEndpointProviderFallback: boolean;
};

const boundary = vi.hoisted(() => ({
  acquireConcurrentCounts:
    vi.fn<
      (
        legacy: string | null,
        observed: string | null
      ) => Promise<ReleaseConcurrentCount | undefined>
    >(),
  releaseConcurrentCounts: vi.fn<ReleaseConcurrentCount>(),
  loadSettings: vi.fn<() => Promise<ProxySettingsFixture>>(),
  loggerWarn: vi.fn(),
  runGuards: vi.fn<(session: ProxySession) => Promise<Response | null>>(),
  send: vi.fn<(session: ProxySession) => Promise<Response>>(),
  storeSessionInfo: vi.fn<(sessionId: string, info: Record<string, unknown>) => Promise<void>>(),
  trackObservedSession: vi.fn<(sessionId: string) => Promise<void>>(),
}));

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getCachedSystemSettings: boundary.loadSettings,
}));

vi.mock("@/app/v1/_lib/proxy/guard-pipeline", () => ({
  GuardPipelineBuilder: {
    fromSession: () => ({ run: boundary.runGuards }),
  },
}));

vi.mock("@/app/v1/_lib/proxy/forwarder", () => ({
  ProxyForwarder: { send: boundary.send },
}));

vi.mock("@/lib/session-tracker", () => ({
  SessionTracker: {
    acquireConcurrentCounts: boundary.acquireConcurrentCounts,
    trackObservedSession: boundary.trackObservedSession,
  },
}));

vi.mock("@/lib/session-manager", () => ({
  SessionManager: {
    storeSessionInfo: boundary.storeSessionInfo,
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: boundary.loggerWarn,
  },
}));

vi.mock("@/lib/proxy-status-tracker", () => ({
  ProxyStatusTracker: {
    getInstance: () => ({ endRequest: vi.fn(), startRequest: vi.fn() }),
  },
}));

import { ProxyError } from "@/app/v1/_lib/proxy/errors";
import { handleProxyRequest } from "@/app/v1/_lib/proxy-handler";

function createContext(
  message: Record<string, unknown> = { model: "claude-test", messages: [] },
  path = "/v1/messages",
  signal?: AbortSignal
): Context {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  return new Context(request);
}

describe("handleProxyRequest concurrency ownership", () => {
  beforeEach(() => {
    boundary.runGuards.mockReset();
    boundary.send.mockReset();
    boundary.acquireConcurrentCounts.mockReset();
    boundary.releaseConcurrentCounts.mockReset();
    boundary.trackObservedSession.mockReset();
    boundary.storeSessionInfo.mockReset();
    boundary.loggerWarn.mockReset();
    boundary.loadSettings.mockResolvedValue({
      enableHighConcurrencyMode: false,
      allowNonConversationEndpointProviderFallback: true,
    });
    boundary.acquireConcurrentCounts.mockResolvedValue(boundary.releaseConcurrentCounts);
    boundary.releaseConcurrentCounts.mockResolvedValue(undefined);
    boundary.trackObservedSession.mockResolvedValue(undefined);
    boundary.storeSessionInfo.mockResolvedValue(undefined);
    boundary.send.mockResolvedValue(new Response("unused", { status: 200 }));
  });

  it("does not release concurrency for an early guard response before acquisition", async () => {
    boundary.runGuards.mockImplementation(async (session) => {
      session.setSessionId("session-early");
      return new Response("guard rejected", { status: 429 });
    });

    const response = await handleProxyRequest(createContext());

    expect(response.status).toBe(429);
    expect(await response.text()).toBe("guard rejected");
    expect(boundary.acquireConcurrentCounts).not.toHaveBeenCalled();
    expect(boundary.releaseConcurrentCounts).not.toHaveBeenCalled();
    expect(boundary.send).not.toHaveBeenCalled();
    expect(boundary.trackObservedSession).toHaveBeenCalledWith("session-early");
  });

  it.each(["completed", "live"] as const)(
    "does not track a %s Replay early response as a new active Session",
    async (mode) => {
      boundary.runGuards.mockImplementation(async (session) => {
        session.setSessionId("session-replay");
        return new Response("replayed", {
          status: 200,
          headers: { "x-cch-replay": mode },
        });
      });

      const response = await handleProxyRequest(createContext());

      expect(response.headers.get("x-cch-replay")).toBe(mode);
      expect(boundary.acquireConcurrentCounts).not.toHaveBeenCalled();
      expect(boundary.trackObservedSession).not.toHaveBeenCalled();
      expect(boundary.send).not.toHaveBeenCalled();
    }
  );

  it("does not track a handled warmup early response as an active Session", async () => {
    boundary.runGuards.mockImplementation(async (session) => {
      session.setSessionId("session-warmup");
      return new Response("warmed", { status: 200 });
    });

    const response = await handleProxyRequest(
      createContext({
        model: "claude-test",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Warmup",
                cache_control: { type: "ephemeral" },
              },
            ],
          },
        ],
      })
    );

    expect(response.status).toBe(200);
    expect(boundary.acquireConcurrentCounts).not.toHaveBeenCalled();
    expect(boundary.trackObservedSession).not.toHaveBeenCalled();
    expect(boundary.send).not.toHaveBeenCalled();
  });

  it("releases the acquired counters exactly once", async () => {
    boundary.runGuards.mockImplementation(async (session) => {
      session.setSessionId("session-forwarded");
      return null;
    });
    boundary.send.mockResolvedValue(new Response("forwarded", { status: 201 }));

    const response = await handleProxyRequest(createContext());

    expect(response.status).toBe(201);
    expect(await response.text()).toBe("forwarded");
    expect(boundary.acquireConcurrentCounts).toHaveBeenCalledExactlyOnceWith(
      "session-forwarded",
      "session-forwarded"
    );
    expect(boundary.releaseConcurrentCounts).toHaveBeenCalledOnce();
  });

  it.each(["/v1/messages/count_tokens", "/v1/responses/compact"])(
    "preserves the no-counter policy for %s",
    async (path) => {
      boundary.runGuards.mockImplementation(async (session) => {
        session.setSessionId("raw-session");
        return null;
      });

      const response = await handleProxyRequest(createContext({ model: "claude-test" }, path));

      expect(await response.text()).toBe("unused");
      expect(boundary.trackObservedSession).toHaveBeenCalledWith("raw-session");
      expect(boundary.acquireConcurrentCounts).not.toHaveBeenCalled();
    }
  );

  it("acquires only the legacy counter in high-concurrency mode", async () => {
    boundary.loadSettings.mockResolvedValue({
      enableHighConcurrencyMode: true,
      allowNonConversationEndpointProviderFallback: true,
    });
    boundary.runGuards.mockImplementation(async (session) => {
      session.setSessionId("legacy-only");
      return null;
    });

    const response = await handleProxyRequest(createContext());

    expect(await response.text()).toBe("unused");
    expect(boundary.acquireConcurrentCounts).toHaveBeenCalledExactlyOnceWith("legacy-only", null);
    expect(boundary.trackObservedSession).not.toHaveBeenCalled();
    expect(boundary.releaseConcurrentCounts).toHaveBeenCalledOnce();
  });

  it("keeps two concurrent streaming requests' ownership separate through cancellation and dispatch", async () => {
    boundary.runGuards.mockImplementation(async (session) => {
      session.setSessionId("shared-stream-session");
      return null;
    });
    const releaseFirst = vi.fn<ReleaseConcurrentCount>().mockResolvedValue(undefined);
    const releaseSecond = vi.fn<ReleaseConcurrentCount>().mockResolvedValue(undefined);
    boundary.acquireConcurrentCounts
      .mockResolvedValueOnce(releaseFirst)
      .mockResolvedValueOnce(releaseSecond);
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const secondUpstream = Promise.withResolvers<Response>();
    boundary.send
      .mockImplementationOnce((session) => {
        const upstream = Promise.withResolvers<Response>();
        session.clientAbortSignal?.addEventListener(
          "abort",
          () => upstream.reject(new ProxyError("Client aborted request", 499)),
          { once: true }
        );
        firstStarted.resolve();
        return upstream.promise;
      })
      .mockImplementationOnce(() => {
        secondStarted.resolve();
        return secondUpstream.promise;
      });
    const message = { model: "claude-test", messages: [], stream: true };
    const client = new AbortController();
    const first = handleProxyRequest(createContext(message, "/v1/messages", client.signal));
    await firstStarted.promise;
    const second = handleProxyRequest(createContext(message));
    await secondStarted.promise;
    expect(releaseFirst).not.toHaveBeenCalled();
    expect(releaseSecond).not.toHaveBeenCalled();

    client.abort();
    expect((await first).status).toBe(499);
    expect(releaseFirst).toHaveBeenCalledOnce();
    expect(releaseSecond).not.toHaveBeenCalled();

    secondUpstream.resolve(
      new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    );
    const response = await second;
    expect(releaseSecond).toHaveBeenCalledOnce();
    expect(await response.text()).toBe("data: [DONE]\n\n");
    expect(releaseFirst).toHaveBeenCalledOnce();
    expect(releaseSecond).toHaveBeenCalledOnce();
  });

  it("isolates observed Session persistence failures from the proxy response", async () => {
    boundary.trackObservedSession.mockRejectedValueOnce(new Error("tracker unavailable"));
    boundary.storeSessionInfo.mockRejectedValueOnce(new Error("session cache unavailable"));
    boundary.runGuards.mockImplementation(async (session) => {
      session.setSessionId("session-observed-failure");
      session.setAuthState({
        success: true,
        apiKey: "test-key",
        user: { id: 1, name: "user" },
        key: { id: 2, name: "key" },
      } as never);
      return new Response("guard response", { status: 202 });
    });

    const response = await handleProxyRequest(createContext());
    await Promise.resolve();

    expect(response.status).toBe(202);
    expect(await response.text()).toBe("guard response");
    expect(boundary.loggerWarn).toHaveBeenCalledWith(
      "[ProxyHandler] Failed to track observed session",
      expect.objectContaining({ error: "tracker unavailable" })
    );
    expect(boundary.loggerWarn).toHaveBeenCalledWith(
      "[ProxyHandler] Failed to store observed session info",
      expect.objectContaining({ error: "session cache unavailable" })
    );
  });
});
