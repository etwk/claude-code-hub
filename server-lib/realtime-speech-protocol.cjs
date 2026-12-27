const { randomUUID } = require("node:crypto");

const SAMPLE_RATE = 24000;
const FORMAT = "pcm";
const MAX_TEXT_BYTES = 64 << 10;
const MAX_BODY_BYTES = 3 << 20;
// A text-sized frame can still pack thousands of sentence boundaries. Cap the
// number of upstream requests one frame can trigger before starting any of them.
const MAX_AUTO_COMMITS = 64;

const SESSION_KEYS = new Set([
  "mode",
  "sample_rate",
  "response_format",
  "voice",
  "instructions",
  "ref_audio",
  "ref_text",
  "voice_consent",
  "language",
  "language_type",
]);
// Python str.strip() and re's \s agree on these characters. JS trim() and \s
// differ (notably for NEL and BOM), which changes where the backend commits.
const SPACE = new RegExp(
  String.raw`[\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`
);
const BOUNDARY = `[。！？!?\\n]+|\\.(?=${SPACE.source}|$)`;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

class SpeechProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "SpeechProtocolError";
  }
}

function checkRecord(value, allowed, message) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SpeechProtocolError(message);
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowed(key)) throw new SpeechProtocolError(message);
  }
}

function strip(value) {
  let first = 0;
  let last = value.length;
  while (first < last && SPACE.test(value[first])) first++;
  while (first < last && SPACE.test(value[last - 1])) last--;
  return value.slice(first, last);
}

function utf8Size(value, limit, message) {
  // Check code units first so an oversized input doesn't force a full scan.
  if (typeof value !== "string" || value.length > limit || LONE_SURROGATE.test(value)) {
    throw new SpeechProtocolError(message);
  }
  const size = Buffer.byteLength(value);
  if (size > limit) throw new SpeechProtocolError(message);
  return size;
}

function checkText(value, message) {
  utf8Size(value, MAX_TEXT_BYTES, message);
  if (!strip(value) || value.includes("<|") || value.includes("\0")) {
    throw new SpeechProtocolError(message);
  }
}

function readSettings(settings, model) {
  const invalid = "Invalid speech session settings.";
  checkRecord(settings, (key) => SESSION_KEYS.has(key), invalid);
  const has = (key) => Object.hasOwn(settings, key);
  const mode = has("mode") ? settings.mode : "server_commit";
  if (
    (mode !== "server_commit" && mode !== "commit") ||
    (has("sample_rate") && settings.sample_rate !== SAMPLE_RATE) ||
    (has("response_format") && settings.response_format !== FORMAT)
  ) {
    throw new SpeechProtocolError(invalid);
  }

  const body = { model, input: "", stream: true, response_format: FORMAT };
  const clone = has("ref_audio");
  if (clone) {
    if (!has("voice_consent") || settings.voice_consent !== true) {
      throw new SpeechProtocolError("Reference speech requires voice consent.");
    }
    if (has("voice") || has("instructions")) throw new SpeechProtocolError(invalid);
    utf8Size(settings.ref_audio, MAX_BODY_BYTES, "Invalid speech reference.");
    if (!strip(settings.ref_audio)) throw new SpeechProtocolError("Invalid speech reference.");
    body.ref_audio = settings.ref_audio;
    body.voice_consent = true;
    if (has("ref_text")) {
      checkText(settings.ref_text, invalid);
      body.ref_text = settings.ref_text;
    }
  } else {
    if (has("ref_text") || has("voice_consent") || !(has("voice") || has("instructions"))) {
      throw new SpeechProtocolError(invalid);
    }
    for (const key of ["voice", "instructions"]) {
      if (has(key)) {
        checkText(settings[key], invalid);
        body[key] = settings[key];
      }
    }
  }
  if (has("language_type") || has("language")) {
    const language = has("language_type") ? settings.language_type : settings.language;
    checkText(language, invalid);
    body.language = language;
  }

  // Count the serialized envelope once, not once per phrase (it can hold a WAV).
  const inputBudget =
    (clone ? MAX_BODY_BYTES : MAX_TEXT_BYTES) - Buffer.byteLength(JSON.stringify(body));
  if (inputBudget < 1) throw new SpeechProtocolError("Speech request too large.");
  return { body, inputBudget, mode };
}

function checkPhrase(text, inputBudget) {
  if (text.includes("<|") || text.includes("\0")) {
    throw new SpeechProtocolError("Invalid speech text.");
  }
  if (Buffer.byteLength(JSON.stringify(text)) - 2 > inputBudget) {
    throw new SpeechProtocolError("Speech request too large.");
  }
}

function id() {
  return randomUUID().replace(/-/g, "");
}

function createSpeechSession({ model, emit, synthesize, signal }) {
  const publicSession = { model, sample_rate: SAMPLE_RATE, response_format: FORMAT };
  // The transport serializes receives; don't build a second, unbounded queue here.
  let state = "new";
  let config;
  let pending = "";
  let pendingBytes = 0;

  function checkAbort() {
    if (signal?.aborted) throw new DOMException("Speech session aborted.", "AbortError");
  }

  async function send(type, data) {
    checkAbort();
    try {
      await emit({ type, event_id: id(), ...data });
    } catch {
      checkAbort();
      throw new Error("Speech event write failed.");
    }
    checkAbort();
  }

  function clear() {
    pending = "";
    pendingBytes = 0;
  }

  async function utterance(input) {
    const responseId = id();
    const itemId = id();
    const audio = { response_id: responseId, item_id: itemId, output_index: 0, content_index: 0 };
    await send("input_text_buffer.committed", { item_id: itemId });
    await send("response.created", { response: { id: responseId, status: "in_progress" } });
    checkAbort();
    try {
      await synthesize({ ...config.body, input }, async (chunk) => {
        checkAbort();
        await send("response.audio.delta", { ...audio, delta: chunk.toString("base64") });
      });
    } catch (error) {
      checkAbort();
      if (error instanceof SpeechProtocolError) throw error;
      throw new Error("Speech synthesis failed.");
    }
    await send("response.audio.done", audio);
    await send("response.done", {
      response_id: responseId,
      response: { id: responseId, status: "completed" },
    });
  }

  async function append(fragment) {
    const fragmentBytes = utf8Size(fragment, MAX_TEXT_BYTES, "Invalid speech text fragment.");
    if (fragmentBytes === 0) return;
    if (pendingBytes + fragmentBytes > MAX_TEXT_BYTES) {
      throw new SpeechProtocolError("Text buffer limit reached.");
    }
    const boundary = config.mode === "server_commit" && new RegExp(BOUNDARY, "g");
    // An earlier append already consumed every boundary in pending: even a
    // trailing period is committed then, not when the next fragment arrives.
    let match = boundary && boundary.exec(fragment);
    if (!match) {
      pending += fragment;
      pendingBytes += fragmentBytes;
      return;
    }
    const phrases = [];
    let end = 0;
    do {
      const next = boundary.lastIndex;
      const phrase = strip((end === 0 ? pending : "") + fragment.slice(end, next));
      if (phrase) {
        if (phrases.length >= MAX_AUTO_COMMITS) {
          throw new SpeechProtocolError("Too many speech phrases in one event.");
        }
        checkPhrase(phrase, config.inputBudget);
        phrases.push(phrase);
      }
      end = next;
      match = boundary.exec(fragment);
    } while (match);
    pending = fragment.slice(end);
    pendingBytes = Buffer.byteLength(pending);
    for (const phrase of phrases) await utterance(phrase);
  }

  async function handle(event) {
    const type = event && Object.hasOwn(event, "type") ? event.type : undefined;
    checkRecord(
      event,
      (key) =>
        key === "type" ||
        key === "event_id" ||
        (type === "session.update" && key === "session") ||
        (type === "input_text_buffer.append" && key === "text"),
      "Invalid speech event."
    );
    if (type === "session.update") {
      if (pendingBytes !== 0) {
        throw new SpeechProtocolError("Clear or commit buffered text before updating the session.");
      }
      config = readSettings(event.session, model);
      await send("session.updated", { session: { ...publicSession, mode: config.mode } });
      return false;
    }
    if (!config) throw new SpeechProtocolError("Send session.update first.");
    if (type === "input_text_buffer.clear") {
      clear();
      await send("input_text_buffer.cleared");
      return false;
    }
    if (type === "input_text_buffer.append") {
      await append(event.text);
      return false;
    }
    if (type !== "input_text_buffer.commit" && type !== "session.finish") {
      throw new SpeechProtocolError("Unsupported speech event.");
    }
    const text = strip(pending);
    if (text) {
      checkPhrase(text, config.inputBudget);
      await utterance(text);
    } else if (type === "input_text_buffer.commit") {
      throw new SpeechProtocolError("Empty text buffer.");
    }
    clear();
    if (type !== "session.finish") return false;
    config = undefined;
    await send("session.finished");
    return true;
  }

  async function start() {
    checkAbort();
    if (state !== "new") throw new SpeechProtocolError("Speech session already started.");
    state = "busy";
    try {
      await send("session.created", { session: { ...publicSession } });
      checkAbort();
      state = "ready";
    } catch (error) {
      state = "closed";
      throw error;
    }
  }

  async function receive(event) {
    checkAbort();
    if (state !== "ready") throw new SpeechProtocolError("Speech session is not ready.");
    state = "busy";
    try {
      const finished = await handle(event);
      checkAbort();
      state = finished ? "closed" : "ready";
      return finished;
    } catch (error) {
      clear();
      config = undefined;
      state = "closed";
      throw error;
    }
  }

  return { start, receive };
}

module.exports = { createSpeechSession, SpeechProtocolError };
