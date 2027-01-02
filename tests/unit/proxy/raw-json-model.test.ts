import { isUtf8 } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeFingerprintChain } from "@/app/v1/_lib/proxy/affinity/fingerprint";
import { extractTextFromMessages } from "@/lib/message-extractor";
import { stableStringify, writeStableJson } from "@/lib/request-identity";
import {
  type ByteViews,
  chatStringChunks,
  RawJsonBody,
  RawJsonValue,
  rewriteRawJsonModel,
  scanJsonObject,
} from "@/app/v1/_lib/proxy/raw-json-model";

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text);
const textOf = (views: ByteViews) => Buffer.concat(views.parts).toString("utf8");
const READ = new Set(["model", "input"]);

function body(text: string | Uint8Array, read: ReadonlySet<string> = READ): RawJsonBody {
  const parsed = RawJsonBody.from(typeof text === "string" ? bytesOf(text) : text, read);
  if (!(parsed instanceof RawJsonBody)) throw new Error(`Rejected: ${parsed}`);
  return parsed;
}

/** What JSON.parse makes of the bytes, the way the hub decodes a JSON body. */
function parseAsHub(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// Deterministic (mulberry32), so a failing case can be replayed.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jsonText(next: () => number, depth: number): string {
  const space = () => [" ", "\t", "\n", "\r", ""][Math.floor(next() * 5)];
  // The root is an object, so that unmutated texts are accepted.
  const pick = depth === 0 ? 7 : Math.floor(next() * (depth > 3 ? 6 : 8));
  switch (pick) {
    case 0:
      return ["true", "false", "null"][Math.floor(next() * 3)];
    case 1:
      return ["0", "-0", "12", "-3.25", "1e5", "2E-7", "9007199254740993", "0.5e+2"][
        Math.floor(next() * 8)
      ];
    case 2:
    case 3:
    case 4:
    case 5:
      return JSON.stringify(
        ["", "a", "é", "音", "\u0000", "\n\t", '"\\', "\ud83d\ude00", "/", "\ufeff"][
          Math.floor(next() * 10)
        ]
      );
    case 6: {
      const items = Array.from({ length: Math.floor(next() * 4) }, () => jsonText(next, depth + 1));
      return `[${space()}${items.join(`${space()},${space()}`)}${space()}]`;
    }
    default: {
      const keys = ["model", "input", "a", "mo\\u0064el", "\ufeffmodel", "__proto__", "1", ""];
      const members = Array.from(
        { length: Math.floor(next() * 4) },
        () =>
          `"${keys[Math.floor(next() * keys.length)]}"${space()}:${space()}${jsonText(next, depth + 1)}`
      );
      return `{${space()}${members.join(`${space()},${space()}`)}${space()}}`;
    }
  }
}

const MUTATIONS = [...'{}[]":,\\ -+.eE0123456789tfnu\u0001\t'].map((c) => c.charCodeAt(0));

function mutate(bytes: Uint8Array, next: () => number): Uint8Array {
  const at = Math.floor(next() * (bytes.length + 1));
  const byte =
    next() < 0.1 ? Math.floor(next() * 256) : MUTATIONS[Math.floor(next() * MUTATIONS.length)];
  const kind = Math.floor(next() * 3);
  const head = bytes.subarray(0, at);
  const tail = bytes.subarray(kind === 1 ? at : at + 1);
  return Uint8Array.from([...head, ...(kind === 2 ? [] : [byte]), ...tail]);
}

describe("scanJsonObject", () => {
  it("accepts exactly the bodies JSON.parse reads as an object, and finds each top-level value", () => {
    const next = random(7);
    let accepted = 0;
    let rejected = 0;
    let repeated = 0;
    for (let index = 0; index < 20000; index++) {
      let bytes = bytesOf(`${jsonText(next, 0)}${[" ", "\n", ""][index % 3]}`);
      if (index % 3 !== 0) bytes = mutate(bytes, next);
      if (index % 7 === 0) bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...bytes]);
      if (!isUtf8(bytes)) continue;
      const expected = parseAsHub(bytes);
      const scanned = scanJsonObject(bytes);
      expect(scanned !== null, Buffer.from(bytes).toString()).toBe(expected !== null);
      if (!scanned || !expected) {
        rejected++;
        continue;
      }
      accepted++;
      // JSON.parse keeps the last of repeated keys.
      const last = new Map(scanned.members.map((member) => [member.key, member]));
      expect([...last.keys()].sort()).toEqual(Object.keys(expected).sort());
      for (const [key, member] of last) {
        const value = JSON.parse(
          Buffer.from(bytes.subarray(member.valueStart, member.valueEnd)).toString()
        );
        expect(isDeepStrictEqual(value, expected[key])).toBe(true);
      }
      // A body is refused exactly when JSON.parse would have dropped a repeated key's value.
      const raw = RawJsonBody.from(bytes, READ);
      if (last.size < scanned.members.length) {
        repeated++;
        expect(raw).toBe("duplicate_key");
      } else {
        expect(raw).toBeInstanceOf(RawJsonBody);
        const message = (raw as RawJsonBody).message();
        expect(Object.getPrototypeOf(message)).toBe(Object.prototype);
        expect(isDeepStrictEqual(message, expected)).toBe(true);
        // Unchanged, each member is found in the message under its key, and sent as received.
        const sent = Buffer.concat((raw as RawJsonBody).serialize(message).parts);
        expect(sent.equals(bytes.subarray(scanned.start))).toBe(true);
      }
    }
    // Every outcome must be exercised for the comparison to mean anything.
    expect(accepted).toBeGreaterThan(2000);
    expect(rejected).toBeGreaterThan(2000);
    expect(repeated).toBeGreaterThan(200);
    expect(accepted - repeated).toBeGreaterThan(2000);
  });

  it.each([
    ['{"a":1}x', "trailing bytes"],
    ['{"a":01}', "a leading zero"],
    ['{"a":1.}', "an empty fraction"],
    ['{"a":"\\x"}', "an unknown escape"],
    ['{"a":"\\u12G4"}', "a short unicode escape"],
    ['{"a":"\u0001"}', "a raw control character"],
    ['{"a":[1,]}', "a trailing comma"],
    ['{"a":1,}', "a trailing member comma"],
    ['{"a" 1}', "a missing colon"],
    ['{"a":[}', "a mismatched closer"],
    ['{"a":nul}', "a truncated literal"],
    ['\u000c{"a":1}', "form feed whitespace"],
    ["[1]", "an array root"],
    ["", "an empty body"],
  ])("rejects %s (%s)", (text, _) => {
    expect(scanJsonObject(bytesOf(text))).toBeNull();
    expect(parseAsHub(bytesOf(text))).toBeNull();
  });

  it("walks any nesting depth without recursion", () => {
    const depth = 200_000;
    const deep = bytesOf(`{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`);
    expect(scanJsonObject(deep)?.members).toHaveLength(1);
    expect(
      scanJsonObject(bytesOf(`{"a":${'[{"b":'.repeat(depth)}1${"}]".repeat(depth - 1)}}`))
    ).toBeNull();
  });
});

describe("Indexed Chat Completions", () => {
  const large = `data:image/png;base64,${"eA==".repeat(40_000)}`;
  const source = ` { "model" : "alias", "messages": [{"role":"user","content":[{"type":"text","text":"check me"},{"type":"image_url","image_url":{"url":"${large}"}}]}],"seed":9007199254740993 }\n`;

  it.each(["\\uD800\\uDC00", "\\uD800x", 'a\\"b', "\\\\", "\\t", "汉字", "𐀀"])(
    "keeps %s intact across streaming identity boundaries",
    (separator) => {
      for (let split = 0; split <= 7; split++) {
        const text = `{"messages":[{"content":"${"x".repeat(16384 - split)}${separator}suffix"}]}`;
        const expected = JSON.parse(text);
        const raw = RawJsonBody.fromChat(bytesOf(text), {
          check() {},
          reserve() {
            throw new Error("full decode");
          },
        })!;
        const message = raw.message();
        const first = (message.messages as { content: string }[])[0];
        const chunks = chatStringChunks(first, "content")!;
        const bytes = Buffer.concat(Array.from(chunks, (part) => Buffer.from(part)));
        expect(bytes.equals(Buffer.from(expected.messages[0].content))).toBe(true);
        let canonical = "";
        writeStableJson(message, (part) => {
          canonical += part;
        });
        expect(canonical).toBe(JSON.stringify(expected));
        first.content = "changed";
        expect(stableStringify(message)).toBe('{"messages":[{"content":"changed"}]}');
      }
    }
  );

  it("keeps nested strings undecoded on a redirect and isolates subsequent attempts", () => {
    const bytes = bytesOf(source);
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      const raw = RawJsonBody.fromChat(bytes)!;
      const initial = raw.message();
      const next = raw.cloneMessage(initial);
      next.model = "target";
      const sent = raw.serialize(next);
      expect(extractTextFromMessages(next)).toEqual(["check me"]);
      expect(decode.mock.calls.every(([chunk]) => (chunk?.byteLength ?? 0) < 1024)).toBe(true);
      expect(textOf(sent)).toBe(source.replace('"alias"', '"target"'));
      expect(
        sent.parts
          .filter((part) => part.buffer !== bytes.buffer)
          .map((part) => Buffer.from(part).toString())
      ).toEqual(['"target"']);
      const messages = next.messages as { content: { image_url: { url: string } }[] }[];
      messages[0].content[1].image_url.url = "replacement";
      expect(JSON.parse(textOf(raw.serialize(next))).messages[0].content[1].image_url.url).toBe(
        "replacement"
      );
      expect(textOf(raw.serialize(initial))).toBe(source);
    } finally {
      decode.mockRestore();
    }
  });

  it("exposes exactly the ordinary logical body to sensitive checks, replay and affinity", () => {
    const prompt = `a\n"${large}é`;
    const input = JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: prompt }],
      stream: true,
    });
    const parsed = JSON.parse(input);
    const raw = RawJsonBody.fromChat(bytesOf(input))!;
    const message = raw.message();
    expect(extractTextFromMessages(message)).toEqual([prompt]);
    expect(stableStringify(message)).toBe(stableStringify(parsed));
    expect(computeFingerprintChain(message, "openai", 4)).toEqual(
      computeFingerprintChain(parsed, "openai", 4)
    );
    expect(textOf(raw.serialize(message))).toBe(input);
  });

  it("uses native parsing for duplicate fields at any depth, invalid input and extreme nesting", () => {
    for (const text of [
      '{"messages":[],"messag\\u0065s":[]}',
      '{"messages":[{"role":"user","r\\u006fle":"assistant"}]}',
      '{"messages":[{"content":"bad\\q"}]}',
      `{"messages":${"[".repeat(70)}0${"]".repeat(70)}}`,
      '{"messages":[],"value":1e999}',
    ])
      expect(RawJsonBody.fromChat(bytesOf(text))).toBeNull();
  });

  it("matches the native parser across varied JSON and preserves unrelated bytes", () => {
    const next = random(12);
    for (let i = 0; i < 250; i++) {
      const text = `{"messages":[${jsonText(next, 1)}],"model":"name"}`;
      const raw = RawJsonBody.fromChat(bytesOf(text));
      if (!raw) continue; // Duplicate fields use ordinary last-value-wins parsing.
      const message = raw.message();
      expect(message).toStrictEqual(JSON.parse(text));
      message.stream_options = { include_usage: true };
      expect(textOf(raw.serialize(message))).toBe(
        `${text.slice(0, -1)},"stream_options":{"include_usage":true}}`
      );
    }
  });
});

describe("RawJsonBody", () => {
  const recording = `data:audio/wav;base64,${"UklGR".repeat(200_000)}`;
  const text = `{ "model" : "tts-public",\n  "input":"Two words",\n  "ref_audio": ${JSON.stringify(
    recording
  )},\n  "references":[{"audio":${JSON.stringify(recording)},"text":"hi"}],\n  "speed" : 1.0,\n  "seed": 9007199254740993 }\n`;

  afterEach(() => vi.restoreAllMocks());

  it("never decodes a recording, and sends it from the received buffer", () => {
    const bytes = bytesOf(text);
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const parse = vi.spyOn(JSON, "parse");
    const raw = body(bytes);
    const message = raw.message();
    message.model = "tts-upstream";
    message.input = "Three words";
    const sent = raw.serialize(message);

    const largest = (calls: unknown[][]) =>
      Math.max(0, ...calls.map(([input]) => (input as { length: number }).length ?? 0));
    expect(decode).toHaveBeenCalled();
    expect(largest(decode.mock.calls)).toBeLessThan(1024);
    expect(largest(parse.mock.calls)).toBeLessThan(1024);
    expect(message.ref_audio).toBeInstanceOf(RawJsonValue);
    expect((message.references as RawJsonValue).type).toBe("array");
    // Only the two spliced values are new bytes; everything else is a view of the body.
    const copied = sent.parts.filter((part) => part.buffer !== bytes.buffer);
    expect(copied.map((part) => Buffer.from(part).toString())).toEqual([
      '"tts-upstream"',
      '"Three words"',
    ]);
    expect(textOf(sent)).toBe(
      text.replace('"tts-public"', '"tts-upstream"').replace('"Two words"', '"Three words"')
    );
  });

  it("sends an unchanged body as the one received buffer, without a byte order mark", () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...bytesOf(text)]);
    const raw = body(bytes);
    const sent = raw.serialize(raw.message());
    expect(sent.parts).toHaveLength(1);
    expect(sent.parts[0].buffer).toBe(bytes.buffer);
    expect(textOf(sent)).toBe(text);
  });

  it("keeps number lexemes of unchanged values, and splices, drops and adds what filters change", () => {
    const raw = body(text);
    const message = raw.message();
    delete message.references;
    message.speed = 1.25;
    message.voice = "narrator";
    const sent = textOf(raw.serialize(message));
    expect(sent).toContain('"seed": 9007199254740993');
    expect(sent).not.toContain("references");
    expect(sent).toContain('"speed" : 1.25');
    expect(sent.endsWith(',"voice":"narrator" }\n')).toBe(true);
    expect(JSON.parse(sent)).toMatchObject({ ref_audio: recording, speed: 1.25 });

    const dropFirst = body('{"a":1, "b":2}');
    const first = dropFirst.message();
    delete first.a;
    expect(textOf(dropFirst.serialize(first))).toBe('{"b":2}');
    const replaced = raw.message();
    replaced.ref_audio = "short";
    expect(JSON.parse(textOf(raw.serialize({ ...replaced })))).toMatchObject({
      ref_audio: "short",
      references: [{ audio: recording, text: "hi" }],
    });
  });

  it("parses fields the hub reads whatever their size", () => {
    const input = "word ".repeat(50_000);
    const message = body(JSON.stringify({ model: "m", input, other: input })).message();
    expect(message.input).toBe(input);
    expect(message.other).toBeInstanceOf(RawJsonValue);
  });

  it("refuses to copy, list, change or serialize a value it holds", () => {
    const raw = body(text);
    const message = raw.message();
    const held = message.ref_audio as RawJsonValue;
    expect([held.type, held.byteLength]).toEqual(["string", recording.length + 2]);
    expect(() => structuredClone(message)).toThrow();
    expect(() => JSON.stringify(message)).toThrow(/forwarded as received/);
    expect(() => Object.keys(held)).toThrow(/forwarded as received/);
    expect(() => {
      (held as unknown as Record<string, unknown>).data = "x";
    }).toThrow();
    expect(() => {
      delete (held as unknown as Record<string, unknown>).type;
    }).toThrow();
    // Reading finds nothing, as for any field the hub does not act on.
    expect((held as unknown as Record<string, unknown>).data).toBeUndefined();
    message.copy = held;
    expect(() => raw.serialize(message)).toThrow(/forwarded as received/);
    delete message.copy;
    message.references = held;
    expect(() => raw.serialize(message)).toThrow(/moved/);
  });

  it("forwards bytes a last-wins JSON decoder reads as exactly the values the hub acted on", () => {
    const large = `${"word ".repeat(20_000)}`;
    const bodies = [
      // Keys written with escapes are the keys they decode to.
      `{"m\\u006fdel":"tts-public", "inp\\u0075t":"Two words", "ref_audio":${JSON.stringify(recording)}}`,
      // The same keys nested in an object or an array are not top-level fields.
      `{"options":{"model":"nested","input":"nested"},"model":"tts-public","list":[{"model":"x"},` +
        `{"input":"y"}],"input":"Two words","references":[{"audio":${JSON.stringify(recording)},"model":"z"}]}`,
      // A field the hub reads is parsed whatever its size; other large values stay bytes.
      ` { "input" : ${JSON.stringify(large)} ,\n"model":"tts-public", "other":${JSON.stringify(large)} } `,
    ];
    for (const text of bodies) {
      const raw = body(text);
      const message = raw.message();
      // What the hub decides: a redirected model, a filtered input, a removed and an added field.
      message.model = "tts-upstream";
      message.input = `${message.input as string}!`;
      delete message.options;
      message.speed = 1.25;
      const sent = JSON.parse(textOf(raw.serialize(message)));
      const original = JSON.parse(text);
      for (const key of new Set([...Object.keys(original), ...Object.keys(message)])) {
        const held = message[key] instanceof RawJsonValue;
        expect(sent[key]).toEqual(held ? original[key] : message[key]);
      }
    }
  });

  it("knows the names of a held object's own members, as JSON.parse reads them, and nothing else", () => {
    const audio = JSON.stringify("A".repeat(70_000));
    const text =
      `{"model":"m","edit":{"audio":${audio},"bef\\u006fre":"x","\ufeffafter":"y",` +
      `"nested":{"inner":1},"list":[{"deep":1}]},"references":[{"audio":${audio},"text":"t"}],` +
      `"ref_audio":${audio}}`;
    const message = body(text).message();
    const edit = message.edit as RawJsonValue;
    expect(edit.memberNames).toEqual(Object.keys(JSON.parse(text).edit));
    expect(Object.isFrozen(edit.memberNames)).toBe(true);
    expect((message.references as RawJsonValue).memberNames).toEqual([]);
    expect((message.ref_audio as RawJsonValue).memberNames).toEqual([]);
  });

  it("knows the first 64 names of a held object, each of at most 32 bytes as sent", () => {
    const members = Array.from({ length: 200_000 }, (_, index) => `"k${index}":0`).join(",");
    const longest = "n".repeat(32);
    const named =
      `{"${longest}":0,"${longest}n":0,"${"\\u006e".repeat(6)}":0,"a\\u0062":0,` +
      `"pad":${JSON.stringify("p".repeat(70_000))}}`;
    const message = body(`{"huge":{${members}},"named":${named}}`).message();
    expect((message.huge as RawJsonValue).memberNames).toEqual(
      Array.from({ length: 64 }, (_, index) => `k${index}`)
    );
    // Six escapes are 36 bytes as sent, though they read as six letters.
    expect((message.named as RawJsonValue).memberNames).toEqual([longest, "ab", "pad"]);
  });

  it("stops at the first repeated field, and indexes nothing past it", () => {
    // Had the scan gone on, the unterminated tail would make this malformed JSON.
    const repeats = '"a":0,'.repeat(100_000);
    expect(RawJsonBody.from(bytesOf(`{${repeats}"b":[`), READ)).toBe("duplicate_key");
  });

  it("refuses a repeated field the hub would hold as bytes", () => {
    const held = JSON.stringify("v".repeat(70_000));
    expect(RawJsonBody.from(bytesOf(`{"voice":"a","voice":${held}}`), READ)).toBe("duplicate_key");
  });

  it.each([
    ['{"model":"a","model":"b"}', "duplicate_key"],
    ['{"model":"a","mo\\u0064el":"b"}', "duplicate_key"],
    ['{"input":"a","model":"m","inp\\u0075t":"b"}', "duplicate_key"],
    ['{"stream":false,"model":"m","str\\u0065am":true}', "duplicate_key"],
    ['{"a":1} {"b":2}', "not_json_object"],
    ["[]", "not_json_object"],
  ])("rejects %s", (text, reason) => {
    expect(RawJsonBody.from(bytesOf(text), READ)).toBe(reason);
  });

  it("keeps a U+FEFF that starts a key, as JSON.parse does", () => {
    const text = '{"\ufeffmodel":"a","model":"b"}';
    const raw = body(text);
    const message = raw.message();
    expect(Object.keys(message)).toEqual(Object.keys(JSON.parse(text)));
    expect(message.model).toBe("b");
    message.model = "c";
    expect(textOf(raw.serialize(message))).toBe('{"\ufeffmodel":"a","model":"c"}');
  });

  it("rejects a body that is not UTF-8", () => {
    const invalid = Uint8Array.from([...bytesOf('{"input":"'), 0xff, ...bytesOf('"}')]);
    expect(RawJsonBody.from(invalid, READ)).toBe("not_json_object");
  });

  it("defines a __proto__ key as a field, as JSON.parse does", () => {
    const message = body('{"__proto__":{"admin":true},"model":"m"}').message();
    expect(Object.getPrototypeOf(message)).toBe(Object.prototype);
    expect(Object.keys(message)).toEqual(["__proto__", "model"]);
    const held = body(`{"__proto__":${JSON.stringify("v".repeat(70_000))},"model":"m"}`).message();
    expect(Object.getPrototypeOf(held)).toBe(Object.prototype);
    expect(Object.keys(held)).toEqual(["__proto__", "model"]);
    expect(Object.getOwnPropertyDescriptor(held, "__proto__")?.value).toBeInstanceOf(RawJsonValue);
  });
});

describe("rewriteRawJsonModel", () => {
  it("rewrites every top-level model and nothing nested", () => {
    const source = '{"model":"a", "tools":[{"model":"keep"}], "model" :"b"}';
    const rewritten = rewriteRawJsonModel(bytesOf(source).buffer as ArrayBuffer, "c");
    expect(Buffer.from(rewritten).toString()).toBe(
      '{"model":"c", "tools":[{"model":"keep"}], "model" :"c"}'
    );
  });
});
