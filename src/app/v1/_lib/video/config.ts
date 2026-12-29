import { isMusicModel, musicModelId, musicProviderId } from "../music/config";

// Reserve each configured identity independently: a partial rollout must not turn a
// video provider into a chat fallback, or route a video model to a catch-all provider.
export function videoProviderId(): number | null {
  const value = process.env.VIDEO_PROVIDER_ID?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function videoModelId(): string | null {
  const model = process.env.VIDEO_MODEL_ID?.trim();
  return model && model !== "." && model !== ".." ? model : null;
}

export function isVideoModel(model: string | null, reserved = videoModelId()): boolean {
  return (
    !!reserved && typeof model === "string" && model.trim().toLowerCase() === reserved.toLowerCase()
  );
}

/** Reject aliases of reserved paths that missed the dedicated HTTP handler. */
export function isReservedVideoPath(pathname: string): boolean {
  if (!process.env.VIDEO_MODEL_ID && !process.env.VIDEO_PROVIDER_ID) return false;
  let path = pathname;
  if (path.includes("%")) {
    try {
      path = decodeURIComponent(path);
    } catch {
      // Preserve the ordinary parser's handling of invalid escapes.
    }
  }
  if (/^\/v1\/videos(?:\/|$)/i.test(path)) return true;
  const model = /^\/v1\/models\/(.+?)\/?$/i.exec(path)?.[1];
  return !!model && isVideoModel(model);
}

/** Jobs of either kind share holds, budgets and settlement: account for them if either is live. */
export function jobsConfigured(): boolean {
  return !!((videoProviderId() && videoModelId()) || (musicProviderId() && musicModelId()));
}

/** Each dedicated provider and model belongs to one job API; a shared one is a broken config. */
export function jobConfigConflict(): string | null {
  const provider = videoProviderId();
  if (provider !== null && provider === musicProviderId()) {
    return "VIDEO_PROVIDER_ID and MUSIC_PROVIDER_ID must name different providers.";
  }
  if (isMusicModel(videoModelId())) return "VIDEO_MODEL_ID and MUSIC_MODEL_ID must differ.";
  return null;
}

/** A provider dedicated to an asynchronous job API never serves ordinary traffic. */
export function isDedicatedProvider(id: number | null | undefined): boolean {
  return id != null && (id === videoProviderId() || id === musicProviderId());
}

/** A model reserved for an asynchronous job API, which ordinary endpoints refuse. */
export function isDedicatedModel(model: string | null): boolean {
  return isVideoModel(model) || isMusicModel(model);
}
