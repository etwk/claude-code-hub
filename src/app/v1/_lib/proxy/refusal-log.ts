import type { Context } from "hono";
import { db } from "@/drizzle/db";
import { messageRequest } from "@/drizzle/schema";
import { getClientIpWithFreshSettings } from "@/lib/ip";
import { logger } from "@/lib/logger";
import { getMemoryGovernor } from "@/lib/memory/governor";
import { validateApiKeyAndGetUser } from "@/repository/key";
import { extractApiKeyFromHeaders } from "./auth-guard";
import type { ProxySession } from "./session";

/**
 * Refusals the gateway makes before the request has a usage row (it is written once the guards
 * pass). Each leaves a record an operator can find from the time and the caller, and never the
 * body: a log line, and, when the caller's key is valid, a blocked row in the usage log.
 */

export const LOCAL_CAPACITY_BLOCKED_BY = "local_capacity";
/** The request was refused while it was read, before its caller was authenticated. */
export const REQUEST_INTAKE_BLOCKED_BY = "request_intake";

/** 同一 key 的重试风暴只落一行，其余计入下一行的 suppressed，避免过载时再压数据库。 */
const THROTTLE_WINDOW_MS = 10_000;
const MAX_TRACKED_KEYS = 4096;
/** 认证前归属需要查询 key；进程内每个窗口的查询次数有上限，大量伪造 key 无法借此压数据库。 */
const PRE_AUTH_LOOKUP_WINDOW_MS = 1_000;
const PRE_AUTH_LOOKUPS_PER_WINDOW = 20;

type ThrottleEntry = { lastLoggedAt: number; suppressed: number; userId: number; keyId?: number };
/** 只收录已验证的 key，按拒绝种类分开；Map 顺序即 lastLoggedAt 升序，满额时淘汰最早的一项。 */
const throttle = new Map<string, ThrottleEntry>();
let preAuthLookupWindowStartedAt = 0;
let preAuthLookupsInWindow = 0;

export interface LocalCapacityRejection {
  userId: number;
  apiKey: string;
  /** 拒绝发生的阶段：body_intake 表示认证前的正文准入，pipeline 表示认证后的守卫/转发阶段。 */
  stage: "body_intake" | "pipeline";
  errorMessage: string;
  durationMs?: number;
  model?: string | null;
  sessionId?: string | null;
  endpoint?: string | null;
  userAgent?: string | null;
  clientIp?: string | null;
}

interface RefusalRow {
  blockedBy: string;
  userId: number;
  apiKey: string;
  statusCode: number;
  errorMessage: string;
  /** What the row's blockedReason says besides how many rows were suppressed. */
  detail: Record<string, unknown>;
  durationMs?: number;
  model?: string | null;
  sessionId?: string | null;
  endpoint?: string | null;
  userAgent?: string | null;
  clientIp?: string | null;
}

interface PreAuthCaller {
  apiKey: string;
  userId: number;
  keyId?: number;
  /** Rows suppressed since this caller's last one, or null when this one is suppressed too. */
  suppressed: number | null;
}

function throttleKey(blockedBy: string, apiKey: string): string {
  return `${blockedBy}\u0000${apiKey}`;
}

/** 窗口内的重复拒绝只累加 suppressed，并返回其归属。 */
function suppressIfThrottled(key: string, now: number): ThrottleEntry | null {
  const entry = throttle.get(key);
  if (!entry || now - entry.lastLoggedAt >= THROTTLE_WINDOW_MS) return null;
  entry.suppressed++;
  return entry;
}

function takeSuppressedCount(
  key: string,
  now: number,
  owner: { userId: number; keyId?: number }
): number | null {
  if (suppressIfThrottled(key, now)) return null;
  const suppressed = throttle.get(key)?.suppressed ?? 0;
  throttle.delete(key);
  for (const [tracked, value] of throttle) {
    if (throttle.size < MAX_TRACKED_KEYS && now - value.lastLoggedAt < THROTTLE_WINDOW_MS) break;
    throttle.delete(tracked);
  }
  throttle.set(key, { lastLoggedAt: now, suppressed: 0, ...owner });
  return suppressed;
}

function takePreAuthLookupSlot(now: number): boolean {
  if (now - preAuthLookupWindowStartedAt >= PRE_AUTH_LOOKUP_WINDOW_MS) {
    preAuthLookupWindowStartedAt = now;
    preAuthLookupsInWindow = 0;
  }
  if (preAuthLookupsInWindow >= PRE_AUTH_LOOKUPS_PER_WINDOW) return false;
  preAuthLookupsInWindow++;
  return true;
}

/**
 * The owner of the key a request refused before authentication carries, found the way the
 * auth guard finds it. Best effort and bounded: a key is looked up at most once per throttle
 * window, and only PRE_AUTH_LOOKUPS_PER_WINDOW lookups run per second, so forged keys cannot
 * use a refusal to load the database. Null when the key is missing, unknown or not looked up.
 */
async function findPreAuthCaller(c: Context, blockedBy: string): Promise<PreAuthCaller | null> {
  const apiKey =
    extractApiKeyFromHeaders({
      authorization: c.req.header("authorization"),
      "x-api-key": c.req.header("x-api-key"),
      "x-goog-api-key": c.req.header("x-goog-api-key"),
    }) ?? new URL(c.req.url).searchParams.get("key");
  if (!apiKey) return null;
  const key = throttleKey(blockedBy, apiKey);
  const now = Date.now();
  const throttled = suppressIfThrottled(key, now);
  if (throttled)
    return { apiKey, userId: throttled.userId, keyId: throttled.keyId, suppressed: null };
  if (!takePreAuthLookupSlot(now)) return null;
  const auth = await validateApiKeyAndGetUser(apiKey);
  if (!auth) return null;
  const owner = { userId: auth.user.id, keyId: auth.key.id };
  return { apiKey, ...owner, suppressed: takeSuppressedCount(key, Date.now(), owner) };
}

/**
 * 本地容量 429 发生在 message_request 行创建之前，默认对仪表盘不可见。
 * 这里按被拦截请求的既有约定（providerId = 0 + blockedBy）补一行；失败不影响 429 响应。
 */
export async function recordLocalCapacityRejection(
  rejection: LocalCapacityRejection
): Promise<boolean> {
  const key = throttleKey(LOCAL_CAPACITY_BLOCKED_BY, rejection.apiKey);
  const suppressed = takeSuppressedCount(key, Date.now(), { userId: rejection.userId });
  if (suppressed === null) return false;
  return insertRefusal(localCapacityRow(rejection), suppressed);
}

function localCapacityRow({ stage, ...rejection }: LocalCapacityRejection): RefusalRow {
  const governor = getMemoryGovernor().snapshot();
  return {
    ...rejection,
    blockedBy: LOCAL_CAPACITY_BLOCKED_BY,
    statusCode: 429,
    detail: {
      stage,
      usedBytes: governor.usedBytes,
      limitBytes: governor.limitBytes,
      waiting: governor.waiting,
      rejected: governor.rejected,
    },
  };
}

/**
 * 正文准入发生在认证之前，此时没有 session。仅在拒绝路径上用请求头里的 key 做一次
 * 尽力而为的归属；无法识别的 key 只留结构化日志。
 */
export async function recordPreAuthLocalCapacityRejection(
  c: Context,
  errorMessage: string,
  startTime: number
): Promise<boolean> {
  const url = new URL(c.req.url);
  logger.warn("[LocalCapacity] Request rejected during body intake", {
    pathname: url.pathname,
    contentLength: c.req.header("content-length") ?? null,
    clientIp: await getClientIpWithFreshSettings(c.req.raw.headers).catch(() => null),
    governor: getMemoryGovernor().snapshot(),
  });

  try {
    const caller = await findPreAuthCaller(c, LOCAL_CAPACITY_BLOCKED_BY);
    if (caller?.suppressed == null) return false;
    return await insertRefusal(
      localCapacityRow({
        userId: caller.userId,
        apiKey: caller.apiKey,
        stage: "body_intake",
        errorMessage,
        durationMs: Date.now() - startTime,
        endpoint: url.pathname,
        userAgent: c.req.header("user-agent") ?? null,
      }),
      caller.suppressed
    );
  } catch (error) {
    logger.error("[LocalCapacity] Failed to attribute pre-auth capacity rejection:", error);
    return false;
  }
}

/**
 * The reason an error reply gives its caller: `error.message` of the gateway's JSON error. It
 * reads a copy, taken now, so call it before the reply is sent.
 */
async function readRefusalReason(response: Response): Promise<string | null> {
  try {
    const body = (await response.clone().json()) as { error?: { message?: unknown } } | null;
    return typeof body?.error?.message === "string" ? body.error.message : null;
  } catch {
    return null;
  }
}

/**
 * A request refused while it was read, before a session or an authenticated caller exists
 * (a body too large, of the wrong type, or not JSON). Logs it, and writes a blocked row when
 * the key it carries is valid. Returns whether a row was written; never throws.
 */
export async function recordIntakeRefusal(
  c: Context,
  response: Response,
  startTime: number
): Promise<boolean> {
  const reason = readRefusalReason(response);
  const url = new URL(c.req.url);
  const contentLength = c.req.header("content-length") ?? null;
  let caller: PreAuthCaller | null = null;
  try {
    caller = await findPreAuthCaller(c, REQUEST_INTAKE_BLOCKED_BY);
  } catch (error) {
    logger.error("[Refusal] Failed to attribute a refused request:", error);
  }
  logger.warn("[Refusal] Request refused while it was read", {
    stage: "intake",
    method: c.req.method,
    route: url.pathname,
    status: response.status,
    reason: await reason,
    contentLength,
    clientIp: await getClientIpWithFreshSettings(c.req.raw.headers).catch(() => null),
    userId: caller?.userId ?? null,
    keyId: caller?.keyId ?? null,
  });
  if (caller?.suppressed == null) return false;
  return insertRefusal(
    {
      blockedBy: REQUEST_INTAKE_BLOCKED_BY,
      userId: caller.userId,
      apiKey: caller.apiKey,
      statusCode: response.status,
      errorMessage: (await reason) ?? `HTTP ${response.status}`,
      detail: { stage: "intake", contentLength },
      durationMs: Date.now() - startTime,
      endpoint: url.pathname,
      userAgent: c.req.header("user-agent") ?? null,
    },
    caller.suppressed
  );
}

/**
 * A request the guards refused, before the usage row that is written once they pass. The
 * session knows the caller when authentication got that far; it always knows the address.
 */
export async function recordGuardRefusal(session: ProxySession, response: Response): Promise<void> {
  const reason = readRefusalReason(response);
  try {
    const { user, key } = session.authState ?? {};
    logger.warn("[Refusal] Request refused by a guard", {
      stage: "guard",
      method: session.method,
      route: session.requestUrl.pathname,
      status: response.status,
      reason: await reason,
      contentLength: session.headers.get("content-length"),
      clientIp: session.clientIp ?? (await getClientIpWithFreshSettings(session.headers)),
      userId: user?.id ?? null,
      keyId: key?.id ?? null,
    });
  } catch (error) {
    logger.error("[Refusal] Failed to log a refused request:", error);
  }
}

async function insertRefusal(row: RefusalRow, suppressed: number): Promise<boolean> {
  try {
    await db.insert(messageRequest).values({
      providerId: 0, // 特殊值：未到达任何供应商
      userId: row.userId,
      key: row.apiKey,
      model: row.model ?? undefined,
      sessionId: row.sessionId ?? undefined,
      endpoint: row.endpoint ?? undefined,
      userAgent: row.userAgent ?? undefined,
      clientIp: row.clientIp ?? undefined,
      statusCode: row.statusCode,
      durationMs: row.durationMs,
      costUsd: "0", // 不计费
      blockedBy: row.blockedBy,
      blockedReason: JSON.stringify({ ...row.detail, suppressedSinceLastRow: suppressed }),
      errorMessage: row.errorMessage,
    });
    return true;
  } catch (error) {
    logger.error("[Refusal] Failed to log a refused request:", error);
    return false;
  }
}

export function resetLocalCapacityLogThrottleForTests(): void {
  throttle.clear();
  preAuthLookupWindowStartedAt = 0;
  preAuthLookupsInWindow = 0;
}
