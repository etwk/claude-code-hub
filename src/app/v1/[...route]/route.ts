import "@/lib/polyfills/file";
import { Hono } from "hono";
import { handle } from "hono/vercel";
import { registerCors } from "@/app/v1/_lib/cors";
import {
  handleAvailableModels,
  handleCodexModels,
  handleOpenAICompatibleModels,
} from "@/app/v1/_lib/models/available-models";
import { isReservedMusicPath } from "@/app/v1/_lib/music/config";
import { handleMusic } from "@/app/v1/_lib/music/handler";
import { normalizeEndpointPath, V1_ENDPOINT_PATHS } from "@/app/v1/_lib/proxy/endpoint-paths";
import { GuardPipelineBuilder } from "@/app/v1/_lib/proxy/guard-pipeline";
import { ProxyResponses } from "@/app/v1/_lib/proxy/responses";
import { ProxySession } from "@/app/v1/_lib/proxy/session";
import { handleProxyRequest } from "@/app/v1/_lib/proxy-handler";
import { verifyInternalRequest } from "@/app/v1/_lib/responses-ws/internal-secret";
import { isReservedVideoPath } from "@/app/v1/_lib/video/config";
import { handleVideo } from "@/app/v1/_lib/video/handler";
import { withDataDbScope } from "@/drizzle/db";
import { logger } from "@/lib/logger";
import { sensitiveWordDetector } from "@/lib/sensitive-word-detector";
import { SessionTracker } from "@/lib/session-tracker";

export const runtime = "nodejs";

// 初始化 SessionTracker（清理旧 Set 格式数据）
SessionTracker.initialize().catch((err) => {
  logger.error("[App] SessionTracker initialization failed:", err);
});

// 仅在测试或构建阶段允许跳过预热，避免生产环境静默关闭敏感词拦截。
const hasDsn = Boolean(process.env.DSN?.trim());
const canSkipDsnWarmup =
  process.env.NODE_ENV === "test" || process.env.NEXT_PHASE === "phase-production-build";

if (hasDsn) {
  sensitiveWordDetector.reload().catch((err) => {
    logger.error("[App] SensitiveWordDetector initialization failed:", err);
  });
} else if (canSkipDsnWarmup) {
  logger.info("[App] SensitiveWordDetector warmup skipped: DSN not configured");
} else {
  throw new Error("[App] DSN is required for SensitiveWordDetector warmup");
}

const app = new Hono().basePath("/v1");

registerCors(app);

// 模型列表端点
app.get("/models", handleAvailableModels); // 聚合式，返回用户可用的所有模型
app.get("/responses/models", handleCodexModels); // 只返回 codex 类型（用于 /v1/responses）
app.get("/chat/completions/models", handleOpenAICompatibleModels); // 只返回 openai-compatible 类型
app.get("/chat/models", handleOpenAICompatibleModels); // 简写路径

// OpenAI Compatible API 路由
app.post("/chat/completions", handleProxyRequest);

// Response API 路由（支持 Codex）
app.post("/responses", handleProxyRequest);

// 内部健康自检端点（不走 proxy，仅验证 Hono 中间件链可用）
app.get("/_ping", (c) => c.json({ status: "pong" }));

const POST_ONLY_ENDPOINTS = [
  [V1_ENDPOINT_PATHS.OCR, "OCR"],
  [V1_ENDPOINT_PATHS.AUDIO_SPEECH, "Audio speech"],
] as const;

app.all("*", async (c) => {
  // Match before generic dispatch using the raw URL, not Hono's decoded route path.
  const pathname = new URL(c.req.url).pathname;
  const normalizedPath = normalizeEndpointPath(pathname);
  const postOnlyEndpoint = POST_ONLY_ENDPOINTS.find(([path]) => path === normalizedPath);
  if (postOnlyEndpoint) {
    if (c.req.method === "POST") return handleProxyRequest(c);
    const response = ProxyResponses.buildError(
      405,
      `${postOnlyEndpoint[1]} requires POST`,
      "invalid_request_error"
    );
    response.headers.set("Allow", "POST");
    return response;
  }
  // An upstream may decode a path that the generic proxy treats as opaque. Do not
  // let encoded aliases or subpaths reach these endpoints through the unknown/MCP route.
  let decodedPath = pathname;
  if (pathname.includes("%")) {
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      // Keep unrelated opaque paths on the existing fallback route.
    }
  }
  const candidate = normalizeEndpointPath(decodedPath.replace(/\/{2,}/g, "/"));
  const speechModel = process.env.REALTIME_SPEECH_MODEL?.trim();
  if (speechModel && candidate === "/v1/realtime") {
    if (pathname !== "/v1/realtime") {
      return ProxyResponses.buildError(404, "Unknown realtime endpoint", "invalid_request_error");
    }
    if (c.req.method !== "HEAD" || !verifyInternalRequest(c.req.raw.headers)) {
      return ProxyResponses.buildError(426, "WebSocket upgrade required", "invalid_request_error");
    }
    // Bodyless admission before accepting a WebSocket. Do not select a provider, reserve
    // concurrency or record a billable request for an idle socket. Each utterance runs
    // the complete /v1/audio/speech pipeline, including re-authentication and limits.
    const session = ProxySession.forAccessCheck(c, speechModel);
    const admission = GuardPipelineBuilder.build({ steps: ["auth", "client", "model", "version"] });
    const rejection = await admission.run(session);
    if (rejection) return rejection;
    const user = session.authState?.user;
    if (!user) return ProxyResponses.buildError(401, "Authentication required");
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store", "x-cch-speech-principal": String(user.id) },
    });
  }
  const reservedEndpoint = POST_ONLY_ENDPOINTS.find(
    ([path]) => candidate === path || candidate.startsWith(`${path}/`)
  );
  if (reservedEndpoint) {
    return ProxyResponses.buildError(
      404,
      `Unknown ${reservedEndpoint[1]} endpoint`,
      "invalid_request_error"
    );
  }
  // Opt-in: job requests must never enter the whole-body chat parser, replay or retry loop.
  if (
    (process.env.MUSIC_MODEL_ID || process.env.MUSIC_PROVIDER_ID) &&
    isReservedMusicPath(pathname)
  ) {
    return handleMusic(c);
  }
  if (
    (process.env.VIDEO_MODEL_ID || process.env.VIDEO_PROVIDER_ID) &&
    isReservedVideoPath(pathname)
  ) {
    return handleVideo(c);
  }
  return handleProxyRequest(c);
});

export { app as v1App };

const routeHandler = withDataDbScope(handle(app));

export {
  routeHandler as GET,
  routeHandler as POST,
  routeHandler as PUT,
  routeHandler as DELETE,
  routeHandler as PATCH,
  routeHandler as OPTIONS,
  routeHandler as HEAD,
};
