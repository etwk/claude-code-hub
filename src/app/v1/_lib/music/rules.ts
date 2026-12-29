import { z } from "zod";
import { invalidVideoResponse } from "../video/client";
import { modelRules } from "../video/rules";
import { type VideoActor, VideoError } from "../video/types";

/** The delivered files this hub can serve, by the format a song names. */
export const MUSIC_FORMATS = { mp3: "audio/mpeg", flac: "audio/flac", wav: "audio/wav" } as const;
export type MusicFormat = keyof typeof MUSIC_FORMATS;

// Caps must fit the job's integer column. A format this hub cannot label is a broken
// contract, not one to hide: the provider and this module change together.
const count = z.int32().positive();
const rulesSchema = z.object({
  min_seconds: count,
  max_seconds: count,
  default_seconds: count,
  output_formats: z.array(z.enum(Object.keys(MUSIC_FORMATS) as [MusicFormat])).nonempty(),
  default_output_format: z.enum(Object.keys(MUSIC_FORMATS) as [MusicFormat]),
  max_prompt_characters: count,
  max_lyrics_characters: count,
  max_prompt_tokens: count,
});
export type MusicRules = z.infer<typeof rulesSchema>;

function parseRules(music: unknown): MusicRules {
  const parsed = rulesSchema.safeParse(music);
  if (!parsed.success) throw invalidVideoResponse("music");
  const rules = parsed.data;
  if (
    rules.min_seconds > rules.default_seconds ||
    rules.default_seconds > rules.max_seconds ||
    new Set(rules.output_formats).size !== rules.output_formats.length ||
    !rules.output_formats.includes(rules.default_output_format)
  ) {
    throw invalidVideoResponse("music");
  }
  return rules;
}

export function musicRules(actor: VideoActor, signal: AbortSignal): Promise<MusicRules> {
  return modelRules(actor, (model) => parseRules(model.music), signal);
}

const KNOWN = new Set(["model", "prompt", "lyrics", "seed", "output_format", "max_seconds"]);
const SEED_LIMIT = 2 ** 32;

export interface MusicRequest {
  prompt: string;
  lyrics: string;
  seed?: number;
  output_format: MusicFormat;
  max_seconds: number;
}

function refuse(message: string, code: string): never {
  throw new VideoError(400, message, code);
}

/** What the provider will be asked for, with defaults filled in: the hold covers exactly this. */
export function resolveMusicRequest(
  rules: MusicRules,
  body: Record<string, unknown>
): MusicRequest {
  const unknown = Object.keys(body).find((name) => !KNOWN.has(name));
  if (unknown !== undefined) {
    refuse(`${unknown.slice(0, 64)} is not a parameter of this model.`, "invalid_parameter");
  }
  const { prompt, lyrics, seed } = body;
  for (const [name, text, limit] of [
    ["prompt", prompt, rules.max_prompt_characters],
    ["lyrics", lyrics, rules.max_lyrics_characters],
  ] as const) {
    if (typeof text !== "string" || !text.trim()) {
      refuse(`${name} must be a non-empty string.`, `invalid_${name}`);
    }
    // The provider counts characters as code points.
    if ([...text].length > limit) {
      refuse(`${name} must be at most ${limit} characters.`, `invalid_${name}`);
    }
  }
  if (
    seed != null &&
    (!Number.isInteger(seed) || (seed as number) < 0 || (seed as number) >= SEED_LIMIT)
  ) {
    refuse(`seed must be an integer from 0 to ${SEED_LIMIT - 1}.`, "invalid_seed");
  }
  const format = body.output_format ?? rules.default_output_format;
  if (!rules.output_formats.includes(format as MusicFormat)) {
    refuse(
      `output_format must be one of: ${rules.output_formats.join(", ")}.`,
      "invalid_output_format"
    );
  }
  const seconds = body.max_seconds ?? rules.default_seconds;
  if (
    typeof seconds !== "number" ||
    !Number.isInteger(seconds) ||
    seconds < rules.min_seconds ||
    seconds > rules.max_seconds
  ) {
    refuse(
      `max_seconds must be an integer from ${rules.min_seconds} to ${rules.max_seconds}.`,
      "invalid_max_seconds"
    );
  }
  return {
    prompt: prompt as string,
    lyrics: lyrics as string,
    ...(seed == null ? {} : { seed: seed as number }),
    output_format: format as MusicFormat,
    max_seconds: seconds,
  };
}
