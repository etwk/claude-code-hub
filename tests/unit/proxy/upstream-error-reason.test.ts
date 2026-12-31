import { describe, expect, it } from "vitest";
import { ProxyError } from "@/app/v1/_lib/proxy/errors";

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
    expect(error.message).toBe(`${`${reason} ${echo}`.slice(0, 500)}...`);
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
    expect(error.upstreamError).toEqual({ body: "", providerId: 7, providerName: "worker" });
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

  it("keeps nothing of a reply that may be raw media, whatever it says", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ error: { message: reason } }))
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    const error = await ProxyError.fromUpstreamResponse(
      new Response(body, { status: 404, headers: { "content-type": "application/json" } }),
      provider,
      "nothing"
    );
    expect(error.message).toBe("Provider returned HTTP 404");
    expect(error.upstreamError).toEqual({ body: "", providerId: 7, providerName: "worker" });
    expect(cancelled).toBe(true);
  });
});
