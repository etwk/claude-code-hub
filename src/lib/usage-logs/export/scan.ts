import "server-only";

import type { UsageLogsExportStatus } from "@/actions/usage-logs";
import type { AuthSession } from "@/lib/auth";
import {
  countUsageLogsForExport,
  findUsageLogsBatch,
  type UsageLogBatchFilters,
  type UsageLogFilters,
  type UsageLogRow,
} from "@/repository/usage-logs";
import { buildCsvHeaderLine, buildCsvRows, CSV_BOM } from "./csv";

type Progress = Pick<UsageLogsExportStatus, "processedRows" | "totalRows" | "progressPercent">;

export function scopeExportFilters(
  session: AuthSession,
  filters: Omit<UsageLogFilters, "userId" | "page" | "pageSize">
): Omit<UsageLogFilters, "page" | "pageSize"> {
  return session.user.role === "admin" ? filters : { ...filters, userId: session.user.id };
}

export async function* exportBatches(
  filters: Omit<UsageLogFilters, "page" | "pageSize">,
  onProgress?: (progress: Progress) => Promise<void>
) {
  let cursor: UsageLogBatchFilters["cursor"];
  let totalRows = 0;
  let processedRows = 0;
  while (true) {
    const batch = await findUsageLogsBatch({
      ...filters,
      cursor,
      limit: 500,
      includeSourceSessionIds: false,
    });
    yield batch.logs;
    if (onProgress) {
      // #61: only estimate for multi-page background jobs. Use the same scoped
      // count-only query and its repository fallback, not the detail or stats query.
      if (!cursor && batch.hasMore) totalRows = await countUsageLogsForExport(filters);
      processedRows += batch.logs.length;
      totalRows = Math.max(totalRows, batch.hasMore ? processedRows + 1 : processedRows);
      const progressPercent = batch.hasMore
        ? Math.min(99, Math.floor((processedRows / totalRows) * 100))
        : 100;
      await onProgress({ processedRows, totalRows, progressPercent });
    }
    if (!batch.hasMore || !batch.nextCursor) break;
    cursor = batch.nextCursor;
  }
}

export async function* csvParts(batches: AsyncIterable<UsageLogRow[]>, timezone: string) {
  yield `${CSV_BOM}${buildCsvHeaderLine(timezone)}`;
  for await (const logs of batches) {
    const lines = buildCsvRows(logs, timezone);
    if (lines.length) yield `\n${lines.join("\n")}`;
  }
}
