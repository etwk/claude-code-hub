import { describe, expect, it, vi } from "vitest";
import {
  categorizeErrorAsync,
  ErrorCategory,
  isRetryableSameProviderHttpError,
  ProxyError,
} from "@/app/v1/_lib/proxy/errors";

vi.mock("@/repository/error-rules", () => ({ getActiveErrorRules: async () => [] }));

const provider = { id: 7, name: "worker" };
const reason = "reference must be 1 to 30 seconds of speech.";
const echo = `data:audio/wav;base64,${"A".repeat(4096)}`;

function refusal(body: unknown, status = 400) {
  return Response.json(body, { status, headers: { "x-request-id": "upstream-1" } });
}

describe("what is kept of an upstream error reply", () => {
  it("keeps the reason alone of a reply that may echo an upload", async () => {
    const error = await ProxyError.fromUpstreamResponse(
      refusal({ error: { message: reason, type: "invalid_request_error", input: echo }, echo }),
      provider,
      "reason"
    );
    expect(error.statusCode).toBe(400);
    expect(error.message).toBe(`invalid_request_error: ${reason}`);
    expect(error.upstreamError).toEqual({
      body: "",
      providerId: 7,
      providerName: "worker",
      requestId: "upstream-1",
      safeClientMessageCandidate: reason,
      reasonOnly: true,
    });
    expect(error.getDetailedErrorMessage()).toBe(
      `Provider worker returned 400: invalid_request_error: ${reason}`
    );
  });

  it("keeps the start of a reason that is longer than a sentence", async () => {
    const error = await ProxyError.fromUpstreamResponse(
      refusal({ error: { message: `${reason} ${echo}` } }),
      provider,
      "reason"
    );
    // Cut once, to the bound the relay keeps, the ellipsis included.
    expect(error.message).toBe(`${`${reason} ${echo}`.slice(0, 497)}...`);
    expect(error.message).toHaveLength(500);
    expect(error.upstreamError?.safeClientMessageCandidate).toBe(error.message);
  });

  it("stops reading a reply that is too large to be a reason", async () => {
    const part = new TextEncoder().encode(`{"error":{"message":"${"A".repeat(8192)}`);
    let sent = 0;
    let cancelled = false;
    // Endless: reading it all would never return.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          sent += part.byteLength;
          controller.enqueue(part);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const error = await ProxyError.fromUpstreamResponse(
      new Response(body, { status: 422, headers: { "content-type": "application/json" } }),
      provider,
      "reason"
    );
    expect(error.message).toBe("Provider returned HTTP 422");
    expect(error.upstreamError).toEqual({
      body: "",
      providerId: 7,
      providerName: "worker",
      reasonOnly: true,
    });
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(128 * 1024);
  });

  it.each([
    ["text", new Response("upstream is restarting", { status: 503 })],
    ["JSON that gives no reason", refusal({ status: "failed" }, 503)],
    ["nothing", new Response(null, { status: 503 })],
  ])("says only the status of a reply that holds %s", async (_, response) => {
    const error = await ProxyError.fromUpstreamResponse(response, provider, "reason");
    expect(error.message).toBe("Provider returned HTTP 503");
    expect(error.upstreamError?.safeClientMessageCandidate).toBeUndefined();
  });

  it("leaves a reply unread that does not say it is JSON, whatever it holds", async () => {
    let pulled = 0;
    let cancelled = false;
    // Media may never end: reading it would never return.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ error: { message: reason } }))
          );
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const error = await ProxyError.fromUpstreamResponse(
      new Response(body, { status: 404, headers: { "content-type": "application/octet-stream" } }),
      provider,
      "reason"
    );
    expect(error.message).toBe("Provider returned HTTP 404");
    expect(error.upstreamError?.safeClientMessageCandidate).toBeUndefined();
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
  });

  describe.each(["reason", "all"] as const)("structured capacity 429 (%s)", (keep) => {
    it.each(["type", "code"])("treats the exact error.%s as terminal", async (field) => {
      const error = await ProxyError.fromUpstreamResponse(
        Response.json({ error: { [field]: "local_capacity_exceeded" } }, { status: 429 }),
        provider,
        keep
      );
      expect(await categorizeErrorAsync(error)).toBe(ErrorCategory.LOCAL_OVERLOAD);
      expect(isRetryableSameProviderHttpError(error)).toBe(false);
    });

    it.each([
      { error: { code: "rate_limit_exceeded", message: "local_capacity_exceeded" } },
      { error: { code: "local_capacity_exceeded_other", message: "rate limited" } },
      { error: { details: { code: "local_capacity_exceeded" }, message: "rate limited" } },
      { code: "local_capacity_exceeded", error: { message: "rate limited" } },
    ])(
      "keeps an ordinary 429 retryable even with Retry-After and a lookalike body",
      async (body) => {
        const error = await ProxyError.fromUpstreamResponse(
          Response.json(body, { status: 429, headers: { "retry-after": "7" } }),
          provider,
          keep
        );
        expect(await categorizeErrorAsync(error)).toBe(ErrorCategory.PROVIDER_ERROR);
        expect(isRetryableSameProviderHttpError(error)).toBe(true);
      }
    );

    it("does not reinterpret a different HTTP status", async () => {
      const error = await ProxyError.fromUpstreamResponse(
        refusal({ error: { code: "local_capacity_exceeded" } }, 503),
        provider,
        keep
      );
      expect(await categorizeErrorAsync(error)).toBe(ErrorCategory.PROVIDER_ERROR);
    });
  });

  it.each(["reason", "all"] as const)(
    "notes an upstream's x-should-retry: false, and only that (%s)",
    async (keep) => {
      const refused = async (status: number, headers: Record<string, string>) =>
        ProxyError.fromUpstreamResponse(
          Response.json({ error: { message: "busy" } }, { status, headers }),
          provider,
          keep
        );
      for (const status of [408, 429, 503]) {
        const told = await refused(status, { "x-should-retry": " FALSE " });
        expect(told.upstreamError?.shouldRetry).toBe(false);
        expect(isRetryableSameProviderHttpError(told)).toBe(false);
        for (const headers of [{}, { "x-should-retry": "true" }, { "x-should-retry": "no" }]) {
          const untold = await refused(status, headers);
          expect(untold.upstreamError?.shouldRetry).toBeUndefined();
          expect(isRetryableSameProviderHttpError(untold)).toBe(true);
        }
      }
    }
  );
});
