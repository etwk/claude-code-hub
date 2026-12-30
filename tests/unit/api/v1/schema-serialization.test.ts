import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { API_VERSION_HEADER, MANAGEMENT_API_VERSION } from "@/lib/api/v1/_shared/constants";
import {
  createdResponse,
  jsonDtoResponse,
  jsonResponse,
} from "@/lib/api/v1/_shared/response-helpers";
import { serializeDates, toIsoDateTime } from "@/lib/api/v1/_shared/serialization";
import { ProblemJsonSchema, ProviderTypeSchema } from "@/lib/api/v1/schemas/_common";

describe("v1 schema serialization", () => {
  test("serializes Date values to ISO strings", () => {
    const date = new Date("2026-04-28T00:00:00.000Z");

    expect(toIsoDateTime(date)).toBe("2026-04-28T00:00:00.000Z");
    expect(serializeDates({ createdAt: date, nested: [date] })).toEqual({
      createdAt: "2026-04-28T00:00:00.000Z",
      nested: ["2026-04-28T00:00:00.000Z"],
    });
  });

  test("serializes Date values from another VM context", () => {
    const date = runInNewContext('new Date("2026-04-30T07:41:10.464Z")') as Date;

    expect(date instanceof Date).toBe(false);
    expect(serializeDates({ expiresAt: date, nested: { createdAt: date } })).toEqual({
      expiresAt: "2026-04-30T07:41:10.464Z",
      nested: { createdAt: "2026-04-30T07:41:10.464Z" },
    });
  });

  test("serializes date-like objects through their JSON representation", () => {
    const dateLike = {};
    Object.defineProperty(dateLike, "toJSON", {
      value: () => "2026-04-30T07:41:10.464Z",
    });

    expect(serializeDates({ expiresAt: dateLike })).toEqual({
      expiresAt: "2026-04-30T07:41:10.464Z",
    });
  });

  test("keeps the plain usage-log DTO JSON wire format unchanged", async () => {
    const isoDate = "2026-04-28T00:00:00.000Z";
    const logs = [
      {
        id: 1,
        createdAt: new Date(isoDate),
        providerChain: [
          {
            startedAt: runInNewContext(`new Date(${JSON.stringify(isoDate)})`) as Date,
            attempts: [new Date(isoDate), new Date(NaN), null, undefined],
          },
        ],
        errorMessage: null,
        sourceSessionIds: undefined,
      },
      { id: 2, createdAt: null, providerChain: [] },
    ];
    const expectedLogs = [
      {
        id: 1,
        createdAt: isoDate,
        providerChain: [{ startedAt: isoDate, attempts: [isoDate, null, null, null] }],
        errorMessage: null,
      },
      { id: 2, createdAt: null, providerChain: [] },
    ];
    const sourceSessionIdsByIdentity = { identity: ["source-a", "source-b"] };
    const pageInfo = { nextCursor: null, hasMore: false, limit: 50 };
    const fullPagination = { nextCursor: { createdAt: isoDate, id: 2 }, hasMore: true };
    const cases = [
      {
        dto: { items: logs, sourceSessionIdsByIdentity, pageInfo },
        expected: { items: expectedLogs, sourceSessionIdsByIdentity, pageInfo },
      },
      {
        dto: { logs, sourceSessionIdsByIdentity, ...fullPagination },
        expected: { logs: expectedLogs, sourceSessionIdsByIdentity, ...fullPagination },
      },
    ];
    for (const { dto, expected } of cases) {
      const response = jsonDtoResponse(dto);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");
      expect(response.headers.get(API_VERSION_HEADER)).toBe(MANAGEMENT_API_VERSION);
      const wire = await response.text();
      expect(JSON.parse(wire)).toEqual(expected);
      expect(wire).toBe(await jsonResponse(dto).text());
    }
  });

  test("preserves response init while setting the standard DTO JSON headers", () => {
    const response = jsonDtoResponse([], {
      status: 202,
      headers: { "Content-Type": "text/plain", [API_VERSION_HEADER]: "old", "X-Test": "kept" },
    });
    expect(response.status).toBe(202);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get(API_VERSION_HEADER)).toBe(MANAGEMENT_API_VERSION);
    expect(response.headers.get("X-Test")).toBe("kept");
  });

  test("keeps legacy date-like normalization for other JSON responses", async () => {
    const isoDate = "2026-04-28T00:00:00.000Z";
    const body = { createdAt: { getTime: () => Date.parse(isoDate), toISOString: () => isoDate } };
    expect(await jsonResponse(body).json()).toEqual({ createdAt: isoDate });

    const created = createdResponse(body, "/api/v1/example/1");
    expect(created.status).toBe(201);
    expect(created.headers.get("Location")).toBe("/api/v1/example/1");
    expect(await created.json()).toEqual({ createdAt: isoDate });
  });

  test("does not include hidden provider types in the public enum", () => {
    expect(ProviderTypeSchema.safeParse("claude").success).toBe(true);
    expect(ProviderTypeSchema.safeParse("openai-compatible").success).toBe(true);
    expect(ProviderTypeSchema.safeParse("claude-auth").success).toBe(false);
    expect(ProviderTypeSchema.safeParse("gemini-cli").success).toBe(false);
  });

  test("accepts URN problem type identifiers", () => {
    expect(
      ProblemJsonSchema.safeParse({
        type: "urn:claude-code-hub:problem:auth.forbidden",
        title: "Forbidden",
        status: 403,
        detail: "Admin access is required.",
        instance: "/api/v1/providers",
        errorCode: "auth.forbidden",
      }).success
    ).toBe(true);
  });
});
