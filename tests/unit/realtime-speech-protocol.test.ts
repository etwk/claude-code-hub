import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const MODEL = "qwen3-tts-1.7b";
const PRESET = { voice: "Ryan" };
const SAMPLE = Buffer.from([0x00, 0x80, 0xff, 0x7f]);

type Frame = Record<string, unknown> & {
  type: string;
  event_id: string;
  item_id?: string;
  response?: { id: string };
};
type SpeechBody = Record<string, unknown> & { input: string };
type Synthesize = (body: SpeechBody, onAudio: (pcm: Buffer) => Promise<void>) => Promise<void>;
type Options = {
  model: string;
  signal?: AbortSignal | undefined;
  emit: (frame: Frame) => Promise<void>;
  synthesize: Synthesize;
};

const { createSpeechSession, SpeechProtocolError } = createRequire(import.meta.url)(
  "../../server-lib/realtime-speech-protocol.cjs"
) as {
  SpeechProtocolError: typeof Error;
  createSpeechSession: (options: Options) => {
    start(): Promise<void>;
    receive(event: unknown): Promise<boolean>;
  };
};

function harness(overrides: Partial<Options> = {}) {
  const frames: Frame[] = [];
  const bodies: SpeechBody[] = [];
  const session = createSpeechSession({
    model: overrides.model ?? MODEL,
    emit: async (frame) => {
      frames.push(frame);
      await overrides.emit?.(frame);
    },
    synthesize: async (body, onAudio) => {
      bodies.push(body);
      if (overrides.synthesize) await overrides.synthesize(body, onAudio);
      else await onAudio(SAMPLE);
    },
    signal: overrides.signal,
  });
  return {
    ...session,
    frames,
    bodies,
    update: (settings: Record<string, unknown>) =>
      session.receive({ type: "session.update", session: settings }),
    append: (text: string) => session.receive({ type: "input_text_buffer.append", text }),
    commit: () => session.receive({ type: "input_text_buffer.commit" }),
    clear: () => session.receive({ type: "input_text_buffer.clear" }),
    finish: () => session.receive({ type: "session.finish" }),
  };
}

function frameTypes(frames: Frame[]) {
  return frames.map((frame) => frame.type);
}

describe("realtime speech protocol", () => {
  it("splits fragmented text into separate responses, preserving punctuation and identifier links", async () => {
    const h = harness();
    await h.start();
    expect(await h.update({ ...PRESET, language_type: "English" })).toBe(false);
    await h.append("  Value 3.14");
    expect(h.bodies).toEqual([]);
    expect(await h.append(".\u0085Next？！\n \n tail ")).toBe(false);
    expect(h.bodies.map((body) => body.input)).toEqual(["Value 3.14.", "Next？！"]);
    expect(await h.finish()).toBe(true);
    expect(h.bodies).toEqual(
      ["Value 3.14.", "Next？！", "tail"].map((input) => ({
        model: MODEL,
        stream: true,
        response_format: "pcm",
        voice: PRESET.voice,
        language: "English",
        input,
      }))
    );
    expect(h.frames.slice(0, 2).map((frame) => frame.session)).toEqual([
      { model: MODEL, sample_rate: 24000, response_format: "pcm" },
      { model: MODEL, sample_rate: 24000, response_format: "pcm", mode: "server_commit" },
    ]);
    const payloads = h.frames.map(({ event_id, ...payload }) => ({ event_id, payload }));
    const ids: (string | undefined)[] = payloads.map(({ event_id }) => event_id);
    for (let i = 0; i < 3; i++) {
      const burst = payloads.slice(2 + 5 * i, 7 + 5 * i).map(({ payload }) => payload);
      const itemId = burst[0]?.item_id;
      const responseId = burst[1]?.response?.id;
      const audio = { item_id: itemId, response_id: responseId, output_index: 0, content_index: 0 };
      expect(burst).toEqual([
        { type: "input_text_buffer.committed", item_id: itemId },
        { type: "response.created", response: { id: responseId, status: "in_progress" } },
        { type: "response.audio.delta", ...audio, delta: "AID/fw==" },
        { type: "response.audio.done", ...audio },
        {
          type: "response.done",
          response_id: responseId,
          response: { id: responseId, status: "completed" },
        },
      ]);
      ids.push(itemId, responseId);
    }
    for (const id of ids) expect(id).toMatch(/^[\da-f]{32}$/);
    expect(new Set(ids).size).toBe(ids.length);
    expect(payloads.slice(17).map(({ payload }) => payload)).toEqual([
      { type: "session.finished" },
    ]);
    await expect(h.append("after finish!")).rejects.toThrow("Speech session is not ready.");
  });

  it("clears unsynthesized text and permits reconfiguration without leaking settings", async () => {
    const h = harness();
    await h.start();
    await h.update({ ...PRESET, mode: "commit" });
    await h.append("Discard me!");
    expect(await h.clear()).toBe(false);
    await h.update({ instructions: "Sound warm.", mode: "commit" });
    await h.append("  Keep this! ");
    await h.append("And this? ");
    expect(h.bodies).toEqual([]);
    expect(await h.commit()).toBe(false);
    await h.append(" \u0085\n");
    expect(await h.finish()).toBe(true);
    expect(h.bodies).toEqual([
      {
        model: MODEL,
        input: "Keep this! And this?",
        stream: true,
        response_format: "pcm",
        instructions: "Sound warm.",
      },
    ]);
    expect(frameTypes(h.frames).slice(0, 4)).toEqual([
      "session.created",
      "session.updated",
      "input_text_buffer.cleared",
      "session.updated",
    ]);
    expect(JSON.stringify(h.frames)).not.toContain("Sound warm.");
    expect(JSON.stringify(h.frames)).not.toContain("Discard me!");
  });

  it("commits a period at the end of the current fragment, without waiting for the next one", async () => {
    const h = harness();
    await h.start();
    await h.update(PRESET);
    await h.append("3.");
    expect(h.bodies.map((body) => body.input)).toEqual(["3."]);
    await h.append("14.\ufeffmore");
    expect(h.bodies.map((body) => body.input)).toEqual(["3."]);
    await h.finish();
    expect(h.bodies.map((body) => body.input)).toEqual(["3.", "14.\ufeffmore"]);
  });

  it("passes a consented clone unchanged and gives language_type precedence without echoing private data", async () => {
    const h = harness();
    const refAudio = "data:audio/wav;base64,UklGRgAAAABXQVZF";
    await h.start();
    await h.update({
      ref_audio: refAudio,
      ref_text: "Reference transcript",
      voice_consent: true,
      language: "Auto",
      language_type: "Chinese",
      sample_rate: 24000,
      response_format: "pcm",
    });
    await h.append("Private prompt!");
    expect(h.bodies).toEqual([
      {
        model: MODEL,
        input: "Private prompt!",
        stream: true,
        response_format: "pcm",
        ref_audio: refAudio,
        ref_text: "Reference transcript",
        voice_consent: true,
        language: "Chinese",
      },
    ]);
    const wire = JSON.stringify(h.frames);
    for (const secret of [refAudio, "Reference transcript", "Private prompt!"]) {
      expect(wire).not.toContain(secret);
    }
  });

  it.each([
    ["model even if unchanged", { ...PRESET, model: MODEL }],
    ["HTTP-only fields", { ...PRESET, input: "injected", stream: false }],
    ["prototype field", JSON.parse('{"voice":"Ryan","__proto__":{"model":"private"}}')],
    ["blank voice", { voice: "\u0085 " }],
    ["invalid voice with instructions", { voice: null, instructions: "Say hello." }],
    ["blank preset instructions", { ...PRESET, instructions: "  " }],
    ["blank design", { instructions: "\n" }],
    ["reference without consent", { ref_audio: "clip" }],
    ["string consent", { ref_audio: "clip", voice_consent: "true" }],
    ["blank reference", { ref_audio: " ", voice_consent: true }],
    ["blank reference text", { ref_audio: "clip", voice_consent: true, ref_text: "\t" }],
    ["mixed clone and preset", { ...PRESET, ref_audio: "clip", voice_consent: true }],
    ["standalone reference text", { ...PRESET, ref_text: "orphan" }],
    ["invalid language", { ...PRESET, language_type: 12 }],
    ["wrong mode", { ...PRESET, mode: "auto" }],
    ["wrong sample rate", { ...PRESET, sample_rate: "24000" }],
    ["non-PCM live format", { ...PRESET, response_format: "wav" }],
  ])("rejects %s instead of synthesizing or emitting an error frame", async (_, settings) => {
    const h = harness();
    await h.start();
    await expect(h.update(settings)).rejects.toThrow(SpeechProtocolError);
    expect(frameTypes(h.frames)).toEqual(["session.created"]);
    expect(h.bodies).toEqual([]);
  });

  it.each([
    { event: null },
    { event: [] },
    { event: "session.update" },
    { event: { type: "input_text_buffer.append", text: 42 } },
    { event: { type: "input_text_buffer.clear", text: "Unexpected" } },
  ])("rejects malformed parsed events ($event)", async ({ event }) => {
    const h = harness();
    await h.start();
    await h.update(PRESET);
    await expect(h.receive(event)).rejects.toThrow(SpeechProtocolError);
    expect(frameTypes(h.frames)).toEqual(["session.created", "session.updated"]);
    expect(h.bodies).toEqual([]);
  });

  it("requires configuration and rejects reconfiguration even with only whitespace buffered", async () => {
    const unconfigured = harness();
    await unconfigured.start();
    await expect(unconfigured.finish()).rejects.toThrow("Send session.update first.");

    const h = harness();
    await h.start();
    await h.update({ ...PRESET, mode: "commit" });
    await h.append(" \n");
    await expect(h.update({ instructions: "Change speakers." })).rejects.toThrow(
      "Clear or commit buffered text before updating the session."
    );
    expect(h.bodies).toEqual([]);
  });

  it("rejects an empty explicit commit and blocks control markers split across appends", async () => {
    const empty = harness();
    await empty.start();
    await empty.update(PRESET);
    await empty.append(" \n");
    await expect(empty.commit()).rejects.toThrow("Empty text buffer.");

    const marked = harness();
    await marked.start();
    await marked.update(PRESET);
    await marked.append("prefix<");
    await expect(marked.append("|sentinel!")).rejects.toThrow("Invalid speech text.");
    expect(marked.bodies).toEqual([]);
  });

  it("counts UTF-8 bytes across fragments and rejects lone surrogates", async () => {
    const h = harness();
    await h.start();
    await h.update({ ...PRESET, mode: "commit" });
    expect(await h.append("\u{20000}".repeat(16_384))).toBe(false);
    await expect(h.append("a")).rejects.toThrow("Text buffer limit reached.");
    expect(h.bodies).toEqual([]);

    const surrogate = harness();
    await surrogate.start();
    await surrogate.update(PRESET);
    await expect(surrogate.append("\uD800!")).rejects.toThrow("Invalid speech text fragment.");
    expect(surrogate.bodies).toEqual([]);
  });

  it("leaves the request size to the provider: a large reference and escaped text are sent", async () => {
    const h = harness();
    await h.start();
    await h.update({ ...PRESET, mode: "commit" });
    // Six bytes each once escaped: 66 kB of JSON from 11 kB of text.
    await h.append("\u0001".repeat(11_000));
    await h.commit();
    expect(h.bodies.map((body) => body.input.length)).toEqual([11_000]);

    const clone = harness();
    await clone.start();
    const reference = "é".repeat(3 << 20);
    await clone.update({ mode: "commit", ref_audio: reference, voice_consent: true });
    await clone.append("Hello.");
    await clone.commit();
    expect(clone.bodies).toHaveLength(1);
    expect(clone.bodies[0].ref_audio === reference).toBe(true);
  });

  it("rejects a sentence flood before any partial synthesis or acknowledgment", async () => {
    const h = harness();
    await h.start();
    await h.update(PRESET);
    await expect(h.append("Go! ".repeat(65))).rejects.toThrow(
      "Too many speech phrases in one event."
    );
    expect(frameTypes(h.frames)).toEqual(["session.created", "session.updated"]);
    expect(h.bodies).toEqual([]);
  });

  it("holds an utterance until its audio writes and synthesis settle before starting another", async () => {
    const writing = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    const afterWrite = Promise.withResolvers<void>();
    const synth = Promise.withResolvers<void>();
    const h = harness({
      emit: async ({ type }) => {
        if (type !== "response.audio.delta") return;
        writing.resolve();
        await write.promise;
      },
      synthesize: async (_, onAudio) => {
        await onAudio(SAMPLE);
        afterWrite.resolve();
        await synth.promise;
        await onAudio(Buffer.from([0x01, 0x02]));
      },
    });
    await h.start();
    await h.update(PRESET);
    const batch = h.append("One! Two!");
    await writing.promise;
    const duringWrite = frameTypes(h.frames);
    const overlapping = expect(h.finish()).rejects.toThrow("Speech session is not ready.");
    write.resolve();
    await afterWrite.promise;
    const duringSynthesis = frameTypes(h.frames);
    synth.resolve();
    await batch;
    expect(duringWrite).toEqual([
      "session.created",
      "session.updated",
      "input_text_buffer.committed",
      "response.created",
      "response.audio.delta",
    ]);
    expect(duringSynthesis).toEqual(duringWrite);
    await overlapping;
    expect(frameTypes(h.frames).slice(5)).toEqual([
      "response.audio.delta",
      "response.audio.done",
      "response.done",
      "input_text_buffer.committed",
      "response.created",
      "response.audio.delta",
      "response.audio.delta",
      "response.audio.done",
      "response.done",
    ]);
  });

  it("blocks both first and late callbacks after abort without propagating the abort reason", async () => {
    const before = new AbortController();
    before.abort(new Error("private abort reason"));
    const emit = vi.fn(async () => {});
    const synthesize = vi.fn(async () => {});
    const stopped = createSpeechSession({ model: MODEL, signal: before.signal, emit, synthesize });
    await expect(stopped.start()).rejects.toMatchObject({
      name: "AbortError",
      message: "Speech session aborted.",
    });
    expect(emit).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();

    const beforeSynthesis = new AbortController();
    const noSynthesis = harness({
      signal: beforeSynthesis.signal,
      emit: async ({ type }) => {
        if (type === "response.created") beforeSynthesis.abort();
      },
    });
    await noSynthesis.start();
    await noSynthesis.update(PRESET);
    await expect(noSynthesis.append("One!")).rejects.toMatchObject({ name: "AbortError" });
    expect(noSynthesis.bodies).toEqual([]);

    const controller = new AbortController();
    const h = harness({
      signal: controller.signal,
      synthesize: async (_, onAudio) => {
        await onAudio(SAMPLE);
        controller.abort(new Error("private upstream data"));
        await onAudio(SAMPLE);
      },
    });
    await h.start();
    await h.update(PRESET);
    await expect(h.append("One! Two!")).rejects.toMatchObject({
      name: "AbortError",
      message: "Speech session aborted.",
    });
    expect(frameTypes(h.frames).slice(2)).toEqual([
      "input_text_buffer.committed",
      "response.created",
      "response.audio.delta",
    ]);
    expect(h.bodies.map((body) => body.input)).toEqual(["One!"]);
  });

  it("sanitizes emit and synthesis failures and never completes a partial response", async () => {
    const writeFailure = harness({
      emit: async ({ type }) => {
        if (type === "response.created") throw new Error("private writer details");
      },
    });
    await writeFailure.start();
    await writeFailure.update(PRESET);
    await expect(writeFailure.append("Hello!")).rejects.toThrow(/^Speech event write failed\.$/);
    expect(writeFailure.bodies).toEqual([]);

    const synthFailure = harness({
      synthesize: async (_, onAudio) => {
        await onAudio(SAMPLE);
        throw new Error("private upstream response body");
      },
    });
    await synthFailure.start();
    await synthFailure.update(PRESET);
    await expect(synthFailure.append("Hello!")).rejects.toThrow(/^Speech synthesis failed\.$/);
    expect(frameTypes(synthFailure.frames).slice(2)).toEqual([
      "input_text_buffer.committed",
      "response.created",
      "response.audio.delta",
    ]);
  });
});
