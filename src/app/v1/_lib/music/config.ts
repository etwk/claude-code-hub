// Reserve each configured identity independently, as for videos: a partial rollout must not
// turn the music provider into a chat fallback, or route the music model to a catch-all.
export function musicProviderId(): number | null {
  const value = process.env.MUSIC_PROVIDER_ID?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function musicModelId(): string | null {
  const model = process.env.MUSIC_MODEL_ID?.trim();
  return model && model !== "." && model !== ".." ? model : null;
}

export function isMusicModel(model: string | null, reserved = musicModelId()): boolean {
  return (
    !!reserved && typeof model === "string" && model.trim().toLowerCase() === reserved.toLowerCase()
  );
}

/** Reject aliases of reserved paths that missed the dedicated HTTP handler. */
export function isReservedMusicPath(pathname: string): boolean {
  if (!process.env.MUSIC_MODEL_ID && !process.env.MUSIC_PROVIDER_ID) return false;
  let path = pathname;
  if (path.includes("%")) {
    try {
      path = decodeURIComponent(path);
    } catch {
      // Preserve the ordinary parser's handling of invalid escapes.
    }
  }
  if (/^\/v1\/music(?:\/|$)/i.test(path)) return true;
  const model = /^\/v1\/models\/(.+?)\/?$/i.exec(path)?.[1];
  return !!model && isMusicModel(model);
}
