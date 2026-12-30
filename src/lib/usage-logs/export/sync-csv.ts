import "server-only";

import { constants as bufferLimits } from "node:buffer";
import { Readable } from "node:stream";
import type { ActionResult } from "@/actions/types";
import type { UsageLogsExportInput } from "@/actions/usage-logs";
import { getSession } from "@/lib/auth";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { ExportSizeExceeded } from "./limits";
import { csvParts, exportBatches, scopeExportFilters } from "./scan";
import { openExportSpool, writeSpool } from "./spool";

interface SyncCsvExport {
  body: ReadableStream<Uint8Array>;
  bytes: number;
}

export async function openUsageLogsSyncCsv(
  input: UsageLogsExportInput,
  signal?: AbortSignal
): Promise<ActionResult<SyncCsvExport>> {
  try {
    const session = await getSession();
    if (!session) return { ok: false, error: "未登录" };
    const { format: _format, ...filters } = input;
    const timezone = await resolveSystemTimezone();
    signal?.throwIfAborted();
    const spool = await openExportSpool();
    let handedOff = false;
    try {
      // Finish the query before sending headers: a failing later page must
      // still return the original problem response, not an incomplete JSON 200.
      const prefix = '{"csv":"';
      const suffix = '"}';
      let chars = prefix.length + suffix.length;
      let bytes = chars;
      await writeSpool(spool, Buffer.from(prefix));
      for await (const part of csvParts(
        exportBatches(scopeExportFilters(session, filters)),
        timezone
      )) {
        signal?.throwIfAborted();
        const escaped = JSON.stringify(part).slice(1, -1);
        chars += escaped.length;
        if (chars > bufferLimits.MAX_STRING_LENGTH) throw new ExportSizeExceeded();
        const data = Buffer.from(escaped);
        bytes += data.length;
        await writeSpool(spool, data);
      }
      await writeSpool(spool, Buffer.from(suffix));
      signal?.throwIfAborted();
      // createReadStream owns the handle and closes it on EOF, error or abort.
      // Count bytes, not chunks, for backpressure across the Node/Web adapter.
      const body = Readable.toWeb(spool.createReadStream({ start: 0, signal }), {
        strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
      }) as ReadableStream<Uint8Array>;
      handedOff = true;
      return { ok: true, data: { body, bytes } };
    } finally {
      if (!handedOff) await spool.close();
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof ExportSizeExceeded ? error.message : "Export failed",
      ...(error instanceof ExportSizeExceeded && { errorCode: error.code }),
    };
  }
}
