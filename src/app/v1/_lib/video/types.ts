import type { Key } from "@/types/key";
import type { Provider } from "@/types/provider";
import type { User } from "@/types/user";

/** The asynchronous job APIs. Jobs of both kinds share one table, its holds and budgets. */
export type JobKind = "video" | "music";

/** What each kind calls itself in public messages, and where its ledger rows point. */
export const JOB_WORDS = {
  video: {
    endpoint: "/v1/videos",
    prefix: "video_",
    service: "Video",
    item: "video",
    Item: "Video",
    items: "videos",
  },
  music: {
    endpoint: "/v1/music",
    prefix: "music_",
    service: "Music",
    item: "song",
    Item: "Song",
    items: "songs",
  },
} as const satisfies Record<JobKind, Record<string, string>>;

/** Ledger endpoints of settled jobs: their charges are part of the fixed 5h job component. */
export const JOB_ENDPOINTS = Object.values(JOB_WORDS).map((words) => words.endpoint);

/** Only errors with a bounded, public message may cross the video API boundary. */
export class VideoError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
  }
}

export function notCancellable(kind: JobKind): VideoError {
  const { items } = JOB_WORDS[kind];
  return new VideoError(409, `Only queued ${items} can be cancelled.`, `${kind}_not_cancellable`);
}

/** A job can start after the hub last saw it queued. The provider then refuses the cancel, and
 * the caller gets the hub's own refusal rather than a provider failure. */
export function rethrowCancelRefusal(kind: JobKind) {
  return (error: unknown): never => {
    const refusal = notCancellable(kind);
    const refused =
      error instanceof VideoError && error.status === 409 && error.code === refusal.code;
    throw refused ? refusal : error;
  };
}

export interface VideoActor {
  kind: JobKind;
  user: User;
  key: Key;
  provider: Provider;
  model: string;
}

export interface VideoMetadata {
  model: string;
  prompt: string;
  seconds?: number | string;
  size?: string;
}

export interface VideoQuote {
  costMultiplier?: number;
  groupCostMultiplier?: number;
  seconds: number;
  size: string;
  tier: string;
  costUsd: string;
}

export type VideoStatus = "queued" | "in_progress" | "completed" | "failed";

/** Times in the video API are Unix seconds, not JS milliseconds. */
export interface VideoUpdate {
  id: string;
  cancelled?: boolean;
  status: VideoStatus;
  progress: number;
  completedAt: number | null;
  expiresAt: number | null;
  /** Music only: the audio delivered by a completed song, which it is billed on. */
  deliveredSeconds?: number;
}

export interface VideoJob extends VideoUpdate {
  kind: JobKind;
  submissionToken?: string;
  costMultiplier?: number;
  groupCostMultiplier?: number;
  userId: number;
  keyId: number;
  providerId: number;
  model: string;
  upstreamId: string | null;
  createdAt: number;
  /** A video's duration; a song's requested cap, which its hold covers. */
  seconds: number;
  /** The variant delivered: a video's resolution, a song's audio format. */
  size: string;
  costUsd: string;
}
