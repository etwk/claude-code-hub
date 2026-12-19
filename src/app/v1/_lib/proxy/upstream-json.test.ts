// @vitest-environment node
import { zstdDecompressSync } from "node:zlib";
import { MemoryGovernor as Governor } from "../../../../../server-lib/memory-governor";
import { describe, expect, it, vi } from "vitest";
import type { MemoryGovernor } from "@/lib/memory/governor";
import { encodeUpstreamJson } from "./upstream-json";

const origin = "https://gateway.invalid";
const url = `${origin}/v1/chat/completions`;
const json = JSON.stringify({ messages: [{ role: "user", content: "repeat 你好".repeat(20000) }] });
const init = {
  method: "POST",
  body: json,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(json)),
  },
};
function budget(available = true) {
  const lease = { shrinkTo: vi.fn(), release: vi.fn() };
  const tryLease = vi.fn(() => (available ? lease : null));
  return { lease, tryLease, governor: { tryLease } as unknown as MemoryGovernor };
}

describe("private upstream request encoding", () => {
  it.each(["chat/completions", "responses", "messages"])(
    "round trips the final %s bytes without mutating retries",
    async (path) => {
      const { governor, lease } = budget();
      const sent = await encodeUpstreamJson(`${origin}/v1/${path}`, init, [origin], governor);
      expect(sent?.headers.get("content-encoding")).toBe("zstd");
      expect(sent?.headers.has("content-length")).toBe(false);
      expect(zstdDecompressSync(sent!.body)).toEqual(Buffer.from(json));
      expect(lease.shrinkTo).toHaveBeenCalledWith(sent!.body.buffer.byteLength);
      expect(lease.release).not.toHaveBeenCalled();
      expect(init.headers["Content-Length"]).toBe(String(Buffer.byteLength(json)));
      expect(init.body).toBe(json);
    }
  );
  it("leaves disabled, unrelated, raw, signed and out-of-budget requests alone", async () => {
    const { governor, tryLease } = budget();
    expect(await encodeUpstreamJson(url, init, [], governor)).toBeNull();
    for (const target of [url.replace(origin, `${origin}.other`), `${origin}/v1/images`]) {
      expect(await encodeUpstreamJson(target, init, [origin], governor)).toBeNull();
    }
    for (const change of [
      { method: "GET" },
      { body: new Uint8Array(150000) },
      { body: "{}" },
      { body: "x".repeat(16 * 1024 * 1024 + 1) },
      { headers: { "Content-Type": "text/plain" } },
      ...["Signature", "Content-Encoding", "Transfer-Encoding", "Content-Digest"].map((key) => ({
        headers: { ...init.headers, [key]: "value" },
      })),
    ]) {
      expect(await encodeUpstreamJson(url, { ...init, ...change }, [origin], governor)).toBeNull();
    }
    expect(tryLease).not.toHaveBeenCalled();
    expect(await encodeUpstreamJson(url, init, [origin], budget(false).governor)).toBeNull();
  });
  it("skips optional work above budget even with request admission disabled", async () => {
    const governor = new Governor({ enabled: false, limit: 1, monitor: false, remote: false });
    const request = governor.tryLease(2);
    expect(request).not.toBeNull();
    expect(await encodeUpstreamJson(url, init, [origin], governor)).toBeNull();
    expect(governor.snapshot().usedBytes).toBe(2);
    request?.release();
  });
  it("releases the extra reservation if aborted while encoding", async () => {
    const { governor, lease } = budget();
    const controller = new AbortController();
    const pending = encodeUpstreamJson(
      url,
      { ...init, signal: controller.signal },
      [origin],
      governor
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(lease.release).toHaveBeenCalledTimes(1);
  });
});
