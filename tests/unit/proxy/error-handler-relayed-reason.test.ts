import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getErrorOverrideAsync: vi.fn(),
}));

vi.mock("@/lib/config/system-settings-cache", () => ({
  getCachedSystemSettings: vi.fn(async () => ({
    verboseProviderError: false,
    passThroughUpstreamErrorMessage: true,
  })),
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), trace: vi.fn(), error: vi.fn() },
}));

vi.mock("@/app/v1/_lib/proxy/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/v1/_lib/proxy/errors")>()),
  getErrorOverrideAsync: mocks.getErrorOverrideAsync,
}));

import { ProxyErrorHandler } from "@/app/v1/_lib/proxy/error-handler";
import { ProxyError } from "@/app/v1/_lib/proxy/errors";

// The seeded default rule, as it matches any reply that says an input is too long.
const inputTooLong = {
  response: {
    type: "error",
    error: {
      type: "input_limit",
      message: "Input exceeds the provider's limit. Reduce the input length and try again.",
    },
  },
  statusCode: null,
  isDefault: true,
};
const reason =
  "input is too long together with instructions and ref_text. The direction counts once per sentence: shorten it, or split the text.";

function session(): any {
  return {
    sessionId: null,
    messageContext: null,
    request: { message: { input: "x", instructions: "y" } },
    startTime: Date.now(),
    getProviderChain: () => [],
    getCurrentModel: () => null,
    getContext1mApplied: () => false,
    getGroupCostMultiplier: () => 1,
    provider: null,
  };
}

const refused = (keep: "all" | "reason", headers: Record<string, string> = {}) =>
  ProxyError.fromUpstreamResponse(
    Response.json(
      { error: { message: reason, type: "invalid_request_error" } },
      {
        status: 400,
        headers,
      }
    ),
    { id: 2, name: "backend" },
    keep
  );

describe("ProxyErrorHandler and a provider's reason", () => {
  beforeEach(() => {
    mocks.getErrorOverrideAsync.mockReset();
    mocks.getErrorOverrideAsync.mockResolvedValue(inputTooLong);
  });

  test("a rule does not replace a relayed reason with its own, more general sentence", async () => {
    const response = await ProxyErrorHandler.handle(session(), await refused("reason"));
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe(reason);
    expect(mocks.getErrorOverrideAsync).not.toHaveBeenCalled();
  });

  test("a rule rewrites a reply kept whole as before, as on the LLM routes", async () => {
    const response = await ProxyErrorHandler.handle(session(), await refused("all"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(inputTooLong.response);
    expect(mocks.getErrorOverrideAsync).toHaveBeenCalledOnce();
  });

  test.each(["reason", "all"] as const)(
    "tells the caller not to retry when the provider said so (%s)",
    async (keep) => {
      const told = await ProxyErrorHandler.handle(
        session(),
        await refused(keep, { "x-should-retry": "false" })
      );
      expect(told.headers.get("x-should-retry")).toBe("false");
      const untold = await ProxyErrorHandler.handle(session(), await refused(keep));
      expect(untold.headers.get("x-should-retry")).toBeNull();
    }
  );
});
