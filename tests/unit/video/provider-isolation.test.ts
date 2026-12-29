import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProxyProviderResolver } from "@/app/v1/_lib/proxy/provider-selector";
import { ProxySession } from "@/app/v1/_lib/proxy/session";
import { jobConfigConflict } from "@/app/v1/_lib/video/config";
import type { Key } from "@/types/key";
import type { Provider } from "@/types/provider";

const mocks = vi.hoisted(() => ({
  all: vi.fn(),
  find: vi.fn(),
  clear: vi.fn(),
  snapshot: vi.fn(),
  lookup: vi.fn(),
}));
vi.mock("@/repository/provider", () => ({
  findAllProviders: mocks.all,
  findProviderById: mocks.find,
}));
vi.mock("@/repository/provider-groups", () => ({ getGroupCostMultiplier: async () => 1 }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "UTC" }));
vi.mock("@/lib/circuit-breaker", () => ({
  isCircuitOpen: async () => false,
  getCircuitState: () => "closed",
}));
vi.mock("@/lib/session-manager", () => ({
  SessionManager: {
    getSessionBindingSnapshot: mocks.snapshot,
    clearSessionProvider: mocks.clear,
  },
}));
vi.mock("@/lib/rate-limit", () => ({
  RateLimitService: {
    checkCostLimitsWithLease: async () => ({ allowed: true }),
    checkTotalCostLimit: async () => ({ allowed: true }),
    checkAndTrackProviderSession: async () => ({ allowed: true, count: 1 }),
  },
}));
vi.mock("@/lib/system-settings/proxy-runtime", () => ({
  getProxyRuntimeSettings: async () => ({ affinityIgnoreClientSessionId: false }),
  isCacheEffectivenessEnabled: () => false,
}));
vi.mock("@/app/v1/_lib/proxy/affinity/config", () => ({
  isAffinityRoutingEnabledWith: () => true,
}));
vi.mock("@/app/v1/_lib/proxy/affinity/affinity-store", () => ({
  getAffinityStore: () => ({ lookup: mocks.lookup }),
}));

const videoModel = "example-video";
const dedicated = {
  id: 8,
  name: "dedicated",
  isEnabled: true,
  priority: 1,
  providerType: "openai-compatible",
  groupTag: null,
  weight: 1,
  costMultiplier: 1,
  allowedModels: null,
} as Provider;
const ordinary = { ...dedicated, name: "chat", id: 9, priority: 2 };

function context(path: string): Context {
  const raw = new Request(`https://example.invalid${path}`, { method: "POST", body: "unread" });
  return { req: { raw, url: raw.url, method: raw.method } } as Context;
}

function session(model: string | null = "chat"): ProxySession {
  const current = ProxySession.forAccessCheck(context("/v1/chat/completions"), model ?? "");
  current.originalFormat = "openai";
  current.request.model = model;
  current.request.message = { model, messages: [{ role: "user", content: "sample" }] };
  current.setAuthState({ success: true, key: { id: 3 } as Key, user: null, apiKey: null });
  return current;
}

beforeEach(() => {
  vi.stubEnv("VIDEO_PROVIDER_ID", "8");
  vi.stubEnv("VIDEO_MODEL_ID", videoModel);
  mocks.all.mockResolvedValue([dedicated, ordinary]);
  mocks.find.mockResolvedValue(dedicated);
  mocks.lookup.mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("ordinary proxy isolation", () => {
  it.each(["chat", null])(
    "excludes the higher-priority dedicated provider for %s",
    async (model) => {
      const current = session(model);
      expect(await ProxyProviderResolver.ensure(current)).toBeNull();
      expect(current.provider?.id).toBe(ordinary.id);
      expect(
        await ProxyProviderResolver.pickRandomProviderWithExclusion(current, [ordinary.id])
      ).toBeNull();
      expect(await ProxyProviderResolver.pickDiscoveryProviders(current, 2)).toEqual([ordinary]);
    }
  );

  it("keeps type-only selection off the dedicated provider", async () => {
    const result = await ProxyProviderResolver.selectProviderByType(null, "openai-compatible");
    expect(result.provider?.id).toBe(ordinary.id);
  });

  it("discards a stale explicit binding even when there is no model to filter on", async () => {
    const current = session(null);
    current.setSessionId("bound");
    vi.spyOn(current, "shouldReuseProvider").mockReturnValue(true);
    mocks.snapshot.mockResolvedValue({
      status: "ok",
      snapshot: { providerId: dedicated.id, generation: "1" },
    });
    expect(await ProxyProviderResolver.ensure(current)).toBeNull();
    expect(current.provider?.id).toBe(ordinary.id);
    expect(mocks.clear).toHaveBeenCalledWith("bound", dedicated.id, 3);
  });

  it("rejects a video provider nominated by prefix affinity", async () => {
    mocks.lookup.mockResolvedValue({
      generation: "2",
      identityFp: "root",
      hint: { providerId: dedicated.id, matchedFp: "sample", matchedIndex: 0 },
    });
    const current = session();
    expect(await ProxyProviderResolver.ensure(current)).toBeNull();
    expect(mocks.find).toHaveBeenCalledWith(dedicated.id);
    expect(current.provider?.id).toBe(ordinary.id);
    expect(current.affinity?.nominatedProviderId).toBeNull();
  });

  it.each([
    [videoModel, videoModel],
    [videoModel, "chat"],
    ["chat", videoModel],
    ["chat", ` ${videoModel.toUpperCase()} `],
  ])(
    "rejects video identities before sticky or fallback selection (%s → %s)",
    async (original, routed) => {
      const current = session(original);
      current.setOriginalModel(original);
      current.request.model = routed;
      current.captureRoutingModel();
      current.setSessionId("bound");
      vi.spyOn(current, "shouldReuseProvider").mockReturnValue(true);
      expect((await ProxyProviderResolver.ensure(current))?.status).toBe(400);
      expect(mocks.snapshot).not.toHaveBeenCalled();
      expect(mocks.lookup).not.toHaveBeenCalled();
      expect(await ProxyProviderResolver.pickDiscoveryProviders(current, 2)).toEqual([]);
      expect(current.provider).toBeNull();
    }
  );

  it.each(["/v1/%76ideos", "/v1/videos%2Fjob", "/v1/models/%65xample-video/"])(
    "blocks alternate reserved paths before ordinary body parsing: %s",
    async (path) => {
      const c = context(path);
      await expect(ProxySession.fromContext(c)).rejects.toThrow("Invalid video endpoint");
      expect(c.req.raw.bodyUsed).toBe(false);
    }
  );

  it("reserves each identity independently during partial configuration", async () => {
    vi.stubEnv("VIDEO_MODEL_ID", undefined);
    expect(await ProxyProviderResolver.pickDiscoveryProviders(session(), 2)).toEqual([ordinary]);
    vi.stubEnv("VIDEO_PROVIDER_ID", undefined);
    vi.stubEnv("VIDEO_MODEL_ID", videoModel);
    expect(await ProxyProviderResolver.pickDiscoveryProviders(session(videoModel), 2)).toEqual([]);
  });

  it("leaves ordinary provider selection unchanged when disabled", async () => {
    vi.stubEnv("VIDEO_PROVIDER_ID", undefined);
    vi.stubEnv("VIDEO_MODEL_ID", undefined);
    expect(await ProxyProviderResolver.pickDiscoveryProviders(session(videoModel), 2)).toEqual([
      dedicated,
      ordinary,
    ]);
  });
});

describe("music provider isolation", () => {
  const musicModel = "example-music";
  const music = { ...dedicated, id: 10, name: "music", priority: 0 };

  beforeEach(() => {
    vi.stubEnv("MUSIC_PROVIDER_ID", "10");
    vi.stubEnv("MUSIC_MODEL_ID", musicModel);
    mocks.all.mockResolvedValue([music, dedicated, ordinary]);
    mocks.find.mockImplementation(async (id: number) => (id === music.id ? music : dedicated));
  });

  it("keeps ordinary traffic off the music provider, even when it ranks first", async () => {
    const current = session();
    expect(await ProxyProviderResolver.ensure(current)).toBeNull();
    expect(current.provider?.id).toBe(ordinary.id);
    expect(await ProxyProviderResolver.pickDiscoveryProviders(current, 3)).toEqual([ordinary]);
    const byType = await ProxyProviderResolver.selectProviderByType(null, "openai-compatible");
    expect(byType.provider?.id).toBe(ordinary.id);
  });

  it("refuses the music model on ordinary endpoints with the music message", async () => {
    const current = session(` ${musicModel.toUpperCase()} `);
    const refused = await ProxyProviderResolver.ensure(current);
    expect(refused?.status).toBe(400);
    expect(await refused!.text()).toContain("Music models require the music endpoint.");
    expect(current.provider).toBeNull();
  });

  it.each(["/v1/%6dusic", "/v1/music%2Fjob", `/v1/models/${musicModel}`])(
    "blocks alternate reserved paths before ordinary body parsing: %s",
    async (path) => {
      const c = context(path);
      await expect(ProxySession.fromContext(c)).rejects.toThrow("Invalid music endpoint");
      expect(c.req.raw.bodyUsed).toBe(false);
    }
  );

  it("names a provider or model shared by both job APIs as a broken configuration", () => {
    expect(jobConfigConflict()).toBeNull();
    vi.stubEnv("MUSIC_PROVIDER_ID", "8");
    expect(jobConfigConflict()).toContain("MUSIC_PROVIDER_ID");
    vi.stubEnv("MUSIC_PROVIDER_ID", "10");
    vi.stubEnv("MUSIC_MODEL_ID", videoModel.toUpperCase());
    expect(jobConfigConflict()).toContain("MUSIC_MODEL_ID");
  });
});
