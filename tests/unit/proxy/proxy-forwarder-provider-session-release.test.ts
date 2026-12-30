import { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProxySession } from "@/app/v1/_lib/proxy/session";

const mocks = vi.hoisted(() => ({
  releaseProviderSession: vi.fn(async (_providerId: number, _sessionId: string) => {}),
}));

vi.mock("@/lib/rate-limit/service", () => ({
  RateLimitService: {
    releaseProviderSession: mocks.releaseProviderSession,
  },
}));

vi.mock("@/lib/rate-limit", () => ({
  RateLimitService: {
    releaseProviderSession: mocks.releaseProviderSession,
  },
}));

describe("ProxyForwarder provider failure session release", () => {
  beforeEach(() => {
    mocks.releaseProviderSession.mockClear();
  });

  it("tracks baseline ownership independently for consecutive refs to one Provider", async () => {
    const session = Object.create(ProxySession.prototype) as ProxySession;

    session.recordProviderSessionRef(42, { retainOnSuccess: true });
    session.recordProviderSessionRef(42, { retainOnSuccess: false });

    expect(session.shouldRetainProviderSessionRefOnSuccess(42)).toBe(true);
    expect(session.consumeProviderSessionRef(42)).toBe(true);
    expect(session.shouldRetainProviderSessionRefOnSuccess(42)).toBe(false);
    expect(session.consumeProviderSessionRef(42)).toBe(true);
    expect(session.hasProviderSessionRef(42)).toBe(false);
  });

  it("标记供应商失败时仅释放本请求已获取的 provider session ref", async () => {
    const { ProxyForwarder } = await import("@/app/v1/_lib/proxy/forwarder");
    const forwarderInternals = ProxyForwarder as unknown as {
      markProviderFailed: (
        session: ProxySession,
        failedProviderIds: number[],
        providerId: number
      ) => void;
    };
    const consumeProviderSessionRef = vi.fn(() => true);
    const session = {
      sessionId: "sess_failed",
      consumeProviderSessionRef,
    } as unknown as ProxySession;
    const failedProviderIds: number[] = [];

    forwarderInternals.markProviderFailed(session, failedProviderIds, 42);

    expect(failedProviderIds).toEqual([42]);
    expect(consumeProviderSessionRef).toHaveBeenCalledWith(42);
    expect(mocks.releaseProviderSession).toHaveBeenCalledWith(42, "sess_failed");
  });

  it("未获取 provider session ref 的 fallback/hedge provider 不应释放 Redis membership", async () => {
    const { ProxyForwarder } = await import("@/app/v1/_lib/proxy/forwarder");
    const forwarderInternals = ProxyForwarder as unknown as {
      markProviderFailed: (
        session: ProxySession,
        failedProviderIds: number[],
        providerId: number
      ) => void;
    };
    const consumeProviderSessionRef = vi.fn(() => false);
    const session = {
      sessionId: "sess_failed",
      consumeProviderSessionRef,
    } as unknown as ProxySession;
    const failedProviderIds: number[] = [];

    forwarderInternals.markProviderFailed(session, failedProviderIds, 42);

    expect(failedProviderIds).toEqual([42]);
    expect(consumeProviderSessionRef).toHaveBeenCalledWith(42);
    expect(mocks.releaseProviderSession).not.toHaveBeenCalled();
  });

  it("endpoint resolution rollback releases only a recorded provider ref", async () => {
    const { ProxyForwarder } = await import("@/app/v1/_lib/proxy/forwarder");
    const forwarderInternals = ProxyForwarder as unknown as {
      releaseProviderSessionRef: (session: ProxySession, providerId: number) => boolean;
    };
    const consumeProviderSessionRef = vi.fn(() => true);
    const session = {
      sessionId: "sess_endpoint_failure",
      consumeProviderSessionRef,
    } as unknown as ProxySession;

    expect(forwarderInternals.releaseProviderSessionRef(session, 42)).toBe(true);
    expect(consumeProviderSessionRef).toHaveBeenCalledWith(42);
    expect(mocks.releaseProviderSession).toHaveBeenCalledWith(42, "sess_endpoint_failure");
  });

  it("重复标记同一供应商时只释放一次，避免 hedge 路径重复 ZREM", async () => {
    const { ProxyForwarder } = await import("@/app/v1/_lib/proxy/forwarder");
    const forwarderInternals = ProxyForwarder as unknown as {
      markProviderFailed: (
        session: ProxySession,
        failedProviderIds: number[],
        providerId: number
      ) => void;
    };
    const consumeProviderSessionRef = vi.fn(() => true);
    const session = {
      sessionId: "sess_failed",
      consumeProviderSessionRef,
    } as unknown as ProxySession;
    const failedProviderIds: number[] = [];

    forwarderInternals.markProviderFailed(session, failedProviderIds, 42);
    forwarderInternals.markProviderFailed(session, failedProviderIds, 42);

    expect(failedProviderIds).toEqual([42]);
    expect(consumeProviderSessionRef).toHaveBeenCalledTimes(1);
    expect(mocks.releaseProviderSession).toHaveBeenCalledTimes(1);
  });

  it("没有 sessionId 时只记录失败供应商，不触发 Redis 释放", async () => {
    const { ProxyForwarder } = await import("@/app/v1/_lib/proxy/forwarder");
    const forwarderInternals = ProxyForwarder as unknown as {
      markProviderFailed: (
        session: ProxySession,
        failedProviderIds: number[],
        providerId: number
      ) => void;
    };
    const session = { sessionId: null } as unknown as ProxySession;
    const failedProviderIds: number[] = [];

    forwarderInternals.markProviderFailed(session, failedProviderIds, 42);

    expect(failedProviderIds).toEqual([42]);
    expect(mocks.releaseProviderSession).not.toHaveBeenCalled();
  });

  it("同步 hedge 胜出 shadow session 时保留 releaseAgent cleanup 回调", async () => {
    const { ProxyForwarder } = await import("@/app/v1/_lib/proxy/forwarder");
    const forwarderInternals = ProxyForwarder as unknown as {
      syncWinningAttemptSession: (target: ProxySession, source: ProxySession) => void;
    };
    const clearResponseTimeout = vi.fn();
    const pauseResponseTimeout = vi.fn();
    const resumeResponseTimeout = vi.fn();
    const releaseAgent = vi.fn();
    const responseController = new AbortController();
    const target = Object.assign(
      await ProxySession.fromContext(new Context(new Request("https://example.com/v1/messages"))),
      {
        clearResponseTimeout: vi.fn(),
        pauseResponseTimeout: vi.fn(),
        resumeResponseTimeout: vi.fn(),
        responseController: new AbortController(),
        releaseAgent: vi.fn(),
      }
    );
    const source = Object.assign(
      await ProxySession.fromContext(
        new Context(new Request("https://shadow.example.com/v1/messages"))
      ),
      {
        clearResponseTimeout,
        pauseResponseTimeout,
        resumeResponseTimeout,
        responseController,
        releaseAgent,
      }
    );
    source.setCacheTtlResolved("5m");
    source.setContext1mApplied(true);

    forwarderInternals.syncWinningAttemptSession(target, source);

    expect(target.clearResponseTimeout).toBe(clearResponseTimeout);
    expect(target.pauseResponseTimeout).toBe(pauseResponseTimeout);
    expect(target.resumeResponseTimeout).toBe(resumeResponseTimeout);
    expect(target.responseController).toBe(responseController);
    expect(target.releaseAgent).toBe(releaseAgent);
    expect(target.getCacheTtlResolved()).toBe("5m");
    expect(target.getContext1mApplied()).toBe(true);
  });
});
