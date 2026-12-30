import { Readable } from "node:stream";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleAvailableModels,
  handleOpenAICompatibleModels,
} from "@/app/v1/_lib/models/available-models";
import { authorizeJob, checkVideoPrompt, videoProvider } from "@/app/v1/_lib/video/access";
import {
  reconcileVideos,
  startVideoReconciler,
  stopVideoReconciler,
} from "@/app/v1/_lib/video/reconciler";
import type { VideoActor, VideoJob } from "@/app/v1/_lib/video/types";
import type { Key } from "@/types/key";
import type { Provider } from "@/types/provider";
import type { User } from "@/types/user";

const mocks = vi.hoisted(() => ({
  resolveKey: vi.fn(),
  find: vi.fn(),
  all: vi.fn(),
  rpm: vi.fn(),
  upstream: vi.fn(),
  pending: vi.fn(),
  update: vi.fn(),
  retire: vi.fn(),
  detect: vi.fn(),
  getStats: vi.fn(),
  reload: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@/repository/key", () => ({ resolveApiKeyAuthOutcome: mocks.resolveKey }));
vi.mock("@/repository/user", () => ({ markUserExpired: async () => {} }));
vi.mock("@/repository/provider", () => ({
  findProviderById: mocks.find,
  findAllProviders: mocks.all,
}));
vi.mock("@/lib/ip", () => ({ getClientIpWithFreshSettings: async () => null }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() },
}));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "UTC" }));
vi.mock("@/lib/rate-limit", () => ({ RateLimitService: { checkRpmLimit: mocks.rpm } }));
vi.mock("@/lib/sensitive-word-detector", () => ({
  sensitiveWordDetector: { detect: mocks.detect, getStats: mocks.getStats, reload: mocks.reload },
}));
vi.mock("@/repository/system-config", () => ({
  getSystemSettings: async () => ({ enableClientVersionCheck: false }),
}));
vi.mock("@/lib/proxy-agent", () => ({ createProxyAgentForProvider: () => undefined }));
vi.mock("undici", () => ({ request: mocks.upstream }));
vi.mock("@/app/v1/_lib/video/jobs", () => ({
  pendingJobs: mocks.pending,
  updateJob: mocks.update,
  retireMissingJob: mocks.retire,
}));

const app = new Hono();
app.get("/v1/models", handleAvailableModels);
app.get("/v1/chat/models", handleOpenAICompatibleModels);
app.get("/v1/models/:model", async (c) => {
  const result = await authorizeJob(c, "video", false);
  return result instanceof Response ? result : c.json({ id: result.model });
});
app.all("/v1/videos", async (c) => {
  const result = await authorizeJob(c, "video", c.req.method === "POST");
  if (result instanceof Response) return result;
  return c.json({
    user: result.user.id,
    key: result.key.id,
    provider: result.provider.id,
    model: result.model,
    consumed: c.req.raw.bodyUsed,
  });
});
app.post("/v1/music", async (c) => {
  const result = await authorizeJob(c, "music", true);
  if (result instanceof Response) return result;
  return c.json({ kind: result.kind, provider: result.provider.id, model: result.model });
});
const headers = { "x-api-key": "unit", "user-agent": "example-sdk/1" };
const create = () => app.request("/v1/videos", { headers, method: "POST", body: "unread" });
const read = () => app.request("/v1/videos", { headers });
async function list(path = "/v1/models") {
  const response = await app.request(path, { headers });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: { id: string }[] };
  return body.data.map((entry) => entry.id);
}

const model = "example-video";
let actor: VideoActor;
beforeEach(() => {
  vi.stubEnv("VIDEO_PROVIDER_ID", "8");
  vi.stubEnv("VIDEO_MODEL_ID", model);
  actor = {
    kind: "video",
    user: { id: 2, isEnabled: true, rpm: 20, providerGroup: "other" } as User,
    key: { id: 3, providerGroup: "default,studio" } as Key,
    provider: {
      id: 8,
      providerType: "openai-compatible",
      isEnabled: true,
      groupTag: "studio",
      allowedModels: [{ matchType: "exact", pattern: model }, "unrelated"],
      allowedClients: ["example-sdk"],
      url: "https://example.invalid",
    } as Provider,
    model,
  };
  mocks.resolveKey.mockResolvedValue({ ok: true, user: actor.user, key: actor.key });
  mocks.find.mockResolvedValue(actor.provider);
  mocks.all.mockResolvedValue([
    actor.provider,
    { ...actor.provider, id: 7, groupTag: "default", allowedModels: ["chat", model] },
  ]);
  mocks.rpm.mockResolvedValue({ allowed: true });
  mocks.getStats.mockReturnValue({ lastReloadTime: 1 });
  mocks.detect.mockReturnValue({ matched: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("video authorization", () => {
  it("pins the actor through the same key scope and case-insensitive user ACL before reading bytes", async () => {
    actor.user.allowedModels = [model.toUpperCase()];
    actor.user.allowedClients = ["example*"];
    const response = await create();
    expect(await response.json()).toEqual({ user: 2, key: 3, provider: 8, model, consumed: false });
    expect(mocks.rpm).toHaveBeenCalledWith(2, "user", 20);
    expect(mocks.rpm).toHaveBeenCalledTimes(1);
  });

  it("rejects missing and conflicting credentials, expired users and disabled keys before lookup", async () => {
    expect((await app.request("/v1/videos")).status).toBe(401);
    expect(
      (
        await app.request("/v1/videos", {
          headers: { ...headers, "x-goog-api-key": "conflicting" },
        })
      ).status
    ).toBe(401);
    mocks.resolveKey.mockResolvedValueOnce({ ok: false, reason: "key_disabled" });
    expect((await create()).status).toBe(401);
    actor.user.expiresAt = new Date(0);
    expect((await read()).status).toBe(401);
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it.each<[string, (actor: VideoActor) => void]>([
    [
      "user model ACL",
      (a) => {
        a.user.allowedModels = ["chat"];
      },
    ],
    [
      "user client allowlist",
      (a) => {
        a.user.allowedClients = ["other"];
      },
    ],
    [
      "user client blocklist",
      (a) => {
        a.user.blockedClients = ["example-sdk"];
      },
    ],
    [
      "provider client blocklist",
      (a) => {
        a.provider.blockedClients = ["example*"];
      },
    ],
    [
      "provider client allowlist",
      (a) => {
        a.provider.allowedClients = ["other"];
      },
    ],
    [
      "group mismatch",
      (a) => {
        a.provider.groupTag = "other";
      },
    ],
    [
      "default-only key",
      (a) => {
        a.key.providerGroup = null;
        a.user.providerGroup = "studio";
      },
    ],
    [
      "missing explicit provider model",
      (a) => {
        a.provider.allowedModels = null;
      },
    ],
    [
      "different provider model",
      (a) => {
        a.provider.allowedModels = ["other"];
      },
    ],
    [
      "broad provider pattern",
      (a) => {
        a.provider.allowedModels = [{ matchType: "prefix", pattern: "example-" }];
      },
    ],
  ])("protects submissions, reads, and catalog visibility: %s", async (_label, deny) => {
    deny(actor);
    expect((await create()).status).toBe(403);
    expect((await read()).status).toBe(403);
    expect(await list()).not.toContain(model);
    expect(mocks.rpm).not.toHaveBeenCalled();
    expect(mocks.upstream).not.toHaveBeenCalled();
  });

  it("limits capability requests per user without starving an RPM-1 submission", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const discover = () => app.request(`/v1/models/${model}`, { headers });
      actor.user.rpm = 1;
      actor.user.allowedModels = ["chat"];
      expect((await discover()).status).toBe(403);
      actor.user.allowedModels = [model];
      expect((await discover()).status).toBe(200);
      actor.key.id++;
      vi.setSystemTime(Date.now() + 59_999);
      expect((await discover()).status).toBe(429);
      expect((await create()).status).toBe(200);
      expect(mocks.rpm).toHaveBeenCalledTimes(1);
      actor.user.id++;
      expect((await discover()).status).toBe(200);
      actor.user.id--;
      vi.setSystemTime(Date.now() + 1);
      expect((await discover()).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throttles submission and polling through the user RPM counter", async () => {
    mocks.rpm.mockResolvedValue({ allowed: false });
    expect((await create()).status).toBe(429);
    expect((await read()).status).toBe(429);
    actor.user.rpm = 0;
    expect((await create()).status).toBe(200);
    expect(mocks.rpm).toHaveBeenCalledTimes(2);
  });

  it.each(["disabled", "off schedule"])(
    "keeps pinned jobs readable during drain: %s",
    async (mode) => {
      if (mode === "disabled") actor.provider.isEnabled = false;
      else actor.provider.activeTimeStart = actor.provider.activeTimeEnd = "00:00";
      expect((await create()).status).toBe(503);
      expect((await read()).status).toBe(200);
      expect(await list()).toEqual(["chat"]);
      expect(await videoProvider(8, model)).toBe(actor.provider);
    }
  );

  it("refuses a provider whose protocol changed", async () => {
    actor.provider.providerType = "codex";
    expect(await videoProvider(8, model)).toBeNull();
    expect((await create()).status).toBe(503);
    expect(await list()).toEqual(["chat"]);
  });

  it("fails closed with incomplete configuration", async () => {
    vi.stubEnv("VIDEO_MODEL_ID", undefined);
    expect((await create()).status).toBe(503);
    expect(await list()).not.toContain("unrelated");
    vi.stubEnv("VIDEO_MODEL_ID", model);
    vi.stubEnv("VIDEO_PROVIDER_ID", undefined);
    expect((await read()).status).toBe(503);
    expect(await list()).not.toContain(model);
    expect(mocks.find).not.toHaveBeenCalled();
  });
});

describe("persisted job reconciliation", () => {
  const job: VideoJob = {
    kind: "video",
    id: "local-job",
    userId: 2,
    keyId: 3,
    providerId: 8,
    model,
    upstreamId: "original-job",
    status: "queued",
    progress: 0,
    seconds: 4,
    size: "720x1280",
    costUsd: "1",
    createdAt: 1,
    completedAt: null,
    expiresAt: null,
  };

  beforeEach(() => {
    mocks.pending.mockResolvedValue([job]);
    mocks.update.mockResolvedValue({ ...job, status: "completed", progress: 100 });
  });

  it("polls eight slow jobs in two deadline waves without overlapping ticks", async () => {
    vi.useFakeTimers();
    // Native AbortSignal timers do not advance with fake time.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(), ms);
      return deadline.signal;
    });
    const batch = Array.from({ length: 8 }, (_, i) => ({
      ...job,
      id: `local-${i}`,
      upstreamId: `upstream-${i}`,
    }));
    mocks.pending.mockResolvedValueOnce(batch).mockResolvedValue([]);
    let inFlight = 0;
    let peak = 0;
    mocks.upstream.mockImplementation((_: URL, { signal }: { signal: AbortSignal }) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const { promise, reject } = Promise.withResolvers();
      signal.addEventListener(
        "abort",
        () => {
          inFlight--;
          reject(signal.reason);
        },
        { once: true }
      );
      return promise;
    });
    try {
      startVideoReconciler();
      startVideoReconciler();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(mocks.upstream).toHaveBeenCalledTimes(4);
      expect(inFlight).toBe(4);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(mocks.pending.mock.calls).toEqual([[8]]);
      expect(mocks.upstream).toHaveBeenCalledTimes(8);
      expect(inFlight).toBe(4);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(inFlight).toBe(0);
      expect(peak).toBe(4);
      expect(timeout.mock.calls).toEqual(Array.from({ length: 8 }, () => [10_000]));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.pending.mock.calls).toEqual([[8], [8]]);
      expect(mocks.retire).not.toHaveBeenCalled();
    } finally {
      await stopVideoReconciler();
      vi.useRealTimers();
    }
  });

  it("waits for in-flight cancellation and never starts the remaining claimed jobs", async () => {
    const batch = Array.from({ length: 8 }, (_, i) => ({
      ...job,
      id: `local-${i}`,
      upstreamId: `upstream-${i}`,
    }));
    mocks.pending.mockResolvedValueOnce(batch);
    const cancellations: AbortSignal[] = [];
    const { promise: started, resolve: allStarted } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    mocks.upstream.mockImplementation(async (_: URL, { signal }: { signal: AbortSignal }) => {
      cancellations.push(signal);
      if (cancellations.length === 4) allStarted();
      await released;
      signal.throwIfAborted();
    });
    startVideoReconciler();
    try {
      await started;
      const stop = stopVideoReconciler();
      const onStopped = vi.fn();
      void stop.then(onStopped);
      expect(cancellations.every((signal) => signal.aborted)).toBe(true);
      await Promise.resolve();
      expect(onStopped).not.toHaveBeenCalled();
      release();
      await stop;
      expect(mocks.upstream).toHaveBeenCalledTimes(4);
      expect(mocks.retire).not.toHaveBeenCalled();
    } finally {
      release();
      await stopVideoReconciler();
    }
  });

  it("settles with the original provider and model after rotation, even during drain", async () => {
    const replacement = {
      ...actor.provider,
      id: 9,
      url: "https://replacement.invalid",
      allowedModels: ["new-video", model],
    };
    actor.provider.isEnabled = false;
    mocks.find.mockImplementation(async (id: number) => (id === 8 ? actor.provider : replacement));
    vi.stubEnv("VIDEO_PROVIDER_ID", "9");
    vi.stubEnv("VIDEO_MODEL_ID", "new-video");
    const data = {
      object: "video",
      id: job.upstreamId,
      model,
      seconds: job.seconds,
      size: job.size,
      status: "completed",
      progress: 100,
    };
    mocks.upstream.mockResolvedValueOnce({
      statusCode: 200,
      headers: {},
      body: Readable.from([Buffer.from(JSON.stringify(data))]),
    });
    await reconcileVideos(new AbortController().signal);
    expect(mocks.upstream).toHaveBeenCalledOnce();
    expect(mocks.upstream.mock.calls[0][0].href).toBe(
      "https://example.invalid/v1/videos/original-job"
    );
    expect(mocks.update).toHaveBeenCalledWith(
      job,
      expect.objectContaining({ status: "completed" })
    );
    expect(await (await create()).json()).toMatchObject({ provider: 9, model: "new-video" });
    actor.user.allowedModels = [model];
    expect((await read()).status).toBe(403);
  });

  it("polls a song at the music path and settles it on the seconds it delivered", async () => {
    const song: VideoJob = {
      ...job,
      kind: "music",
      id: "local-song",
      model: "example-music",
      upstreamId: "music_up",
      seconds: 360,
      size: "mp3",
    };
    mocks.pending.mockResolvedValue([song]);
    mocks.find.mockResolvedValue({
      ...actor.provider,
      allowedModels: [{ matchType: "exact", pattern: song.model }],
    });
    const reply = {
      object: "music",
      id: song.upstreamId,
      model: song.model,
      status: "completed",
      seed: 5,
      output_format: "mp3",
      max_seconds: 360,
      seconds: 42.5,
      created_at: 1,
      completed_at: 2,
      expires_at: 3,
    };
    mocks.upstream.mockResolvedValueOnce({
      statusCode: 200,
      headers: {},
      body: Readable.from([Buffer.from(JSON.stringify(reply))]),
    });
    await reconcileVideos(new AbortController().signal);
    expect(mocks.upstream.mock.calls[0][0].href).toBe("https://example.invalid/v1/music/music_up");
    expect(mocks.update).toHaveBeenCalledWith(
      song,
      expect.objectContaining({ id: "music_up", status: "completed", deliveredSeconds: 42.5 })
    );
  });

  it("allows the previous explicit model after a model-only rotation", async () => {
    vi.stubEnv("VIDEO_MODEL_ID", "new-video");
    actor.provider.allowedModels = [model, "new-video"];
    expect(await videoProvider(job.providerId, job.model)).toBe(actor.provider);
    expect(await (await create()).json()).toMatchObject({ provider: 8, model: "new-video" });
  });

  it.each(["deleted", "different model", "wildcard", "unrestricted", "changed protocol"])(
    "defers rather than redirecting or releasing a hold: %s",
    async (reason) => {
      vi.stubEnv("VIDEO_PROVIDER_ID", "9");
      const replacement = { ...actor.provider, id: 9 };
      if (reason === "different model") actor.provider.allowedModels = ["new-video"];
      if (reason === "wildcard") {
        actor.provider.allowedModels = [{ matchType: "prefix", pattern: "example-" }];
      }
      if (reason === "unrestricted") actor.provider.allowedModels = null;
      if (reason === "changed protocol") actor.provider.providerType = "codex";
      mocks.find.mockImplementation(async (id: number) => {
        if (id === replacement.id) return replacement;
        return reason === "deleted" ? null : actor.provider;
      });
      await reconcileVideos(new AbortController().signal);
      expect(mocks.upstream).not.toHaveBeenCalled();
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.retire).not.toHaveBeenCalled();
    }
  );
});

describe("video model discovery", () => {
  it("aggregates the dedicated exact rule only in the authenticated generic OpenAI catalog", async () => {
    expect((await app.request("/v1/models")).status).toBe(401);
    expect(mocks.all).not.toHaveBeenCalled();
    expect(await list()).toEqual(["chat", model]);
    expect(await list("/v1/chat/models")).toEqual(["chat"]);
    expect(await list("/v1/models?api_type=chat")).toEqual(["chat"]);
    expect(mocks.upstream).not.toHaveBeenCalled();
  });

  it("lists each job API's model from its own provider only, and authorizes by kind", async () => {
    const song = "example-music";
    const music = {
      ...actor.provider,
      id: 10,
      allowedModels: [{ matchType: "exact", pattern: song }],
    } as Provider;
    const chat = { ...actor.provider, id: 7, groupTag: "default", allowedModels: ["chat", song] };
    mocks.all.mockResolvedValue([actor.provider, music, chat]);
    const submit = () => app.request("/v1/music", { headers, method: "POST" });
    const refused = await submit();
    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain("Music service is not configured.");
    // Unreserved, the song is an ordinary model (the catalog sorts by ID).
    expect(await list()).toEqual(["chat", song, model]);

    vi.stubEnv("MUSIC_PROVIDER_ID", "10");
    vi.stubEnv("MUSIC_MODEL_ID", song);
    mocks.find.mockImplementation(async (id: number) => (id === 10 ? music : actor.provider));
    expect(await list()).toEqual(["chat", song, model]);
    expect(await list("/v1/chat/models")).toEqual(["chat"]);
    expect(await (await submit()).json()).toEqual({ kind: "music", provider: 10, model: song });
    // Reserved, only the music provider's exact rule lists it, never an ordinary provider's.
    music.allowedModels = [{ matchType: "prefix", pattern: "example-" }];
    expect((await submit()).status).toBe(403);
    expect(await list()).toEqual(["chat", model]);
    expect(mocks.upstream).not.toHaveBeenCalled();
  });

  it("preserves existing aggregation with video disabled", async () => {
    vi.stubEnv("VIDEO_PROVIDER_ID", undefined);
    vi.stubEnv("VIDEO_MODEL_ID", undefined);
    expect(await list()).toEqual(["chat", model, "unrelated"]);
  });
});

describe("video prompt policy", () => {
  it("rejects a match without exposing any matched text", async () => {
    mocks.detect.mockReturnValue({ matched: true, matchedText: "sample", word: "sample" });
    await expect(checkVideoPrompt(actor, "sample")).rejects.toMatchObject({
      status: 400,
      code: "content_policy_violation",
      message: expect.not.stringContaining("sample"),
    });
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("does not silently bypass a cold or failed sensitive-word cache", async () => {
    mocks.getStats.mockReturnValue({ lastReloadTime: 0 });
    await expect(checkVideoPrompt(actor, "example")).rejects.toMatchObject({ status: 503 });
    mocks.reload.mockImplementationOnce(async () =>
      mocks.getStats.mockReturnValue({ lastReloadTime: 1 })
    );
    await expect(checkVideoPrompt(actor, "example")).resolves.toBeUndefined();
    expect(mocks.detect).toHaveBeenCalledTimes(1);
  });
});
