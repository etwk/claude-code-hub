import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  downloadUsageLogsExport,
  exportUsageLogs,
  getUsageLogsExportStatus,
  startUsageLogsExport,
} from "@/actions/usage-logs";
import { exportResultStore, exportStatusStore, exportTestRedis } from "./usage-logs-export-fixture";

const exportLimits = vi.hoisted(() => ({ csvBytes: undefined as number | undefined }));
vi.mock(import("@/lib/usage-logs/export/limits"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    EXPORT_FILE_MAX_BYTES: {
      ...actual.EXPORT_FILE_MAX_BYTES,
      get csv() {
        return exportLimits.csvBytes ?? actual.EXPORT_FILE_MAX_BYTES.csv;
      },
    },
  };
});

const {
  getSessionMock,
  countUsageLogsForExportMock,
  findUsageLogsWithDetailsMock,
  findUsageLogsBatchMock,
  findUsageLogsStatsMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  countUsageLogsForExportMock: vi.fn(),
  findUsageLogsWithDetailsMock: vi.fn(),
  findUsageLogsBatchMock: vi.fn(),
  findUsageLogsStatsMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => {
  return {
    getSession: getSessionMock,
  };
});

vi.mock("@/lib/utils/timezone", () => ({
  resolveSystemTimezone: vi.fn(async () => "UTC"),
}));

vi.mock("@/lib/redis/client", () => ({ getRedisClient: () => exportTestRedis }));

vi.mock("@/repository/usage-logs", () => {
  return {
    countUsageLogsForExport: countUsageLogsForExportMock,
    findUsageLogSessionIdSuggestions: vi.fn(async () => []),
    findUsageLogsBatch: findUsageLogsBatchMock,
    findUsageLogsStats: findUsageLogsStatsMock,
    findUsageLogsWithDetails: findUsageLogsWithDetailsMock,
    getUsedEndpoints: vi.fn(async () => []),
    getUsedModels: vi.fn(async () => []),
    getUsedStatusCodes: vi.fn(async () => []),
  };
});

function createLog(overrides: Record<string, unknown> = {}) {
  return {
    createdAt: new Date("2026-03-16T00:00:00.000Z"),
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
    costUsd: "0",
    durationMs: 10,
    sessionId: "s1",
    providerChain: null,
    ...overrides,
  };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (!char) continue;

    if (inQuotes) {
      if (char === '"') {
        const next = line[i + 1];
        if (next === '"') {
          current += '"';
          i += 1;
          continue;
        }
        inQuotes = false;
        continue;
      }

      current += char;
      continue;
    }

    if (char === ",") {
      fields.push(current);
      current = "";
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }

    current += char;
  }

  fields.push(current);
  return fields;
}

describe("Usage logs CSV export retryCount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    exportLimits.csvBytes = undefined;
    exportStatusStore.clear();
    exportResultStore.clear();
    getSessionMock.mockResolvedValue({ user: { id: 1, role: "admin" } });
    countUsageLogsForExportMock.mockResolvedValue(0);
    findUsageLogsBatchMock.mockResolvedValue({ logs: [], nextCursor: null, hasMore: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("exportUsageLogs: Retry Count 应对齐 getRetryCount（hedge race 为 0）", async () => {
    findUsageLogsBatchMock.mockResolvedValueOnce({
      logs: [
        {
          createdAt: new Date("2026-03-16T00:00:00.000Z"),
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
          costUsd: "0",
          durationMs: 10,
          sessionId: "s1",
          providerChain: [
            { reason: "initial_selection" },
            { reason: "request_success", statusCode: 200 },
          ],
        },
        {
          createdAt: new Date("2026-03-16T00:00:01.000Z"),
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
          costUsd: "0",
          durationMs: 10,
          sessionId: "s2",
          providerChain: [
            { reason: "initial_selection" },
            { reason: "retry_failed", attemptNumber: 1 },
            { reason: "retry_success", statusCode: 200, attemptNumber: 1 },
          ],
        },
        {
          createdAt: new Date("2026-03-16T00:00:02.000Z"),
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
          costUsd: "0",
          durationMs: 10,
          sessionId: "s3",
          providerChain: [
            { reason: "initial_selection" },
            { reason: "hedge_triggered" },
            { reason: "hedge_launched" },
            { reason: "hedge_winner", statusCode: 200 },
            { reason: "hedge_loser_cancelled" },
          ],
        },
      ],
      nextCursor: null,
      hasMore: false,
    });

    const result = await exportUsageLogs({});

    expect(result.ok).toBe(true);
    expect(findUsageLogsWithDetailsMock).not.toHaveBeenCalled();
    expect(findUsageLogsStatsMock).not.toHaveBeenCalled();
    const csv = result.data;
    const csvNoBom = csv.replace(/^\uFEFF/, "");
    const lines = csvNoBom
      .trim()
      .split("\n")
      .map((line) => line.replace(/\r$/, ""));

    expect(lines).toHaveLength(4);
    const header = parseCsvLine(lines[0] ?? "");
    const retryCountIndex = header.indexOf("Retry Count");
    expect(retryCountIndex).toBeGreaterThanOrEqual(0);

    const row1 = parseCsvLine(lines[1] ?? "");
    const row2 = parseCsvLine(lines[2] ?? "");
    const row3 = parseCsvLine(lines[3] ?? "");
    expect(row1[retryCountIndex]).toBe("0");
    expect(row2[retryCountIndex]).toBe("1");
    expect(row3[retryCountIndex]).toBe("0");
  });

  test("exportUsageLogs: 按批次全量导出，并拦截前导空白公式注入", async () => {
    findUsageLogsBatchMock
      .mockResolvedValueOnce({
        logs: [
          createLog({ sessionId: "s1", model: " =1+1" }),
          createLog({ sessionId: "s2", model: "+2+2" }),
        ],
        nextCursor: { createdAt: "2026-03-16T00:00:01.000000Z", id: 2 },
        hasMore: true,
      })
      .mockResolvedValueOnce({
        logs: [createLog({ sessionId: "s3", endpoint: " \t@SUM(A1:A2)" })],
        nextCursor: null,
        hasMore: false,
      });

    const result = await exportUsageLogs({});

    expect(result.ok).toBe(true);
    expect(countUsageLogsForExportMock).not.toHaveBeenCalled();
    expect(findUsageLogsBatchMock).toHaveBeenCalledTimes(2);
    expect(findUsageLogsBatchMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ includeSourceSessionIds: false })
    );
    expect(findUsageLogsBatchMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ includeSourceSessionIds: false })
    );

    const csvNoBom = result.data.replace(/^\uFEFF/, "");
    const lines = csvNoBom
      .trim()
      .split("\n")
      .map((line) => line.replace(/\r$/, ""));

    expect(lines).toHaveLength(4);
    const header = parseCsvLine(lines[0] ?? "");
    const modelIndex = header.indexOf("Model");
    const endpointIndex = header.indexOf("Endpoint");
    const row1 = parseCsvLine(lines[1] ?? "");
    const row2 = parseCsvLine(lines[2] ?? "");
    const row3 = parseCsvLine(lines[3] ?? "");

    expect(row1[modelIndex]).toBe("' =1+1");
    expect(row2[modelIndex]).toBe("'+2+2");
    expect(row3[endpointIndex]).toBe("' \t@SUM(A1:A2)");
  });

  test("reports a stable file-size code and retains the English compatibility message", async () => {
    vi.useFakeTimers();
    exportLimits.csvBytes = 500;
    findUsageLogsBatchMock.mockResolvedValueOnce({
      logs: [createLog({ model: "long-model-label".repeat(50) })],
      nextCursor: null,
      hasMore: false,
    });
    const started = await startUsageLogsExport({ format: "csv" });
    if (!started.ok) throw new Error(started.error);
    await vi.runAllTimersAsync();
    const failure = {
      errorCode: "USAGE_LOGS_EXPORT_FILE_TOO_LARGE",
      error: "Export exceeds the maximum file size; narrow the filters and try again.",
    };
    expect(await getUsageLogsExportStatus(started.data.jobId)).toMatchObject({
      ok: true,
      data: { status: "failed", ...failure },
    });
    expect(await downloadUsageLogsExport(started.data.jobId)).toEqual({ ok: false, ...failure });
    expect(exportResultStore.size).toBe(0);
  });

  test.each([
    { count: 4, firstTotal: 4, firstPercent: 25 },
    { count: 0, firstTotal: 2, firstPercent: 50 },
  ])(
    "background export progress uses a single scoped count ($count)",
    async ({ count, firstTotal, firstPercent }) => {
      vi.useFakeTimers();
      getSessionMock.mockResolvedValue({ user: { id: 42, role: "user" } });
      countUsageLogsForExportMock.mockResolvedValue(count);
      const filters = { keyId: 7, sessionId: "s1", model: "m", excludeStatusCode200: true };
      const scopedFilters = { ...filters, userId: 42 };
      const cursor = { createdAt: "2026-03-16T00:00:00.000Z", id: 2 };
      findUsageLogsBatchMock
        .mockResolvedValueOnce({ logs: [createLog()], nextCursor: cursor, hasMore: true })
        .mockImplementationOnce(async () => {
          expect(Array.from(exportStatusStore.values())[0]).toMatchObject({
            processedRows: 1,
            totalRows: firstTotal,
            progressPercent: firstPercent,
          });
          return {
            logs: [createLog(), createLog(), createLog()],
            nextCursor: null,
            hasMore: false,
          };
        });
      const result = await startUsageLogsExport(filters);
      if (!result.ok) throw new Error(result.error);
      await vi.runAllTimersAsync();
      expect(await getUsageLogsExportStatus(result.data.jobId)).toMatchObject({
        ok: true,
        data: { status: "completed", processedRows: 4, totalRows: 4, progressPercent: 100 },
      });
      expect(countUsageLogsForExportMock).toHaveBeenCalledExactlyOnceWith(scopedFilters);
      expect(findUsageLogsBatchMock).toHaveBeenNthCalledWith(1, {
        ...scopedFilters,
        cursor: undefined,
        limit: 500,
        includeSourceSessionIds: false,
      });
      expect(findUsageLogsBatchMock).toHaveBeenNthCalledWith(2, {
        ...scopedFilters,
        cursor,
        limit: 500,
        includeSourceSessionIds: false,
      });
      expect(findUsageLogsWithDetailsMock).not.toHaveBeenCalled();
      expect(findUsageLogsStatsMock).not.toHaveBeenCalled();
    }
  );

  test("an empty export completes at 100% without a count query", async () => {
    vi.useFakeTimers();
    const started = await startUsageLogsExport({ model: "no-matches" });
    if (!started.ok) throw new Error(started.error);
    const { jobId } = started.data;
    await vi.runAllTimersAsync();

    expect(await getUsageLogsExportStatus(jobId)).toMatchObject({
      ok: true,
      data: { status: "completed", processedRows: 0, totalRows: 0, progressPercent: 100 },
    });
    expect(countUsageLogsForExportMock).not.toHaveBeenCalled();
    const download = await downloadUsageLogsExport(jobId);
    if (!download.ok) throw new Error(download.error);
    expect(download.data.content).toContain("Session ID");
    expect(download.data.content.trim().split("\n")).toHaveLength(1);
  });

  test("a job that expires during the count does not publish an export", async () => {
    vi.useFakeTimers();
    findUsageLogsBatchMock.mockResolvedValueOnce({
      logs: [createLog()],
      nextCursor: { createdAt: "2026-03-16T00:00:00.000Z", id: 2 },
      hasMore: true,
    });
    const started = await startUsageLogsExport({});
    if (!started.ok) throw new Error(started.error);
    const { jobId } = started.data;
    countUsageLogsForExportMock.mockImplementationOnce(async () => {
      exportStatusStore.delete(jobId);
      return 2;
    });
    await vi.runAllTimersAsync();

    expect(await downloadUsageLogsExport(jobId)).toEqual({
      ok: false,
      error: "Export job not found or expired",
    });
    expect(exportResultStore.size).toBe(0);
  });

  test("startUsageLogsExport: 异步导出任务完成后可轮询并下载", async () => {
    vi.useFakeTimers();
    findUsageLogsBatchMock.mockResolvedValueOnce({
      logs: [createLog({ sessionId: "job-session" })],
      nextCursor: null,
      hasMore: false,
    });

    const startResult = await startUsageLogsExport({});
    expect(startResult.ok).toBe(true);
    const jobId = startResult.data.jobId;

    const queuedStatus = await getUsageLogsExportStatus(jobId);
    expect(queuedStatus.ok).toBe(true);
    expect(queuedStatus.data.status).toBe("queued");

    await vi.runAllTimersAsync();

    const completedStatus = await getUsageLogsExportStatus(jobId);
    expect(completedStatus.ok).toBe(true);
    expect(completedStatus.data.status).toBe("completed");
    expect(completedStatus.data.progressPercent).toBe(100);
    expect(completedStatus.data.processedRows).toBe(1);
    expect(completedStatus.data.totalRows).toBe(1);
    expect(countUsageLogsForExportMock).not.toHaveBeenCalled();
    expect(findUsageLogsWithDetailsMock).not.toHaveBeenCalled();
    expect(findUsageLogsStatsMock).not.toHaveBeenCalled();

    getSessionMock.mockResolvedValueOnce({ user: { id: 2, role: "admin" } });
    expect(await downloadUsageLogsExport(jobId)).toEqual({
      ok: false,
      error: "Export job not found or expired",
    });
    const downloadResult = await downloadUsageLogsExport(jobId);
    expect(downloadResult.ok).toBe(true);
    if (!downloadResult.ok) throw new Error("expected ok download");
    expect(downloadResult.data.format).toBe("csv");
    expect(downloadResult.data.encoding).toBe("utf8");
    expect(downloadResult.data.filename).toMatch(/\.csv$/);
    expect(downloadResult.data.content).toContain("Session ID");
    expect(downloadResult.data.content).toContain("job-session");
  });
});
