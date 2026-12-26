import { createHash } from "node:crypto";
import { z } from "zod";
import { TTLMap } from "@/lib/cache/ttl-map";
import { fetchVideo, invalidVideoResponse, readVideoJson } from "./client";
import { type VideoActor, VideoError, type VideoMetadata } from "./types";

// Job durations and sizes must fit their database columns. Strip provider-only fields.
const duration = z.int32().positive();
const rulesSchema = z.object({
  seconds: z.object({ min: duration, default: duration }),
  default_size: z.string(),
  tiers: z.array(
    z.object({
      name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
      max_seconds: duration,
      sizes: z
        .array(
          z
            .string()
            .max(32)
            .regex(/^[1-9]\d*x[1-9]\d*$/)
        )
        .nonempty(),
    })
  ),
});
export type VideoRules = z.infer<typeof rulesSchema>;

// Pricing depends on this snapshot. Never fall back to expired or partial rules.
const maxEntries = 16;
const cache = new TTLMap<string, VideoRules>({ ttlMs: 30_000, maxSize: maxEntries });
const inFlight = new Map<string, Promise<VideoRules>>();

/** Each size must have exactly one price tier, and defaults must work at every size. */
function parseRules(video: unknown) {
  const parsed = rulesSchema.safeParse(video);
  if (!parsed.success) throw invalidVideoResponse();
  const rules = parsed.data;
  if (rules.seconds.default < rules.seconds.min) throw invalidVideoResponse();

  const names = new Set<string>();
  const sizes = new Set<string>();
  for (const tier of rules.tiers) {
    if (names.has(tier.name) || tier.max_seconds < rules.seconds.default) {
      throw invalidVideoResponse();
    }
    names.add(tier.name);
    for (const size of tier.sizes) {
      if (sizes.has(size)) throw invalidVideoResponse();
      sizes.add(size);
    }
  }
  if (!sizes.has(rules.default_size)) throw invalidVideoResponse();
  return rules;
}

async function discover(provider: VideoActor["provider"], model: string, signal: AbortSignal) {
  const path = `/v1/models/${encodeURIComponent(model)}`;
  const response = await fetchVideo(provider, path, { method: "GET", signal });
  const data = await readVideoJson(response);
  if (data.object !== "model" || data.id !== model) throw invalidVideoResponse();
  return parseRules(data.video);
}

// A caller can stop waiting, but cannot cancel another user's discovery or extend its deadline.
function waitForRules(pending: Promise<VideoRules>, signal: AbortSignal): Promise<VideoRules> {
  const { promise, resolve, reject } = Promise.withResolvers<VideoRules>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  pending.then(resolve, reject);
  return promise.finally(() => signal.removeEventListener("abort", abort));
}

export async function videoRules({ provider, model }: VideoActor, signal: AbortSignal) {
  signal.throwIfAborted();
  // Share only the same upstream identity. Retain neither credentials nor caller data in keys.
  const key = createHash("sha256")
    .update(JSON.stringify([provider.id, provider.url, provider.updatedAt, model]))
    .update(provider.key)
    .digest("hex");
  const cached = cache.get(key);
  if (cached) return cached;

  let pending = inFlight.get(key);
  if (!pending) {
    if (inFlight.size >= maxEntries) throw new VideoError(503, "Video discovery is busy.");
    const deadline = AbortSignal.timeout(10_000);
    pending = waitForRules(discover(provider, model, deadline), deadline)
      .then((rules) => {
        cache.set(key, rules);
        return rules;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return waitForRules(pending, signal);
}

export function resolveVideoSpec(rules: VideoRules, meta: VideoMetadata) {
  const size = (meta.size || rules.default_size).trim().toLowerCase();
  const tier = rules.tiers.find((candidate) => candidate.sizes.includes(size));
  if (!tier) throw new VideoError(400, "Unsupported video size.", "invalid_size");

  // Accept decimal integer strings (including form fields), not JS numeric literals like 0x10.
  const raw = meta.seconds ?? rules.seconds.default;
  const seconds = typeof raw === "string" && /^\+?\d+$/.test(raw.trim()) ? Number(raw) : raw;
  if (
    typeof seconds !== "number" ||
    !Number.isInteger(seconds) ||
    seconds < rules.seconds.min ||
    seconds > tier.max_seconds
  ) {
    throw new VideoError(
      400,
      `Seconds must be a whole number from ${rules.seconds.min} to ${tier.max_seconds} for this size.`,
      "invalid_seconds"
    );
  }
  return { seconds, size, tier: tier.name };
}
