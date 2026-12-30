import { resolveEndpointFamilyByPath } from "./endpoint-family-catalog";
import { normalizeEndpointPath } from "./endpoint-paths";

/** File metadata, including provider errors, still uses the normal JSON/text path. */
export function isFileDownloadResponse(
  method: string,
  pathname: string,
  { headers, ok }: Response
): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const family = resolveEndpointFamilyByPath(pathname)?.id;
  if (family !== "openai-files" && family !== "gemini-files") return false;
  if (/^\s*attachment\s*(?:;|$)/i.test(headers.get("content-disposition") ?? "")) return true;

  const contentType = headers.get("content-type");
  const mediaType = contentType?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (
    isJsonResponseContentType(contentType) ||
    mediaType === "text/html" ||
    mediaType === "text/event-stream" ||
    mediaType === "application/xml" ||
    mediaType === "text/xml" ||
    mediaType.endsWith("+xml")
  ) {
    return false;
  }
  // The explicit content route can also serve a plaintext file or omit the MIME type.
  return (
    (ok && /^\/v1\/files\/[^/]+\/content$/.test(normalizeEndpointPath(pathname))) ||
    /^(application|audio|image|video|font|model)\//.test(mediaType)
  );
}

export function isJsonResponseContentType(contentType: string | null): boolean {
  if (!contentType) return false;

  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

export function isMalformedJsonResponseBody(contentType: string | null, body: string): boolean {
  if (!isJsonResponseContentType(contentType)) return false;

  try {
    JSON.parse(body);
    return false;
  } catch {
    return true;
  }
}
