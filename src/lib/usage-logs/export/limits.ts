import { ERROR_CODES } from "@/lib/utils/error-messages";

// Keep the previous Redis single-value ceiling. XLSX previously needed
// another 4/3 for base64 plus JSON quotes.
const REDIS_STRING_LIMIT = 512 * 1024 * 1024;
export const EXPORT_FILE_MAX_BYTES = {
  csv: REDIS_STRING_LIMIT,
  xlsx: Math.floor((REDIS_STRING_LIMIT - 2) / 4) * 3,
} as const;

const limitMessages = {
  [ERROR_CODES.USAGE_LOGS_EXPORT_FILE_TOO_LARGE]:
    "Export exceeds the maximum file size; narrow the filters and try again.",
  [ERROR_CODES.USAGE_LOGS_EXPORT_EXCEL_ROW_LIMIT]:
    "Export exceeds the Excel worksheet row limit; narrow the filters and try again.",
};

export type ExportLimitErrorCode = keyof typeof limitMessages;

export class ExportSizeExceeded extends Error {
  constructor(readonly code: ExportLimitErrorCode = ERROR_CODES.USAGE_LOGS_EXPORT_FILE_TOO_LARGE) {
    super(limitMessages[code]);
  }
}
