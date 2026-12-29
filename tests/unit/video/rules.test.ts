// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import * as client from "@/app/v1/_lib/video/client";
import { resolveVideoSpec, type VideoRules, videoRules } from "@/app/v1/_lib/video/rules";
import type { VideoActor } from "@/app/v1/_lib/video/types";

const capabilities: VideoRules = {
  seconds: { min: 4, default: 5 },
  default_size: "1344x768",
  tiers: [
    {
      name: "768p",
      max_seconds: 300,
      sizes: ["1792x768", "1344x768", "1024x768", "768x768", "768x1024", "768x1344"],
    },
    {
      name: "2k",
      max_seconds: 30,
      sizes: ["3360x1440", "2560x1440", "1920x1440", "1440x1440", "1440x1920", "1440x2560"],
    },
    {
      name: "4k",
      max_seconds: 30,
      sizes: ["5040x2160", "3840x2160", "2880x2160", "2160x2160", "2160x2880", "2160x3840"],
    },
  ],
};

const metadata = { model: "video-demo", prompt: "A lighthouse" };
const signal = new AbortController().signal;
let providerId = 0;

function actor(model = metadata.model) {
  return {
    kind: "video",
    provider: {
      id: ++providerId,
      url: "https://video.example",
      key: "unit",
      updatedAt: new Date(0),
    },
    model,
  } as VideoActor;
}

function discovery(video: unknown, id = metadata.model) {
  return Response.json({ object: "model", id, video });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("video specification", () => {
  it("resolves every supported size and whole second at its own tier, including both bounds", async () => {
    vi.spyOn(client, "fetchVideo").mockResolvedValueOnce(discovery(capabilities));
    const rules = await videoRules(actor(), signal);
    for (const { name, max_seconds, sizes } of capabilities.tiers) {
      for (const size of sizes) {
        for (let seconds = 4; seconds <= max_seconds; seconds++) {
          expect(resolveVideoSpec(rules, { ...metadata, size, seconds })).toEqual({
            seconds,
            size,
            tier: name,
          });
        }
        for (const seconds of [3, String(max_seconds + 1)]) {
          expect(() => resolveVideoSpec(rules, { ...metadata, size, seconds })).toThrow(
            expect.objectContaining({ status: 400, code: "invalid_seconds" })
          );
        }
      }
    }
  });

  it("uses discovery defaults independently and normalizes integer and size strings", () => {
    expect(resolveVideoSpec(capabilities, metadata)).toEqual({
      seconds: 5,
      size: "1344x768",
      tier: "768p",
    });
    expect(resolveVideoSpec(capabilities, { ...metadata, size: " 3840X2160 " })).toEqual({
      seconds: 5,
      size: "3840x2160",
      tier: "4k",
    });
    expect(resolveVideoSpec(capabilities, { ...metadata, seconds: " 004 " })).toEqual({
      seconds: 4,
      size: "1344x768",
      tier: "768p",
    });
    expect(resolveVideoSpec(capabilities, { ...metadata, size: "", seconds: "+25" })).toEqual({
      seconds: 25,
      size: "1344x768",
      tier: "768p",
    });
  });

  it.each([0, -4, 4.5, NaN, Infinity, "", "  ", "5.0", "5s", "1e1", "0x10", "4 5"])(
    "rejects invalid seconds %j instead of changing the quote",
    (seconds) => {
      expect(() => resolveVideoSpec(capabilities, { ...metadata, seconds })).toThrow(
        expect.objectContaining({ status: 400, code: "invalid_seconds" })
      );
    }
  );

  it.each([" ", "720p", "1280x720", "1344 x 768", "1344x768extra"])(
    "rejects an unadvertised size %j",
    (size) => {
      expect(() => resolveVideoSpec(capabilities, { ...metadata, size })).toThrow(
        expect.objectContaining({ status: 400, code: "invalid_size" })
      );
    }
  );
});

describe("video capability discovery", () => {
  const alternate = {
    seconds: { min: 1, default: 2 },
    default_size: "640x480",
    tiers: [{ name: "preview", max_seconds: 3, sizes: ["640x480"] }],
  };

  it("discovers an opaque model ID, exposing only validated public capabilities", async () => {
    const owner = actor("studio/movie:1");
    const fetch = vi.spyOn(client, "fetchVideo").mockResolvedValueOnce(
      discovery(
        {
          ...alternate,
          internal: true,
          seconds: { ...alternate.seconds, extra: true },
          tiers: [{ ...alternate.tiers[0], extra: true }],
        },
        owner.model
      )
    );
    const rules = await videoRules(owner, signal);
    expect(fetch).toHaveBeenCalledWith(
      owner.provider,
      "/v1/models/studio%2Fmovie%3A1",
      { method: "GET", signal: expect.any(AbortSignal) },
      "video"
    );
    expect(rules).toEqual(alternate);
    expect(resolveVideoSpec(rules, { ...metadata, model: owner.model })).toEqual({
      seconds: 2,
      size: "640x480",
      tier: "preview",
    });
    expect(() => resolveVideoSpec(rules, { ...metadata, model: owner.model, seconds: 4 })).toThrow(
      expect.objectContaining({ status: 400, code: "invalid_seconds" })
    );
  });

  it("shares concurrent misses across users without letting a cancelled leader abort a follower", async () => {
    const owner = actor();
    const other = { ...owner, user: { ...owner.user, id: 2 }, key: { ...owner.key, id: 2 } };
    const controller = new AbortController();
    const response = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(client, "fetchVideo").mockReturnValue(response.promise);
    const leader = videoRules(owner, controller.signal);
    const follower = videoRules(other, signal);
    controller.abort();
    await expect(leader).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch.mock.calls[0][2].signal?.aborted).toBe(false);
    response.resolve(discovery(capabilities));
    expect(await follower).toEqual(capabilities);
    expect(await videoRules(owner, signal)).toEqual(capabilities);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("releases all waiters at the shared deadline without caching a late response", async () => {
    const owner = actor();
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const late = Promise.withResolvers<Response>();
    vi.spyOn(client, "fetchVideo")
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(discovery(alternate));
    const results = Promise.allSettled([videoRules(owner, signal), videoRules(owner, signal)]);
    deadline.abort();
    expect(await results).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    expect(await videoRules(owner, signal)).toEqual(alternate);
    late.resolve(discovery(capabilities));
    expect(await videoRules(owner, signal)).toEqual(alternate);
  });

  it("never joins a concurrent discovery across a provider credential rotation", async () => {
    const owner = actor();
    const rotated = { ...owner, provider: { ...owner.provider, key: "rotated" } };
    vi.spyOn(client, "fetchVideo")
      .mockResolvedValueOnce(discovery(capabilities))
      .mockResolvedValueOnce(discovery(alternate));
    expect(await Promise.all([videoRules(owner, signal), videoRules(rotated, signal)])).toEqual([
      capabilities,
      alternate,
    ]);
    expect(await videoRules(rotated, signal)).toEqual(alternate);
  });

  it("isolates model, provider and endpoint changes while reusing fresh rules", async () => {
    const first = actor();
    const fetch = vi
      .spyOn(client, "fetchVideo")
      .mockResolvedValueOnce(discovery(capabilities))
      .mockResolvedValueOnce(discovery(alternate, "other"))
      .mockImplementation(async () => discovery(alternate));
    expect(await videoRules(first, signal)).toEqual(capabilities);
    expect(await videoRules({ ...first, model: "other" }, signal)).toEqual(alternate);
    expect(await videoRules(actor(), signal)).toEqual(alternate);
    const provider = { ...first.provider, url: "https://other.example" };
    expect(await videoRules({ ...first, provider }, signal)).toEqual(alternate);
    const changed = { ...first.provider, updatedAt: new Date(1) };
    expect(await videoRules({ ...first, provider: changed }, signal)).toEqual(alternate);
    expect(await videoRules(first, signal)).toEqual(capabilities);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("expires even frequently read rules, fails closed during outage and retries after recovery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owner = actor();
    vi.spyOn(client, "fetchVideo")
      .mockResolvedValueOnce(discovery(capabilities))
      .mockResolvedValueOnce(Response.json({ error: {} }, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("Connection failed"))
      .mockResolvedValueOnce(discovery(null))
      .mockResolvedValueOnce(discovery(alternate));
    expect(await videoRules(owner, signal)).toEqual(capabilities);
    vi.setSystemTime(Date.now() + 29_999);
    expect(await videoRules(owner, signal)).toEqual(capabilities);
    vi.setSystemTime(Date.now() + 1);
    await expect(videoRules(owner, signal)).rejects.toMatchObject({ status: 503 });
    await expect(videoRules(owner, signal)).rejects.toThrow();
    await expect(videoRules(owner, signal)).rejects.toMatchObject({ status: 502 });
    const current = await videoRules(owner, signal);
    expect(current).toEqual(alternate);
    expect(() => resolveVideoSpec(current, { ...metadata, size: "1344x768" })).toThrow(
      expect.objectContaining({ status: 400 })
    );
  });

  it("bounds retained models even before expiry", async () => {
    const first = actor();
    vi.spyOn(client, "fetchVideo")
      .mockResolvedValueOnce(discovery(capabilities))
      .mockImplementation(async () => discovery(alternate));
    expect(await videoRules(first, signal)).toEqual(capabilities);
    for (let i = 0; i < 16; i++) await videoRules(actor(), signal);
    expect(await videoRules(first, signal)).toEqual(alternate);
  });

  it("does not return cached rules after cancellation", async () => {
    const owner = actor();
    vi.spyOn(client, "fetchVideo").mockResolvedValueOnce(discovery(capabilities));
    await videoRules(owner, signal);
    await expect(videoRules(owner, AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("rejects malformed or mismatched model envelopes without caching them", async () => {
    const owner = actor();
    vi.spyOn(client, "fetchVideo")
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(discovery(capabilities, "other"))
      .mockResolvedValueOnce(
        Response.json({ id: owner.model, object: "list", video: capabilities })
      )
      .mockResolvedValueOnce(discovery(capabilities));
    for (let i = 0; i < 3; i++) {
      await expect(videoRules(owner, signal)).rejects.toMatchObject({ status: 502 });
    }
    expect(await videoRules(owner, signal)).toEqual(capabilities);
  });

  const tier = alternate.tiers[0];
  it.each([
    ["missing capabilities", undefined],
    ["null capabilities", null],
    ["missing seconds", { ...alternate, seconds: undefined }],
    ["nonpositive minimum", { ...alternate, seconds: { min: 0, default: 1 } }],
    ["string minimum", { ...alternate, seconds: { min: "1", default: 2 } }],
    ["fractional default", { ...alternate, seconds: { min: 1, default: 1.5 } }],
    ["default below minimum", { ...alternate, seconds: { min: 2, default: 1 } }],
    ["unknown default size", { ...alternate, default_size: "800x600" }],
    ["missing tiers", { ...alternate, tiers: undefined }],
    ["empty tiers", { ...alternate, tiers: [] }],
    ["malformed tier after valid tier", { ...alternate, tiers: [tier, null] }],
    ["empty name", { ...alternate, tiers: [{ ...tier, name: "" }] }],
    ["noncanonical name", { ...alternate, tiers: [{ ...tier, name: " preview " }] }],
    ["duplicate name", { ...alternate, tiers: [tier, { ...tier, sizes: ["800x600"] }] }],
    ["ambiguous price tier", { ...alternate, tiers: [tier, { ...tier, name: "other" }] }],
    ["maximum below default", { ...alternate, tiers: [{ ...tier, max_seconds: 1 }] }],
    ["fractional maximum", { ...alternate, tiers: [{ ...tier, max_seconds: 3.5 }] }],
    ["overflowing maximum", { ...alternate, tiers: [{ ...tier, max_seconds: 2 ** 31 }] }],
    ["empty sizes", { ...alternate, tiers: [{ ...tier, sizes: [] }] }],
    ["string sizes", { ...alternate, tiers: [{ ...tier, sizes: "640x480" }] }],
    ["zero dimension", { ...alternate, tiers: [{ ...tier, sizes: ["640x480", "0x120"] }] }],
    ["non-string size", { ...alternate, tiers: [{ ...tier, sizes: ["640x480", 720] }] }],
    ["noncanonical size", { ...alternate, tiers: [{ ...tier, sizes: ["640x480", "640X480"] }] }],
    ["duplicate size", { ...alternate, tiers: [{ ...tier, sizes: ["640x480", "640x480"] }] }],
  ])("rejects %s before publishing or pricing", async (_, video) => {
    const owner = actor();
    vi.spyOn(client, "fetchVideo")
      .mockResolvedValueOnce(discovery(video))
      .mockResolvedValueOnce(discovery(capabilities));
    await expect(videoRules(owner, signal)).rejects.toMatchObject({
      status: 502,
      code: "invalid_video_response",
    });
    expect(await videoRules(owner, signal)).toEqual(capabilities);
  });
});
