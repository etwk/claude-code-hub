// @vitest-environment node
import { Readable } from "node:stream";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProxyForwarder } from "@/app/v1/_lib/proxy/forwarder";
import * as config from "@/lib/config/env.schema";
import * as memory from "@/lib/memory/governor";
import { withRequestMemoryLifetime } from "@/lib/memory/request-lifetime";

const mocks = vi.hoisted(() => ({
  Agent: vi.fn(),
  ProxyAgent: vi.fn(),
  setGlobalDispatcher: vi.fn(),
  request: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("undici", () => mocks);

const origin = "https://gateway.invalid";
const env = config.EnvSchema.shape.UPSTREAM_ZSTD_ORIGINS;
// biome-ignore lint/complexity/useLiteralKeys: Keep the private dispatch method type-checked without exposing it.
const dispatch = ProxyForwarder["fetchWithoutAutoDecode"];

afterEach(() => {
  vi.restoreAllMocks();
  mocks.request.mockReset();
});

describe("upstream wire encoding", () => {
  it("requires exact canonical origins and defaults to no compression", () => {
    expect(env.parse(undefined)).toEqual([]);
    expect(env.parse(` ${origin}, http://localhost:9001 `)).toEqual([
      origin,
      "http://localhost:9001",
    ]);
    for (const invalid of [
      "*",
      "ftp://other.invalid",
      "https://user@other.invalid",
      `${origin}/`,
      `${origin}/v1`,
      `${origin}?x=1`,
      `${origin},`,
    ]) {
      expect(env.safeParse(invalid).success).toBe(false);
    }
  });

  it("dispatches once, releases the lease, and leaves the next provider a plain request", async () => {
    const lease = { shrinkTo: vi.fn(), release: vi.fn() };
    const governor = {
      tryLeaseOptional: vi.fn(async () => lease),
    } as unknown as memory.MemoryGovernor;
    vi.spyOn(memory, "getMemoryGovernor").mockReturnValue(governor);
    const settings = { ...config.getEnvConfig(), UPSTREAM_ZSTD_ORIGINS: [origin] };
    vi.spyOn(config, "getEnvConfig").mockReturnValue(settings);
    const body = JSON.stringify({
      messages: [{ role: "user", content: "discussion".repeat(20000) }],
    });
    const headers = new Headers({
      "content-type": "application/json",
      "content-length": String(body.length),
    });
    const init = { method: "POST", headers, body };
    const dispatched = vi.fn();
    mocks.request.mockImplementation(() => ({
      statusCode: 415,
      headers: {},
      body: Readable.from([Buffer.from("unsupported")]),
    }));
    const send = (target: string) =>
      withRequestMemoryLifetime(() =>
        dispatch(`${target}/v1/chat/completions`, init, 1, "test", undefined, false, dispatched)
      );
    const first = await send(origin);
    expect(first.status).toBe(415);
    expect(await first.text()).toBe("unsupported");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(dispatched).toHaveBeenCalledTimes(1);
    const wire = mocks.request.mock.calls[0][1];
    expect(wire.headers["content-encoding"]).toBe("zstd");
    expect(wire.headers["content-length"]).toBeUndefined();
    expect(zstdDecompressSync(wire.body).toString()).toBe(body);
    expect(lease.release).toHaveBeenCalledTimes(1);
    await (await send("https://other.invalid")).text();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1][1].body).toBe(body);
    expect(mocks.request.mock.calls[1][1].headers).toEqual(Object.fromEntries(headers));
    expect(governor.tryLeaseOptional).toHaveBeenCalledTimes(1);
  });
});
