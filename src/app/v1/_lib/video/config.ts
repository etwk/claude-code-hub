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
