import type { ResponseInputRectifierAction } from "./response-input-rectifier";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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
  let removedBytes = 0;
  let matches = 0;
  let lastKeyStart = 0;
  let lastStart = 0;
  let lastEnd = 0;
  visitFieldValues(bytes, key, (start, end, keyStart) => {
    if (key === "model") removedBytes += end - start;
    else if (matches > 0) removedBytes += skipWhitespace(bytes, lastEnd) + 1 - lastKeyStart;
    matches++;
    lastKeyStart = keyStart;
    lastStart = start;
    lastEnd = end;
  });
  if (matches === 0) {
    throw new Error(`Expected a top-level ${key} in validated raw JSON`);
  }

  const replacement = replacementFor(bytes.subarray(lastStart, lastEnd));
  const replacementLength = replacement.reduce((size, part) => size + part.length, 0);
  const length =
    key === "model"
      ? bytes.length - removedBytes + matches * replacementLength
      : bytes.length - removedBytes - (lastEnd - lastStart) + replacementLength;
  const result = new Uint8Array(length);
  let sourceOffset = 0;
  let targetOffset = 0;
  // Keep the last input (as JSON.parse does), dropping earlier duplicates to
  // avoid amplifying a large input. Every model key must agree for routing.
  visitFieldValues(bytes, key, (start, end, keyStart) => {
    if (key === "input" && start !== lastStart) {
      result.set(bytes.subarray(sourceOffset, keyStart), targetOffset);
      targetOffset += keyStart - sourceOffset;
      sourceOffset = skipWhitespace(bytes, end) + 1;
      return;
    }
    result.set(bytes.subarray(sourceOffset, start), targetOffset);
    targetOffset += start - sourceOffset;
    for (const part of replacement) {
      result.set(part, targetOffset);
      targetOffset += part.length;
    }
    sourceOffset = end;
  });
  result.set(bytes.subarray(sourceOffset), targetOffset);
  return result.buffer;
}

/** Reject ambiguously routed native uploads before forwarding raw JSON to another parser. */
export function hasDuplicateRawJsonModel(buffer: ArrayBuffer): boolean {
  let models = 0;
  visitFieldValues(new Uint8Array(buffer), "model", () => models++);
  return models > 1;
}

function visitFieldValues(
  bytes: Uint8Array,
  key: "model" | "input",
  visit: (start: number, end: number, keyStart: number) => void
): void {
  // TextDecoder accepts a UTF-8 BOM at the parsing boundary; preserve it here.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let offset = skipWhitespace(bytes, bom) + 1; // Root opening brace.
  while (true) {
    offset = skipWhitespace(bytes, offset);
    if (bytes[offset] === 0x7d) return;
    const keyStart = offset;
    const keyEnd = skipString(bytes, keyStart);
    const start = skipWhitespace(bytes, skipWhitespace(bytes, keyEnd) + 1); // Colon.
    const end = skipValue(bytes, start);
    if (matchesKey(bytes, keyStart, keyEnd, key)) visit(start, end, keyStart);
    offset = skipWhitespace(bytes, end);
    if (bytes[offset] === 0x7d) return;
    offset++; // Comma.
  }
}

function matchesKey(bytes: Uint8Array, start: number, end: number, key: string): boolean {
  // Five ASCII letters, each optionally represented as a six-byte Unicode escape.
  if (end - start < 7 || end - start > 32) return false;
  if (end - start === 7) {
    for (let i = 0; i < key.length; i++) {
      if (bytes[start + 1 + i] !== key.charCodeAt(i)) return false;
    }
    return true;
  }
  for (let offset = start + 1; offset < end - 1; offset++) {
    if (bytes[offset] === 0x5c) {
      return JSON.parse(decoder.decode(bytes.subarray(start, end))) === key;
    }
  }
  return false;
}

function skipWhitespace(bytes: Uint8Array, offset: number): number {
  while (
    bytes[offset] === 0x20 ||
    bytes[offset] === 0x09 ||
    bytes[offset] === 0x0a ||
    bytes[offset] === 0x0d
  ) {
    offset++;
  }
  return offset;
}

function skipString(bytes: Uint8Array, start: number): number {
  for (let offset = start + 1; offset < bytes.length; offset++) {
    if (bytes[offset] === 0x5c) offset++;
    else if (bytes[offset] === 0x22) return offset + 1;
  }
  throw new Error("Expected a terminated string in validated raw JSON");
}

function skipValue(bytes: Uint8Array, start: number): number {
  let depth = 0;
  for (let offset = start; offset < bytes.length; offset++) {
    const byte = bytes[offset];
    if (byte === 0x22) {
      offset = skipString(bytes, offset) - 1;
    } else if (byte === 0x7b || byte === 0x5b) {
      depth++;
    } else if (byte === 0x7d || byte === 0x5d) {
      if (depth === 0) return offset;
      if (--depth === 0) return offset + 1;
    } else if (
      depth === 0 &&
      (byte === 0x2c || byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d)
    ) {
      return offset;
    }
  }
  return bytes.length;
}
