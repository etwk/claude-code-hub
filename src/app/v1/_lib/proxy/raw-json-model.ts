import { isUtf8 } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { CHAT_STRING_VIEW_BYTES } from "@/lib/body-store/allocation-estimate";
import type { ChatBudget } from "@/lib/body-store/request-body-store";
import type { ResponseInputRectifierAction } from "./response-input-rectifier";

const encoder = new TextEncoder();
// Decodes members, never a whole body: a U+FEFF that starts a key is part of the key.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** One top-level member of a JSON object, as byte offsets into its body. */
export interface RawJsonMember {
  readonly key: string;
  /** The key's opening quote. */
  readonly keyStart: number;
  readonly valueStart: number;
  /** Exclusive. */
  readonly valueEnd: number;
}

/** A body that is exactly one JSON object: its top-level members and where it closes. */
export interface RawJsonObject {
  readonly bytes: Uint8Array;
  /** The JSON text begins here, after a UTF-8 byte order mark if one was sent. */
  readonly start: number;
  /** The closing brace. */
  readonly close: number;
  readonly members: readonly RawJsonMember[];
}

/**
 * Validate a body as one JSON object (RFC 8259) without decoding its values, and index its
 * top-level members. Returns null for anything else. Bytes from 0x80 are accepted only inside
 * strings; whether they are UTF-8 is the caller's check. Duplicate keys are listed as sent.
 */
export function scanJsonObject(bytes: Uint8Array): RawJsonObject | null {
  const members: RawJsonMember[] = [];
  const scanned = scanMembers(bytes, (keyStart, keyEnd, valueStart, valueEnd) => {
    members.push({ key: decodeKey(bytes, keyStart, keyEnd), keyStart, valueStart, valueEnd });
    return true;
  });
  return scanned && scanned !== "stopped" ? { bytes, ...scanned, members } : null;
}

/**
 * The scan behind scanJsonObject, which hands each top-level member to `visit` as it is found
 * (key from its opening quote to after its closing one, then the value); a visit that returns
 * false stops the scan. Nothing is held per member but what `visit` keeps. With `ownKeys`, each
 * visit finds there where the first keys of its value's own members start, when it is an object.
 */
function scanMembers(
  bytes: Uint8Array,
  visit: (keyStart: number, keyEnd: number, valueStart: number, valueEnd: number) => boolean,
  ownKeys?: number[]
): { start: number; close: number } | "stopped" | null {
  // TextDecoder drops a leading byte order mark before JSON.parse; so does this scan.
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let offset = skipWhitespace(bytes, start);
  if (bytes[offset] !== 0x7b) return null;
  offset = skipWhitespace(bytes, offset + 1);
  if (bytes[offset] !== 0x7d) {
    const stack = new NestingStack();
    while (true) {
      const keyStart = offset;
      const keyEnd = skipString(bytes, keyStart);
      if (keyEnd < 0) return null;
      offset = skipWhitespace(bytes, keyEnd);
      if (bytes[offset] !== 0x3a) return null;
      const valueStart = skipWhitespace(bytes, offset + 1);
      const valueEnd = skipValue(bytes, valueStart, stack, ownKeys);
      if (valueEnd < 0) return null;
      if (!visit(keyStart, keyEnd, valueStart, valueEnd)) return "stopped";
      offset = skipWhitespace(bytes, valueEnd);
      if (bytes[offset] === 0x7d) break;
      if (bytes[offset] !== 0x2c) return null;
      offset = skipWhitespace(bytes, offset + 1);
    }
  }
  if (skipWhitespace(bytes, offset + 1) !== bytes.length) return null;
  return { start, close: offset };
}

/** Open containers, a bit each (set for an object), so any depth costs an eighth of a byte. */
class NestingStack {
  private bits = new Uint8Array(64);
  depth = 0;

  push(object: boolean): void {
    const index = this.depth >> 3;
    if (index === this.bits.length) {
      const grown = new Uint8Array(this.bits.length * 2);
      grown.set(this.bits);
      this.bits = grown;
    }
    const mask = 1 << (this.depth & 7);
    this.bits[index] = object ? this.bits[index] | mask : this.bits[index] & ~mask;
    this.depth++;
  }

  /** The closing byte the innermost open container expects. */
  get closer(): number {
    const top = this.depth - 1;
    return this.bits[top >> 3] & (1 << (top & 7)) ? 0x7d : 0x5d;
  }
}

const HEX = new Uint8Array(256);
for (const digit of "0123456789abcdefABCDEF") HEX[digit.charCodeAt(0)] = 1;
const ESCAPES = new Uint8Array(256);
for (const escape of '"\\/bfnrt') ESCAPES[escape.charCodeAt(0)] = 1;

function skipWhitespace(bytes: Uint8Array, offset: number): number {
  let byte = bytes[offset];
  while (byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09) byte = bytes[++offset];
  return offset;
}

/** The offset after a string's closing quote, or -1. */
function skipString(bytes: Uint8Array, start: number): number {
  if (bytes[start] !== 0x22) return -1;
  const length = bytes.length;
  for (let offset = start + 1; offset < length; offset++) {
    const byte = bytes[offset];
    if (byte === 0x22) return offset + 1;
    if (byte === 0x5c) {
      const escape = bytes[++offset];
      if (escape === 0x75) {
        if (
          !HEX[bytes[offset + 1]] ||
          !HEX[bytes[offset + 2]] ||
          !HEX[bytes[offset + 3]] ||
          !HEX[bytes[offset + 4]]
        ) {
          return -1;
        }
        offset += 4;
      } else if (!ESCAPES[escape]) {
        return -1;
      }
    } else if (byte < 0x20) {
      return -1;
    }
  }
  return -1;
}

function skipDigits(bytes: Uint8Array, offset: number): number {
  let byte = bytes[offset];
  while (byte >= 0x30 && byte <= 0x39) byte = bytes[++offset];
  return offset;
}

function skipNumber(bytes: Uint8Array, start: number): number {
  let offset = bytes[start] === 0x2d ? start + 1 : start;
  if (bytes[offset] === 0x30) offset++;
  else if (bytes[offset] >= 0x31 && bytes[offset] <= 0x39) offset = skipDigits(bytes, offset);
  else return -1;
  if (bytes[offset] === 0x2e) {
    const fraction = skipDigits(bytes, offset + 1);
    if (fraction === offset + 1) return -1;
    offset = fraction;
  }
  if (bytes[offset] === 0x65 || bytes[offset] === 0x45) {
    offset++;
    if (bytes[offset] === 0x2b || bytes[offset] === 0x2d) offset++;
    const exponent = skipDigits(bytes, offset);
    if (exponent === offset) return -1;
    offset = exponent;
  }
  return offset;
}

function skipLiteral(bytes: Uint8Array, start: number, literal: string): number {
  for (let index = 0; index < literal.length; index++) {
    if (bytes[start + index] !== literal.charCodeAt(index)) return -1;
  }
  return start + literal.length;
}

/** A key, then its colon: the offset of the member's value, or -1. */
function skipKey(bytes: Uint8Array, start: number): number {
  const end = skipString(bytes, start);
  if (end < 0) return -1;
  const colon = skipWhitespace(bytes, end);
  return bytes[colon] === 0x3a ? skipWhitespace(bytes, colon + 1) : -1;
}

/**
 * The offset after one complete JSON value, or -1. Iterative: nesting depth is not bounded.
 * When the value is an object, `ownKeys` gets where its first HELD_MEMBER_NAMES own keys start.
 */
function skipValue(
  bytes: Uint8Array,
  start: number,
  stack: NestingStack,
  ownKeys?: number[]
): number {
  if (ownKeys?.length) ownKeys.length = 0;
  // Once it is 0, a key costs one comparison more than before.
  let room = ownKeys ? HELD_MEMBER_NAMES : 0;
  let offset = start;
  while (true) {
    const byte = bytes[offset];
    if (byte === 0x7b || byte === 0x5b) {
      const closer = byte === 0x7b ? 0x7d : 0x5d;
      offset = skipWhitespace(bytes, offset + 1);
      if (bytes[offset] !== closer) {
        stack.push(byte === 0x7b);
        if (room !== 0 && byte === 0x7b && stack.depth === 1) {
          ownKeys!.push(offset);
          room--;
        }
        offset = byte === 0x7b ? skipKey(bytes, offset) : offset;
        if (offset < 0) return -1;
        continue;
      }
      offset++;
    } else if (byte === 0x22) {
      offset = skipString(bytes, offset);
    } else if (byte === 0x74) {
      offset = skipLiteral(bytes, offset, "true");
    } else if (byte === 0x66) {
      offset = skipLiteral(bytes, offset, "false");
    } else if (byte === 0x6e) {
      offset = skipLiteral(bytes, offset, "null");
    } else {
      offset = skipNumber(bytes, offset);
    }
    if (offset < 0) return -1;
    // After a value: close containers until one continues with a comma.
    while (stack.depth > 0) {
      offset = skipWhitespace(bytes, offset);
      const closer = stack.closer;
      if (bytes[offset] === closer) {
        stack.depth--;
        offset++;
        continue;
      }
      if (bytes[offset] !== 0x2c) return -1;
      offset = skipWhitespace(bytes, offset + 1);
      if (closer === 0x7d) {
        if (room !== 0 && stack.depth === 1) {
          ownKeys!.push(offset);
          room--;
        }
        offset = skipKey(bytes, offset);
      }
      if (offset < 0) return -1;
      break;
    }
    if (stack.depth === 0) return offset;
  }
}

/**
 * Of an object held as bytes, the names of its first this many own members are known, each
 * when it is at most HELD_NAME_BYTES as sent: enough for the names a reason gives (a speech
 * edit has at most five members), at a bounded cost. A name of at most 32 bytes costs less
 * heap than the 96 bytes AllocationEstimate charges its member for a colon and a comma (91 were
 * measured for two-byte names of 32 bytes), so the index charge covers them. Nothing is
 * refused: a name not recorded is only not known.
 */
const HELD_MEMBER_NAMES = 64;
const HELD_NAME_BYTES = 32;
const NO_NAMES: readonly string[] = Object.freeze([]);

/** The names of a held object's own members, as JSON.parse reads them, from where they start. */
function ownMemberNames(bytes: Uint8Array, ownKeys: readonly number[]): readonly string[] {
  const names: string[] = [];
  for (const start of ownKeys) {
    // A key that does not close within the bound is not read further.
    const window = bytes.subarray(start, start + HELD_NAME_BYTES + 2);
    const end = skipString(window, 0);
    if (end > 0) names.push(decodeKey(window, 0, end));
  }
  return Object.freeze(names);
}

function decodeKey(bytes: Uint8Array, start: number, end: number): string {
  const inner = bytes.subarray(start + 1, end - 1);
  return inner.includes(0x5c)
    ? JSON.parse(decoder.decode(bytes.subarray(start, end)))
    : decoder.decode(inner);
}

const OPAQUE_MESSAGE = "A request value forwarded as received cannot be copied or changed";
function refuse(): never {
  throw new TypeError(OPAQUE_MESSAGE);
}
// structuredClone refuses any proxy. Reading a property finds nothing, as for any field the hub
// does not act on.
const OPAQUE: ProxyHandler<RawJsonValue> = {
  ownKeys: refuse,
  set: refuse,
  deleteProperty: refuse,
  defineProperty: refuse,
};
/** A JSON value's type by its first character; anything else is a number. */
const JSON_TYPES: Record<string, RawJsonValue["type"]> = {
  "{": "object",
  "[": "array",
  '"': "string",
  t: "boolean",
  f: "boolean",
  n: "null",
};

/**
 * A top-level value the hub forwards as received and never decodes. Request filters may
 * remove it or replace it whole; nothing can look inside it but, of an object, the names of
 * its own members. Copying, listing, serializing or changing it throws, so a code path that
 * does not know it cannot lose or corrupt it.
 */
export class RawJsonValue {
  readonly type: "object" | "array" | "string" | "number" | "boolean" | "null";

  private constructor(
    first: number,
    readonly byteLength: number,
    /**
     * Of an object, the names of its first own members (HELD_MEMBER_NAMES, each at most
     * HELD_NAME_BYTES as sent), as JSON.parse reads them; nothing of their values. A name not
     * here may still be one of its members.
     */
    readonly memberNames: readonly string[]
  ) {
    this.type = JSON_TYPES[String.fromCharCode(first)] ?? "number";
    Object.freeze(this);
  }

  /** @internal Created only by RawJsonBody. */
  static of(first: number, byteLength: number, memberNames: readonly string[]): RawJsonValue {
    return new Proxy(new RawJsonValue(first, byteLength, memberNames), OPAQUE);
  }

  toJSON(): never {
    return refuse();
  }
}

/** The JSON type of a top-level request value, parsed or forwarded as received. */
export function jsonTypeOf(value: unknown): string {
  if (value instanceof RawJsonValue) return value.type;
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

// Chat policy must see real strings, including for nested edits and session hashing. A large
// string is decoded once on first use; writes shadow the getter on that attempt only.
const stringReaders = new WeakMap<() => unknown, Uint8Array>();

/** Read an unchanged field without invoking its memoizing getter. Attempt edits shadow it. */
export function chatStringChunks(object: object, key: string): Iterable<string> | undefined {
  const get = Object.getOwnPropertyDescriptor(object, key)?.get;
  const bytes = get && stringReaders.get(get);
  if (!bytes) return;
  return { [Symbol.iterator]: () => decodeStringChunks(bytes) };
}

// Token has already passed UTF-8 and JSON validation. Split only between complete
// escape sequences and code points. A pair of escaped UTF-16 surrogates must also
// reach the same hash.update/JSON.stringify call, even across a chunk boundary.
function* decodeStringChunks(bytes: Uint8Array): Generator<string> {
  const end = bytes.length - 1;
  let carry = "";
  for (let start = 1; start < end; ) {
    let next = Math.min(end, start + 16 * 1024);
    while ((bytes[next] & 0xc0) === 0x80) next--;
    const escaped = bytes.subarray(start, next).includes(0x5c);
    if (escaped) {
      for (let pos = start; pos < next; pos++) {
        if (bytes[pos] !== 0x5c) continue;
        pos += bytes[pos + 1] === 0x75 ? 5 : 1;
        if (pos >= next) next = pos + 1;
      }
    }
    const text = decoder.decode(bytes.subarray(start, next));
    const part: string = carry + (escaped ? JSON.parse(`"${text}"`) : text);
    const last = part.charCodeAt(part.length - 1);
    carry = last >= 0xd800 && last <= 0xdbff && next < end ? part.slice(-1) : "";
    yield carry ? part.slice(0, -1) : part;
    start = next;
  }
}

export function isByteBackedString(object: object, key: string): boolean {
  const read = Object.getOwnPropertyDescriptor(object, key)?.get;
  return read !== undefined && stringReaders.has(read);
}

function lazyString(bytes: Uint8Array, key: string, budget?: ChatBudget): PropertyDescriptor {
  let value: string | undefined;
  const get = () => {
    if (value !== undefined) return value;
    const done = budget?.reserve(bytes.length);
    value = decodeKey(bytes, 0, bytes.length);
    done?.();
    return value;
  };
  stringReaders.set(get, bytes);
  return {
    enumerable: true,
    configurable: true,
    get,
    set(this: Record<string, unknown>, next: unknown) {
      defineMember(this, key, next);
    },
  };
}

/**
 * Read a validated JSON value, keeping large object string fields (content, text, URL, ...)
 * as views. This is only an optimization: ambiguous or unusually shaped inputs go through
 * the ordinary parser and serializer. Never replay a duplicate key hidden by JSON.parse.
 */
function readChatValue(
  bytes: Uint8Array,
  start: number,
  end: number,
  budget?: ChatBudget
): unknown {
  let pos = start;
  function read(depth: number): unknown {
    if (depth > 64) throw unsupportedChat;
    const begin = pos;
    const token = bytes[pos];
    if (token !== 0x7b && token !== 0x5b) {
      if (token === 0x22) pos = skipString(bytes, pos);
      else if (token === 0x74 || token === 0x6e) pos += 4;
      else if (token === 0x66) pos += 5;
      else pos = skipNumber(bytes, pos);
      const value = JSON.parse(decoder.decode(bytes.subarray(begin, pos)));
      if (typeof value === "number" && !Number.isFinite(value)) throw unsupportedChat;
      return value;
    }
    const array = token === 0x5b;
    const result: Record<string, unknown> | unknown[] = array ? [] : {};
    const close = array ? 0x5d : 0x7d;
    pos = skipWhitespace(bytes, pos + 1);
    while (bytes[pos] !== close) {
      if (Array.isArray(result)) {
        result.push(read(depth + 1));
      } else {
        const keyEnd = skipString(bytes, pos);
        const key = decodeKey(bytes, pos, keyEnd);
        if (Object.hasOwn(result, key)) throw unsupportedChat;
        pos = skipWhitespace(bytes, skipWhitespace(bytes, keyEnd) + 1);
        if (bytes[pos] === 0x22) {
          const after = skipString(bytes, pos);
          if (after - pos > CHAT_STRING_VIEW_BYTES) {
            Object.defineProperty(result, key, lazyString(bytes.subarray(pos, after), key, budget));
          } else {
            defineMember(result, key, decodeKey(bytes, pos, after));
          }
          pos = after;
        } else {
          defineMember(result, key, read(depth + 1));
        }
      }
      pos = skipWhitespace(bytes, pos);
      if (bytes[pos] === 0x2c) pos = skipWhitespace(bytes, pos + 1);
    }
    pos++;
    return result;
  }
  const result = read(0);
  if (pos !== end) throw new Error("Chat JSON member offsets disagree");
  return result;
}
const unsupportedChat = Symbol("ordinary chat parser");

// Keep the incoming graph private. An attempt can mutate any branch without touching the
// original or the next attempt. Sharing immutable string readers avoids structuredClone's
// eager decoding and copying of the largest fields.
function copyChatValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyChatValue);
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (descriptor.get && stringReaders.has(descriptor.get))
      Object.defineProperty(copy, key, descriptor);
    else defineMember(copy, key, copyChatValue((value as Record<string, unknown>)[key]));
  }
  return copy;
}

function sameChatValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return false;
  const keys = Object.keys(b);
  if (Object.keys(a).length !== keys.length) return false;
  for (const key of keys) {
    const before = Object.getOwnPropertyDescriptor(b, key)!;
    const after = Object.getOwnPropertyDescriptor(a, key);
    if (!after?.enumerable) return false;
    if (before.get || after.get) {
      if (before.get !== after.get) return false;
    } else if (!sameChatValue(after.value, before.value)) return false;
  }
  return true;
}

/** Copy a message for one provider attempt: parsed values deeply, held values by identity. */
export function cloneRawJsonMessage(message: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(message)) {
    const value = message[key];
    defineMember(copy, key, value instanceof RawJsonValue ? value : structuredClone(value));
  }
  return copy;
}

/** JSON.parse defines "__proto__" as an own key; plain assignment would set the prototype. */
function defineMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * A top-level value longer than this is forwarded as received. A value is a representation
 * choice, not a limit: nothing is refused for its size. Recordings and documents are
 * megabytes; what filters and the hub act on (names, settings, text) is far smaller. A parsed
 * value costs about eight times its bytes while parsing and four while held
 * (AllocationEstimate), so a body of many values of this size is accounted as parsed.
 */
const FORWARD_AS_RECEIVED_BYTES = 64 * 1024;

/** Body bytes sent without a copy: views of the received body and of spliced members. */
export class ByteViews {
  readonly byteLength: number;

  constructor(readonly parts: readonly Uint8Array[]) {
    this.byteLength = parts.reduce((size, part) => size + part.byteLength, 0);
  }
}

/**
 * A JSON request body the hub forwards as received. The hub parses keys and the values it
 * reads; every other value longer than FORWARD_AS_RECEIVED_BYTES stays bytes, is never
 * decoded, and goes upstream from the received buffer. Immutable; shared by all attempts.
 * Its index, a key and three offsets a member, is charged to the body's lease before it is
 * built (AllocationEstimate.indexedBytes: at least 64 bytes a member).
 */
export class RawJsonBody {
  get byteLength(): number {
    return this.bytes.byteLength;
  }
  /** Large chat fields stay readable (unlike opaque media); the snapshot is never edited. */
  private chat?: Record<string, unknown>;

  private chatBudget?: ChatBudget;

  static fromChat(bytes: Uint8Array, budget?: ChatBudget): RawJsonBody | null {
    const body = RawJsonBody.from(bytes, "chat");
    if (typeof body === "string" || !body.keys.has("messages")) return null;
    const { keys, spans } = body;
    const chat: Record<string, unknown> = {};
    let index = 0;
    try {
      for (const key of keys) {
        const value = readChatValue(bytes, spans[index + 1], spans[index + 2], budget);
        defineMember(chat, key, value);
        index += 3;
      }
    } catch (error) {
      if (error === unsupportedChat) return null;
      throw error;
    }
    body.chat = chat;
    body.chatBudget = budget;
    return body;
  }

  cloneMessage(message: Record<string, unknown>): Record<string, unknown> {
    this.chatBudget?.check();
    return this.chat
      ? (copyChatValue(message) as Record<string, unknown>)
      : cloneRawJsonMessage(message);
  }

  private constructor(
    private readonly bytes: Uint8Array,
    /** The JSON text begins here, after a UTF-8 byte order mark if one was sent. */
    private readonly start: number,
    /** The closing brace. */
    private readonly close: number,
    /** Top-level keys in order, each once. */
    private readonly keys: ReadonlySet<string>,
    /** Per member, in order: where its key starts, and where its value starts and ends. */
    private readonly spans: readonly number[],
    /** The values forwarded as received, by member index, in member order. */
    private readonly held: ReadonlyMap<number, RawJsonValue>
  ) {}

  /**
   * The body, unless it is not exactly one UTF-8 JSON object or repeats a top-level key. This
   * runs before authentication, and bytes forwarded as received must mean to the provider what
   * they meant to the hub. `read` values are always parsed.
   */
  static from(
    bytes: Uint8Array,
    read: ReadonlySet<string> | "chat"
  ): RawJsonBody | "not_json_object" | "duplicate_key" {
    if (!isUtf8(bytes)) return "not_json_object";
    const keys = new Set<string>();
    const spans: number[] = [];
    const held = new Map<number, RawJsonValue>();
    const ownKeys: number[] = [];
    const scanned = scanMembers(
      bytes,
      (keyStart, keyEnd, valueStart, valueEnd) => {
        const key = decodeKey(bytes, keyStart, keyEnd);
        // The first repeat ends the scan. One key sent millions of times gzips to kilobytes;
        // none of it is indexed.
        if (keys.has(key)) return false;
        const size = valueEnd - valueStart;
        if (read !== "chat" && size > FORWARD_AS_RECEIVED_BYTES && !read.has(key)) {
          const names = ownKeys.length ? ownMemberNames(bytes, ownKeys) : NO_NAMES;
          held.set(keys.size, RawJsonValue.of(bytes[valueStart], size, names));
        }
        keys.add(key);
        spans.push(keyStart, valueStart, valueEnd);
        return true;
      },
      read === "chat" ? undefined : ownKeys
    );
    if (scanned === "stopped") return "duplicate_key";
    if (!scanned) return "not_json_object";
    return new RawJsonBody(bytes, scanned.start, scanned.close, keys, spans, held);
  }

  /** Every byte the hub decodes: the object's structure, its keys and the values it parses. */
  forEachParsedRange(visit: (bytes: Uint8Array) => void): void {
    let from = this.start;
    // Held values are indexed in the order of their members.
    for (const index of this.held.keys()) {
      visit(this.bytes.subarray(from, this.spans[index * 3 + 1]));
      from = this.spans[index * 3 + 2];
    }
    visit(this.bytes.subarray(from));
  }

  /** Top-level values: parsed, or the RawJsonValue for a value forwarded as received. */
  message(): Record<string, unknown> {
    if (this.chat) return this.cloneMessage(this.chat);
    const text: string[] = [];
    this.forEachParsedRange((range) => text.push(decoder.decode(range)));
    // One parse of the body with a placeholder where each held value was. Every key is then an
    // own property, "__proto__" too, so assigning a held value replaces its placeholder.
    const message: Record<string, unknown> = JSON.parse(text.join("0"));
    let index = 0;
    for (const key of this.keys) {
      const value = this.held.get(index++);
      if (value) message[key] = value;
    }
    return message;
  }

  /** A full debug snapshot needs a lease even when the provider only sees byte views. */
  snapshot(body: ByteViews): string {
    const done = this.chatBudget?.reserve();
    const text =
      body.parts.length === 1
        ? decoder.decode(body.parts[0])
        : Buffer.concat(body.parts).toString("utf8");
    done?.();
    return text;
  }

  private parse(index: number): unknown {
    const value = this.bytes.subarray(this.spans[index * 3 + 1], this.spans[index * 3 + 2]);
    return JSON.parse(decoder.decode(value));
  }

  /**
   * The received bytes, with only the members `message` changed spliced: a member whose value
   * is unchanged keeps its exact bytes, a removed one is dropped with its separator, and new
   * ones are appended. Unchanged, this is one view of the received body.
   */
  serialize(message: Record<string, unknown>): ByteViews {
    this.chatBudget?.check();
    const { bytes, keys, spans } = this;
    const out = new SpanWriter(bytes);
    let first = true;
    out.copy(this.start, keys.size ? spans[0] : this.close);
    let index = -1;
    for (const key of keys) {
      index++;
      const keyStart = spans[index * 3];
      const valueStart = spans[index * 3 + 1];
      const value = Object.hasOwn(message, key) ? message[key] : undefined;
      const held = this.held.get(index);
      // The value's new JSON text, or undefined to send the bytes received.
      let spliced: string | undefined;
      if (value instanceof RawJsonValue) {
        if (value !== held) throw new TypeError("A forwarded value moved to another member");
      } else if (
        held ||
        !(this.chat ? sameChatValue(value, this.chat[key]) : isUnchanged(value, this.parse(index)))
      ) {
        spliced = JSON.stringify(value);
        // JSON.stringify drops a member whose value has no JSON form, as a removed one; so does this.
        if (spliced === undefined) continue;
      }
      if (!first) out.copy(spans[index * 3 - 1], keyStart);
      first = false;
      if (spliced === undefined) {
        out.copy(keyStart, spans[index * 3 + 2]);
      } else {
        out.copy(keyStart, valueStart);
        out.insert(encoder.encode(spliced));
      }
    }
    // Keys the message added go after the received members.
    for (const key of Object.keys(message)) {
      if (keys.has(key)) continue;
      const value = JSON.stringify(message[key]);
      if (value === undefined) continue;
      out.insert(encoder.encode(`${first ? "" : ","}${JSON.stringify(key)}:${value}`));
      first = false;
    }
    out.copy(keys.size ? spans[spans.length - 1] : this.close, bytes.length);
    return out.finish();
  }
}

/** Whether a message value is still the one parsed; Object.is first, as most values are. */
function isUnchanged(value: unknown, parsed: unknown): boolean {
  return Object.is(value, parsed) || isDeepStrictEqual(value, parsed);
}

/** Collects views of one buffer, merging adjacent ranges, with inserted bytes between them. */
class SpanWriter {
  private readonly parts: Uint8Array[] = [];
  /** The range being merged, not yet a view; empty when both are -1. */
  private rangeStart = -1;
  private rangeEnd = -1;

  constructor(private readonly bytes: Uint8Array) {}

  copy(start: number, end: number): void {
    if (start === end) return;
    if (start !== this.rangeEnd) {
      this.flush();
      this.rangeStart = start;
    }
    this.rangeEnd = end;
  }

  insert(bytes: Uint8Array): void {
    this.flush();
    this.parts.push(bytes);
  }

  finish(): ByteViews {
    this.flush();
    return new ByteViews(this.parts);
  }

  private flush(): void {
    if (this.rangeStart !== this.rangeEnd) {
      this.parts.push(this.bytes.subarray(this.rangeStart, this.rangeEnd));
    }
    this.rangeStart = -1;
    this.rangeEnd = -1;
  }
}

/**
 * Rewrite routing fields in JSON already validated by the request parser.
 * Do not parse/stringify the body: tool schemas can contain numbers that cannot
 * round-trip through JavaScript, and raw endpoints must preserve unrelated bytes.
 */
export function rewriteRawJsonModel(buffer: ArrayBuffer, model: string): ArrayBuffer {
  return rewriteRawJsonField(buffer, "model", () => [encoder.encode(JSON.stringify(model))]);
}

/** Normalize just the raw Responses input token, preserving whitespace and number lexemes. */
export function rewriteRawJsonResponseInput(
  buffer: ArrayBuffer,
  action: Exclude<ResponseInputRectifierAction, "passthrough">
): ArrayBuffer {
  return rewriteRawJsonField(buffer, "input", (value) => {
    switch (action) {
      case "object_to_array":
        return [encoder.encode("["), value, encoder.encode("]")];
      case "string_to_array":
        return [
          encoder.encode('[{"role":"user","content":[{"type":"input_text","text":'),
          value,
          encoder.encode("}]}]"),
        ];
      case "empty_string_to_empty_array":
        return [encoder.encode("[]")];
    }
  });
}

function rewriteRawJsonField(
  buffer: ArrayBuffer,
  key: "model" | "input",
  replacementFor: (value: Uint8Array) => readonly Uint8Array[]
): ArrayBuffer {
  const bytes = new Uint8Array(buffer);
  const fields = scanJsonObject(bytes)?.members.filter((member) => member.key === key) ?? [];
  if (fields.length === 0) {
    throw new Error(`Expected a top-level ${key} in validated raw JSON`);
  }
  const last = fields[fields.length - 1];
  const replacement = replacementFor(bytes.subarray(last.valueStart, last.valueEnd));
  const replacementLength = replacement.reduce((size, part) => size + part.length, 0);
  // Every model key must agree for routing, so each is rewritten. Keep the last input (as
  // JSON.parse does), dropping earlier duplicates with their commas to avoid amplifying it.
  const edits = fields.map((field) =>
    key === "model" || field === last
      ? { start: field.valueStart, end: field.valueEnd, parts: replacement }
      : { start: field.keyStart, end: skipWhitespace(bytes, field.valueEnd) + 1, parts: [] }
  );
  const length = edits.reduce(
    (size, edit) =>
      size - (edit.end - edit.start) + (edit.parts === replacement ? replacementLength : 0),
    bytes.length
  );
  const result = new Uint8Array(length);
  let sourceOffset = 0;
  let targetOffset = 0;
  for (const edit of edits) {
    result.set(bytes.subarray(sourceOffset, edit.start), targetOffset);
    targetOffset += edit.start - sourceOffset;
    for (const part of edit.parts) {
      result.set(part, targetOffset);
      targetOffset += part.length;
    }
    sourceOffset = edit.end;
  }
  result.set(bytes.subarray(sourceOffset), targetOffset);
  return result.buffer;
}
