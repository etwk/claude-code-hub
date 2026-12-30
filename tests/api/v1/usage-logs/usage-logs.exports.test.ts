import { unzipSync } from "fflate";
import Redis from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { downloadUsageLogsExport } from "@/actions/usage-logs";
import { GET, POST } from "@/app/api/v1/[...route]/route";
import { type AuthSession, runWithAuthSession } from "@/lib/auth";
import { buildCsvHeaderLine, buildCsvRows, CSV_BOM } from "@/lib/usage-logs/export/csv";
import { EXPORT_CHUNK_BYTES } from "@/lib/usage-logs/export/jobs";
import { buildUsageLogsXlsx } from "@/lib/usage-logs/export/xlsx";
import type { UsageLogBatchFilters, UsageLogRow } from "@/repository/usage-logs";

const { findBatch, count } = vi.hoisted(() => ({ findBatch: vi.fn(), count: vi.fn() }));
const owner = {
  user: { id: 21, role: "user", isEnabled: true },
  key: { id: 1, userId: 21, canLoginWebUi: true },
} as AuthSession;
const other = {
  user: { id: 22, role: "admin", isEnabled: true },
  key: { id: 2, userId: 22, canLoginWebUi: true },
} as AuthSession;
let writer: Redis;
let reader: Redis;
let connection: Redis;

vi.mock("@/lib/auth", async (original) => ({
  ...(await original<typeof import("@/lib/auth")>()),
  validateAuthToken: async (token: string) =>
    token === "owner-token" ? owner : token === "other-token" ? other : null,
}));
vi.mock("@/lib/redis/client", () => ({ getRedisClient: () => connection }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "America/New_York" }));
vi.mock("@/repository/usage-logs", () => ({
  findUsageLogsBatch: findBatch,
  countUsageLogsForExport: count,
  getUsedModels: vi.fn(),
  getUsedStatusCodes: vi.fn(),
  getUsedEndpoints: vi.fn(),
}));

const timezone = "America/New_York";
const baseUrl = "http://localhost/api/v1/usage-logs/exports";
const statusPrefix = "cch:usage-logs:export:status:";
const jobIds = new Set<string>();
const statusKey = (id: string) => statusPrefix + id;
const chunkKey = (id: string) => `cch:usage-logs:export:chunks:{${statusKey(id)}}`;
const legacyKey = (id: string) => `cch:usage-logs:export:result:${id}:result`;

function syncRequest() {
  return POST(
    new Request(baseUrl, {
      method: "POST",
      headers: { Authorization: "Bearer owner-token", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "fixture-filter" }),
    })
  );
}

function log(i: number): UsageLogRow {
  // Deterministic high-entropy printable text spans many chunks in both formats.
  let value = i + 1;
  let label = "";
  for (let j = 0; j < 448; j++) {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    label += String.fromCharCode(32 + ((value >>> 24) % 95));
  }
  return {
    id: i + 1,
    createdAt: new Date(Date.UTC(2026, 10, 4) - i * 120_000),
    userName: "名字",
    keyName: "display key name",
    providerName: "Provider",
    model: ` =Ω\u{20000},"\n${label}`,
    originalModel: "model",
    endpoint: "/v1/messages",
    statusCode: i % 2 ? 200 : 429,
    sessionId: `source-${i}`,
    inputTokens: 7,
    outputTokens: i,
    cacheCreation5mInputTokens: 2,
    cacheCreation1hInputTokens: null,
    cacheReadInputTokens: 3,
    totalTokens: 12 + i,
    costUsd: "0.000123456789012345",
    durationMs: 234,
    providerChain: null,
    // These private source fields do not belong to the export projection.
    errorMessage: "not-an-export-column",
  } as UsageLogRow;
}

async function start(format: "csv" | "xlsx") {
  const response = await POST(
    new Request(baseUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer owner-token",
        Prefer: "respond-async",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ format, model: "fixture-filter" }),
    })
  );
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(202);
  const { jobId } = payload;
  jobIds.add(jobId);
  return jobId as string;
}

async function request(path: string, token = "owner-token") {
  return GET(new Request(`${baseUrl}/${path}`, { headers: { Authorization: `Bearer ${token}` } }));
}

// Run with EXPORT_TEST_REDIS_URL pointing at a disposable Redis instance.
describe.skipIf(!process.env.EXPORT_TEST_REDIS_URL)("usage log export downloads with Redis", () => {
  beforeAll(async () => {
    const url = process.env.EXPORT_TEST_REDIS_URL as string;
    writer = new Redis(url, { lazyConnect: true });
    reader = new Redis(url, { lazyConnect: true });
    await Promise.all([writer.connect(), reader.connect()]);
  });

  beforeEach(() => {
    vi.resetAllMocks();
    connection = writer;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const id of jobIds) {
      await writer.unlink(statusKey(id), chunkKey(id), legacyKey(id));
    }
    jobIds.clear();
  });

  afterAll(() => {
    reader?.disconnect();
    writer?.disconnect();
  });

  test("overlapping 6,000-row jobs download in bounded chunks with byte parity and repeatable reads", async () => {
    const total = 6_000;
    const pageSize = 100;
    const gate = Promise.withResolvers<void>();
    let paused = 0;
    findBatch.mockImplementation(async ({ cursor }: UsageLogBatchFilters) => {
      const offset = cursor?.id ?? 0;
      if (offset === pageSize) {
        paused++;
        await gate.promise;
      }
      const end = Math.min(offset + pageSize, total);
      return {
        logs: Array.from({ length: end - offset }, (_, i) => log(offset + i)),
        hasMore: end < total,
        nextCursor:
          end < total ? { id: end, createdAt: log(end - 1).createdAt?.toISOString() } : null,
      };
    });
    count.mockResolvedValue(total);
    let csv: string;
    let xlsx: string;
    try {
      csv = await start("csv");
      xlsx = await start("xlsx");
      await vi.waitFor(() => expect(paused).toBe(2));
      for (const id of [csv, xlsx]) {
        expect(await (await request(id)).json()).toMatchObject({
          status: "running",
          processedRows: pageSize,
          totalRows: total,
          progressPercent: 1,
        });
        expect((await request(`${id}/download`)).status).toBe(400);
        expect((await request(id, "other-token")).status).toBe(404);
        expect((await request(`${id}/download`, "other-token")).status).toBe(404);
      }
    } finally {
      gate.resolve();
    }
    await vi.waitFor(
      async () => {
        for (const id of [csv, xlsx]) {
          expect(await (await request(id)).json()).toMatchObject({
            status: "completed",
            processedRows: total,
            totalRows: total,
            progressPercent: 100,
          });
        }
      },
      { timeout: 8000 }
    );
    expect(count.mock.calls).toEqual(
      Array(2).fill([{ userId: owner.user.id, model: "fixture-filter" }])
    );
    expect(findBatch).toHaveBeenCalledTimes((2 * total) / pageSize);
    expect(
      findBatch.mock.calls.every(
        ([args]) => args.userId === owner.user.id && args.includeSourceSessionIds === false
      )
    ).toBe(true);
    for (const id of [csv, xlsx]) {
      expect(await writer.hlen(chunkKey(id))).toBeGreaterThan(4);
      const ttl = await writer.pttl(chunkKey(id));
      expect(ttl).toBeGreaterThan(890_000);
      expect(Math.abs(ttl - (await writer.pttl(statusKey(id))))).toBeLessThan(100);
      expect(await writer.get(legacyKey(id))).toBeNull();
      const metadata = await writer.get(statusKey(id));
      expect(metadata).not.toContain("owner-token");
      expect(metadata).not.toContain("fixture-filter");
    }

    connection = reader; // independent connection to the same shared store
    const hget = vi.spyOn(reader, "hgetBuffer");
    const csvResponse = await request(`${csv}/download`);
    const xlsxResponse = await request(`${xlsx}/download`);
    expect(hget).toHaveBeenCalledTimes(2);
    const cancelled = csvResponse.body!.getReader();
    expect((await cancelled.read()).value?.length).toBe(EXPORT_CHUNK_BYTES);
    await cancelled.cancel();
    expect(hget).toHaveBeenCalledTimes(2);
    const retry = await request(`${csv}/download`);
    expect(retry.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(retry.headers.get("content-disposition")).toBe(
      `attachment; filename="usage-logs-${csv}.csv"`
    );
    expect(xlsxResponse.headers.get("content-type")).toContain("spreadsheetml.sheet");
    expect(xlsxResponse.headers.get("content-disposition")).toContain(`usage-logs-${xlsx}.xlsx`);

    const rows = Array.from({ length: total }, (_, i) => log(i));
    const [csvBytes, xlsxBytes] = await Promise.all([
      retry.arrayBuffer(),
      xlsxResponse.arrayBuffer(),
    ]);
    expect(csvBytes.byteLength).toBe(Number(retry.headers.get("content-length")));
    expect(xlsxBytes.byteLength).toBe(Number(xlsxResponse.headers.get("content-length")));
    expect(hget).toHaveBeenCalledTimes(
      1 +
        Math.ceil(csvBytes.byteLength / EXPORT_CHUNK_BYTES) +
        Math.ceil(xlsxBytes.byteLength / EXPORT_CHUNK_BYTES)
    );
    const oldCsv = `${CSV_BOM}${[buildCsvHeaderLine(timezone), ...buildCsvRows(rows, timezone)].join("\n")}`;
    expect(Buffer.from(csvBytes).equals(Buffer.from(oldCsv))).toBe(true);
    const actual = unzipSync(new Uint8Array(xlsxBytes));
    const expected = unzipSync(await buildUsageLogsXlsx(rows, timezone));
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const name of Object.keys(expected)) {
      expect(Buffer.from(actual[name]).equals(Buffer.from(expected[name])), name).toBe(true);
    }
    expect(Buffer.from(actual["xl/worksheets/sheet1.xml"]).includes("not-an-export-column")).toBe(
      false
    );
    const legacy = await runWithAuthSession(owner, () => downloadUsageLogsExport(xlsx));
    if (!legacy.ok) throw new Error(legacy.error);
    expect(Buffer.from(legacy.data.content, "base64").equals(Buffer.from(xlsxBytes))).toBe(true);

    const missingTail = await request(`${csv}/download`);
    await reader.hdel(chunkKey(csv), "1");
    await expect(missingTail.arrayBuffer()).rejects.toThrow("Export file not found or expired");
    await reader.expire(statusKey(xlsx), 0);
    expect((await request(`${xlsx}/download`)).status).toBe(404);
  }, 15_000);

  test.each(["failure", "cancelled"])("removes already-written chunks on %s", async (mode) => {
    const gate = Promise.withResolvers<void>();
    const inCount = Promise.withResolvers<void>();
    // Force a published staging chunk before the scoped estimate completes.
    findBatch.mockResolvedValue({
      logs: Array.from({ length: 100 }, (_, i) => ({ ...log(i), model: "x".repeat(4000) })),
      hasMore: true,
      nextCursor: { id: 100, createdAt: new Date().toISOString() },
    });
    count.mockImplementation(async () => {
      inCount.resolve();
      await gate.promise;
      if (mode === "failure") throw new Error("sensitive-database-detail");
      return 200;
    });
    const id = await start("csv");
    try {
      await inCount.promise;
      expect(await writer.hlen(chunkKey(id))).toBeGreaterThan(0);
      expect(await writer.pttl(chunkKey(id))).toBeGreaterThan(0);
      if (mode === "cancelled") await writer.del(statusKey(id));
    } finally {
      gate.resolve();
    }
    await vi.waitFor(async () => expect(await writer.exists(chunkKey(id))).toBe(0));
    expect(findBatch).toHaveBeenCalledTimes(1);
    if (mode === "cancelled") {
      expect((await request(`${id}/download`)).status).toBe(404);
    } else {
      expect(await (await request(id)).json()).toMatchObject({
        status: "failed",
        error: "Export failed",
      });
      expect((await request(`${id}/download`)).status).toBe(400);
    }
  });

  test("preserves synchronous JSON bytes and errors before sending headers", async () => {
    const first = Array.from({ length: 100 }, (_, i) => log(i));
    const second = Array.from({ length: 100 }, (_, i) => log(i + 100));
    const multiPage = {
      logs: first,
      hasMore: true,
      nextCursor: { id: 100, createdAt: new Date().toISOString() },
    };
    findBatch
      .mockResolvedValueOnce(multiPage)
      .mockResolvedValueOnce({ logs: second, hasMore: false });
    const response = await syncRequest();
    const csv = `${CSV_BOM}${[buildCsvHeaderLine(timezone), ...buildCsvRows([...first, ...second], timezone)].join("\n")}`;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe(JSON.stringify({ csv }));
    expect(Number(response.headers.get("content-length"))).toBe(
      Buffer.byteLength(JSON.stringify({ csv }))
    );
    expect(count).not.toHaveBeenCalled();

    findBatch.mockResolvedValueOnce(multiPage).mockRejectedValueOnce(new Error("do not leak"));
    const failed = await syncRequest();
    expect(failed.status).toBe(400);
    expect(failed.headers.get("content-type")).toContain("application/problem+json");
    expect(await failed.text()).not.toContain("do not leak");
  });

  test("a job completed by the previous version remains downloadable", async () => {
    const id = crypto.randomUUID();
    jobIds.add(id);
    await writer.setex(
      statusKey(id),
      900,
      JSON.stringify({
        jobId: id,
        ownerUserId: owner.user.id,
        status: "completed",
        format: "csv",
      })
    );
    await writer.setex(legacyKey(id), 900, JSON.stringify(`${CSV_BOM}csv,bytes`));
    const response = await request(`${id}/download`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(`${CSV_BOM}csv,bytes`));
  });
});
