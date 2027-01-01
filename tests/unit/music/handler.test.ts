// @vitest-environment node
import { Buffer } from "node:buffer";
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMusic } from "@/app/v1/_lib/music/handler";
import { type VideoActor, VideoError, type VideoJob } from "@/app/v1/_lib/video/types";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  checkText: vi.fn(),
  quote: vi.fn(),
  reserve: vi.fn(),
  reject: vi.fn(),
  release: vi.fn(),
  find: vi.fn(),
  update: vi.fn(),
  begin: vi.fn(),
  remove: vi.fn(),
  restore: vi.fn(),
  upstream: vi.fn(),
}));
vi.mock("@/app/v1/_lib/video/access", () => ({
  authorizeJob: mocks.authorize,
  checkVideoPrompt: mocks.checkText,
}));
vi.mock("@/app/v1/_lib/video/costs", () => ({ quoteMusic: mocks.quote }));
vi.mock("@/app/v1/_lib/video/jobs", () => ({
  reserveJob: mocks.reserve,
  rejectSubmission: mocks.reject,
  releaseSubmission: mocks.release,
  findJob: mocks.find,
  updateJob: mocks.update,
  beginDelete: mocks.begin,
  removeJob: mocks.remove,
  restoreDelete: mocks.restore,
  MAX_OUTSTANDING_JOBS: 4,
}));
// The real response parser, over a provider this test plays.
vi.mock("@/app/v1/_lib/video/client", async (original) => ({
  ...(await original<typeof import("@/app/v1/_lib/video/client")>()),
  fetchVideo: mocks.upstream,
}));

const MODEL = "music-demo";
const UPSTREAM = "music_0123456789abcdef01234567";
const RULES = {
  min_seconds: 10,
  max_seconds: 360,
  default_seconds: 360,
  output_formats: ["mp3", "flac", "wav"],
  default_output_format: "mp3",
  max_prompt_characters: 40,
  max_lyrics_characters: 60,
  max_prompt_tokens: 5000,
};
const ASKED = { model: MODEL, prompt: "Gentle piano ballad", lyrics: "[verse]\nQuiet night" };
const QUOTE = { seconds: 360, size: "mp3", tier: "music", costUsd: "0.72" };

let providerId = 100;
let actor: VideoActor;
let sent: {
  path: string;
  init: RequestInit & { headers?: Record<string, string> };
  body?: string;
}[];
let rules: unknown;
let local: Map<string, VideoJob>;

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function song(overrides: Record<string, unknown> = {}) {
  return {
    id: UPSTREAM,
    object: "music",
    model: MODEL,
    status: "queued",
    created_at: 1_700_000_000,
    completed_at: null,
    expires_at: null,
    seed: 77,
    output_format: "mp3",
    max_seconds: 360,
    seconds: null,
    error: null,
    ...overrides,
  };
}

function job(overrides: Partial<VideoJob> = {}): VideoJob {
  return {
    kind: "music",
    id: `music_${"a".repeat(32)}`,
    userId: 1,
    keyId: 2,
    providerId: actor.provider.id,
    model: MODEL,
    upstreamId: UPSTREAM,
    status: "queued",
    progress: 0,
    cancelled: false,
    seconds: 360,
    size: "mp3",
    costUsd: "0.72",
    createdAt: 1_700_000_000,
    completedAt: null,
    expiresAt: null,
    ...overrides,
  };
}

/** A provider that answers each call from a queue, after the model's rules. */
function provider(...answers: (Response | Error)[]) {
  mocks.upstream.mockImplementation(async (_p, path: string, init: RequestInit) => {
    if (path === `/v1/models/${MODEL}`) {
      return reply(200, { id: MODEL, object: "model", music: rules });
    }
    // The transport sends only streams; keep what this one carried.
    const body = init.body ? await new Response(init.body).text() : undefined;
    sent.push({ path, init: init as never, body });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected ${init.method ?? "GET"} ${path}`);
    if (next instanceof Error) throw next;
    return next;
  });
}

function call(
  path: string,
  init: { method?: string; json?: unknown; raw?: string; headers?: HeadersInit } = {}
) {
  const headers = new Headers(init.headers);
  const body = init.raw ?? (init.json === undefined ? undefined : JSON.stringify(init.json));
  if (body !== undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    if (!headers.has("content-length")) {
      headers.set("content-length", String(Buffer.byteLength(body)));
    }
  }
  const raw = new Request(`https://hub.test${path}`, {
    method: init.method ?? (body ? "POST" : "GET"),
    headers,
    body,
  });
  return handleMusic({ req: { raw } } as Context);
}

/** A submission whose body arrives only when the test says, or never. */
function stalled(user = 1) {
  const pull = vi.fn(() => new Promise<void>(() => {}));
  const cancel = vi.fn();
  const raw = new Request("https://hub.test/v1/music", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": "100",
      "x-user": String(user),
    },
    body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
    duplex: "half",
  } as RequestInit);
  return { response: handleMusic({ req: { raw } } as Context), pull, cancel };
}

async function error(response: Response) {
  return ((await response.json()) as { error: { code: string | null; message: string } }).error;
}

function sentJson(index = 0) {
  expect(sent[index].init.body).toBeInstanceOf(ReadableStream);
  return JSON.parse(sent[index].body as string) as unknown;
}

beforeEach(() => {
  // A fresh provider identity per test: the rules cache is keyed by it.
  actor = {
    kind: "music",
    user: { id: 1 },
    key: { id: 2 },
    provider: { id: ++providerId, url: "https://music.invalid", key: "k", updatedAt: new Date(0) },
    model: MODEL,
  } as VideoActor;
  sent = [];
  rules = RULES;
  local = new Map();
  mocks.authorize.mockImplementation(async (c: Context) => {
    const user = Number(c.req.raw.headers.get("x-user") ?? actor.user.id);
    return { ...actor, user: { ...actor.user, id: user } };
  });
  mocks.checkText.mockResolvedValue(undefined);
  mocks.quote.mockImplementation(async (_a, seconds: number, size: string) => ({
    ...QUOTE,
    seconds,
    size,
  }));
  mocks.reserve.mockImplementation(
    async (_a, id: string, admission: { seconds: number; size: string }) => {
      const held = job({ id, upstreamId: null, seconds: admission.seconds, size: admission.size });
      held.submissionToken = "token";
      local.set(id, held);
      return held;
    }
  );
  mocks.update.mockImplementation(async (current: VideoJob, update) => ({
    ...current,
    ...update,
    id: current.id,
    upstreamId: update.id,
  }));
  mocks.find.mockImplementation(async (_a, id: string) => local.get(id) ?? null);
  mocks.begin.mockImplementation(async (current: VideoJob) => ({
    ...current,
    submissionToken: "delete",
  }));
});
afterEach(() => {
  vi.clearAllMocks();
  mocks.upstream.mockReset();
});

describe("music submission", () => {
  it("holds for the filled-in request and sends exactly that, keyed by the local ID", async () => {
    provider(reply(200, song()));
    const response = await call("/v1/music", { json: ASKED });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(mocks.quote).toHaveBeenCalledWith(actor, 360, "mp3");
    const [, id, admission] = mocks.reserve.mock.calls[0];
    expect(id).toMatch(/^music_[0-9a-f]{32}$/);
    expect(admission).toMatchObject({ seconds: 360, size: "mp3", costUsd: "0.72" });
    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe("/v1/music");
    expect(sent[0].init.headers?.["idempotency-key"]).toBe(id);
    // The provider draws the seed when none was sent, and reports it.
    expect(sentJson()).toEqual({ ...ASKED, output_format: "mp3", max_seconds: 360 });
    expect(body).toMatchObject({ id, object: "music", status: "queued", seed: 77, seconds: null });
    expect(JSON.stringify(body)).not.toContain(UPSTREAM);
    expect(mocks.checkText.mock.calls.map((args) => args[1])).toEqual([ASKED.prompt, ASKED.lyrics]);
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("passes a chosen seed, format and cap through, and keys retries by Idempotency-Key", async () => {
    provider(reply(200, song({ seed: 9, output_format: "flac", max_seconds: 30 })));
    const asked = { ...ASKED, seed: 9, output_format: "flac", max_seconds: 30 };
    const headers = { "idempotency-key": "retry-1" };
    expect((await call("/v1/music", { json: asked, headers })).status).toBe(200);
    const [, id, admission] = mocks.reserve.mock.calls[0];
    // A retry is compared with the first attempt's hold before anything is priced.
    expect(mocks.quote).not.toHaveBeenCalled();
    expect(admission).toMatchObject({ seconds: 30, size: "flac", quote: expect.any(Function) });
    expect(sentJson()).toEqual(asked);

    provider(reply(200, song({ seed: 9, output_format: "flac", max_seconds: 30 })));
    await call("/v1/music", { json: asked, headers });
    expect(mocks.reserve.mock.calls[1][1]).toBe(id);
    await call("/v1/music", { json: asked, headers: { "idempotency-key": "retry-2" } });
    expect(mocks.reserve.mock.calls[2][1]).not.toBe(id);
  });

  it.each([
    ["no JSON type", { "content-type": "text/plain" }, ASKED, 415],
    ["no length", { "content-length": "" }, ASKED, 411],
    ["a declared length above the limit", { "content-length": String(128 * 1024 + 1) }, ASKED, 413],
    ["not JSON", {}, "not json", 400],
    ["an array", {}, [ASKED], 400],
    ["another model", {}, { ...ASKED, model: "other" }, 400],
    ["an unknown field", {}, { ...ASKED, duration: 30 }, 400],
    ["an empty prompt", {}, { ...ASKED, prompt: "  " }, 400],
    ["missing lyrics", {}, { model: MODEL, prompt: "x" }, 400],
    ["a prompt over the limit", {}, { ...ASKED, prompt: "x".repeat(41) }, 400],
    ["a seed out of range", {}, { ...ASKED, seed: 2 ** 32 }, 400],
    ["a negative seed", {}, { ...ASKED, seed: -1 }, 400],
    ["a fractional seed", {}, { ...ASKED, seed: 1.5 }, 400],
    ["an unknown format", {}, { ...ASKED, output_format: "ogg" }, 400],
    ["a cap below the minimum", {}, { ...ASKED, max_seconds: 9 }, 400],
    ["a cap above the maximum", {}, { ...ASKED, max_seconds: 361 }, 400],
    ["a cap as a string", {}, { ...ASKED, max_seconds: "30" }, 400],
  ])("refuses %s before holding or sending anything", async (_name, headers, body, status) => {
    provider();
    const sending = typeof body === "string" ? { raw: body } : { json: body };
    expect((await call("/v1/music", { ...sending, headers })).status).toBe(status);
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("cancels a stalled body at the submission deadline, before anything is held", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      provider(reply(200, song()));
      const slow = stalled();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(slow.cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      const response = await slow.response;
      expect(response.status).toBe(408);
      expect(await error(response)).toMatchObject({ code: "body_timeout" });
      expect(slow.cancel).toHaveBeenCalledOnce();
      expect(mocks.reserve).not.toHaveBeenCalled();
      expect((await call("/v1/music", { json: ASKED })).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait for a body whose caller left during authorization", async () => {
    provider(reply(200, song()));
    const gone = new AbortController();
    const cancel = vi.fn();
    const raw = new Request("https://hub.test/v1/music", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "100" },
      body: new ReadableStream({ pull: () => new Promise(() => {}), cancel }, { highWaterMark: 0 }),
      duplex: "half",
      signal: gone.signal,
    } as RequestInit);
    mocks.authorize.mockImplementationOnce(async () => {
      gone.abort();
      return actor;
    });
    expect((await handleMusic({ req: { raw } } as Context)).status).toBe(408);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.reserve).not.toHaveBeenCalled();
    // Its submission slot is released.
    provider(...Array.from({ length: 4 }, () => reply(200, song())));
    const later = await Promise.all(
      Array.from({ length: 4 }, () => call("/v1/music", { json: ASKED }))
    );
    expect(later.map((response) => response.status)).toEqual(Array(4).fill(200));
  });

  it("lets a user send no more bodies at once than songs it may hold", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      provider(reply(200, song()), reply(200, song()));
      const slow = Array.from({ length: 4 }, () => stalled());
      await vi.advanceTimersByTimeAsync(0);
      const extra = stalled();
      const refused = await extra.response;
      expect(refused.status).toBe(429);
      expect(await error(refused)).toMatchObject({ code: "queue_full" });
      expect(extra.pull).not.toHaveBeenCalled();
      expect(extra.cancel).toHaveBeenCalledOnce();
      // Another user is not affected, and the slots come back once the stalled bodies time out.
      const other = await call("/v1/music", { json: ASKED, headers: { "x-user": "2" } });
      expect(other.status).toBe(200);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await Promise.all(slow.map((s) => s.response))).map((r) => r.status)).toEqual(
        Array(4).fill(408)
      );
      expect((await call("/v1/music", { json: ASKED })).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets an unread body go when the headers already refuse it", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const raw = new Request("https://hub.test/v1/music", {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": "1" },
      body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
      duplex: "half",
    } as RequestInit);
    expect((await handleMusic({ req: { raw } } as Context)).status).toBe(415);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("counts characters as code points, as the provider does", async () => {
    provider(reply(200, song()));
    const lyrics = "\u{1F3B5}".repeat(RULES.max_lyrics_characters);
    expect((await call("/v1/music", { json: { ...ASKED, lyrics } })).status).toBe(200);
    expect((await call("/v1/music", { json: { ...ASKED, lyrics: `${lyrics}x` } })).status).toBe(
      400
    );
    expect(mocks.reserve).toHaveBeenCalledOnce();
  });

  it("checks the lyrics against the content policy, not only the description", async () => {
    provider();
    mocks.checkText.mockImplementation(async (_a, text: string) => {
      if (text === ASKED.lyrics) {
        throw new VideoError(400, "Music prompt is not allowed.", "content_policy_violation");
      }
    });
    const response = await call("/v1/music", { json: ASKED });
    expect(response.status).toBe(400);
    expect(await error(response)).toMatchObject({ code: "content_policy_violation" });
    expect(mocks.reserve).not.toHaveBeenCalled();
  });

  it.each([
    ["a validation refusal", reply(400, { error: { code: "invalid_lyrics" } }), 400],
    ["a full queue", reply(429, { error: { code: "queue_full" } }), 429],
    ["closed admission", reply(503, { error: { code: "not_accepting" } }), 503],
    ["no worker", reply(503, { error: { code: "service_unavailable" } }), 503],
    [
      "a refused connection",
      Object.assign(new Error("fetch failed"), {
        cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      }),
      502,
    ],
  ])("releases the hold after %s, which stored no song", async (_name, answer, status) => {
    provider(answer);
    const response = await call("/v1/music", { json: ASKED });
    expect(response.status).toBe(status);
    expect(mocks.reject).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it.each([
    ["a server error", reply(500, { error: { message: "trace at music.invalid" } }), 500],
    ["an unknown 503", reply(503, { error: { code: "busy" } }), 503],
    ["a lost reply", new Error("socket hang up"), 502],
    ["a song above the held cap", reply(200, song({ max_seconds: 361 })), 502],
    ["another format", reply(200, song({ output_format: "wav" })), 502],
  ])("keeps the hold after %s, when the song may exist", async (_name, answer, status) => {
    provider(answer);
    const response = await call("/v1/music", { json: ASKED });
    expect(response.status).toBe(status);
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledOnce();
    // A provider's reason is relayed, as on every route; where it came from and a transport
    // failure are not.
    expect(JSON.stringify(await response.json())).not.toMatch(/socket|music\.invalid/);
  });

  it.each([
    ["an unsupported format", { ...RULES, output_formats: ["mp3", "ogg"] }],
    ["a default outside the range", { ...RULES, default_seconds: 400 }],
    [
      "a default format not offered",
      { ...RULES, default_output_format: "wav", output_formats: ["mp3"] },
    ],
    ["repeated formats", { ...RULES, output_formats: ["mp3", "mp3"] }],
    ["a missing limit", { ...RULES, max_prompt_tokens: undefined }],
  ])("refuses to price against %s", async (_name, published) => {
    rules = published;
    provider();
    const response = await call("/v1/music", { json: ASKED });
    expect(response.status).toBe(502);
    expect(await error(response)).toMatchObject({ code: "invalid_music_response" });
    expect(mocks.reserve).not.toHaveBeenCalled();
  });
});

describe("music jobs", () => {
  it("publishes the model's rules", async () => {
    provider();
    const response = await call(`/v1/models/${MODEL}`);
    expect(await response.json()).toEqual({ id: MODEL, object: "model", music: RULES });
  });

  it("reports a completed song's delivered seconds and hides a failure's detail", async () => {
    const done = job({ status: "in_progress" });
    const failed = job({ id: `music_${"b".repeat(32)}`, upstreamId: "music_failed" });
    local.set(done.id, done);
    local.set(failed.id, failed);
    provider(
      reply(200, song({ status: "completed", seconds: 187.5, completed_at: 1_700_000_100 })),
      reply(200, song({ id: "music_failed", status: "failed", error: { message: "CUDA OOM" } }))
    );
    expect(await (await call(`/v1/music/${done.id}`)).json()).toMatchObject({
      id: done.id,
      status: "completed",
      seconds: 187.5,
      max_seconds: 360,
    });
    expect(mocks.update.mock.calls[0][1]).toMatchObject({
      status: "completed",
      deliveredSeconds: 187.5,
    });
    const body = await (await call(`/v1/music/${failed.id}`)).json();
    expect(body).toMatchObject({
      status: "failed",
      error: { code: "generation_failed", message: "Song generation failed." },
    });
    expect(JSON.stringify(body)).not.toContain("CUDA");
  });

  it("cancels only a queued song, and lets the provider decide", async () => {
    const queued = job();
    const running = job({ id: `music_${"c".repeat(32)}`, status: "in_progress" });
    local.set(queued.id, queued);
    local.set(running.id, running);
    provider(reply(200, song({ status: "cancelled", completed_at: 1_700_000_050 })));
    const cancelled = await call(`/v1/music/${queued.id}/cancel`, { method: "POST" });
    expect(await cancelled.json()).toMatchObject({ status: "cancelled", error: null });
    expect(mocks.update.mock.calls[0][1]).toMatchObject({ status: "failed", cancelled: true });
    expect(sent.map((entry) => entry.path)).toEqual([`/v1/music/${UPSTREAM}/cancel`]);

    const refused = await call(`/v1/music/${running.id}/cancel`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect(await error(refused)).toMatchObject({ code: "music_not_cancellable" });
    expect(sent).toHaveLength(1);
  });

  it("refuses, in the hub's words, a song the provider started after the hub saw it queued", async () => {
    const stale = job();
    local.set(stale.id, stale);
    provider(
      reply(409, { error: { code: "music_not_cancellable", message: "worker 3 claimed it" } }),
      reply(409, { error: { code: "other_conflict", message: "worker 3 claimed it" } })
    );
    const refused = await call(`/v1/music/${stale.id}/cancel`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect(await error(refused)).toMatchObject({
      code: "music_not_cancellable",
      message: "Only queued songs can be cancelled.",
    });
    // Another provider conflict is still a provider failure, in the provider's words.
    const other = await call(`/v1/music/${stale.id}/cancel`, { method: "POST" });
    expect(other.status).toBe(409);
    expect(await error(other)).toMatchObject({
      code: "other_conflict",
      message: "worker 3 claimed it",
    });
    expect(sent.map((entry) => entry.path)).toEqual([
      `/v1/music/${UPSTREAM}/cancel`,
      `/v1/music/${UPSTREAM}/cancel`,
    ]);
    // The provider still has the song: nothing is released or settled.
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("deletes only a finished song, and restores it when the provider refuses", async () => {
    const running = job({ status: "in_progress" });
    local.set(running.id, running);
    provider(reply(200, song({ status: "in_progress" })));
    const refused = await call(`/v1/music/${running.id}`, { method: "DELETE" });
    expect(refused.status).toBe(409);
    expect(await error(refused)).toMatchObject({ code: "music_in_progress" });
    expect(mocks.begin).not.toHaveBeenCalled();

    const finished = job({ status: "completed", deliveredSeconds: 12 });
    local.set(finished.id, finished);
    provider(reply(200, { id: UPSTREAM, object: "music.deleted", deleted: true }));
    const deleted = await call(`/v1/music/${finished.id}`, { method: "DELETE" });
    expect(await deleted.json()).toEqual({
      id: finished.id,
      object: "music.deleted",
      deleted: true,
    });
    expect(mocks.remove).toHaveBeenCalledOnce();

    provider(reply(409, { error: { code: "music_not_finished" } }));
    expect((await call(`/v1/music/${finished.id}`, { method: "DELETE" })).status).toBe(409);
    expect(mocks.restore).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });

  it("observes a completion before serving its file, and labels it by format", async () => {
    const pending = job({ status: "in_progress", size: "flac" });
    local.set(pending.id, pending);
    provider(reply(200, song({ status: "in_progress", output_format: "flac" })));
    const early = await call(`/v1/music/${pending.id}/content`);
    expect(early.status).toBe(409);
    expect(await error(early)).toMatchObject({ code: "music_not_ready" });

    const audio = new Uint8Array([102, 76, 97, 67]);
    provider(
      reply(200, song({ status: "completed", output_format: "flac", seconds: 10 })),
      new Response(audio, { status: 200, headers: { "content-type": "audio/flac" } })
    );
    const content = await call(`/v1/music/${pending.id}/content`);
    expect(content.status).toBe(200);
    expect(content.headers.get("content-disposition")).toBe(
      `attachment; filename="${pending.id}.flac"`
    );
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(audio);
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(sent.at(-1)?.path).toBe(`/v1/music/${UPSTREAM}/content`);
  });

  it("refuses a file whose type does not match the song's format", async () => {
    const done = job({ status: "completed", size: "wav", deliveredSeconds: 10 });
    local.set(done.id, done);
    provider(new Response("x", { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const response = await call(`/v1/music/${done.id}/content`);
    expect(response.status).toBe(502);
    expect(await error(response)).toMatchObject({ code: "invalid_music_response" });
  });

  it.each([
    ["GET", "/v1/music/video_0123456789abcdef0123456789abcdef"],
    ["GET", "/v1/music/music_0123"],
    ["DELETE", `/v1/music/music_${"d".repeat(32)}/cancel`],
    ["POST", `/v1/music/music_${"d".repeat(32)}`],
    ["GET", "/v1/music"],
  ])("answers %s %s as not found", async (method, path) => {
    provider();
    local.set(`music_${"d".repeat(32)}`, job({ id: `music_${"d".repeat(32)}` }));
    const response = await call(path, { method });
    expect(response.status).toBe(404);
    expect(sent).toEqual([]);
  });

  it("hides another provider's or model's song", async () => {
    const moved = job({ providerId: 1 });
    const renamed = job({ id: `music_${"e".repeat(32)}`, model: "other" });
    local.set(moved.id, moved);
    local.set(renamed.id, renamed);
    provider();
    expect((await call(`/v1/music/${moved.id}`)).status).toBe(404);
    expect((await call(`/v1/music/${renamed.id}`)).status).toBe(404);
    expect(sent).toEqual([]);
  });
});
