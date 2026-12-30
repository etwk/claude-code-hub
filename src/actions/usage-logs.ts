"use server";

import { constants as bufferLimits } from "node:buffer";
import { getSession } from "@/lib/auth";
import {
  SESSION_ID_SUGGESTION_LIMIT,
  SESSION_ID_SUGGESTION_MAX_LEN,
  SESSION_ID_SUGGESTION_MIN_LEN,
} from "@/lib/constants/usage-logs.constants";
import { logger } from "@/lib/logger";
import { readLiveChainBatch } from "@/lib/redis/live-chain-store";
import {
  createExportWriter,
  type ExportJob,
  ExportJobExpired,
  exportStatusStore,
  failExportJob,
  getOwnedExportJob,
  openUsageLogsExportDownload,
  updateExportJob,
} from "@/lib/usage-logs/export/jobs";
import { type ExportLimitErrorCode, ExportSizeExceeded } from "@/lib/usage-logs/export/limits";
import { csvParts, exportBatches, scopeExportFilters } from "@/lib/usage-logs/export/scan";
import { writeUsageLogsXlsx } from "@/lib/usage-logs/export/xlsx";
import { isProviderFinalized } from "@/lib/utils/provider-display";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import {
  findUsageLogSessionIdSuggestions,
  findUsageLogsBatch,
  findUsageLogsStats,
  findUsageLogsWithDetails,
  getUsedEndpoints,
  getUsedModels,
  getUsedStatusCodes,
  type UsageLogBatchFilters,
  type UsageLogFilters,
  type UsageLogSummary,
  type UsageLogsBatchResult,
  type UsageLogsResult,
} from "@/repository/usage-logs";
import type { ActionResult } from "./types";

// The dashboard opens each filter independently. Share the same five-minute
// cache with the combined endpoint, without loading unopened menus.
const FILTER_OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000;
function cachedOptions<T>(load: () => Promise<T[]>) {
  let pending: Promise<T[]> | undefined;
  let expiresAt = 0;
  return () => {
    if (!pending || Date.now() >= expiresAt) {
      expiresAt = Infinity;
      pending = load().then(
        (values) => {
          expiresAt = Date.now() + FILTER_OPTIONS_CACHE_TTL_MS;
          return values;
        },
        (error) => {
          pending = undefined;
          throw error;
        }
      );
    }
    return pending;
  };
}
const loadModels = cachedOptions(getUsedModels);
const loadStatusCodes = cachedOptions(getUsedStatusCodes);
const loadEndpoints = cachedOptions(getUsedEndpoints);

const USAGE_LOGS_EXPORT_PROGRESS_UPDATE_INTERVAL_MS = 800;
export type UsageLogsExportFormat = "csv" | "xlsx";

export interface UsageLogsExportStatus {
  jobId: string;
  status: "queued" | "running" | "completed" | "failed";
  processedRows: number;
  totalRows: number;
  progressPercent: number;
  format: UsageLogsExportFormat;
  error?: string;
  errorCode?: ExportLimitErrorCode;
}

export interface UsageLogsExportDownload {
  /** CSV text (encoding "utf8") or base64-encoded XLSX bytes (encoding "base64"). */
  content: string;
  encoding: "utf8" | "base64";
  format: UsageLogsExportFormat;
  filename: string;
}

function toUsageLogsExportStatus(job: ExportJob): UsageLogsExportStatus {
  return {
    jobId: job.jobId,
    status: job.status,
    processedRows: job.processedRows,
    totalRows: job.totalRows,
    progressPercent: job.progressPercent,
    format: job.format,
    error: job.error,
    ...(job.errorCode && { errorCode: job.errorCode }),
  };
}

async function runUsageLogsExportJob(
  initialJob: ExportJob,
  filters: Omit<UsageLogFilters, "page" | "pageSize">
): Promise<void> {
  let job = initialJob;
  let errorMessage = "Failed to persist export to Redis";
  try {
    job = { ...job, status: "running" };
    await updateExportJob(job);
    errorMessage = "Export failed";
    const timezone = await resolveSystemTimezone();
    const writer = createExportWriter(job.jobId, job.format);
    let lastProgressUpdateAt = 0;
    const batches = exportBatches(filters, async (progress) => {
      const now = Date.now();
      if (
        progress.progressPercent < 100 &&
        now - lastProgressUpdateAt < USAGE_LOGS_EXPORT_PROGRESS_UPDATE_INTERVAL_MS
      ) {
        // Throttle progress writes without ignoring cancellation between pages.
        if (!(await exportStatusStore.get(job.jobId))) throw new ExportJobExpired();
        return;
      }
      job = { ...job, ...progress };
      await updateExportJob(job);
      lastProgressUpdateAt = now;
    });
    if (job.format === "xlsx") {
      await writeUsageLogsXlsx(batches, timezone, writer.write);
    } else {
      for await (const part of csvParts(batches, timezone)) await writer.write(Buffer.from(part));
    }
    errorMessage = "Failed to persist export to Redis";
    const artifact = await writer.finish();
    await updateExportJob({ ...job, artifact, status: "completed", progressPercent: 100 });
  } catch (error) {
    if (!(error instanceof ExportJobExpired)) {
      // Do not put database/Redis exceptions (which can include query params or
      // command arguments) in persisted jobs or logs.
      logger.error("Failed to run usage logs export job", { jobId: job.jobId });
    }
    try {
      await failExportJob({
        ...job,
        status: "failed",
        progressPercent: 0,
        error: error instanceof ExportSizeExceeded ? error.message : errorMessage,
        ...(error instanceof ExportSizeExceeded && { errorCode: error.code }),
      });
    } catch {
      logger.warn("Could not clean up usage logs export job; Redis TTL will expire it", {
        jobId: job.jobId,
      });
    }
  }
}

/**
 * 获取使用日志（根据权限过滤）
 */
export async function getUsageLogs(
  filters: Omit<UsageLogFilters, "userId">
): Promise<ActionResult<UsageLogsResult>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    // 如果不是 admin，强制过滤为当前用户
    const finalFilters: UsageLogFilters =
      session.user.role === "admin" ? filters : { ...filters, userId: session.user.id };

    const result = await findUsageLogsWithDetails(finalFilters);

    return { ok: true, data: result };
  } catch (error) {
    logger.error("获取使用日志失败:", error);
    const message = error instanceof Error ? error.message : "获取使用日志失败";
    return { ok: false, error: message };
  }
}

export type UsageLogsExportInput = Omit<UsageLogFilters, "userId" | "page" | "pageSize"> & {
  format?: UsageLogsExportFormat;
};

/**
 * 同步导出使用日志为 CSV 格式（XLSX 仅支持异步任务）
 */
export async function exportUsageLogs(input: UsageLogsExportInput): Promise<ActionResult<string>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const { format = "csv", ...filters } = input;
    if (format !== "csv") {
      // Preserve the legacy synchronous CSV string contract.
      return {
        ok: false,
        error: "Synchronous export only supports CSV; use the async job for XLSX.",
      };
    }
    const finalFilters = scopeExportFilters(session, filters);
    const timezone = await resolveSystemTimezone();
    // The legacy server action must return one complete string. The REST
    // handler streams the JSON envelope without using this adapter.
    const parts: string[] = [];
    let length = 0;
    for await (const part of csvParts(exportBatches(finalFilters), timezone)) {
      length += part.length;
      if (length > bufferLimits.MAX_STRING_LENGTH) throw new ExportSizeExceeded();
      parts.push(part);
    }
    const content = parts.join("");

    return { ok: true, data: content };
  } catch (error) {
    logger.error("导出使用日志失败");
    return {
      ok: false,
      error: error instanceof ExportSizeExceeded ? error.message : "导出使用日志失败",
      ...(error instanceof ExportSizeExceeded && { errorCode: error.code }),
    };
  }
}

export async function startUsageLogsExport(
  input: UsageLogsExportInput
): Promise<ActionResult<{ jobId: string }>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const { format = "csv", ...filters } = input;
    const jobId = crypto.randomUUID();
    const finalFilters = scopeExportFilters(session, filters);

    const job: ExportJob = {
      jobId,
      ownerUserId: session.user.id,
      status: "queued",
      processedRows: 0,
      totalRows: 0,
      progressPercent: 0,
      format,
    };

    if (!(await exportStatusStore.set(jobId, job))) {
      return { ok: false, error: "Export job initialization failed" };
    }

    // Defer to next tick so the action returns the jobId immediately.
    // Safe for self-hosted Bun server (long-lived process); NOT suitable for serverless.
    setTimeout(() => {
      void runUsageLogsExportJob(job, finalFilters);
    }, 0);

    return { ok: true, data: { jobId } };
  } catch (error) {
    logger.error("Failed to start usage logs export:", error);
    const message = error instanceof Error ? error.message : "Failed to start export";
    return { ok: false, error: message };
  }
}

export async function getUsageLogsExportStatus(
  jobId: string
): Promise<ActionResult<UsageLogsExportStatus>> {
  try {
    const owned = await getOwnedExportJob(jobId);
    return owned.ok ? { ok: true, data: toUsageLogsExportStatus(owned.data) } : owned;
  } catch (error) {
    logger.error("Failed to get usage logs export status:", error);
    const message = error instanceof Error ? error.message : "Failed to get export status";
    return { ok: false, error: message };
  }
}

export async function downloadUsageLogsExport(
  jobId: string
): Promise<ActionResult<UsageLogsExportDownload>> {
  // Compatibility for callers of the legacy server action. The REST download
  // does not use this string/base64 bridge and streams the artifact directly.
  try {
    const opened = await openUsageLogsExportDownload(jobId);
    if (!opened.ok) return opened;
    const { body, bytes, format, filename } = opened.data;
    const encoding = format === "xlsx" ? "base64" : "utf8";
    const reader = body.getReader();
    try {
      const segments: string[] = [];
      if (format === "xlsx") {
        // Base64 groups span chunk boundaries. Keep at most two pending bytes.
        if (Math.ceil(bytes / 3) * 4 > bufferLimits.MAX_STRING_LENGTH)
          throw new ExportSizeExceeded();
        let pending = Buffer.alloc(0);
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = pending.length ? Buffer.concat([pending, value]) : value;
          const fullGroups = chunk.length - (chunk.length % 3);
          segments.push(Buffer.from(chunk.buffer, chunk.byteOffset, fullGroups).toString("base64"));
          pending = Buffer.from(chunk.subarray(fullGroups));
        }
        if (pending.length) segments.push(pending.toString("base64"));
      } else {
        // ignoreBOM=true preserves the CSV's leading U+FEFF.
        const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
        let length = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const segment = decoder.decode(value, { stream: true });
          length += segment.length;
          if (length > bufferLimits.MAX_STRING_LENGTH) throw new ExportSizeExceeded();
          segments.push(segment);
        }
        segments.push(decoder.decode());
      }
      return { ok: true, data: { content: segments.join(""), encoding, format, filename } };
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof ExportSizeExceeded ? error.message : "Failed to download export",
      ...(error instanceof ExportSizeExceeded && { errorCode: error.code }),
    };
  }
}

/**
 * 获取模型列表（用于筛选器）
 */
export async function getModelList(): Promise<ActionResult<string[]>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const models = await loadModels();
    return { ok: true, data: models };
  } catch (error) {
    logger.error("获取模型列表失败:", error);
    return { ok: false, error: "获取模型列表失败" };
  }
}

/**
 * 获取状态码列表（用于筛选器）
 */
export async function getStatusCodeList(): Promise<ActionResult<number[]>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const codes = await loadStatusCodes();
    return { ok: true, data: codes };
  } catch (error) {
    logger.error("获取状态码列表失败:", error);
    return { ok: false, error: "获取状态码列表失败" };
  }
}

/**
 * 获取 Endpoint 列表（用于筛选器）
 */
export async function getEndpointList(): Promise<ActionResult<string[]>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const endpoints = await loadEndpoints();
    return { ok: true, data: endpoints };
  } catch (error) {
    logger.error("获取 Endpoint 列表失败:", error);
    return { ok: false, error: "获取 Endpoint 列表失败" };
  }
}

/**
 * 筛选器选项数据类型
 */
export interface FilterOptions {
  models: string[];
  statusCodes: number[];
  endpoints: string[];
}

export async function getFilterOptions(): Promise<ActionResult<FilterOptions>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const [models, statusCodes, endpoints] = await Promise.all([
      loadModels(),
      loadStatusCodes(),
      loadEndpoints(),
    ]);
    return { ok: true, data: { models, statusCodes, endpoints } };
  } catch (error) {
    logger.error("获取筛选器选项失败:", error);
    return { ok: false, error: "获取筛选器选项失败" };
  }
}

export interface UsageLogSessionIdSuggestionInput {
  term: string;
  userId?: number;
  keyId?: number;
  providerId?: number;
}

export async function getUsageLogSessionIdSuggestions(
  input: UsageLogSessionIdSuggestionInput
): Promise<ActionResult<string[]>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    const trimmedTerm = input.term.trim().slice(0, SESSION_ID_SUGGESTION_MAX_LEN);
    if (trimmedTerm.length < SESSION_ID_SUGGESTION_MIN_LEN) {
      return { ok: true, data: [] };
    }

    const finalFilters =
      session.user.role === "admin"
        ? {
            term: trimmedTerm,
            userId: input.userId,
            keyId: input.keyId,
            providerId: input.providerId,
            limit: SESSION_ID_SUGGESTION_LIMIT,
          }
        : {
            term: trimmedTerm,
            userId: session.user.id,
            keyId: input.keyId,
            providerId: input.providerId,
            limit: SESSION_ID_SUGGESTION_LIMIT,
          };

    const sessionIds = await findUsageLogSessionIdSuggestions(finalFilters);
    return { ok: true, data: sessionIds };
  } catch (error) {
    logger.error("获取 sessionId 联想失败:", error);
    const message = error instanceof Error ? error.message : "获取 sessionId 联想失败";
    return { ok: false, error: message };
  }
}

/**
 * 获取使用日志聚合统计（独立接口，用于可折叠面板按需加载）
 *
 * 优化效果：
 * - 分页时不再执行聚合查询
 * - 仅在用户展开统计面板时调用
 */
export async function getUsageLogsStats(
  filters: Omit<UsageLogFilters, "userId" | "page" | "pageSize">
): Promise<ActionResult<UsageLogSummary>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    // 如果不是 admin，强制过滤为当前用户
    const finalFilters: Omit<UsageLogFilters, "page" | "pageSize"> =
      session.user.role === "admin" ? filters : { ...filters, userId: session.user.id };

    const stats = await findUsageLogsStats(finalFilters);

    return { ok: true, data: stats };
  } catch (error) {
    logger.error("获取使用日志统计失败:", error);
    const message = error instanceof Error ? error.message : "获取使用日志统计失败";
    return { ok: false, error: message };
  }
}

/**
 * 获取使用日志批量数据（游标分页，用于无限滚动）
 *
 * 优化效果：
 * - 无 COUNT 查询，大数据集下性能恒定
 * - 使用 keyset pagination，避免 OFFSET 扫描
 * - 支持无限滚动/虚拟滚动场景
 */
export async function getUsageLogsBatch(
  filters: Omit<UsageLogBatchFilters, "userId">
): Promise<ActionResult<UsageLogsBatchResult>> {
  try {
    const session = await getSession();
    if (!session) {
      return { ok: false, error: "未登录" };
    }

    // 如果不是 admin，强制过滤为当前用户
    const finalFilters: UsageLogBatchFilters =
      session.user.role === "admin" ? filters : { ...filters, userId: session.user.id };

    const result = await findUsageLogsBatch(finalFilters);

    // Merge Redis live chain data for unfinalised rows
    const unfinalisedRows = result.logs.filter(
      (row) => !isProviderFinalized(row) && row.sessionId && row.requestSequence != null
    );

    if (unfinalisedRows.length > 0) {
      const liveData = await readLiveChainBatch(
        unfinalisedRows.map((r) => ({
          sessionId: r.sessionId!,
          requestSequence: r.requestSequence!,
        }))
      );

      for (const row of unfinalisedRows) {
        const key = `${row.sessionId}:${row.requestSequence}`;
        const snapshot = liveData.get(key);
        if (snapshot) {
          row._liveChain = snapshot;
          row.routingTrace = snapshot.routingTrace ?? row.routingTrace;
        }
      }
    }

    return { ok: true, data: result };
  } catch (error) {
    logger.error("获取使用日志批量数据失败:", error);
    const message = error instanceof Error ? error.message : "获取使用日志批量数据失败";
    return { ok: false, error: message };
  }
}
