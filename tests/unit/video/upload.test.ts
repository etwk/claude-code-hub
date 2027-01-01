// @vitest-environment node
import { Buffer } from "node:buffer";
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleVideo } from "@/app/v1/_lib/video/handler";
import { VideoError, type VideoMetadata } from "@/app/v1/_lib/video/types";
import { createUpload } from "@/app/v1/_lib/video/upload";

// Use the real handler and stream without touching storage or opening an HTTP connection.
vi.mock("@/app/v1/_lib/video/access", () => ({
  checkVideoPrompt: async () => {},
  authorizeJob: (c: Context, kind: string) => ({
    kind,
    user: { id: Number(c.req.raw.headers.get("x-test-user")) },
    key: { id: 1 },
    model: "video-demo",
  }),
}));
vi.mock("@/app/v1/_lib/video/costs", () => ({}));
const jobs = vi.hoisted(() => ({
  reserveJob: vi.fn(),
  rejectSubmission: vi.fn(),
  releaseSubmission: vi.fn(),
}));
vi.mock("@/app/v1/_lib/video/jobs", () => jobs);
vi.mock("@/app/v1/_lib/video/rules", () => ({}));
vi.mock("@/app/v1/_lib/video/sync", () => ({}));
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/app/v1/_lib/video/client", () => ({ fetchVideo: dispatch }));

const JSON_TYPE = "application/json; charset=utf-8";
const BOUNDARY = "test-partition";
const FORM_TYPE = `multipart/form-data; boundary="${BOUNDARY}"`;
const REQUIRED = { model: "video-demo", prompt: "Clouds" };
const VALID = Buffer.from(JSON.stringify(REQUIRED));

function request(body: ReadableStream<Uint8Array>, headers: HeadersInit, signal?: AbortSignal) {
  return new Request("https://example.test/v1/videos", {
    method: "POST",
    headers,
    body,
    signal,
    duplex: "half",
  } as RequestInit);
}

function chunked(bytes: Buffer, type = JSON_TYPE, step = bytes.length, length = bytes.length) {
  let offset = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.subarray(offset, offset + step));
        offset += step;
      },
    },
    { highWaterMark: 0 }
  );
  return request(body, { "content-length": String(length), "content-type": type });
}

async function check(
  bytes: Buffer,
  metadata: VideoMetadata,
  type = JSON_TYPE,
  step = bytes.length
) {
  const admit = vi.fn(async (_meta: VideoMetadata) => {});
  const stream = await createUpload(chunked(bytes, type, step), admit);
  const forwarded = Buffer.from(await new Response(stream).arrayBuffer());
  expect(forwarded.equals(bytes)).toBe(true);
  expect(admit.mock.calls).toEqual([[metadata]]);
}

async function rejectBody(input: Request) {
  const admit = vi.fn();
  const read = createUpload(input, admit).then((stream) => new Response(stream).arrayBuffer());
  await expect(read).rejects.toMatchObject({ status: 400 });
  expect(admit).not.toHaveBeenCalled();
  expect(input.body?.locked).toBe(false);
}

function part(name: string, value: string, extra = "") {
  return `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n\r\n${value}\r\n`;
}
const REQUIRED_PARTS = part("model", REQUIRED.model) + part("prompt", REQUIRED.prompt);
const END = `--${BOUNDARY}--`;

// Header-only failures should not force a single byte out of a potentially very large sender.
describe("video upload headers", () => {
  it.each([
    [{}, 411],
    [{ "content-length": "1, 1" }, 411],
    [{ "content-length": "2e4" }, 411],
    [{ "content-length": "-2" }, 411],
    [{ "content-length": "0" }, 400],
    [{ "content-length": "9007199254740993" }, 400],
    [{ "content-length": "1", "transfer-encoding": "chunked" }, 400],
    [{ "content-length": "1", "content-encoding": "gzip" }, 415],
    [{ "content-length": "1", "content-type": "text/plain" }, 415],
    [{ "content-length": "1", "content-type": "application/json; charset=utf-16" }, 400],
    [{ "content-length": "1", "content-type": "multipart/form-data" }, 400],
    [{ "content-length": "1", "content-type": `${FORM_TYPE}; BOUNDARY=other` }, 400],
    [{ "content-length": "1", "content-type": `${FORM_TYPE}; charset=latin1` }, 400],
    [
      { "content-length": "1", "content-type": `multipart/form-data; boundary=${"a".repeat(71)}` },
      400,
    ],
  ] as const)("rejects bad framing before a read: %j", async (headers, status) => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const input = request(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
      "content-type": JSON_TYPE,
      ...headers,
    });
    await expect(createUpload(input, vi.fn())).rejects.toMatchObject({ status });
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("raw video JSON", () => {
  it.each([1, 3, 29, 65_536])(
    "decodes top-level controls only across %i-byte reads",
    async (step) => {
      const json = String.raw`{
      "seed":9223372036854775807,"task":"demo","conditions":[{"model":null,"seconds":30,"prompt":"x","uri":"data:image/png;base64,QQ=="}],
      "input_reference":"data:image/png;base64,e30=","nested":[false,{},null,-1.2e-7],
      "m\u006fdel":"video-demo","s\u0065conds":14,"size":"800x400",
      "prompt":"雪 \uD834\uDD1E \"prompt\":\n\\"
    }`;
      await check(
        Buffer.from(json),
        { model: REQUIRED.model, seconds: 14, size: "800x400", prompt: '雪 𝄞 "prompt":\n\\' },
        JSON_TYPE,
        step
      );
    }
  );

  it("handles late controls after data URLs larger than the inspection block", async () => {
    const media = `data:image/png;base64,${"AQID".repeat(45_000)}`;
    const bytes = Buffer.from(
      JSON.stringify({ conditions: [{ uri: media }], ...REQUIRED, seconds: "8" })
    );
    await check(bytes, { ...REQUIRED, seconds: "8" });
  });

  it("counts Unicode characters, not encoded bytes, at the prompt limit", async () => {
    const meta = { ...REQUIRED, prompt: "𝄞".repeat(20_000) };
    await check(Buffer.from(JSON.stringify(meta)), meta);
    await rejectBody(chunked(Buffer.from(JSON.stringify({ ...meta, prompt: `${meta.prompt}x` }))));
    await rejectBody(chunked(Buffer.from(JSON.stringify({ ...meta, prompt: "x".repeat(20_001) }))));
  });

  it.each([
    "[]",
    "null",
    `[${VALID}]`,
    `${VALID}{}`,
    `${VALID} trailing`,
    `${VALID.toString().slice(0, -1)}`,
    '{"model":"m","prompt":"p",}',
    '{"model":"m","prompt":"p","seed":01}',
    '{"model":"m","prompt":"p","conditions":[true,]}',
    '{"prompt":"p"}',
    '{"model":"m","extra":{"prompt":"p"}}',
    '{"model":" ","prompt":"p"}',
    '{"model":"m","prompt":"\\t"}',
    '{"model":true,"prompt":"p"}',
    '{"model":"m","prompt":[]}',
    '{"model":"m","prompt":"\\ud800"}',
    '{"model":"m","prompt":"p","mo\\u0064el":"m"}',
    '{"model":"m","prompt":"p","seconds":"4","s\\u0065conds":14}',
    '{"model":"m","prompt":"p","seconds":null}',
    '{"model":"m","prompt":"p","seconds":1e2}',
    '{"model":"m","prompt":"p","seconds":4.00000000000000001}',
    '{"model":"m","prompt":"p","seconds":"4.0"}',
    '{"model":"m","prompt":"p","size":3}',
    '{"model":"m","prompt":"p","size":{}}',
    '{"model":"m","prompt":"p","size":""}',
  ])("rejects malformed or ambiguous controls: %s", async (body) => {
    await rejectBody(chunked(Buffer.from(body), JSON_TYPE, 2));
  });

  it("rejects invalid UTF-8 even in discarded bytes or an unfinished trailing sequence", async () => {
    const broken = Buffer.concat([
      Buffer.from('{"data":"'),
      Buffer.of(0xff),
      Buffer.from('",'),
      VALID.subarray(1),
    ]);
    await rejectBody(chunked(broken, JSON_TYPE, 1));
    await rejectBody(chunked(Buffer.concat([VALID, Buffer.of(0xe4, 0xbc)])));
  });

  it("bounds parser state for pathological keys and nesting", async () => {
    const deep = `{"other":${"[".repeat(100)}0${"]".repeat(100)},${VALID.toString().slice(1)}`;
    await rejectBody(chunked(Buffer.from(deep)));
    await rejectBody(
      chunked(Buffer.from(JSON.stringify({ ["x".repeat(8192)]: false, ...REQUIRED })), JSON_TYPE, 5)
    );
  });
});

describe("video multipart", () => {
  it.each([1, 2, 17, 137, 65_536])(
    "skips binary parts and retains late controls across %i-byte reads",
    async (step) => {
      const file = part("ref", "", '; filename="long; name.png"\r\nContent-Type: image/png').slice(
        0,
        -2
      );
      const bytes = Buffer.concat([
        Buffer.from(file),
        Buffer.of(0xff, 0, 0x80),
        Buffer.from(`\r\n--${BOUNDARY}x\r\n--${BOUNDARY}-not-a-delimiter\r\n`),
        Buffer.from(part("conditions", '[{"uri":"upload:ref","seconds":999}]')),
        Buffer.from(part("seed", "9223372036854775807") + part("task", "example")),
        Buffer.from(part("seconds", "6") + part("prompt", "雪\r\n𝄞") + part("size", "800x400")),
        Buffer.from(`${part("model", REQUIRED.model)}${END}\r\n`),
      ]);
      await check(
        bytes,
        { model: REQUIRED.model, seconds: "6", size: "800x400", prompt: "雪\r\n𝄞" },
        FORM_TYPE,
        step
      );
    }
  );

  it("accepts a large non-file reference, token parameter and no final newline", async () => {
    const data = `data:image/png;base64,${"AAAA".repeat(50_000)}`;
    const bytes = Buffer.from(part("input_reference", data) + REQUIRED_PARTS + END);
    await check(bytes, REQUIRED, `multipart/form-data; boundary=${BOUNDARY}`);
  });

  it.each([
    REQUIRED_PARTS,
    `${REQUIRED_PARTS}${END}\r`,
    `${REQUIRED_PARTS}${END}x`,
    `${REQUIRED_PARTS}${END}\r\n${part("seconds", "10")}`,
    REQUIRED_PARTS + part("model", "extra") + END,
    REQUIRED_PARTS + part("seconds", "4") + part("seconds", "8") + END,
    REQUIRED_PARTS + part("size", "800x400", '; filename=""') + END,
    REQUIRED_PARTS + part("ref", "x", '; name="seconds"') + END,
    REQUIRED_PARTS + part("ref", "x", "; name*=utf-8''seconds") + END,
    REQUIRED_PARTS + part("ref", "x", '\r\ncontent-disposition: form-data; name="seconds"') + END,
    REQUIRED_PARTS + part("seconds", "4", "\r\nContent-Transfer-Encoding: base64") + END,
    REQUIRED_PARTS + part("seconds", "4", "\r\nBad header") + END,
    REQUIRED_PARTS + part("seconds", "4", "\r\n folded") + END,
    REQUIRED_PARTS + part("seconds", "4", "\r\nX-Test: a\nb") + END,
    part("prompt", "p", '; filename="file"') + part("model", "m") + END,
  ])("rejects truncated or ambiguous form structure (case %#)", async (raw) => {
    await rejectBody(chunked(Buffer.from(raw), FORM_TYPE, 7));
  });

  it("rejects oversized headers and invalid text without decoding binary file bytes", async () => {
    const big = part("ref", "x", `; filename="${"a".repeat(17_000)}"`) + REQUIRED_PARTS + END;
    await rejectBody(chunked(Buffer.from(big), FORM_TYPE, 17));
    const bytes = Buffer.from(REQUIRED_PARTS + END);
    bytes[bytes.indexOf(REQUIRED.prompt)] = 0xff;
    await rejectBody(chunked(bytes, FORM_TYPE, 1));
  });
});

describe("video upload lifecycle", () => {
  it("rejects short, overlong and late extra chunks without admission", async () => {
    await rejectBody(chunked(VALID, JSON_TYPE, 5, VALID.length + 1));
    await rejectBody(chunked(VALID, JSON_TYPE, VALID.length, VALID.length - 1));
    await rejectBody(
      chunked(Buffer.concat([VALID, Buffer.of(32)]), JSON_TYPE, VALID.length, VALID.length)
    );
  });

  it("prefetches only the first chunk and gates the exact last bytes on admission", async () => {
    const enter = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const input = chunked(VALID, JSON_TYPE, VALID.length - 1);
    const admit = vi.fn(async () => {
      enter.resolve();
      await release.promise;
    });
    const stream = await createUpload(input, admit);
    expect(input.bodyUsed).toBe(true);
    expect(admit).not.toHaveBeenCalled();
    const reader = stream.getReader();
    expect((await reader.read()).value).toEqual(VALID.subarray(0, -1));
    expect(admit).not.toHaveBeenCalled();
    const final = reader.read();
    await enter.promise;
    expect(await Promise.race([final, Promise.resolve("held")])).toBe("held");
    release.resolve();
    expect((await final).value).toEqual(VALID.subarray(-1));
    expect((await reader.read()).done).toBe(true);
    expect(admit).toHaveBeenCalledOnce();
    expect(input.body?.locked).toBe(false);
  });

  it("propagates a reservation refusal instead of releasing the final block", async () => {
    const denied = new VideoError(429, "Limit reached.");
    const stream = await createUpload(chunked(VALID), async () => {
      throw denied;
    });
    await expect(stream.getReader().read()).rejects.toBe(denied);
  });

  it("cancels the source on early invalid metadata without waiting for the rest", async () => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(Buffer.from(`{"model":"${"x".repeat(1024)}`));
    });
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const input = request(body, {
      "content-length": String(200 * 1024 * 1024),
      "content-type": JSON_TYPE,
    });
    await rejectBody(input);
    expect(cancel).toHaveBeenCalledOnce();
    expect(pull).toHaveBeenCalledOnce();
  });

  it.each(["client", "provider", "reader"])(
    "interrupts a stalled read on %s cancellation",
    async (source) => {
      const client = new AbortController();
      const provider = new AbortController();
      const waiting = Promise.withResolvers<void>();
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>(
        {
          start: (controller) => controller.enqueue(Buffer.from("{")),
          pull: () => waiting.resolve(),
          cancel,
        },
        { highWaterMark: 0 }
      );
      const input = request(
        body,
        { "content-length": "50", "content-type": JSON_TYPE },
        client.signal
      );
      const admit = vi.fn();
      const stream = await createUpload(input, admit, provider.signal);
      const reader = stream.getReader();
      await reader.read();
      const result = reader.read();
      await waiting.promise;
      if (source === "reader") {
        await reader.cancel();
        expect((await result).done).toBe(true);
      } else {
        (source === "client" ? client : provider).abort();
        await expect(result).rejects.toBeInstanceOf(VideoError);
      }
      expect(admit).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    }
  );

  it("does not release a pending final block when the provider closes during admission", async () => {
    const provider = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const stream = await createUpload(
      chunked(VALID),
      async () => {
        started.resolve();
        await finish.promise;
      },
      provider.signal
    );
    const result = stream.getReader().read();
    await started.promise;
    provider.abort();
    finish.resolve();
    await expect(result).rejects.toBeInstanceOf(VideoError);
  });
  it("does not expose arbitrary source error messages", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("private input");
      },
    });
    const input = request(body, { "content-length": "50", "content-type": JSON_TYPE });
    await expect(createUpload(input, vi.fn())).rejects.toMatchObject({
      status: 400,
      message: expect.not.stringContaining("private input"),
    });
  });
});

describe("video reservation handoff", () => {
  const bytes = Buffer.from(JSON.stringify({ ...REQUIRED, seconds: 5, size: "800x400" }));
  const job = { id: "local-job", submissionToken: "attempt" };
  function post(signal?: AbortSignal) {
    const raw = request(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      {
        "content-length": String(bytes.length),
        "content-type": JSON_TYPE,
        "idempotency-key": "retry",
        "x-test-user": "12",
      },
      signal
    );
    return handleVideo({ req: { raw } } as Context);
  }

  beforeEach(() => {
    dispatch.mockReset();
    jobs.reserveJob.mockReset();
    jobs.rejectSubmission.mockReset();
    jobs.releaseSubmission.mockReset();
  });

  it.each(["client", "reader"])(
    "removes a reservation completed after %s cancellation",
    async (side) => {
      const started = Promise.withResolvers<void>();
      const hold = Promise.withResolvers<typeof job>();
      const aborted = Promise.withResolvers<void>();
      const client = new AbortController();
      jobs.reserveJob.mockImplementationOnce(() => {
        started.resolve();
        return hold.promise;
      });
      let reader!: ReadableStreamDefaultReader<Uint8Array>;
      dispatch.mockImplementationOnce(async (_provider, _path, { body, signal }) => {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        reader = body.getReader();
        const result = await reader.read();
        if (result.value) throw new Error("unexpected final bytes");
        throw new Error("reader closed");
      });
      const pending = post(client.signal);
      await started.promise;
      if (side === "client") client.abort();
      else await reader.cancel();
      await aborted.promise;
      hold.resolve(job);
      expect((await pending).status).toBe(400);
      expect(jobs.rejectSubmission).toHaveBeenCalledWith(job);
      expect(jobs.releaseSubmission).toHaveBeenCalledWith(job);
      expect(jobs.rejectSubmission).toHaveBeenCalledBefore(jobs.releaseSubmission);
      dispatch.mockRejectedValueOnce(new VideoError(503, "Unavailable"));
      expect((await post()).status).toBe(503);
    }
  );

  it("keeps an ambiguous hold if the connection breaks after the last block", async () => {
    jobs.reserveJob.mockResolvedValueOnce(job);
    dispatch.mockImplementationOnce(async (_provider, _path, { body }) => {
      await body.getReader().read();
      throw new Error("reply lost");
    });
    expect((await post()).status).toBe(502);
    expect(jobs.releaseSubmission).toHaveBeenCalledWith(job);
    expect(jobs.rejectSubmission).not.toHaveBeenCalled();
  });
});

function sender(user: number, length = 1024 * 1024) {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        source = controller;
      },
      cancel,
    },
    { highWaterMark: 0 }
  );
  const input = request(body, {
    "content-length": String(length),
    "content-type": JSON_TYPE,
    "x-test-user": String(user),
  });
  const response = handleVideo({ req: { raw: input } } as Context);
  return { source, cancel, response };
}

describe("video upload deadlines and slots", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    dispatch
      .mockReset()
      .mockImplementation((_provider, _path, { body }) => body.pipeTo(new WritableStream()));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reserves no streaming slot before nonempty data and caps waiting tenants separately", async () => {
    const first = sender(1);
    const second = sender(2);
    first.source.enqueue(Buffer.alloc(0));
    expect((await sender(1).response).status).toBe(429);
    expect(dispatch).not.toHaveBeenCalled();
    const active = sender(3);
    active.source.enqueue(Buffer.from("{"));
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).toHaveBeenCalledOnce();
    expect((await sender(3).response).status).toBe(429);
    const more = Array.from({ length: 6 }, (_, index) => sender(index + 4));
    expect((await sender(10).response).status).toBe(429);
    await vi.advanceTimersByTimeAsync(5_000);
    for (const waiting of [first, second, ...more]) {
      expect((await waiting.response).status).toBe(408);
      expect(waiting.cancel).toHaveBeenCalledOnce();
    }
    expect(dispatch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await active.response).status).toBe(408);
    expect(active.cancel).toHaveBeenCalledOnce();
  });

  it("promotes at most two concurrent senders and releases slots on idle timeout", async () => {
    const attempts = [sender(1), sender(2), sender(3)];
    for (const attempt of attempts) attempt.source.enqueue(Buffer.from("{"));
    await vi.advanceTimersByTimeAsync(0);
    expect((await attempts[2].response).status).toBe(429);
    expect(attempts[2].cancel).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect((await sender(4).response).status).toBe(429);
    await vi.advanceTimersByTimeAsync(10_000);
    for (const active of attempts.slice(0, 2)) expect((await active.response).status).toBe(408);
    const retry = sender(1, 2);
    retry.source.enqueue(Buffer.from("{}"));
    retry.source.close();
    expect((await retry.response).status).toBe(400);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("times out a trickle even though each byte arrives before the idle deadline", async () => {
    const { source, cancel, response } = sender(1);
    source.enqueue(Buffer.from("{"));
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(6_000);
      source.enqueue(Buffer.of(32));
    }
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await response;
    expect(result.status).toBe(408);
    expect(await result.json()).toMatchObject({ error: { code: "upload_timeout" } });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps any upload, whatever its length and duration, that holds the minimum rate", async () => {
    // Let any wall-clock deadline run on the fake clock too.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return deadline.signal;
    });
    // 4 GiB declared: far beyond any size or duration the hub once set for uploads.
    const { source, cancel, response } = sender(1, 4 * 1024 ** 3);
    const half = Buffer.alloc(128 * 1024, 32);
    source.enqueue(Buffer.of(32));
    // 40 windows of 15 s: 600 s, twice as long as any provider deadline the hub once copied.
    // Each window reaches its milestone just before its deadline, the first counting the
    // preflight byte.
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(7_400);
      source.enqueue(half);
      await vi.advanceTimersByTimeAsync(7_400);
      source.enqueue(i === 0 ? half.subarray(1) : half);
    }
    await vi.advanceTimersByTimeAsync(7_400);
    source.enqueue(half);
    await vi.advanceTimersByTimeAsync(7_400);
    source.enqueue(half.subarray(1)); // one byte short, despite continuing traffic
    expect(cancel).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect((await response).status).toBe(408);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("renews on substantive progress but still requires EOF after the declared length", async () => {
    const bytes = Buffer.alloc(256 * 1024, 32);
    const { source, response, cancel } = sender(1, bytes.length + VALID.length + 1);
    source.enqueue(Buffer.of(32));
    await vi.advanceTimersByTimeAsync(8_000);
    source.enqueue(bytes);
    await vi.advanceTimersByTimeAsync(8_000);
    source.enqueue(VALID);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await response).status).toBe(408);
  });

  it("stops the upload deadlines before quota preflight and the provider reply", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const timeout = vi.fn();
    const stream = await createUpload(
      chunked(VALID),
      async () => {
        entered.resolve();
        await release.promise;
      },
      undefined,
      undefined,
      { interrupt: timeout, handoff: vi.fn() }
    );
    const read = new Response(stream).text();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    release.resolve();
    expect(await read).toBe(VALID.toString());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(timeout).not.toHaveBeenCalled();
  });
});
