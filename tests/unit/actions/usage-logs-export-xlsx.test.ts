import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { exportResultStore, exportStatusStore, exportTestRedis } from "./usage-logs-export-fixture";

const getSessionMock = vi.fn();
const countUsageLogsForExportMock = vi.fn();
const findUsageLogsWithDetailsMock = vi.fn();
const findUsageLogsBatchMock = vi.fn();
const findUsageLogsStatsMock = vi.fn();

vi.mock("@/lib/auth", () => ({ getSession: getSessionMock }));

vi.mock("@/lib/utils/timezone", () => ({
  resolveSystemTimezone: vi.fn(async () => "Asia/Shanghai"),
}));

vi.mock("@/lib/redis/client", () => ({ getRedisClient: () => exportTestRedis }));

vi.mock("@/repository/usage-logs", () => ({
  countUsageLogsForExport: countUsageLogsForExportMock,
  findUsageLogSessionIdSuggestions: vi.fn(async () => []),
  findUsageLogsBatch: findUsageLogsBatchMock,
  findUsageLogsStats: findUsageLogsStatsMock,
  findUsageLogsWithDetails: findUsageLogsWithDetailsMock,
  getUsedEndpoints: vi.fn(async () => []),
  getUsedModels: vi.fn(async () => []),
  getUsedStatusCodes: vi.fn(async () => []),
}));

function log(overrides: Record<string, unknown> = {}) {
  return {
    createdAt: new Date("2026-03-16T01:00:00.000Z"),
    userName: "u",
    keyName: "k",
    providerName: "p",
    model: "m",
    originalModel: "om",
    endpoint: "/v1/messages",
    statusCode: 200,
    inputTokens: 1,
    outputTokens: 2,
    cacheCreation5mInputTokens: 0,
    cacheCreation1hInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: 3,
    costUsd: "1.500000000000000",
    durationMs: 10,
    sessionId: "s1",
    providerChain: null,
    ...overrides,
  };
}

describe("Usage logs XLSX export", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useRealTimers();
    exportStatusStore.clear();
    exportResultStore.clear();
    getSessionMock.mockResolvedValue({ user: { id: 1, role: "admin" } });
    countUsageLogsForExportMock.mockResolvedValue(2);
    findUsageLogsBatchMock.mockResolvedValue({ logs: [], nextCursor: null, hasMore: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("async xlsx job completes and downloads a base64 workbook with two sheets", async () => {
    findUsageLogsBatchMock
      .mockResolvedValueOnce({
        logs: [log({ sessionId: "job-session" })],
        nextCursor: { createdAt: "2026-03-16T01:00:00.000000Z", id: 2 },
        hasMore: true,
      })
      .mockResolvedValueOnce({
        logs: [log({ sessionId: "second-page" })],
        nextCursor: null,
        hasMore: false,
      });

    const { downloadUsageLogsExport, getUsageLogsExportStatus, startUsageLogsExport } =
      await import("@/actions/usage-logs");

    const startResult = await startUsageLogsExport({ format: "xlsx" });
    expect(startResult.ok).toBe(true);
    if (!startResult.ok) throw new Error("start failed");
    const jobId = startResult.data.jobId;

    const queued = await getUsageLogsExportStatus(jobId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error("status failed");
    expect(queued.data.format).toBe("xlsx");

    await vi.waitFor(async () => {
      expect(await getUsageLogsExportStatus(jobId)).toMatchObject({
        ok: true,
        data: { status: "completed", processedRows: 2, totalRows: 2, progressPercent: 100 },
      });
    });
    expect(countUsageLogsForExportMock).toHaveBeenCalledExactlyOnceWith({});
    expect(findUsageLogsWithDetailsMock).not.toHaveBeenCalled();
    expect(findUsageLogsStatsMock).not.toHaveBeenCalled();

    const download = await downloadUsageLogsExport(jobId);
    expect(download.ok).toBe(true);
    if (!download.ok) throw new Error("download failed");
    expect(download.data.format).toBe("xlsx");
    expect(download.data.encoding).toBe("base64");
    expect(download.data.filename).toMatch(/\.xlsx$/);

    const bytes = Buffer.from(download.data.content, "base64");
    // PK zip signature
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);

    const files = unzipSync(new Uint8Array(bytes));
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining(["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"])
    );
    const sheet1 = strFromU8(files["xl/worksheets/sheet1.xml"]);
    // 01:00 UTC -> 09:00 Asia/Shanghai, header carries the timezone
    expect(sheet1).toContain("Time (Asia/Shanghai)");
    // cost rendered as a numeric cell, normalized
    expect(sheet1).toContain("<v>1.5</v>");
    expect(sheet1).toContain("second-page");
  });

  test("fails instead of publishing a sheet above Excel's row limit", async () => {
    // Sparse mock to exercise the format boundary without generating a
    // million detail rows. The sheet also needs one row for its header.
    findUsageLogsBatchMock.mockResolvedValueOnce({
      logs: Array(1_048_576),
      nextCursor: null,
      hasMore: false,
    });
    const { getUsageLogsExportStatus, startUsageLogsExport } = await import("@/actions/usage-logs");
    const result = await startUsageLogsExport({ format: "xlsx" });
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(async () => {
      expect(await getUsageLogsExportStatus(result.data.jobId)).toMatchObject({
        ok: true,
        data: {
          status: "failed",
          errorCode: "USAGE_LOGS_EXPORT_EXCEL_ROW_LIMIT",
          error: "Export exceeds the Excel worksheet row limit; narrow the filters and try again.",
        },
      });
    });
    expect(exportResultStore.size).toBe(0);
  });
  test("sync export rejects xlsx (async job only)", async () => {
    const { exportUsageLogs } = await import("@/actions/usage-logs");
    const result = await exportUsageLogs({ format: "xlsx" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected rejection");
    expect(result.error).toMatch(/XLSX/);
  });

  test("sync csv export returns CSV text", async () => {
    findUsageLogsBatchMock.mockResolvedValueOnce({
      logs: [log()],
      nextCursor: null,
      hasMore: false,
    });
    const { exportUsageLogs } = await import("@/actions/usage-logs");
    const result = await exportUsageLogs({ format: "csv" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("export failed");
    expect(result.data).toContain("Session ID");
    expect(result.data.startsWith("﻿")).toBe(true);
  });
});
