import type { Key } from "@/types/key";
import type { Provider } from "@/types/provider";
import type { User } from "@/types/user";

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

export interface VideoActor {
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
}

export interface VideoJob extends VideoUpdate {
  submissionToken?: string;
  costMultiplier?: number;
  groupCostMultiplier?: number;
  userId: number;
  keyId: number;
  providerId: number;
  model: string;
  upstreamId: string | null;
  createdAt: number;
  seconds: number;
  size: string;
  costUsd: string;
}
