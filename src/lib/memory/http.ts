import { ProxyResponses } from "@/app/v1/_lib/proxy/responses";

export const LOCAL_CAPACITY_ERROR_CODE = "local_capacity_exceeded";
export const LOCAL_CAPACITY_ERROR_MESSAGE = "Local request capacity exhausted; retry later.";

// Native rejections give a one-second hint. A relay preserves the upstream value or its absence.
export function buildLocalCapacityResponse(retryAfter: string | null = "1"): Response {
  const response = ProxyResponses.buildError(
    429,
    LOCAL_CAPACITY_ERROR_MESSAGE,
    LOCAL_CAPACITY_ERROR_CODE
  );
  if (retryAfter !== null) response.headers.set("retry-after", retryAfter);
  return response;
}
