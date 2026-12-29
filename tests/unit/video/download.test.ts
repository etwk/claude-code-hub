// @vitest-environment node
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleVideo } from "@/app/v1/_lib/video/handler";

const { authorize, dispatch } = vi.hoisted(() => ({ authorize: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/app/v1/_lib/video/access", () => ({ authorizeJob: authorize }));
vi.mock(import("@/app/v1/_lib/video/client"), async (original) => ({
  ...(await original()),
  fetchVideo: dispatch,
}));
vi.mock("@/app/v1/_lib/video/jobs", () => ({
  findJob: async (_actor: unknown, id: string) => ({
    id,
    upstreamId: "remote",
    model: "demo",
    providerId: 1,
  }),
}));
vi.mock("@/app/v1/_lib/video/costs", () => ({}));
vi.mock("@/app/v1/_lib/video/rules", () => ({}));
const refreshVideo = vi.hoisted(() => vi.fn());
vi.mock("@/app/v1/_lib/video/sync", () => ({ refreshVideo }));

const ID = `video_${"1".repeat(32)}`;
const MIME = { "content-type": "video/mp4" };
function content({
  user = 1,
  key = 1,
  keyLimit = 1,
  userLimit = 0,
  providerLimit = 0,
  variant = "video",
  range = "",
  signal,
  path = `/v1/videos/${ID}/content?variant=${variant}`,
  method = "GET",
}: {
  path?: string;
  method?: string;
  user?: number;
  key?: number;
  keyLimit?: number;
  userLimit?: number;
  providerLimit?: number;
  variant?: string;
  range?: string;
  signal?: AbortSignal;
} = {}) {
  authorize.mockResolvedValueOnce({
    kind: "video",
    user: { id: user, limitConcurrentSessions: userLimit },
    key: { id: key, limitConcurrentSessions: keyLimit },
    provider: { id: 1, limitConcurrentSessions: providerLimit },
    model: "demo",
  });
  const raw = new Request(`https://example.test${path}`, {
    method,
    headers: range ? { range } : undefined,
    signal,
  });
  return handleVideo({ req: { raw } } as Context);
}

async function checkReleased() {
  const next = await content();
  expect(next.status).toBe(200);
  await next.body!.cancel();
}

describe("video content stream admission", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    authorize.mockReset();
    dispatch
      .mockReset()
      .mockImplementation(async () => new Response(Uint8Array.of(42), { headers: MIME }));
  });

  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(300_000);
    vi.useRealTimers();
  });

  it("reserves before headers and returns 429 without dispatch across variants and byte ranges", async () => {
    const headers = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    dispatch.mockImplementationOnce(() => {
      started.resolve();
      return headers.promise;
    });
    const pending = content();
    await started.promise;
    const refused = await content({ variant: "thumbnail", range: "bytes=0-1" });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "download_busy" } });
    expect(dispatch).toHaveBeenCalledOnce();
    headers.resolve(new Response(Uint8Array.of(1), { headers: MIME }));
    const first = await pending;
    expect((await content()).status).toBe(429);
    await first.body!.cancel();
    await checkReleased();
  });

  it("counts pending status calls against key, user and provider limits across operations", async () => {
    const path = `/v1/videos/${ID}`;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<object>();
    refreshVideo.mockImplementationOnce(() => {
      started.resolve();
      return finish.promise;
    });
    const active = content({ path });
    await started.promise;
    expect((await content({ path })).status).toBe(429);
    expect((await content({ path: `${path}/cancel`, method: "POST" })).status).toBe(429);
    expect((await content({ path, method: "DELETE" })).status).toBe(429);
    expect((await content({ path: "/v1/videos", key: 2, userLimit: 1 })).status).toBe(429);
    expect(
      (await content({ path: "/v1/models/demo", key: 2, user: 2, providerLimit: 1 })).status
    ).toBe(429);
    expect((await content()).status).toBe(429);
    expect(dispatch).not.toHaveBeenCalled();
    finish.resolve({ id: ID, status: "queued" });
    expect((await active).status).toBe(200);
    await checkReleased();
  });

  it("releases status admission when refresh fails", async () => {
    refreshVideo.mockRejectedValueOnce(new Error("unavailable"));
    expect((await content({ path: `/v1/videos/${ID}` })).status).toBe(502);
    await checkReleased();
  });
  it("applies configured user and provider limits across identities", async () => {
    const active = await content({ keyLimit: 5, userLimit: 1 });
    expect((await content({ key: 2, keyLimit: 5, userLimit: 1 })).status).toBe(429);
    expect((await content({ key: 3, user: 2, providerLimit: 1 })).status).toBe(429);
    expect(dispatch).toHaveBeenCalledOnce();
    await active.body!.cancel();
    await checkReleased();
  });

  it("caps a key, all user keys and the worker even with high or absent configured limits", async () => {
    const active: Response[] = [];
    for (const user of [1, 2]) {
      for (const key of [user * 10, user * 10 + 1]) {
        const limits = { user, key, keyLimit: user === 1 ? 0 : 100 };
        active.push(await content(limits), await content(limits));
        expect((await content(limits)).status).toBe(429);
      }
      expect((await content({ user, key: user * 10 + 2 })).status).toBe(429);
    }
    expect((await content({ user: 3, key: 30 })).status).toBe(429);
    expect(dispatch).toHaveBeenCalledTimes(8);
    for (const result of active) {
      expect(result.status).toBe(200);
      await result.body!.cancel();
    }
    await checkReleased();
  });

  it("keeps byte-range streaming pull-driven and releases after successful EOF", async () => {
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (pull.mock.calls.length === 1) controller.enqueue(Uint8Array.of(0xff, 0x00));
      else controller.close();
    });
    dispatch.mockResolvedValueOnce(
      new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), {
        status: 206,
        headers: { ...MIME, "content-range": "bytes 0-1/4", "content-length": "2" },
      })
    );
    const response = await content({ range: "bytes=0-1" });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-1/4");
    expect(response.headers.get("content-disposition")).toContain(`${ID}.mp4`);
    expect(dispatch.mock.calls[0][2].headers.get("range")).toBe("bytes=0-1");
    expect(pull).not.toHaveBeenCalled();
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(0xff, 0x00));
    expect(pull).toHaveBeenCalledOnce();
    expect((await content()).status).toBe(429);
    expect((await reader.read()).done).toBe(true);
    await checkReleased();
  });

  it.each(["cancel", "disconnect", "unread"])(
    "releases upstream without a completed read: %s",
    async (mode) => {
      const cancel = vi.fn();
      const client = new AbortController();
      const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
      dispatch.mockResolvedValueOnce(new Response(body, { headers: MIME }));
      const result = await content({ signal: client.signal });
      if (mode === "cancel") await result.body!.cancel();
      if (mode === "disconnect") {
        const read = result.body!.getReader().read();
        client.abort();
        await expect(read).rejects.toMatchObject({ status: 400 });
      }
      if (mode === "unread") {
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(result.arrayBuffer()).rejects.toMatchObject({ code: "download_timeout" });
      }
      expect(dispatch.mock.calls[0][2].signal.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
      await checkReleased();
    }
  );

  it("enforces an absolute deadline against a continuously progressing transfer", async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(Uint8Array.of(1));
        },
      },
      { highWaterMark: 0 }
    );
    dispatch.mockResolvedValueOnce(new Response(body, { headers: MIME }));
    const response = await content();
    const reader = response.body!.getReader();
    for (let i = 0; i < 15; i++) {
      expect((await reader.read()).done).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    await expect(reader.read()).rejects.toMatchObject({ status: 504, code: "download_timeout" });
    expect(body.locked).toBe(false);
    await checkReleased();
  });

  it("bounds header waits and releases the slot even before there is an upstream body", async () => {
    dispatch.mockImplementationOnce((_provider, _path, { signal }) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal.addEventListener("abort", () => reject(new Error("dispatch rejected")), {
        once: true,
      });
      return promise;
    });
    const result = content();
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await result).status).toBe(504);
    await checkReleased();
  });

  it("releases a broken upstream during downstream backpressure without leaking diagnostics", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
    });
    dispatch.mockResolvedValueOnce(new Response(body, { headers: MIME }));
    const response = await content();
    source.error(new Error("private upstream fragment"));
    await checkReleased();
    await expect(response.arrayBuffer()).rejects.toMatchObject({
      status: 502,
      message: expect.not.stringContaining("private upstream fragment"),
    });
  });

  it("cleans up failed dispatch, rejected status, bad media and range errors", async () => {
    dispatch.mockRejectedValueOnce(new Error("upstream failure"));
    expect((await content()).status).toBe(502);
    dispatch.mockResolvedValueOnce(Response.json({ error: {} }, { status: 404 }));
    expect((await content()).status).toBe(404);
    dispatch.mockResolvedValueOnce(new Response("not media"));
    expect((await content()).status).toBe(502);
    dispatch.mockResolvedValueOnce(new Response(null, { headers: MIME }));
    expect((await content()).status).toBe(502);
    dispatch.mockResolvedValueOnce(
      new Response(null, { status: 416, headers: { "content-range": "bytes */2" } })
    );
    const range = await content({ range: "bytes=4-" });
    expect(range.status).toBe(416);
    expect(range.headers.get("content-range")).toBe("bytes */2");
    await checkReleased();
  });
});
