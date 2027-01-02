import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:v8", { spy: true });

vi.mock("@/drizzle/db", () => ({
  db: {
    insert: vi.fn(() => ({
      values: vi.fn(async () => undefined),
    })),
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  },
}));

import { RawJsonBody } from "@/app/v1/_lib/proxy/raw-json-model";
import { ProxySession } from "@/app/v1/_lib/proxy/session";
import { AllocationEstimate } from "@/lib/body-store/allocation-estimate";
import { withRequestMemoryLifetime } from "@/lib/memory/request-lifetime";
import { MemoryGovernor } from "../../../server-lib/memory-governor";

const GOVERNOR_KEY = Symbol.for("cch.memoryGovernor");
const globals = globalThis as unknown as Record<symbol, unknown>;
const previousGovernor = globals[GOVERNOR_KEY];
let spoolDirectory: string;

beforeEach(async () => {
  // 使用工作区所在磁盘，避免 Linux 的 /tmp 挂载为 tmpfs。
  const root = path.join(process.cwd(), "tmp");
  await mkdir(root, { recursive: true });
  spoolDirectory = await mkdtemp(path.join(root, "cch-retained-lease-"));
  vi.stubEnv("CCH_MEMORY_SPILL_DIR", spoolDirectory);
});

afterEach(async () => {
  globals[GOVERNOR_KEY] = previousGovernor;
  vi.unstubAllEnvs();
  await rm(spoolDirectory, { recursive: true, force: true });
});

function installGovernor(limit = 256 * 1024 ** 2): MemoryGovernor {
  const governor = new MemoryGovernor({
    limit,
    remote: false,
    monitor: false,
    enabled: true,
  });
  globals[GOVERNOR_KEY] = governor;
  return governor;
}

function createContext(request: Request) {
  return {
    req: {
      method: request.method,
      url: request.url,
      raw: request,
      header(name?: string) {
        if (name) return request.headers.get(name) ?? undefined;
        return Object.fromEntries(request.headers.entries());
      },
    },
  } as never;
}

function estimateOf(bytes: Uint8Array): AllocationEstimate {
  const estimate = new AllocationEstimate();
  estimate.feed(bytes);
  return estimate;
}

describe("解析后的请求额度按实际持有量占用", () => {
  it("reserves overlapping V8 work before parsing and frees it when the response is cancelled", async () => {
    const governor = installGovernor();
    const heap = vi.mocked(getHeapStatistics);
    const real = heap();
    heap.mockReturnValue({ ...real, heap_size_limit: 20 * 1024 ** 2, used_heap_size: 0 });
    const open = async (size: number) =>
      withRequestMemoryLifetime(async () => {
        const request = new Request("https://hub.test/v1/chat/completions", {
          method: "POST",
          body: JSON.stringify({
            model: "m",
            messages: [{ role: "user", content: "x".repeat(size) }],
          }),
        });
        const session = await ProxySession.fromContext(createContext(request));
        // A policy that needs full text still has to claim the extra heap.
        const messages = session.request.message.messages as { content: string }[];
        expect(messages[0].content.length).toBe(size);
        return new Response("OK");
      });
    try {
      const first = await open(1024 ** 2);
      await expect(open(1024 ** 2)).rejects.toMatchObject({ statusCode: 429 });
      expect(await (await open(512)).text()).toBe("OK");
      await first.body!.cancel();
      expect(await (await open(1024 ** 2)).text()).toBe("OK");
      expect(governor.snapshot().usedBytes).toBe(0);
    } finally {
      heap.mockReset();
    }
  });
  it("holds unmodified chats concurrently under a budget too small for one eager parse", async () => {
    const mib = 1024 ** 2;
    const governor = installGovernor(6 * mib);
    const open = async (content: string, probe: boolean) =>
      withRequestMemoryLifetime(async () => {
        const body = JSON.stringify({ model: "m", messages: [{ role: "user", content }] });
        const request = new Request("https://hub.test/v1/chat/completions", {
          method: "POST",
          body,
        });
        const session = await ProxySession.fromContext(createContext(request));
        expect(session.isProbeRequest()).toBe(probe);
        session.beginProviderAttempt();
        const sent = session.request.rawJson!.serialize(session.request.message);
        expect(sent.parts[0].buffer).toBe(session.request.buffer);
        expect(sent.byteLength).toBe(Buffer.byteLength(body));
        return new Response("OK");
      });
    const pad = " ".repeat(mib);
    const responses = await Promise.all([
      open(`${pad}CoUnT`, true),
      open(`FO${pad}O`, false),
      open(`foo${pad}`, true),
      open(`not a probe${pad}`, false),
    ]);
    await Promise.all(responses.map((response) => response.body!.cancel()));
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("rejects before a native fallback or a policy read can exceed the remaining budget", async () => {
    const governor = installGovernor(2 * 1024 ** 2);
    const content = "x".repeat(1024 ** 2);
    const run = (duplicate: boolean) =>
      withRequestMemoryLifetime(async () => {
        const body = `{"model":"m","messages":[{"content":"${content}"${duplicate ? ',"content":"last"' : ""}}]}`;
        const request = new Request("https://hub.test/v1/chat/completions", {
          method: "POST",
          body,
        });
        const session = await ProxySession.fromContext(createContext(request));
        const messages = session.request.message.messages as { content: string }[];
        expect(() => messages[0].content).toThrow();
        // A best-effort consumer swallowing the first error cannot allow an unchecked send.
        session.beginProviderAttempt();
        return new Response("unexpected");
      });
    await expect(run(true)).rejects.toMatchObject({ statusCode: 429 });
    await expect(run(false)).rejects.toMatchObject({ statusCode: 429 });
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("持有量估算为原始字节、UTF-16 字符串、结构与出站副本，低于解析峰值", () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ messages: [{ role: "user", content: "x".repeat(100_000) }] })
    );
    const estimate = estimateOf(bytes);
    const structure = estimate.capacityBytes - 8192 - bytes.length * 8;
    expect(estimate.retainedBytes).toBe(8192 + bytes.length * 4 + structure);
    expect(estimate.retainedBytes).toBeLessThan(estimate.capacityBytes);
  });

  it("JSON 请求解析完成后 body_materialize 额度收缩到持有量，响应结束后归零", async () => {
    const governor = installGovernor();
    const text = JSON.stringify({
      model: "claude-sonnet-4",
      messages: Array.from({ length: 200 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user",
        content: [{ type: "text", text: `turn ${index} `.repeat(200) }],
      })),
    });
    const estimate = estimateOf(new TextEncoder().encode(text));

    const response = await withRequestMemoryLifetime(async () => {
      const request = new Request("http://localhost/v1/messages", { method: "POST", body: text });
      const session = await ProxySession.fromContext(createContext(request));
      expect(session.request.model).toBe("claude-sonnet-4");
      const ledger = governor.snapshot().leases!;
      expect(ledger.byTag.body_materialize).toMatchObject({
        count: 1,
        bytes: estimate.retainedBytes,
      });
      // 解析期间仍按完整峰值预留。
      expect(governor.snapshot().peakBytes).toBeGreaterThanOrEqual(estimate.capacityBytes);
      return new Response("OK");
    });
    expect(await response.text()).toBe("OK");
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("非 JSON 正文保留原始文本时同样收缩到持有量", async () => {
    const governor = installGovernor();
    const text = "not json ".repeat(50_000);
    const estimate = estimateOf(new TextEncoder().encode(text));

    const response = await withRequestMemoryLifetime(async () => {
      const request = new Request("http://localhost/v1/messages", { method: "POST", body: text });
      const session = await ProxySession.fromContext(createContext(request));
      expect(session.request.message).toEqual({ raw: text });
      expect(governor.snapshot().leases!.byTag.body_materialize.bytes).toBe(estimate.retainedBytes);
      return new Response("OK");
    });
    await response.text();
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("multipart 图片请求解析完成后同样收缩到持有量", async () => {
    const governor = installGovernor();
    const formData = new FormData();
    formData.append("model", "gpt-image-1.5");
    formData.append("prompt", "draw a cat");
    formData.append(
      "image[]",
      new File([new Uint8Array(200_000).fill(7)], "image.png", { type: "image/png" }),
      "image.png"
    );
    const request = new Request("https://proxy.example.com/v1/images/edits", {
      method: "POST",
      body: formData,
    });
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    const estimate = estimateOf(bytes);

    const response = await withRequestMemoryLifetime(async () => {
      await ProxySession.fromContext(createContext(request));
      expect(governor.snapshot().leases!.byTag.body_materialize.bytes).toBe(estimate.retainedBytes);
      return new Response("OK");
    });
    await response.text();
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("speech 正文按收到的字节持有：额度为正文字节及其成员索引，加上 hub 解析的小字段", async () => {
    // Admission at a quarter of what parsing the whole body would reserve (8 times its bytes).
    const recording = "UklGRiQAAABXQVZF".repeat(256 * 1024);
    const governor = installGovernor(2 * recording.length);
    const text = JSON.stringify({ model: "tts", input: "Two words.", ref_audio: recording });
    const whole = estimateOf(new TextEncoder().encode(text));
    const parsed = estimateOf(new TextEncoder().encode(text.replace(`"${recording}"`, "")));

    const response = await withRequestMemoryLifetime(async () => {
      const request = new Request("http://localhost/v1/audio/speech", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: text,
      });
      const session = await ProxySession.fromContext(createContext(request));
      expect(session.request.message.input).toBe("Two words.");
      expect(governor.snapshot().leases!.byTag.body_materialize).toMatchObject({
        count: 2,
        // The bytes with the structure their index costs, and the values parsed out of them.
        bytes: whole.indexedBytes + parsed.retainedBytes,
      });
      return new Response("OK");
    });
    await response.text();
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("speech 正文的成员索引在建立之前计入额度：额度不足时等待，不先扫描", async () => {
    // Twenty thousand small members: their index costs more than the whole limit.
    const governor = installGovernor(1024 * 1024);
    const members = Array.from({ length: 20_000 }, (_, index) => `"k${index}":0`).join(",");
    const text = `{"model":"tts","input":"Two words.",${members}}`;
    expect(text.length).toBeLessThan(256 * 1024);
    expect(estimateOf(new TextEncoder().encode(text)).indexedBytes).toBeGreaterThan(1024 * 1024);
    const from = vi.spyOn(RawJsonBody, "from");
    const controller = new AbortController();
    const request = new Request("http://localhost/v1/audio/speech", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
      signal: controller.signal,
    });
    const pending = withRequestMemoryLifetime(() =>
      ProxySession.fromContext(createContext(request))
    );
    await vi.waitFor(() => expect(governor.snapshot().waiting).toBe(1));
    expect(from).not.toHaveBeenCalled();
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(from).not.toHaveBeenCalled();
    expect(governor.snapshot().usedBytes).toBe(0);
  });
});
