import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Key } from "@/types/key";
import type { User } from "@/types/user";

// Model React's per-render cache boundary without requiring a Next server.
// Calls without a render use the actual default React implementation (no memoization).
const renderCache = new AsyncLocalStorage<Map<unknown, Map<boolean, unknown>>>();
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof React>();
  return {
    ...react,
    cacheSignal: () => (renderCache.getStore() ? AbortSignal.abort() : react.cacheSignal()),
    cache<T>(factory: (flag: boolean) => T) {
      const outsideRender = react.cache(factory);
      return (flag: boolean): T => {
        const render = renderCache.getStore();
        if (!render) return outsideRender(flag);
        let values = render.get(factory);
        if (!values) render.set(factory, (values = new Map()));
        if (!values.has(flag)) values.set(flag, factory(flag));
        return values.get(flag) as T;
      };
    },
  };
});

const mockCookies = vi.hoisted(() => vi.fn());
const mockHeaders = vi.hoisted(() => vi.fn());
const mockGetEnvConfig = vi.hoisted(() => vi.fn());
const mockValidateApiKeyAndGetUser = vi.hoisted(() => vi.fn());
const mockFindKeyList = vi.hoisted(() => vi.fn());
const mockReadSession = vi.hoisted(() => vi.fn());
const mockCookieStore = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
}));
const mockHeadersStore = vi.hoisted(() => ({
  get: vi.fn(),
}));
const loggerMock = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
}));

vi.mock("next/headers", () => ({
  cookies: mockCookies,
  headers: mockHeaders,
}));

vi.mock("@/lib/config/env.schema", () => ({
  getEnvConfig: mockGetEnvConfig,
}));

vi.mock("@/repository/key", () => ({
  validateApiKeyAndGetUser: mockValidateApiKeyAndGetUser,
  findKeyList: mockFindKeyList,
}));

vi.mock("@/lib/auth-session-store/redis-session-store", () => ({
  RedisSessionStore: class {
    read = mockReadSession;
    create = vi.fn();
    revoke = vi.fn();
    rotate = vi.fn();
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: loggerMock,
}));

vi.mock("@/lib/config/config", () => ({
  config: { auth: { adminToken: "" } },
}));

function setSessionMode(mode: "legacy" | "dual" | "opaque") {
  mockGetEnvConfig.mockReturnValue({
    SESSION_TOKEN_MODE: mode,
    ENABLE_SECURE_COOKIES: false,
  });
}

function setAuthToken(token?: string) {
  mockCookieStore.get.mockReturnValue(token ? { value: token } : undefined);
}

function toFingerprint(keyString: string): string {
  return `sha256:${crypto.createHash("sha256").update(keyString, "utf8").digest("hex")}`;
}

function buildUser(id: number): User {
  const now = new Date("2026-02-18T10:00:00.000Z");
  return {
    id,
    name: `user-${id}`,
    description: "test user",
    role: "user",
    rpm: 100,
    dailyQuota: 100,
    providerGroup: null,
    tags: [],
    createdAt: now,
    updatedAt: now,
    limit5hUsd: 0,
    limitWeeklyUsd: 0,
    limitMonthlyUsd: 0,
    limitTotalUsd: null,
    limitConcurrentSessions: 0,
    dailyResetMode: "fixed",
    dailyResetTime: "00:00",
    isEnabled: true,
    expiresAt: null,
    allowedClients: [],
    allowedModels: [],
  };
}

function buildKey(id: number, userId: number, keyString: string, canLoginWebUi = true): Key {
  const now = new Date("2026-02-18T10:00:00.000Z");
  return {
    id,
    userId,
    name: `key-${id}`,
    key: keyString,
    isEnabled: true,
    canLoginWebUi,
    limit5hUsd: null,
    limitDailyUsd: null,
    dailyResetMode: "fixed",
    dailyResetTime: "00:00",
    limitWeeklyUsd: null,
    limitMonthlyUsd: null,
    limitTotalUsd: null,
    limitConcurrentSessions: 0,
    providerGroup: null,
    cacheTtlPreference: null,
    createdAt: now,
    updatedAt: now,
  };
}

vi.mock("@/actions/model-prices", () => ({ hasPriceTable: async () => true }));
vi.mock("@/i18n/routing", () => ({ redirect: vi.fn() }));
vi.mock("@/app/[locale]/dashboard/_components/dashboard-header", () => ({
  DashboardHeader: () => null,
}));
vi.mock("@/app/[locale]/dashboard/_components/dashboard-main", () => ({
  DashboardMain: () => null,
}));
vi.mock("@/app/[locale]/dashboard/_components/webhook-migration-dialog", () => ({
  WebhookMigrationDialog: () => null,
}));
vi.mock("@/app/[locale]/dashboard/_components/dashboard-bento-sections", () => ({
  DashboardBentoSection: () => null,
}));
vi.mock("@/app/[locale]/dashboard/_components/dashboard-skeletons", () => ({
  DashboardOverviewSkeleton: () => null,
}));

function buildAuthResult(keyString: string, userId = 1) {
  return {
    user: buildUser(userId),
    key: buildKey(userId, userId, keyString),
  };
}

describe("auth dual-read session resolver", () => {
  beforeEach(() => {
    // Dynamic imports below exercise a fresh lazy session store for each case.
    vi.resetModules();
    vi.clearAllMocks();

    mockCookies.mockResolvedValue(mockCookieStore);
    mockHeaders.mockResolvedValue(mockHeadersStore);
    mockHeadersStore.get.mockReturnValue(null);
    mockCookieStore.get.mockReturnValue(undefined);

    setSessionMode("legacy");
    mockReadSession.mockResolvedValue(null);
    mockFindKeyList.mockResolvedValue([]);
    mockValidateApiKeyAndGetUser.mockResolvedValue(null);
  });

  it("shares one validation between the dashboard layout and page in the same render", async () => {
    setAuthToken("dashboard");
    const result = buildAuthResult("dashboard");
    result.user.role = "admin";
    mockValidateApiKeyAndGetUser.mockResolvedValue(result);
    const { default: DashboardLayout } = await import("@/app/[locale]/dashboard/layout");
    const { default: DashboardPage } = await import("@/app/[locale]/dashboard/page");
    const { redirect } = await import("@/i18n/routing");
    const params = Promise.resolve({ locale: "en" });

    const [layout, page] = await renderCache.run(new Map(), () =>
      Promise.all([DashboardLayout({ params, children: null }), DashboardPage({ params })])
    );
    expect(redirect).not.toHaveBeenCalled();
    expect(layout).toMatchObject({ props: { children: [{ props: { session: result } }, {}, {}] } });
    expect(page).toMatchObject({ props: { children: { props: { isAdmin: true } } } });
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
  });

  it("separates permission options and observes a changed credential within a render", async () => {
    const onlyRead = buildAuthResult("readonly");
    onlyRead.key.canLoginWebUi = false;
    setAuthToken("readonly");
    mockValidateApiKeyAndGetUser.mockImplementation(async (token: string) =>
      token === "readonly" ? onlyRead : buildAuthResult(token, 2)
    );
    const { getSession, validateSession } = await import("@/lib/auth");

    await renderCache.run(new Map(), async () => {
      const [a, b, strict] = await Promise.all([
        getSession({ allowReadOnlyAccess: true }),
        validateSession({ allowReadOnlyAccess: true }),
        getSession(),
      ]);
      expect(strict).toBeNull();
      expect(a).toEqual(onlyRead);
      expect(b).toEqual(onlyRead);
      if (!a || !b) throw new Error("Expected both read-only callers to be authenticated");
      a.user.allowedModels?.push("changed");
      a.key.createdAt.setUTCFullYear(2000);
      expect(b.user.allowedModels).toEqual([]);
      expect(b.key.createdAt.getUTCFullYear()).toBe(2026);
      expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(2);

      setAuthToken(undefined);
      mockHeadersStore.get.mockReturnValue("Bearer other-user");
      expect((await getSession())?.user.id).toBe(2);
    });
  });

  it("does not reuse a pending validation after the render's credential changes", async () => {
    setAuthToken("old-cookie");
    const old = Promise.withResolvers<{ user: User; key: Key }>();
    const started = Promise.withResolvers<void>();
    mockValidateApiKeyAndGetUser
      .mockImplementationOnce(() => {
        started.resolve();
        return old.promise;
      })
      .mockResolvedValueOnce(buildAuthResult("new-cookie", 2));
    const { getSession } = await import("@/lib/auth");

    await renderCache.run(new Map(), async () => {
      const earlier = getSession();
      await started.promise;
      setAuthToken("new-cookie");
      const later = await getSession();
      old.resolve(buildAuthResult("old-cookie"));
      expect((await earlier)?.user.id).toBe(1);
      expect(later?.user.id).toBe(2);
    });
    expect(mockValidateApiKeyAndGetUser.mock.calls).toEqual([["old-cookie"], ["new-cookie"]]);
  });

  it("revalidates in overlapping renders and outside a React render", async () => {
    setAuthToken("same-token");
    const old = Promise.withResolvers<{ user: User; key: Key }>();
    const started = Promise.withResolvers<void>();
    mockValidateApiKeyAndGetUser.mockImplementationOnce(() => {
      started.resolve();
      return old.promise;
    });
    const { getSession } = await import("@/lib/auth");

    const earlier = renderCache.run(new Map(), () => getSession());
    await started.promise;
    const [other, outsideA, outsideB] = await Promise.all([
      renderCache.run(new Map(), () => getSession()),
      getSession(),
      getSession(),
    ]);
    old.resolve(buildAuthResult("same-token"));
    expect([other, outsideA, outsideB]).toEqual([null, null, null]);
    expect((await earlier)?.user.id).toBe(1);
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(4);
  });

  it("retries a rejected validation and observes later revocation in the same render", async () => {
    setAuthToken("subject");
    const error = new Error("validation unavailable");
    mockValidateApiKeyAndGetUser
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(buildAuthResult("subject"));
    const { getSession } = await import("@/lib/auth");

    await renderCache.run(new Map(), async () => {
      const failures = await Promise.allSettled([
        getSession(),
        getSession({ allowReadOnlyAccess: false }),
      ]);
      expect(failures).toEqual([
        { status: "rejected", reason: error },
        { status: "rejected", reason: error },
      ]);
      expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
      expect((await getSession())?.user.id).toBe(1);
      await expect(getSession()).resolves.toBeNull();
      expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(3);
    });
  });

  it("shares opaque lookup without granting access if the session expires during validation", async () => {
    setSessionMode("opaque");
    setAuthToken("sid_expiring");
    const authResult = buildAuthResult("opaque-key");
    const expiresAt = Date.now() + 60_000;
    mockReadSession.mockResolvedValue({
      sessionId: "sid_expiring",
      keyFingerprint: toFingerprint(authResult.key.key),
      userId: 1,
      userRole: "user",
      createdAt: expiresAt - 60_000,
      expiresAt,
    });
    mockFindKeyList.mockResolvedValue([authResult.key]);
    const pending = Promise.withResolvers<{ user: User; key: Key }>();
    const started = Promise.withResolvers<void>();
    mockValidateApiKeyAndGetUser.mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const { getSession } = await import("@/lib/auth");
    const now = vi.spyOn(Date, "now").mockReturnValue(expiresAt - 1);
    try {
      const calls = renderCache.run(new Map(), () => Promise.all([getSession(), getSession()]));
      await started.promise;
      now.mockReturnValue(expiresAt);
      pending.resolve(authResult);
      await expect(calls).resolves.toEqual([null, null]);
      expect(mockReadSession).toHaveBeenCalledTimes(1);
      expect(mockFindKeyList).toHaveBeenCalledTimes(1);
      expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it("legacy mode keeps legacy key validation path unchanged", async () => {
    setSessionMode("legacy");
    setAuthToken("sk-legacy");
    const authResult = buildAuthResult("sk-legacy", 11);
    mockValidateApiKeyAndGetUser.mockResolvedValue(authResult);

    const { getSessionWithDualRead } = await import("@/lib/auth");
    const session = await getSessionWithDualRead();

    expect(session).toEqual(authResult);
    expect(mockReadSession).not.toHaveBeenCalled();
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledWith("sk-legacy");
  });

  it("dual mode tries opaque read first and then falls back to legacy cookie", async () => {
    setSessionMode("dual");
    setAuthToken("sk-dual");
    const authResult = buildAuthResult("sk-dual", 12);
    mockReadSession.mockResolvedValue(null);
    mockValidateApiKeyAndGetUser.mockResolvedValue(authResult);

    const { getSessionWithDualRead } = await import("@/lib/auth");
    const session = await getSessionWithDualRead();

    expect(session).toEqual(authResult);
    expect(mockReadSession).toHaveBeenCalledTimes(1);
    expect(mockReadSession).toHaveBeenCalledWith("sk-dual");
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledWith("sk-dual");
    expect(mockReadSession.mock.invocationCallOrder[0]).toBeLessThan(
      mockValidateApiKeyAndGetUser.mock.invocationCallOrder[0]
    );
  });

  it("opaque mode only reads opaque session and never falls back to legacy", async () => {
    setSessionMode("opaque");
    setAuthToken("sk-legacy-in-opaque");
    mockReadSession.mockResolvedValue(null);
    mockValidateApiKeyAndGetUser.mockResolvedValue(buildAuthResult("sk-legacy-in-opaque", 13));

    const { getSessionWithDualRead } = await import("@/lib/auth");
    const session = await getSessionWithDualRead();

    expect(session).toBeNull();
    expect(mockReadSession).toHaveBeenCalledTimes(1);
    expect(mockReadSession).toHaveBeenCalledWith("sk-legacy-in-opaque");
    expect(mockValidateApiKeyAndGetUser).not.toHaveBeenCalled();
  });

  it("returns a valid auth session when opaque session is found", async () => {
    setSessionMode("dual");
    setAuthToken("sid_opaque_found");

    const keyString = "sk-opaque-source";
    const authResult = buildAuthResult(keyString, 21);
    mockReadSession.mockResolvedValue({
      sessionId: "sid_opaque_found",
      keyFingerprint: toFingerprint(keyString),
      userId: 21,
      userRole: "user",
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });
    mockFindKeyList.mockResolvedValue([
      buildKey(1, 21, "sk-not-match"),
      buildKey(2, 21, keyString),
    ]);
    mockValidateApiKeyAndGetUser.mockResolvedValue(authResult);

    const { getSessionWithDualRead } = await import("@/lib/auth");
    const session = await getSessionWithDualRead({ allowReadOnlyAccess: true });

    expect(session).toEqual(authResult);
    expect(mockReadSession).toHaveBeenCalledWith("sid_opaque_found");
    expect(mockFindKeyList).toHaveBeenCalledWith(21);
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledWith(keyString);
  });

  it("validateSession falls back to legacy path when opaque session is missing in dual mode", async () => {
    setSessionMode("dual");
    setAuthToken("sk-dual-fallback");
    const authResult = buildAuthResult("sk-dual-fallback", 22);
    mockReadSession.mockResolvedValue(null);
    mockValidateApiKeyAndGetUser.mockResolvedValue(authResult);

    const { validateSession } = await import("@/lib/auth");
    const session = await validateSession();

    expect(session).toEqual(authResult);
    expect(mockReadSession).toHaveBeenCalledTimes(1);
    expect(mockReadSession).toHaveBeenCalledWith("sk-dual-fallback");
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledWith("sk-dual-fallback");
  });

  it("dual mode gracefully falls back to legacy when opaque session store read fails", async () => {
    setSessionMode("dual");
    setAuthToken("sk-store-error");
    const authResult = buildAuthResult("sk-store-error", 23);
    mockReadSession.mockRejectedValue(new Error("redis unavailable"));
    mockValidateApiKeyAndGetUser.mockResolvedValue(authResult);

    const { getSessionWithDualRead } = await import("@/lib/auth");
    const session = await getSessionWithDualRead();

    expect(session).toEqual(authResult);
    expect(mockReadSession).toHaveBeenCalledTimes(1);
    expect(mockValidateApiKeyAndGetUser).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      "Opaque session read failed",
      expect.objectContaining({
        error: expect.stringContaining("redis unavailable"),
      })
    );
  });
});
