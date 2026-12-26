import { Buffer } from "node:buffer";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { VideoError, type VideoMetadata } from "./types";

const MAX_BODY = 200 * 1024 * 1024;
const BLOCK = 64 * 1024;
const FIRST_BYTE_MS = 5_000;
const IDLE_MS = 10_000;
const PROGRESS_MS = 15_000;
// At most 270s for data, plus 5s for the first byte and 10s for EOF, below 300s.
const PROGRESS_WINDOWS = 18;
const PROGRESS_BYTES = 256 * 1024;
const MAX_HEADERS = 16 * 1024;
const MAX_PROMPT = 20_000;

function invalid(): never {
  throw new VideoError(400, "Invalid video upload.");
}

// Keep only the four controls. A field name is never used as an arbitrary property key.
class Metadata {
  private readonly data: Partial<VideoMetadata> = {};
  private readonly seen = new Set<string>();
  private text = "";
  field?: keyof VideoMetadata;

  begin(name: string, file = false) {
    if (
      !name ||
      name.length > 256 ||
      !name.isWellFormed() ||
      this.seen.size >= 128 ||
      this.seen.has(name)
    ) {
      invalid();
    }
    this.seen.add(name);
    if (name === "model" || name === "prompt" || name === "size" || name === "seconds") {
      if (file) invalid();
      this.field = name;
    }
  }

  append(chunk: string) {
    // A code point can occupy two UTF-16 code units. Count code points once, on completion.
    if (this.text.length + chunk.length > (this.field === "prompt" ? 2 * MAX_PROMPT : 256)) {
      throw new VideoError(400, "Video metadata is too long.");
    }
    this.text += chunk;
  }

  end(numeric = false) {
    const { field, text } = this;
    if (!field || !text.trim() || !text.isWellFormed()) invalid();
    if (field === "seconds") {
      if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(Number(text))) invalid();
      this.data.seconds = numeric ? Number(text) : text;
    } else {
      if (numeric) invalid();
      if (field === "prompt" && text.length > MAX_PROMPT) {
        let count = 0;
        for (const _point of text) {
          if (++count > MAX_PROMPT) throw new VideoError(400, "Video prompt is too long.");
        }
      }
      this.data[field] = text;
    }
    this.text = "";
    this.field = undefined;
  }

  finish(defaultModel?: string): VideoMetadata {
    const { model = defaultModel, prompt } = this.data;
    if (!model || !prompt) throw new VideoError(400, "Video model and prompt are required.");
    return { ...this.data, model, prompt };
  }
}

class JsonInspector {
  private readonly metadata = new Metadata();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  // Synchronous SAX tokenizer: no object assembly, value packing or asynchronous token queue.
  private readonly parse = jsonParser({
    packValues: false,
    packKeys: true,
    streamKeys: false,
    maxPackedLength: 256,
    maxDepth: 64,
  });
  private depth = 0;

  write(bytes: Uint8Array) {
    const tokens = this.parse(this.decoder.decode(bytes, { stream: true }));
    if (typeof tokens !== "symbol") {
      for (const token of tokens.values) this.inspect(token);
    }
  }

  private inspect(token: Token) {
    if (this.depth === 0 && token.name !== "startObject") invalid();
    if (token.name === "startObject" || token.name === "startArray") {
      if (this.metadata.field) invalid();
      this.depth++;
    } else if (token.name === "endArray" || token.name === "endObject") {
      this.depth--;
    } else if (this.depth === 1) {
      if (token.name === "keyValue") this.metadata.begin(token.value);
      else if (this.metadata.field) {
        switch (token.name) {
          case "startString":
          case "startNumber":
            break;
          case "stringChunk":
          case "numberChunk":
            this.metadata.append(token.value);
            break;
          case "endString":
          case "endNumber":
            this.metadata.end(token.name === "endNumber");
            break;
          default:
            invalid();
        }
      }
    }
  }

  finish(defaultModel?: string) {
    this.decoder.decode();
    // The root must be a closed object, not a scalar needing an EOF token. The tokenizer
    // rejects non-whitespace after its closing brace, including a second document.
    if (this.depth !== 0) invalid();
    return this.metadata.finish(defaultModel);
  }
}

// Parse a strict subset shared by Content-Type and Content-Disposition. Reject duplicate
// parameters, extended names and escapes rather than risk two parsers choosing different fields.
function parameters(header: string, allowed: string[]) {
  const split = header.indexOf(";");
  const type = (split < 0 ? header : header.slice(0, split)).trim().toLowerCase();
  const options = new Map<string, string>();
  const pattern = /;[ \t]*([\w-]+)[ \t]*=[ \t]*(?:"([^"\\\r\n]*)"|([!#$%&'*+.^_`|~\w-]+))[ \t]*/y;
  for (let i = split; i >= 0 && i < header.length; i = pattern.lastIndex) {
    pattern.lastIndex = i;
    const match = pattern.exec(header);
    if (!match) invalid();
    const key = match[1].toLowerCase();
    if (!allowed.includes(key) || options.has(key)) invalid();
    options.set(key, match[2] ?? match[3]);
  }
  return { type, options };
}

function partHeaders(bytes: Buffer, metadata: Metadata) {
  const headers = new Map<string, string>();
  for (const line of bytes.toString("latin1").split("\r\n")) {
    for (let i = 0; i < line.length; i++) {
      const code = line.charCodeAt(i);
      if ((code < 32 && code !== 9) || code === 127) invalid();
    }
    const colon = line.indexOf(":");
    const key = line.slice(0, colon).toLowerCase();
    if (colon < 1 || !/^[\w-]+$/.test(key) || headers.has(key)) invalid();
    headers.set(key, line.slice(colon + 1).trim());
  }
  if (headers.has("content-transfer-encoding") || headers.has("content-encoding")) invalid();
  const { type, options } = parameters(headers.get("content-disposition") ?? "", [
    "name",
    "filename",
  ]);
  const name = options.get("name");
  if (type !== "form-data" || !name || name !== name.trim()) invalid();
  metadata.begin(name, options.has("filename"));
}

const CRLF = 0x0d0a;
const DASHES = 0x2d2d;

class MultipartInspector {
  private readonly metadata = new Metadata();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private readonly marker: Buffer;
  private readonly window = Buffer.allocUnsafe(MAX_HEADERS + 4 + BLOCK);
  private used = 0;
  private state: "start" | "headers" | "body" | "end" = "start";

  constructor(boundary: string) {
    this.marker = Buffer.from(`\r\n--${boundary}`);
    // Supply the first delimiter's missing CRLF so every boundary has the same spelling.
    this.used = this.window.writeUInt16BE(CRLF);
  }

  write(chunk: Uint8Array) {
    // Scan ordinary media chunks in place. Only assemble across an unfinished delimiter/header.
    let data: Buffer;
    if (this.used) {
      this.window.set(chunk, this.used);
      data = this.window.subarray(0, this.used + chunk.byteLength);
    } else {
      data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    let pos = 0;
    while (pos < data.length) {
      if (this.state === "end") {
        if (data.length - pos > 2 || data[pos] !== 13) invalid();
        break;
      }
      if (this.state === "headers") {
        const end = data.indexOf("\r\n\r\n", Math.max(pos, this.used - 3));
        if ((end < 0 ? data.length - 3 : end) - pos > MAX_HEADERS) invalid();
        if (end < 0) break;
        partHeaders(data.subarray(pos, end), this.metadata);
        this.state = "body";
        pos = end + 4;
        continue;
      }

      // A boundary-like prefix inside a file is data unless followed by CRLF or '--'.
      let at = data.indexOf(this.marker, pos);
      while (at >= 0 && at + this.marker.length + 2 <= data.length) {
        const suffix = data.readUInt16BE(at + this.marker.length);
        if (suffix === CRLF || suffix === DASHES) break;
        at = data.indexOf(this.marker, at + this.marker.length);
      }
      // Keep just enough bytes for a delimiter split across reads.
      let stop = at;
      if (stop < 0) {
        stop = data.indexOf(13, Math.max(pos, data.length - this.marker.length + 1));
        if (stop < 0) stop = data.length;
      }
      if (this.state === "start" && stop !== pos) invalid();
      if (this.metadata.field && stop > pos) {
        this.metadata.append(this.decoder.decode(data.subarray(pos, stop), { stream: true }));
      }
      pos = stop;
      if (at < 0 || at + this.marker.length + 2 > data.length) break;
      if (this.metadata.field) {
        this.metadata.append(this.decoder.decode());
        this.metadata.end();
      }
      pos = at + this.marker.length;
      this.state = data.readUInt16BE(pos) === CRLF ? "headers" : "end";
      pos += 2;
    }
    this.used = data.length - pos;
    if (this.used) this.window.set(data.subarray(pos));
  }

  finish(defaultModel?: string) {
    if (
      this.state !== "end" ||
      (this.used && (this.used !== 2 || this.window.readUInt16BE() !== CRLF))
    ) {
      invalid();
    }
    return this.metadata.finish(defaultModel);
  }
}

interface UploadInspection {
  length: number;
  inspector: JsonInspector | MultipartInspector;
}

function inspectHeaders(headers: Headers): UploadInspection {
  const length = headers.get("content-length");
  if (!length || !/^\d+$/.test(length)) throw new VideoError(411, "Content-Length is required.");
  if (+length > MAX_BODY) throw new VideoError(413, "Video uploads are limited to 200 MiB.");
  if (!+length || headers.has("transfer-encoding")) invalid();
  if ((headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity") {
    throw new VideoError(415, "Encoded video uploads are not supported.");
  }
  const { type, options } = parameters(headers.get("content-type") ?? "", ["charset", "boundary"]);
  if (!/^utf-?8$/i.test(options.get("charset") ?? "utf-8")) invalid();
  const boundary = options.get("boundary");
  if (type === "application/json") {
    if (boundary !== undefined) invalid();
    return { length: +length, inspector: new JsonInspector() };
  }
  if (type !== "multipart/form-data")
    throw new VideoError(415, "Expected JSON or multipart/form-data.");
  if (!boundary || boundary.trim() !== boundary || !/^[\w'()+,./:=? -]{1,70}$/.test(boundary))
    invalid();
  return { length: +length, inspector: new MultipartInspector(boundary) };
}

/** Preflight one nonempty source chunk before taking an upstream slot. Subsequent reads
 * are pull-driven. Keep the final block off the wire until EOF proves Content-Length,
 * the parser accepts the envelope and admission has succeeded. */
export async function createUpload(
  request: Request,
  beforeCommit: (metadata: VideoMetadata) => Promise<void>,
  upstream?: AbortSignal,
  defaultModel?: string,
  lifecycle?: { interrupt: (error: VideoError) => void; handoff: () => void }
): Promise<ReadableStream<Uint8Array>> {
  const signal = upstream ? AbortSignal.any([request.signal, upstream]) : request.signal;
  let parsed: UploadInspection;
  try {
    if (signal.aborted) throw new VideoError(400, "Video upload cancelled.");
    parsed = inspectHeaders(request.headers);
    if (!request.body || request.bodyUsed || request.body.locked) invalid();
  } catch (error) {
    void request.body?.cancel().catch(() => undefined);
    throw error;
  }

  const reader = request.body.getReader();
  const { inspector } = parsed;
  let remaining = parsed.length;
  let pending: Uint8Array | undefined;
  let stopped = false;
  let admitting = false;
  let failure: VideoError | undefined;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let idle = setTimeout(timeout, FIRST_BYTE_MS);
  let progress: NodeJS.Timeout | undefined;
  const stride = Math.max(PROGRESS_BYTES, Math.ceil(parsed.length / PROGRESS_WINDOWS));
  let nextRemaining = Math.max(0, parsed.length - stride);

  function stop(error?: VideoError) {
    if (stopped) return;
    stopped = true;
    failure = error;
    pending = undefined;
    clearTimeout(idle);
    clearTimeout(progress);
    signal.removeEventListener("abort", abort);
    if (error) output?.error(error);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  function abort() {
    stop(new VideoError(400, "Video upload cancelled."));
  }

  function timeout() {
    const error = new VideoError(408, "Video upload timed out.", "upload_timeout");
    stop(error);
    // Interrupt the transport even if it is currently blocked on a socket write.
    lifecycle?.interrupt(error);
  }

  async function nextChunk() {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped) return;
      if (done) {
        if (remaining) invalid();
        return;
      }
      if (value.byteLength > remaining) invalid();
      if (value.byteLength) return value;
    }
  }

  signal.addEventListener("abort", abort, { once: true });
  try {
    pending = await nextChunk();
    if (failure) throw failure;
  } catch (error) {
    stop();
    throw error instanceof VideoError ? error : new VideoError(400, "Invalid video upload.");
  }
  clearTimeout(idle);
  idle = setTimeout(timeout, IDLE_MS);
  progress = setTimeout(timeout, PROGRESS_MS);

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
      },
      async pull(controller) {
        try {
          if (!pending) {
            pending = await nextChunk();
            if (!pending) return; // cancelled during read
          }
          const bytes = pending.byteLength > BLOCK ? pending.subarray(0, BLOCK) : pending;
          pending = pending === bytes ? undefined : pending.subarray(BLOCK);
          inspector.write(bytes);
          remaining -= bytes.byteLength;
          idle.refresh();
          // Advance fixed milestones, not a fraction of the shrinking remainder. Each
          // block is smaller than one stride, so crossing a milestone retains any excess
          // without letting a large chunk bank future renewals for a trickle.
          if (remaining <= nextRemaining) {
            progress.refresh();
            nextRemaining = Math.max(0, nextRemaining - stride);
          }
          if (remaining > 0) {
            controller.enqueue(bytes);
            return;
          }
          const metadata = inspector.finish(defaultModel);
          await nextChunk(); // remaining is zero; only EOF is accepted
          if (stopped) return;
          // Prompt policy, quota preflight and the provider response are not upload time.
          clearTimeout(idle);
          clearTimeout(progress);
          admitting = true;
          await beforeCommit(metadata);
          if (stopped) return;
          controller.enqueue(bytes);
          lifecycle?.handoff();
          controller.close();
          stop();
        } catch (error) {
          stop();
          // Never expose arbitrary reader/tokenizer diagnostics, even through fetch causes.
          if (error instanceof VideoError) controller.error(error);
          else if (admitting) controller.error(new VideoError(500, "Video admission failed."));
          else controller.error(new VideoError(400, "Invalid video upload."));
        }
      },
      cancel() {
        stop();
        // A provider can drop its reader while reservation is still pending. Stop
        // admission too, without masking an early refusal before the final block.
        if (admitting) lifecycle?.interrupt(new VideoError(400, "Video upload cancelled."));
      },
    },
    { highWaterMark: 0 }
  );
}
