import {
  detectUpstreamErrorFromSseOrJsonText,
  sanitizeErrorTextForDetail,
} from "@/lib/utils/upstream-error-detection";
import { ALL_PROVIDERS_UNAVAILABLE_MESSAGE, boundReason } from "./errors";
import { RawJsonValue } from "./raw-json-model";

export interface DeriveClientSafeUpstreamErrorMessageInput {
  rawText?: string;
  candidateMessage?: string;
  candidateMessages?: Array<string | undefined | null>;
  providerName?: string | null;
  forbiddenProviderLabels?: string[];
  /**
   * The body the caller sent. A host-shaped token that is exactly a path of it, such as
   * `edit.after`, is the caller's own field name and not a host, so it is kept.
   */
  requestBody?: unknown;
}

// Stands for what a redaction removed, until the spaces and punctuation around it are tidied.
const REMOVED = "\uE000";
const DEFAULT_FORBIDDEN_PROVIDER_LABELS = [
  "anthropic",
  "openai",
  "gemini",
  "google",
  "vertex",
  "bedrock",
  "azure",
  "deepseek",
  "grok",
  "claude",
  "codex",
  "openrouter",
  "siliconflow",
  "dashscope",
  "qwen",
  "kimi",
];

const INTERNAL_ONLY_RE = new RegExp(
  `^(?:FAKE_200_[A-Z0-9_]+|MALFORMED_BUFFERED_JSON|EMPTY_RESPONSE|HTTP\\s+\\d{3}|No available providers?|No available provider endpoints|Vendor-type circuit is open|Provider concurrent (?:session )?limit reached(?:\\s*\\([^)]*\\))?|(?:供应商)?并发\\s*Session\\s*上限已达到[^\\n]*|Invalid upstream discovery response|Service temporarily unavailable|Internal configuration error|Stream content gate rejected upstream before first valid content(?:\\s*\\([^)]*\\))?|${ALL_PROVIDERS_UNAVAILABLE_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})$`,
  "iu"
);
const PROVIDER_PREFIX_RE =
  /\bProvider\s+(?:returned\s+\d{3}\b|failed\s+to\s+respond\b|(?:streaming\s+response\s+idle|first\s+content|first-byte|response)\s+timeout\s*:|[\w.-]+(?:\s+returned|\s*:|\s+-))|供应商(?:流式响应静默|首个有效内容|首字节响应|响应)超时\s*:/iu;
// Reject both anchored-at-start and embedded raw JSON blobs; embedded JSON would otherwise
// leak provider-shaped payloads (e.g. `Bad request: {"error":{"message":"..."}}`).
const RAW_JSON_BLOB_ANCHORED_RE = /^[[{]/u;
const RAW_JSON_BLOB_EMBEDDED_RE = /[[{]\s*"[^"\n]{1,80}"\s*:/u;
// Replacement regexes use the /g flag so `String.prototype.replace` can strip every match.
// `String.prototype.replace` resets `lastIndex`, so these stay safe during normalization.
const URL_RE = /\bhttps?:\/\/[^\s"'<>()[\]]+/giu;
const DOMAIN_RE =
  /(?<![\w-]|\.[a-z0-9_-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|app|dev|cloud|cn|co|uk|jp|ru|de|fr|us|example)(?![\w-]|\.[a-z0-9_-])(?::\d{2,5})?(?:[/?#][^\s"'<>()[\]]*)?/giu;
const HOSTLIKE_RE =
  /(?<![\w-]|\.[a-z0-9_-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]{2,})(?![\w-]|\.[a-z0-9_-])(?::\d{2,5})?(?:[/?#][^\s"'<>()[\]]*)?/giu;
const MODEL_SEGMENT_PATTERN =
  "(?:\\d[\\d.]*[a-z]*|[a-z]{1,2}\\d[\\d.]*|opus|sonnet|haiku|pro|flash|ultra|nano|coder|chat|reasoner|reasoning|math|vl|plus|max|turbo|lite|mini|micro|preview|exp|experimental|latest|beta|alpha|vision|instruct|thinking|fast|embedding|embeddings|moderation|audio|image|imagen|realtime|live|search|rerank|distill|zero|base)";
const MODEL_IDENTIFIER_RE = new RegExp(
  `\\b(?:claude|gemini|deepseek|qwen|grok|kimi|codex)-(?:${MODEL_SEGMENT_PATTERN})(?:-(?:${MODEL_SEGMENT_PATTERN}))*(?![\\w-])`,
  "giu"
);
// stripping natural phrases like "Rate limit exceeded for this endpoint".
const INTERNAL_LABEL_RE =
  /\b(?:gateway|proxy|provider|vendor|region|shard|cluster|internal|router|route|endpoint|node|alpha|beta)(?:[-_./][\w.-]{2,}|:\d{2,5}(?:\/[^\s"'<>]*)?)\b/giu;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/g;
// A bracketed IPv6 literal holds a colon: `[0]` is an index, not an address.
const IPV6_RE =
  /(?:\[(?=[0-9a-fA-F]*:)[0-9a-fA-F:]+\](?::\d{2,5})?|(?:\b[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b)/g;
const REQUEST_ID_RE =
  /\b(?:request[_ -]?id|x-request-id|req(?:uest)?[_ -]?id|trace[_ -]?id|cf-ray)\b\s*[:=]?\s*[A-Za-z0-9._:-]{3,}\b/giu;
const REQUEST_ID_TOKEN_RE = /\b(?:req|msg|chatcmpl|run|trace)_[A-Za-z0-9._-]{3,}\b/giu;
const KEY_VALUE_RE =
  /\b(?:api[_ -]?key|token|secret|password)\b\s*[:=]\s*(?:\[REDACTED(?:_KEY)?\]|\[JWT\]|\*\*\*|[A-Za-z0-9._-]{6,})/giu;
const API_KEY_SHAPE_RE = /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/iu;

// Non-global counterparts used by `.test()` to avoid the lastIndex-state hazard of `/g` regexes.
const URL_TEST_RE = /\bhttps?:\/\/[^\s"'<>]+/iu;
const DOMAIN_TEST_RE =
  /(?<![\w-]|\.[a-z0-9_-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|app|dev|cloud|cn|co|uk|jp|ru|de|fr|us|example)(?![\w-]|\.[a-z0-9_-])(?:\b|\/[^\s"'<>]*)/iu;
const HOSTLIKE_TEST_RE =
  /(?<![\w-]|\.[a-z0-9_-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]{2,})(?::\d{2,5})?(?:\/[^\s"'<>]*)?(?![\w-]|\.[a-z0-9_-])/iu;
const IPV4_TEST_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/;
const IPV6_TEST_RE =
  /(?:\[(?=[0-9a-fA-F]*:)[0-9a-fA-F:]+\](?::\d{2,5})?|(?:\b[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b)/;
const REQUEST_ID_TEST_RE =
  /\b(?:request[_ -]?id|x-request-id|req(?:uest)?[_ -]?id|trace[_ -]?id|cf-ray)\b\s*[:=]?\s*[A-Za-z0-9._:-]{3,}\b/iu;
const REQUEST_ID_TOKEN_TEST_RE = /\b(?:req|msg|chatcmpl|run|trace)_[A-Za-z0-9._-]{3,}\b/iu;
const INTERNAL_LABEL_TEST_RE =
  /\b(?:gateway|proxy|provider|vendor|region|shard|cluster|internal|router|route|endpoint|node|alpha|beta)(?:[-_./][\w.-]{2,}|:\d{2,5}(?:\/[^\s"'<>]*)?)\b/iu;

function isAscii(text: string): boolean {
  return [...text].every((char) => char.charCodeAt(0) <= 0x7f);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsRawJsonBlob(text: string): boolean {
  return RAW_JSON_BLOB_ANCHORED_RE.test(text) || RAW_JSON_BLOB_EMBEDDED_RE.test(text);
}

function hasForbiddenLabelInList(message: string, labels: string[]): boolean {
  const normalized = message.toLocaleLowerCase();
  return labels.some((label) => {
    const trimmed = label.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLocaleLowerCase();
    if (lower.length <= 1) return false;

    const boundary =
      /^[\w.-]+$/u.test(trimmed) && isAscii(trimmed)
        ? new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, "iu")
        : null;
    return boundary ? boundary.test(message) : normalized.includes(lower);
  });
}

function hasForbiddenProviderLabel(
  message: string,
  explicitLabels: string[],
  defaultLabels: string[]
): boolean {
  if (PROVIDER_PREFIX_RE.test(message)) return true;
  const explicitLowerSet = new Set(
    explicitLabels.map((label) => label.trim().toLocaleLowerCase()).filter(Boolean)
  );
  const messageWithoutModelIdentifiers = message.replace(MODEL_IDENTIFIER_RE, (match) =>
    explicitLowerSet.has(match.toLocaleLowerCase()) ? match : " "
  );
  return (
    hasForbiddenLabelInList(messageWithoutModelIdentifiers, explicitLabels) ||
    hasForbiddenLabelInList(messageWithoutModelIdentifiers, defaultLabels)
  );
}
const FIELD_PATH_RE = /^[\w-]+(?:\.[\w-]+|\[\d+\])+$/u;
const FIELD_PATH_SEGMENT_RE = /([\w-]+)|\[(\d+)\]/gu;
// A host or an address that goes on past a field-shaped token: then it is not a field.
const GOES_ON_BEFORE_RE = /[\w.\-[\]@:/]/u;
const GOES_ON_AFTER_RE = /^(?:[\w\-[@/]|\.[\w-]|:\d)/u;

/**
 * Whether the host-shaped `token` found at `offset` of `text` is a whole dotted or indexed
 * path of the caller's own body, from its top: `edit.after` when the body holds `edit.after`,
 * `messages.0.content` when it holds that element. Every segment must be there, so the caller
 * is told nothing it did not write; anything around it that would make it part of a longer
 * host or address leaves it a host. Only parsed JSON is walked. Of a value the gateway holds
 * as bytes, only the names of an object's own members are known, so a path may end at one of
 * them (`edit.after`) but not go past it; any other object says nothing of what is inside it.
 */
function isCallerFieldPath(
  token: string,
  offset: number,
  text: string,
  requestBody: unknown
): boolean {
  if (!isParsedObject(requestBody) || !FIELD_PATH_RE.test(token)) return false;
  if (
    GOES_ON_BEFORE_RE.test(text.charAt(offset - 1)) ||
    GOES_ON_AFTER_RE.test(text.slice(offset + token.length, offset + token.length + 2))
  ) {
    return false;
  }
  let node: unknown = requestBody;
  for (const [, name, index] of token.matchAll(FIELD_PATH_SEGMENT_RE)) {
    const key = name ?? index;
    if (Array.isArray(node)) {
      if (!/^\d+$/u.test(key) || Number(key) >= node.length) return false;
    } else if (node instanceof RawJsonValue) {
      if (!node.memberNames.includes(key)) return false;
      // What the member holds is not known: a further segment finds nothing.
      node = undefined;
      continue;
    } else if (!isParsedObject(node) || !Object.hasOwn(node, key)) {
      return false;
    }
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}

/** An object as JSON.parse builds one, with no class behind it. */
function isParsedObject(node: unknown): node is Record<string, unknown> {
  if (typeof node !== "object" || node === null) return false;
  const prototype = Object.getPrototypeOf(node);
  return prototype === Object.prototype || prototype === null;
}

// The host and label shapes a field path of the caller's body can take.
const FIELD_SHAPED_RES = [DOMAIN_RE, HOSTLIKE_RE, INTERNAL_LABEL_RE];

/** `text` with each match of `pattern` replaced, except the caller's own field paths. */
function replaceExceptFieldPaths(
  text: string,
  pattern: RegExp,
  replacement: string,
  requestBody: unknown
): string {
  return text.replace(pattern, (match: string, offset: number, whole: string) =>
    isCallerFieldPath(match, offset, whole, requestBody) ? match : replacement
  );
}

function normalizeClientMessage(text: string, requestBody: unknown): string {
  const remove = (value: string, pattern: RegExp) =>
    FIELD_SHAPED_RES.includes(pattern)
      ? replaceExceptFieldPaths(value, pattern, REMOVED, requestBody)
      : value.replace(pattern, REMOVED);
  let sanitized = [URL_RE, DOMAIN_RE, HOSTLIKE_RE].reduce(remove, text);
  sanitized = sanitizeErrorTextForDetail(sanitized);
  sanitized = [
    URL_RE,
    DOMAIN_RE,
    HOSTLIKE_RE,
    IPV4_RE,
    IPV6_RE,
    REQUEST_ID_RE,
    REQUEST_ID_TOKEN_RE,
    INTERNAL_LABEL_RE,
    KEY_VALUE_RE,
  ].reduce(remove, sanitized);

  // Tidy only where something was removed; the rest stays as the upstream wrote it.
  if (sanitized.includes(REMOVED)) {
    sanitized = sanitized
      .replace(/\uE000(?:\s*\uE000)+/gu, REMOVED)
      .replace(/\(\s*\uE000\s*\)|\[\s*\uE000\s*\]/gu, REMOVED)
      .replace(/\b(?:request[_ -]?id|x-request-id|trace[_ -]?id)\b\s*[:=]?\s*\uE000/giu, REMOVED)
      .replace(/\uE000(?:\s*\uE000)+/gu, REMOVED)
      .replace(/\s+\b(?:at|from|for|with|see)\b\s*\uE000\s*(?:[,.;:，。；：]|$)/giu, " ")
      .replace(/\s*[:：]?\s*\uE000\s*$/u, "")
      .replace(/^\s*\uE000\s*/u, "")
      .replace(/([([])\s*\uE000\s*/gu, "$1")
      .replace(/\s*\uE000\s*(?=[,.;:!?，。；：)\]])/gu, "")
      .replace(/\s*\uE000\s*/gu, " ")
      .trim();
  }
  return boundReason(sanitized);
}

function isUnsafeAfterRedaction(text: string, requestBody: unknown): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (!/^[\x20-\x7E\t\n\r]+$/.test(trimmed) || !/[A-Za-z]{2,}/.test(trimmed)) {
    return true;
  }
  // The caller's own field paths are not hosts: test what is left without them.
  const probe = FIELD_SHAPED_RES.reduce(
    (value, pattern) =>
      value.replace(pattern, (match: string, offset: number, whole: string) =>
        isCallerFieldPath(match, offset, whole, requestBody) ? " " : match
      ),
    trimmed
  );
  if (
    URL_TEST_RE.test(probe) ||
    DOMAIN_TEST_RE.test(probe) ||
    HOSTLIKE_TEST_RE.test(probe) ||
    IPV4_TEST_RE.test(probe) ||
    IPV6_TEST_RE.test(probe)
  ) {
    return true;
  }
  if (REQUEST_ID_TEST_RE.test(probe) || REQUEST_ID_TOKEN_TEST_RE.test(probe)) return true;
  if (INTERNAL_LABEL_TEST_RE.test(probe)) return true;
  if (API_KEY_SHAPE_RE.test(probe)) return true;
  return false;
}

function deriveCandidateFromRawText(rawText: string | undefined): string | null {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const detected = detectUpstreamErrorFromSseOrJsonText(rawText);
  if (!detected.isError || !detected.detail || detected.code === "FAKE_200_HTML_BODY") {
    return null;
  }
  return detected.detail;
}

export function deriveClientSafeUpstreamErrorMessage(
  input: DeriveClientSafeUpstreamErrorMessageInput
): string | null {
  const explicitLabels = [
    input.providerName ?? "",
    ...(input.forbiddenProviderLabels ?? []),
  ].filter(Boolean);
  const candidates = [
    deriveCandidateFromRawText(input.rawText),
    input.candidateMessage,
    ...(input.candidateMessages ?? []),
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);

  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (
      !trimmed ||
      trimmed.includes(REMOVED) ||
      INTERNAL_ONLY_RE.test(trimmed) ||
      containsRawJsonBlob(trimmed)
    ) {
      continue;
    }
    const textWithoutUrls = trimmed.replace(URL_RE, " ");
    if (
      hasForbiddenProviderLabel(textWithoutUrls, explicitLabels, DEFAULT_FORBIDDEN_PROVIDER_LABELS)
    ) {
      continue;
    }

    const normalized = normalizeClientMessage(trimmed, input.requestBody);
    if (!normalized || INTERNAL_ONLY_RE.test(normalized) || containsRawJsonBlob(normalized)) {
      continue;
    }
    if (
      hasForbiddenProviderLabel(normalized, explicitLabels, DEFAULT_FORBIDDEN_PROVIDER_LABELS) ||
      isUnsafeAfterRedaction(normalized, input.requestBody)
    ) {
      continue;
    }

    return normalized;
  }

  return null;
}
