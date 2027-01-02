import type { Context } from "hono";
import {
  extractGeminiModelFromPath,
  getGeminiModelAction,
  isNativeGeminiModelPath,
  normalizeGeminiModelName,
  rewriteGeminiModelPath,
  rewriteGeminiRequestModels,
} from "@/app/v1/_lib/gemini/model";
import { resolveEndpointFamilyByPath } from "@/app/v1/_lib/proxy/endpoint-family-catalog";
import {
  isAudioSpeechEndpointPath,
  isCountTokensEndpointPath,
  isOcrEndpointPath,
  normalizeEndpointPath,
  V1_ENDPOINT_PATHS,
} from "@/app/v1/_lib/proxy/endpoint-paths";
import {
  chatStringChunks,
  RawJsonBody,
  rewriteRawJsonResponseInput,
} from "@/app/v1/_lib/proxy/raw-json-model";
import { isRemoteCompactionV2Request } from "@/app/v1/_lib/proxy/remote-compaction";
import { MAX_DECOMPRESSED_REQUEST_BYTES } from "@/app/v1/_lib/proxy/request-body-codec";
import { AllocationEstimate } from "@/lib/body-store/allocation-estimate";
import {
  loadRequestBody,
  reserveParsedValues,
  retainRequestMemory,
} from "@/lib/body-store/request-body-store";
import { logger } from "@/lib/logger";
import { onRequestMemoryForcedEnd, retainRequestMemoryUntil } from "@/lib/memory/request-lifetime";
import {
  deleteLiveChain,
  type LiveProviderSnapshot,
  writeLiveChain,
  writeLiveRoutingTrace,
} from "@/lib/redis/live-chain-store";
import type { SessionBindingSnapshot } from "@/lib/redis/session-binding";
import {
  getSessionRequestArtifactByteSize,
  getSessionRequestArtifactMaxBytes,
} from "@/lib/session-request-artifact-limit";
import { clientRequestsContext1m as clientRequestsContext1mHelper } from "@/lib/special-attributes";
import { extractNativeThinkingConfigFromRequestBody } from "@/lib/utils/native-thinking";
import {
  type ResolvedPricing,
  resolvePricingForModelRecords,
} from "@/lib/utils/pricing-resolution";
import { findLatestPriceByModel } from "@/repository/model-price";
import { findAllProviders } from "@/repository/provider";
import type { CacheTtlResolved } from "@/types/cache";
import type { Key } from "@/types/key";
import type { ProviderChainItem } from "@/types/message";
import type { ModelPrice } from "@/types/model-price";
import type { Provider, ProviderType } from "@/types/provider";
import {
  ROUTING_TRACE_MAX_EVENTS,
  ROUTING_TRACE_VERSION,
  type RoutingTraceConfigV1,
  type RoutingTraceEventV1,
  type RoutingTraceMode,
  type RoutingTraceRequestOutcome,
  type RoutingTraceSummaryV1,
  type RoutingTraceV1,
} from "@/types/routing-trace";
import type { SessionIdentityMetadata } from "@/types/session";
import type { SpecialSetting, ThinkingConfigValue } from "@/types/special-settings";
import type { BillingModelSource, CodexPriorityBillingSource } from "@/types/system-config";
import type { User } from "@/types/user";
import { isMusicModel, isReservedMusicPath } from "../music/config";
import { isReservedVideoPath, isVideoModel } from "../video/config";
import type { AffinityLookupResult } from "./affinity/affinity-store";
import type { FingerprintChain } from "./affinity/fingerprint";
import {
  type AudioMultipartMetadata,
  isAudioTranscriptionEndpointPath,
  parseAudioMultipartRequest,
} from "./audio-compat";
import { type EndpointPolicy, resolveEndpointPolicy } from "./endpoint-policy";
import { ProxyError } from "./errors";
import { applyNonStreamRequestMode } from "./fake-streaming/stream-intent";
import type { ClientFormat } from "./format-mapper";
import {
  buildOpenAIImageLogicalBody,
  cloneOpenAIImageRequestMetadata,
  getOpenAIImageEndpoint,
  getOpenAIImageMultipartSummary,
  isOpenAIImageMultipartContentType,
  isOpenAIImageMultipartRequest,
  type OpenAIImageRequestMetadata,
  parseOpenAIImageMultipartMetadata,
  rememberOriginalOpenAIImageMultipart,
} from "./openai-image-compat";
import type { ReplayIdentity } from "./replay/replay-identity";
import type { SystemOneMultipartMetadata } from "./systemone-compat";
import { parseSystemOneMultipartRequest } from "./systemone-compat";

/** F2 Replay 的会话内状态：guard 阶段抢到 owner 租约后填充。 */
export interface SessionReplayState {
  identity: ReplayIdentity;
  ownerToken: string;
  role: "owner";
}

/** F3a 前缀亲和的会话内状态：指纹链计算一次，供提名、写回与缓存效果指标复用。 */
export interface SessionAffinityState {
  scopeTag: string;
  chain: FingerprintChain;
  /** 亲和提名成功并 setProvider 后填充；用于 failover 时定向写墓碑 */
  nominatedProviderId: number | null;
  /** 查找命中的边界指纹（未命中为 null） */
  matchedFp: string | null;
  /** 当前对话绑定所属的 identity root；后续 tip 写回保持该值。 */
  identityFp: string | null;
  /** lookup 捕获的 identity generation；终态写回必须以此做 CAS。 */
  generation: string | null;
  /** SessionGuard 已完成的 lookup，供 provider selector 复用，避免同一请求重复访问 Redis。 */
  lookup: AffinityLookupResult | null;
}

/**
 * Classification of an auth failure, used to decide whether to record the
 * failure against the brute-force rate limiter.
 *
 * - `credentials`: the request did not present a valid key (missing,
 *   malformed, multiple conflicting keys, or the key does not match any
 *   record). These look like brute-force probes — record the failure.
 * - `account_state`: the credentials matched a real record but the
 *   key/user is disabled, expired, or otherwise administratively rejected.
 *   Recording these as failures would lock out legitimate operators whose
 *   keys were disabled by an admin.
 */
export type AuthFailureKind = "credentials" | "account_state";

export interface AuthState {
  user: User | null;
  key: Key | null;
  apiKey: string | null;
  success: boolean;
  errorResponse?: Response; // 认证失败时的详细错误响应
  /**
   * Set when `success` is false. Determines whether the proxy auth guard
   * records the failure against the IP/key rate-limiter.
   */
  failureKind?: AuthFailureKind;
}

export interface MessageContext {
  id: number;
  createdAt: Date;
  user: User;
  key: Key;
  apiKey: string;
}

export interface PricingModelOverride {
  originalModel?: string | null;
  redirectedModel?: string | null;
}

export interface ProxyRequestPayload {
  message: Record<string, unknown>;
  buffer?: ArrayBuffer;
  /** Original spans for chat, speech and OCR. Chat also exposes the same buffer for replay. */
  rawJson?: RawJsonBody;
  log: string;
  note?: string;
  model: string | null;
  imageRequestMetadata?: OpenAIImageRequestMetadata | null;
  systemOneMultipart?: SystemOneMultipartMetadata;
  audioMultipart?: AudioMultipartMetadata;
}

interface RequestBodyResult {
  requestMessage: Record<string, unknown>;
  requestBodyLog: string;
  lazyLog?: boolean;
  requestBodyLogNote?: string;
  requestBodyBuffer?: ArrayBuffer;
  rawJson?: RawJsonBody;
  contentLength?: number | null;
  actualBodyBytes?: number;
  imageRequestMetadata?: OpenAIImageRequestMetadata | null;
  systemOneMultipart?: SystemOneMultipartMetadata;
  audioMultipart?: AudioMultipartMetadata;
  /**
   * 入站请求体实际解压所用的 content-encoding（链）。
   * 非空表示代理已解压请求体，调用方需剥离出站 `content-encoding` 头，
   * 避免上游对明文再次解码。未解压时为 undefined。
   */
  decodedContentEncoding?: string;
}

export class ProxySession {
  readonly startTime: number;
  readonly method: string;
  requestUrl: URL; // 非 readonly，允许模型重定向修改 Gemini URL 路径
  readonly headers: Headers;
  // 原始 headers 的副本，用于检测过滤器修改
  private readonly originalHeaders: Headers;
  readonly headerLog: string;
  readonly request: ProxyRequestPayload;
  /** Size at intake, after decompression, before any provider or filter changes. */
  readonly decodedRequestBodyBytes: number;
  readonly userAgent: string | null; // User-Agent（用于客户端类型分析）
  readonly clientAbortSignal: AbortSignal | null; // 客户端中断信号
  userName: string;
  authState: AuthState | null;
  provider: Provider | null;
  messageContext: MessageContext | null;

  // Time To First Token (ms). Streaming: first chunk handed to the response handler,
  // which under an enforcing stream gate is the first *content* frame. Non-stream: equals durationMs.
  ttftMs: number | null = null;

  // Time To First Byte (ms). First body byte from the upstream, reported by the stream gate.
  // Equals ttftMs whenever no gate ran (gate off/shadow, raw passthrough, non-SSE).
  firstByteMs: number | null = null;

  // Timestamp when guard pipeline finished and forwarding started (epoch ms).
  forwardStartTime: number | null = null;

  // Actual serialized request body sent to upstream (after all preprocessing).
  forwardedRequestBody: string | null = null;
  // Opaque transfers settle the provider attempt only after the response pump ends.
  binaryResponseAttempt?: {
    endpointId: number | null;
    endpointUrl: string;
    attemptNumber: number;
    retry: boolean;
    failover: boolean;
  };

  /** 仅在请求内存被强制归还后调用：此时响应早已结束，正文不再属于任何受管额度。 */
  dropRequestBodyAfterForcedMemoryRelease(): void {
    this.request.buffer = undefined;
    this.request.rawJson = undefined;
    this.request.audioMultipart = undefined;
    this.request.imageRequestMetadata = undefined;
    this.routingBaseline = undefined;
    this.providerRetryRectifiers = undefined;
    this.request.message = {};
    this.request.log = "";
    this.forwardedRequestBody = null;
  }

  // Session ID（用于会话粘性和并发限流）
  sessionId: string | null;
  // 派生上游会话头（x-opencode-session）用的种子：hedge/discovery 影子会话会清空 sessionId，
  // 但上游的缓存亲和仍应跟随父请求，所以单独留一份不会被清空的副本。
  upstreamSessionSeed: string | null = null;
  // 客户端或补全器已建立连续身份时，单条增量请求也应参与供应商复用。
  // 内容哈希/随机降级身份仍依赖上下文长度，避免相同短提示串到同一供应商会话。
  private allowSingleTurnProviderReuse = false;

  // Discovery lease conflicts must stay on a single upstream and must not
  // mutate a binding owned by the in-flight discovery request.
  private streamingHedgeDisabled = false;
  private sessionBindingAllowed = true;

  // 客户端 IP（由 ProxyAuthenticator 按系统设置的 ip_extraction_config 解析后写入）
  clientIp: string | null = null;

  // Request Sequence（Session 内请求序号）
  requestSequence: number = 1;

  // 请求格式追踪：记录原始请求格式和供应商类型
  originalFormat: ClientFormat = "claude";
  providerType: ProviderType | null = null;

  // 最长前缀亲和状态（F3a 计算一次，供提名/写回/缓存效果指标复用）
  affinity: SessionAffinityState | null = null;
  private sessionIdentityMetadata: SessionIdentityMetadata | null = null;

  // Replay 角色状态（F2 guard 阶段 claim owner 成功后填充，spool 由 handleStream 建立）
  replayState: SessionReplayState | null = null;

  private readonly managedEndpoint: string;
  private readonly endpointPolicy: EndpointPolicy;

  // 模型重定向追踪：保存原始模型名（重定向前）
  private originalModelName: string | null = null;
  private originalModelCaptured = false;
  private readonly originalBodyHasModel: boolean;
  private routingModelName?: string | null;
  private nonStreamUpstreamRequired = false;
  private routingBaseline?: Readonly<{
    message: Readonly<Record<string, unknown>>;
    headers: Headers;
    pathname: string;
    buffer?: ArrayBuffer;
    imageRequestMetadata?: OpenAIImageRequestMetadata | null;
  }>;
  private providerRetryRectifiers?: ReadonlyArray<{
    providerId: number;
    rectify: (message: Record<string, unknown>) => unknown;
  }>;

  // 当前供应商 attempt 的模型重定向快照。
  // 用于在 hedge shadow session 中延迟把 redirect 归属到真正的 winner/failed 链路项。
  private currentModelRedirect: {
    providerId: number;
    redirect: NonNullable<ProviderChainItem["modelRedirect"]>;
  } | null = null;

  // 上游决策链（记录尝试的供应商列表）
  private providerChain: ProviderChainItem[];
  private liveActiveProviders = new Map<number, LiveProviderSnapshot>();
  private liveActiveProviderCounts = new Map<number, number>();

  // Request-level routing observability. Discovery attempts live here rather
  // than providerChain because providerChain is also a billing/retry contract.
  private routingTrace: RoutingTraceV1 | null = null;
  private routingTraceSummaryDraft: RoutingTraceSummaryV1 | null = null;
  private liveChainDirty = false;
  private liveRoutingTraceDirty = false;
  private liveObservabilityFlushPromise: Promise<void> | null = null;
  private liveObservabilityClosePromise: Promise<void> | null = null;
  private liveObservabilityClosed = false;
  private routingTraceTerminalLogged = false;

  // 上次选择的决策上下文（用于记录到 providerChain）
  private _lastSelectionContext?: ProviderChainItem["decisionContext"];

  // Cache TTL override (resolved)
  private cacheTtlResolved: CacheTtlResolved | null = null;

  // 1M Context Window applied (resolved)
  private context1mApplied: boolean = false;

  // Group-level cost multiplier (applied on top of provider costMultiplier)
  private groupCostMultiplier: number = 1;

  // 特殊设置（用于审计/展示，可扩展）
  private specialSettings: SpecialSetting[] = [];

  // Preserve native scalars before guard filters can mutate the parsed request body.
  private readonly originalAnthropicThinking: ThinkingConfigValue | null;
  private readonly originalGeminiThinking: ThinkingConfigValue | null;

  // Cached billing model source config (per-request)
  private cachedBillingModelSource?: BillingModelSource;

  // Cached Codex Priority 计费来源（per-request）
  private cachedCodexPriorityBillingSource?: CodexPriorityBillingSource;

  // 高并发模式（per-request）
  // 开启后：跳过部分 Redis 调试快照与实时观测写入，降低高并发下的热点开销
  private highConcurrencyModeEnabled = false;

  // raw non-chat endpoint 跨 provider fallback 的运行时开关（per-request）
  // endpoint policy 表示能力，系统设置决定本次请求是否实际启用。
  private rawCrossProviderFallbackEnabled: boolean | null = null;

  /**
   * Promise cache for billing-related system settings load (concurrency safe).
   * Ensures the relevant system settings are loaded at most once per request/session.
   */
  private billingSettingsPromise?: Promise<{
    billingModelSource: BillingModelSource;
    codexPriorityBillingSource: CodexPriorityBillingSource;
    source: "live" | "cache" | "default";
  }>;
  private billingSettingsSource?: "live" | "cache" | "default";

  // Only pending repository reads for this provider attempt, keyed by exact lookup name.
  private pendingModelPrices?: Map<string, Promise<ModelPrice | null>>;

  /**
   * 请求级 Provider 快照
   *
   * 在 Session 首次获取时冻结，整个请求生命周期保持不变。
   * 用于保证故障迁移期间数据一致性（避免同一请求多次调用返回不同结果）。
   */
  private providersSnapshot: Provider[] | null = null;

  // 本请求已通过 Provider 并发检查获得的引用。tracked=true 表示这次
  // acquire 同时创建了 Provider Session 基线；Sticky CAS 成功时只有
  // 该引用可以保留，已有基线上的普通 attempt 引用必须在终态释放。
  private providerSessionRefs = new Map<number, Array<{ retainOnSuccess: boolean }>>();

  // Snapshot captured during provider selection. Discovery reuses this exact
  // generation for timeout cleanup/finalization instead of performing a
  // second read that could race with another request's binding update.
  private sessionBindingSnapshot: SessionBindingSnapshot | null = null;

  private constructor(init: {
    startTime: number;
    method: string;
    requestUrl: URL;
    headers: Headers;
    headerLog: string;
    request: ProxyRequestPayload;
    userAgent: string | null;
    clientAbortSignal: AbortSignal | null;
  }) {
    this.startTime = init.startTime;
    this.method = init.method;
    this.requestUrl = init.requestUrl;
    this.headers = init.headers;
    this.originalHeaders = new Headers(init.headers); // 原始 headers 的副本，用于检测过滤器修改
    this.headerLog = init.headerLog;
    this.request = init.request;
    this.decodedRequestBodyBytes =
      init.request.buffer?.byteLength ?? init.request.rawJson?.byteLength ?? 0;
    this.originalBodyHasModel = Object.hasOwn(init.request.message, "model");
    this.originalAnthropicThinking = extractNativeThinkingConfigFromRequestBody(
      init.request.message,
      "anthropic"
    );
    this.originalGeminiThinking = extractNativeThinkingConfigFromRequestBody(
      init.request.message,
      "gemini"
    );
    this.userAgent = init.userAgent;
    this.clientAbortSignal = init.clientAbortSignal;
    this.userName = "unknown";
    this.authState = null;
    this.provider = null;
    this.messageContext = null;
    this.sessionId = null;
    this.providerChain = [];
    this.managedEndpoint = resolveSessionManagedEndpoint(init.requestUrl, init.request.message);
    this.endpointPolicy = resolveEndpointPolicy(this.managedEndpoint);
  }

  /** Header-only guard context: never consume, clone, log or retain a streaming request body. */
  static forAccessCheck(c: Context, model: string): ProxySession {
    const headers = c.req.raw.headers;
    const requestUrl = new URL(c.req.url);
    requestUrl.search = "";
    return new ProxySession({
      startTime: Date.now(),
      method: c.req.method,
      requestUrl,
      headers,
      headerLog: "",
      request: { message: { model }, model, log: "" },
      userAgent: headers.get("user-agent"),
      clientAbortSignal: c.req.raw.signal,
    });
  }

  static async fromContext(c: Context): Promise<ProxySession> {
    const startTime = Date.now();
    const method = c.req.method.toUpperCase();
    const requestUrl = new URL(c.req.url);
    if (isReservedVideoPath(requestUrl.pathname)) {
      throw new ProxyError("Invalid video endpoint.", 400);
    }
    if (isReservedMusicPath(requestUrl.pathname)) {
      throw new ProxyError("Invalid music endpoint.", 400);
    }
    const headers = new Headers(c.req.header());
    const headerLog = formatHeadersForLog(headers);
    const isOcr = isOcrEndpointPath(requestUrl.pathname);
    const isAudioSpeech = isAudioSpeechEndpointPath(requestUrl.pathname);
    const bodyResult = await parseRequestBody(c, isOcr, isAudioSpeech);
    if (isOcr) requestUrl.pathname = V1_ENDPOINT_PATHS.OCR;
    if (isAudioSpeech) requestUrl.pathname = V1_ENDPOINT_PATHS.AUDIO_SPEECH;

    // 已在代理内解压请求体：剥离 content-encoding，避免上游对明文再次解码
    // （raw passthrough 也会转发解压后的字节；content-length 由出站黑名单重算）。
    if (bodyResult.decodedContentEncoding) {
      headers.delete("content-encoding");
    }

    // 提取 User-Agent
    const userAgent = headers.get("user-agent") || null;

    // 提取客户端 AbortSignal（如果存在）
    const clientAbortSignal = c.req.raw.signal || null;

    const modelFromBody =
      typeof bodyResult.requestMessage.model === "string" ? bodyResult.requestMessage.model : null;
    const modelFromImageRequest = bodyResult.imageRequestMetadata?.model ?? null;

    // 针对官方 Gemini 路径（/v1beta/models/{model}:generateContent）
    // 请求体中通常没有 model 字段，需从 URL 路径提取用于调度器匹配
    const modelFromPath = extractModelFromPath(requestUrl.pathname);
    if (isNativeGeminiModelPath(requestUrl.pathname)) {
      for (const model of collectRequestModelValues(
        bodyResult.requestMessage,
        requestUrl.pathname
      )) {
        if (
          typeof model !== "string" ||
          model.trim() === "" ||
          normalizeGeminiModelName(model) !== modelFromPath
        ) {
          throw new ProxyError("Gemini request model fields must match the URL model", 400);
        }
      }
    }

    // 双重检测（请求体优先，其次路径），若判断为 Gemini 请求则给出默认模型
    const isLikelyGeminiRequest =
      Array.isArray((bodyResult.requestMessage as Record<string, unknown>).contents) ||
      typeof (bodyResult.requestMessage as Record<string, unknown>).request === "object" ||
      modelFromPath !== null;

    const extractedModel =
      modelFromBody ??
      modelFromImageRequest ??
      modelFromPath ??
      (isLikelyGeminiRequest && !isAudioSpeech ? "gemini-2.5-flash" : null);
    const resolvedModel =
      extractedModel !== null && isNativeGeminiModelPath(requestUrl.pathname)
        ? normalizeGeminiModelName(extractedModel)
        : extractedModel;

    if (isVideoModel(resolvedModel)) {
      throw new ProxyError("Video models require the videos endpoint.", 400);
    }
    if (isMusicModel(resolvedModel)) {
      throw new ProxyError("Music models require the music endpoint.", 400);
    }

    const isLargeRequestBody =
      (bodyResult.contentLength !== null &&
        bodyResult.contentLength !== undefined &&
        bodyResult.contentLength >= LARGE_REQUEST_BODY_BYTES) ||
      (bodyResult.actualBodyBytes !== undefined &&
        bodyResult.actualBodyBytes >= LARGE_REQUEST_BODY_BYTES);

    // Native model guards supply endpoint-specific errors regardless of request body size.
    if (
      !resolvedModel &&
      isLargeRequestBody &&
      !isOcr &&
      !isAudioSpeech &&
      normalizeEndpointPath(requestUrl.pathname) !== V1_ENDPOINT_PATHS.SYSTEMONE
    ) {
      logger.warn("[ProxySession] Missing model for large request body", {
        pathname: requestUrl.pathname,
        contentLength: bodyResult.contentLength ?? undefined,
        actualBodyBytes: bodyResult.actualBodyBytes ?? undefined,
      });

      throw new ProxyError(
        "Missing required field 'model'. If you provided it, your large request body may have been truncated by the proxy body size limit. Please reduce context size or contact the administrator to increase the limit.",
        400
      );
    }

    const request: ProxyRequestPayload = {
      message: bodyResult.requestMessage,
      buffer: bodyResult.requestBodyBuffer,
      rawJson: bodyResult.rawJson,
      log: bodyResult.requestBodyLog,
      note: bodyResult.requestBodyLogNote,
      model: resolvedModel,
      imageRequestMetadata: bodyResult.imageRequestMetadata,
      systemOneMultipart: bodyResult.systemOneMultipart,
      audioMultipart: bodyResult.audioMultipart,
    };
    if (bodyResult.lazyLog) setLazyRequestLog(request);

    const session = new ProxySession({
      startTime,
      method,
      requestUrl,
      headers,
      headerLog,
      request,
      userAgent,
      clientAbortSignal,
    });
    session.setOriginalModel(resolvedModel);
    // 不保留 Hono Context：其 res.body 正是持有本回调的 FinalizationRegistry 的回收目标。
    // 后台所有者卡住且宽限到期时，租约已被强制归还；同步丢弃正文引用，避免被卡住的闭包继续钉住内存。
    onRequestMemoryForcedEnd(() => session.dropRequestBodyAfterForcedMemoryRelease());
    return session;
  }

  /**
   * 检查 header 是否被过滤器修改过。
   *
   * 通过对比原始值和当前值判断。以下情况均视为"已修改"：
   * - 值被修改
   * - header 被删除
   * - header 从不存在变为存在
   *
   * @param key - header 名称（不区分大小写）
   * @returns true 表示 header 被修改过，false 表示未修改
   */
  isHeaderModified(key: string): boolean {
    const original = this.originalHeaders.get(key);
    const current = this.headers.get(key);
    return original !== current;
  }

  /**
   * 客户端原始请求头（会话创建时的副本，不含请求过滤器后续修改）。
   */
  getOriginalHeaders(): Headers {
    return this.originalHeaders;
  }

  setAuthState(state: AuthState): void {
    this.authState = state;
    if (state.user) {
      this.userName = state.user.name;
    }
  }

  setProvider(provider: Provider | null): void {
    this.provider = provider;
    if (provider) {
      this.providerType = provider.providerType as ProviderType;
    }
    if (!this.liveActiveProviders) {
      this.liveActiveProviders = new Map<number, LiveProviderSnapshot>();
    }
    if (!this.liveActiveProviderCounts) {
      this.liveActiveProviderCounts = new Map<number, number>();
    }
    this.liveActiveProviders.clear();
    this.liveActiveProviderCounts.clear();
    if (provider) {
      this.liveActiveProviders.set(provider.id, { id: provider.id, name: provider.name });
      this.liveActiveProviderCounts.set(provider.id, 1);
    }
    this.persistLiveChain();
  }

  addLiveActiveProvider(provider: Pick<Provider, "id" | "name">): void {
    if (!this.liveActiveProviders) {
      this.liveActiveProviders = new Map<number, LiveProviderSnapshot>();
    }
    if (!this.liveActiveProviderCounts) {
      this.liveActiveProviderCounts = new Map<number, number>();
    }
    this.liveActiveProviders.set(provider.id, { id: provider.id, name: provider.name });
    this.liveActiveProviderCounts.set(
      provider.id,
      (this.liveActiveProviderCounts.get(provider.id) ?? 0) + 1
    );
    this.persistLiveChain();
  }

  removeLiveActiveProvider(providerId: number): void {
    const count = this.liveActiveProviderCounts?.get(providerId) ?? 0;
    if (count <= 1) {
      this.liveActiveProviderCounts?.delete(providerId);
      if (this.liveActiveProviders?.delete(providerId)) this.persistLiveChain();
      return;
    }
    this.liveActiveProviderCounts.set(providerId, count - 1);
    this.persistLiveChain();
  }

  setSessionBindingSnapshot(snapshot: SessionBindingSnapshot | null): void {
    this.sessionBindingSnapshot = snapshot;
  }

  getSessionBindingSnapshot(): SessionBindingSnapshot | null {
    return this.sessionBindingSnapshot;
  }

  recordProviderSessionRef(providerId: number, options: { retainOnSuccess?: boolean } = {}): void {
    if (!this.providerSessionRefs) {
      this.providerSessionRefs = new Map<number, Array<{ retainOnSuccess: boolean }>>();
    }

    if (Number.isInteger(providerId) && providerId > 0) {
      const refs = this.providerSessionRefs.get(providerId) ?? [];
      refs.push({ retainOnSuccess: options.retainOnSuccess === true });
      this.providerSessionRefs.set(providerId, refs);
    }
  }

  consumeProviderSessionRef(providerId: number): boolean {
    const refs = this.providerSessionRefs?.get(providerId);
    if (!refs || refs.length === 0) return false;
    refs.shift();
    if (refs.length === 0) this.providerSessionRefs.delete(providerId);
    return true;
  }

  hasProviderSessionRef(providerId: number): boolean {
    return (this.providerSessionRefs?.get(providerId)?.length ?? 0) > 0;
  }

  shouldRetainProviderSessionRefOnSuccess(providerId: number): boolean {
    return this.providerSessionRefs?.get(providerId)?.[0]?.retainOnSuccess === true;
  }

  disableStreamingHedge(): void {
    this.streamingHedgeDisabled = true;
  }

  isStreamingHedgeDisabled(): boolean {
    return this.streamingHedgeDisabled === true;
  }

  setSessionBindingAllowed(allowed: boolean): void {
    this.sessionBindingAllowed = allowed;
  }

  isSessionBindingAllowed(): boolean {
    return this.sessionBindingAllowed !== false;
  }

  setCacheTtlResolved(ttl: CacheTtlResolved | null): void {
    this.cacheTtlResolved = ttl;
  }

  getCacheTtlResolved(): CacheTtlResolved | null {
    return this.cacheTtlResolved;
  }

  setContext1mApplied(applied: boolean): void {
    this.context1mApplied = applied;
  }

  getContext1mApplied(): boolean {
    return this.context1mApplied;
  }

  setGroupCostMultiplier(value: number): void {
    // Guard against NaN, Infinity, negative values polluting cost calculations.
    if (!Number.isFinite(value) || value < 0) {
      this.groupCostMultiplier = 1;
      return;
    }
    this.groupCostMultiplier = value;
  }

  getGroupCostMultiplier(): number {
    return this.groupCostMultiplier;
  }

  setHighConcurrencyModeEnabled(enabled: boolean): void {
    this.highConcurrencyModeEnabled = enabled;
  }

  isHighConcurrencyModeEnabled(): boolean {
    return this.highConcurrencyModeEnabled;
  }

  setRawCrossProviderFallbackEnabled(enabled: boolean): void {
    this.rawCrossProviderFallbackEnabled = enabled;
  }

  isRawCrossProviderFallbackEnabled(): boolean {
    const endpointPolicy =
      this.endpointPolicy ??
      resolveEndpointPolicy((this.requestUrl as URL | undefined)?.pathname ?? "/");
    return (
      endpointPolicy.allowRawCrossProviderFallback &&
      (this.rawCrossProviderFallbackEnabled ?? false)
    );
  }

  shouldPersistSessionDebugArtifacts(): boolean {
    return !this.highConcurrencyModeEnabled;
  }

  shouldPersistSessionRequestArtifacts(): boolean {
    // Keep routing metadata only for requests that may carry an entire document or audio reference.
    const pathname = this.requestUrl.pathname;
    if (isOcrEndpointPath(pathname) || isAudioSpeechEndpointPath(pathname)) return false;
    const byteSize = getSessionRequestArtifactByteSize(
      this.request.message,
      this.isOpenAIImageMultipartRequest() ? undefined : this.request.buffer?.byteLength
    );
    const maxBytes = getSessionRequestArtifactMaxBytes();
    if (byteSize <= maxBytes) return true;

    logger.warn("[ProxySession] Skipped oversized session request artifacts", {
      byteSize,
      maxBytes,
      endpoint: this.getEndpoint(),
    });
    return false;
  }

  shouldTrackSessionObservability(): boolean {
    return !this.highConcurrencyModeEnabled;
  }

  getOriginalNativeThinkingConfig(
    protocol: "anthropic" | "gemini"
  ): Readonly<ThinkingConfigValue> | null {
    return protocol === "anthropic" ? this.originalAnthropicThinking : this.originalGeminiThinking;
  }

  addSpecialSetting(setting: SpecialSetting): void {
    this.specialSettings.push(setting);
  }

  /** Replace this attempt's outgoing observation without mutating snapshots shared by hedges. */
  recordNativeThinkingForwarded(
    protocol: "anthropic" | "gemini",
    providerId: number,
    config: ThinkingConfigValue | null
  ): void {
    this.specialSettings = [
      ...this.specialSettings.filter((setting) => setting.type !== "native_thinking_forwarded"),
      {
        type: "native_thinking_forwarded",
        scope: "provider",
        hit: true,
        protocol,
        providerId,
        config: config ? { ...config } : null,
      },
    ];
  }

  getSpecialSettings(): SpecialSetting[] | null {
    return this.specialSettings.length > 0 ? this.specialSettings : null;
  }

  /**
   * Check if client requests 1M context (based on anthropic-beta header)
   */
  clientRequestsContext1m(): boolean {
    return clientRequestsContext1mHelper(this.headers);
  }

  /**
   * 设置原始请求格式（从路由层调用）
   */
  setOriginalFormat(format: ClientFormat): void {
    this.originalFormat = format;
  }

  setMessageContext(context: MessageContext | null): void {
    this.messageContext = context;
    if (context?.user) {
      this.userName = context.user.name;
    }
  }

  /**
   * Record Time To First Token (TTFT) for streaming responses.
   *
   * Definition: first body chunk handed to the response handler. With the stream content
   * gate enforcing, that chunk is the first content frame, so this is TTFT, not TTFB.
   * Non-stream responses should persist TTFT as `durationMs` at finalize time.
   *
   * Doubles as the TTFB fallback: paths where no gate ran never call `recordFirstByte`,
   * and there TTFB and TTFT are the same moment.
   */
  recordTtft(): number {
    if (this.ttftMs !== null) {
      return this.ttftMs;
    }

    const value = Math.max(0, Date.now() - this.startTime);
    this.ttftMs = value;
    if (this.firstByteMs === null) {
      this.firstByteMs = value;
    }
    this.persistLiveChain();
    return value;
  }

  /**
   * Record Time To First Byte (TTFB) from an upstream first-byte timestamp.
   *
   * Callers must only commit the timestamp of the attempt that actually gets served —
   * committing a failed attempt's first byte would understate TTFB and inflate the
   * generation window that TPS divides by.
   */
  recordFirstByte(atEpochMs: number): void {
    if (this.firstByteMs !== null) {
      return;
    }

    this.firstByteMs = Math.max(0, atEpochMs - this.startTime);
    this.persistLiveChain();
  }

  /**
   * Record the timestamp when guard pipeline finished and upstream forwarding begins.
   * Called once; subsequent calls are no-ops.
   */
  recordForwardStart(): void {
    if (this.forwardStartTime === null) {
      this.forwardStartTime = Date.now();
    }
  }

  /**
   * 设置 session ID
   */
  setSessionId(sessionId: string, options: { allowSingleTurnProviderReuse?: boolean } = {}): void {
    this.sessionId = sessionId;
    this.upstreamSessionSeed = sessionId;
    this.allowSingleTurnProviderReuse = options.allowSingleTurnProviderReuse === true;
  }

  setSessionIdentityMetadata(metadata: SessionIdentityMetadata): void {
    this.sessionIdentityMetadata = metadata;
  }

  getSessionIdentityMetadata(): SessionIdentityMetadata {
    return (
      this.sessionIdentityMetadata ?? {
        identity: this.sessionId ?? "",
        kind: "session_id",
        scopeTag: null,
        fingerprint: null,
        fingerprints: [],
      }
    );
  }

  /**
   * 设置请求序号（Session 内）
   */
  setRequestSequence(sequence: number): void {
    this.requestSequence = sequence;
  }

  /**
   * 获取请求序号（Session 内）
   */
  getRequestSequence(): number {
    return this.requestSequence;
  }

  /**
   * 获取 Provider 列表快照
   *
   * 首次调用时从进程缓存获取并冻结，后续调用返回相同数据。
   * 用于保证故障迁移期间数据一致性（避免同一请求多次调用返回不同结果）。
   *
   * @returns Provider 列表（整个请求生命周期不变）
   */
  async getProvidersSnapshot(): Promise<Provider[]> {
    if (this.providersSnapshot !== null) {
      return this.providersSnapshot;
    }

    this.providersSnapshot = await findAllProviders();
    return this.providersSnapshot;
  }

  /**
   * 获取 messages 数组长度（支持 Claude、Codex 和 Gemini 格式）
   */
  getMessagesLength(): number {
    const pathname = this.requestUrl.pathname;
    if (isOcrEndpointPath(pathname) || isAudioSpeechEndpointPath(pathname)) return 0;
    const msg = this.request.message as Record<string, unknown>;
    // Claude 格式: messages[]
    if (Array.isArray(msg.messages)) {
      return msg.messages.length;
    }
    // Codex 格式: input[]
    if (Array.isArray(msg.input)) {
      return msg.input.length;
    }
    // Gemini 格式: contents[]
    if (Array.isArray(msg.contents)) {
      return msg.contents.length;
    }
    // Gemini CLI 包装格式: request.contents[]
    const requestData = msg.request as Record<string, unknown> | undefined;
    if (requestData && Array.isArray(requestData.contents)) {
      return requestData.contents.length;
    }
    return 0;
  }

  /**
   * 获取 messages 数组（支持 Claude、Codex 和 Gemini 格式）
   */
  getMessages(): unknown {
    const pathname = this.requestUrl.pathname;
    if (isOcrEndpointPath(pathname) || isAudioSpeechEndpointPath(pathname)) return undefined;
    const msg = this.request.message as Record<string, unknown>;
    // Claude 格式优先
    if (msg.messages !== undefined) {
      return msg.messages;
    }
    // Codex 格式
    if (msg.input !== undefined) {
      return msg.input;
    }
    // Gemini 格式: contents[]
    if (msg.contents !== undefined) {
      return msg.contents;
    }
    // Gemini CLI 包装格式: request.contents[]
    const requestData = msg.request as Record<string, unknown> | undefined;
    if (requestData?.contents !== undefined) {
      return requestData.contents;
    }
    return undefined;
  }

  /** 是否应该复用 provider。稳定 Session ID 支持只发送本轮增量的客户端。 */
  shouldReuseProvider(): boolean {
    if (this.isRawCrossProviderFallbackEnabled()) {
      return true;
    }

    return this.allowSingleTurnProviderReuse || this.getMessagesLength() > 1;
  }

  /**
   * 添加供应商到决策链（带详细元数据）
   */
  addProviderToChain(
    provider: Provider,
    metadata?: {
      reason?:
        | "session_reuse"
        | "initial_selection"
        | "concurrent_limit_failed"
        | "request_success" // 修复：添加 request_success
        | "retry_success"
        | "response_incomplete" // 协议完整抵达，但结果明确未完成
        | "retry_failed" // 供应商错误（已计入熔断器）
        | "system_error" // 系统/网络错误（不计入熔断器）
        | "resource_not_found" // 上游 404 错误（不计入熔断器，仅切换供应商）
        | "retry_with_official_instructions" // Codex instructions 自动重试（官方）
        | "retry_with_cached_instructions" // Codex instructions 智能重试（缓存）
        | "client_error_non_retryable" // 不可重试的客户端错误（Prompt 超限、内容过滤、PDF 限制、Thinking 格式）
        | "http2_fallback" // HTTP/2 协议错误，回退到 HTTP/1.1（不切换供应商、不计入熔断器）
        | "responses_ws_attempted" // 已尝试上游 OpenAI Responses WebSocket 建连（信息性记录）
        | "responses_ws_fallback" // 上游 WebSocket 不可用，回退到 HTTP（不切换供应商、不计入熔断器）
        | "endpoint_pool_exhausted" // 端点池耗尽（strict endpoint policy 阻止了 fallback）
        | "vendor_type_all_timeout" // 供应商类型全端点超时（524），触发 vendor-type 临时熔断
        | "client_restriction_filtered" // 供应商因客户端限制被跳过（会话复用路径）
        | "hedge_triggered" // Hedge 计时器触发，启动备选供应商
        | "hedge_launched" // Hedge 备选供应商已启动（信息性记录）
        | "hedge_winner" // 该供应商赢得 Hedge 竞速（最先收到首字节）
        | "hedge_loser_cancelled" // 该供应商输掉 Hedge 竞速，请求被取消（未计费）
        | "hedge_loser_billed" // 该供应商输掉 Hedge 竞速，但其响应被后台拿回并计费
        | "client_abort" // 客户端在响应完成前断开连接
        | "client_abort_no_first_byte" // 客户端阈值后断开且供应商未返回首字节
        | "affinity_hit"; // 最长前缀亲和命中（软提名，已通过全套硬校验）
      selectionMethod?:
        | "session_reuse"
        | "weighted_random"
        | "group_filtered"
        | "fail_open_fallback"
        | "prefix_affinity";
      circuitState?: "closed" | "open" | "half-open";
      attemptNumber?: number;
      routingAttemptId?: string; // 对应路由追踪的 attemptId
      routingRound?: number; // 对应路由追踪的 round
      errorMessage?: string; // 错误信息（失败时记录）
      endpointId?: number | null;
      endpointUrl?: string;
      // 修复：添加新字段
      statusCode?: number; // 成功时的状态码
      statusCodeInferred?: boolean; // statusCode 是否为响应体推断
      circuitFailureCount?: number; // 熔断失败计数
      circuitFailureThreshold?: number; // 熔断阈值
      errorDetails?: ProviderChainItem["errorDetails"]; // 结构化错误详情
      decisionContext?: ProviderChainItem["decisionContext"];
      strictBlockCause?: ProviderChainItem["strictBlockCause"]; // endpoint pool exhaustion cause
      endpointFilterStats?: ProviderChainItem["endpointFilterStats"]; // endpoint filter statistics
      modelRedirect?: ProviderChainItem["modelRedirect"];
      rawCrossProviderFallbackEnabled?: boolean;
      streamGate?: ProviderChainItem["streamGate"]; // F1 门控提交标记
      affinity?: ProviderChainItem["affinity"]; // F3a 亲和命中详情
    }
  ): void {
    const item: ProviderChainItem = {
      id: provider.id,
      name: provider.name,
      vendorId: provider.providerVendorId ?? undefined,
      providerType: provider.providerType,
      endpointId: metadata?.endpointId,
      endpointUrl: metadata?.endpointUrl,
      // 元数据
      reason: metadata?.reason,
      selectionMethod: metadata?.selectionMethod,
      priority: provider.priority,
      weight: provider.weight,
      costMultiplier: provider.costMultiplier,
      groupTag: provider.groupTag,
      circuitState: metadata?.circuitState,
      timestamp: Date.now(),
      attemptNumber: metadata?.attemptNumber,
      routingAttemptId: metadata?.routingAttemptId,
      routingRound: metadata?.routingRound,
      errorMessage: metadata?.errorMessage, // 记录错误信息
      // 修复：记录新字段
      statusCode: metadata?.statusCode,
      statusCodeInferred: metadata?.statusCodeInferred,
      circuitFailureCount: metadata?.circuitFailureCount,
      circuitFailureThreshold: metadata?.circuitFailureThreshold,
      errorDetails: metadata?.errorDetails, // 结构化错误详情
      decisionContext: metadata?.decisionContext,
      strictBlockCause: metadata?.strictBlockCause,
      endpointFilterStats: metadata?.endpointFilterStats,
      modelRedirect: metadata?.modelRedirect ?? this.getCurrentModelRedirect(provider.id),
      rawCrossProviderFallbackEnabled: metadata?.rawCrossProviderFallbackEnabled,
      streamGate: metadata?.streamGate,
      affinity: metadata?.affinity,
    };

    // 避免重复添加同一个供应商
    // 检查最后一条记录是否与当前记录完全相同（id + reason + attemptNumber + routingAttemptId）
    const lastItem = this.providerChain[this.providerChain.length - 1];
    const shouldAdd =
      this.providerChain.length === 0 ||
      lastItem.id !== provider.id ||
      lastItem.reason !== metadata?.reason ||
      (metadata?.attemptNumber !== undefined &&
        lastItem.attemptNumber !== metadata.attemptNumber) ||
      (metadata?.routingAttemptId !== undefined &&
        lastItem.routingAttemptId !== metadata.routingAttemptId);

    if (shouldAdd) {
      this.providerChain.push(item);
      this.persistLiveChain();
    }
  }

  private persistLiveChain(): void {
    if (!this.sessionId || this.requestSequence == null) return;
    if (!this.shouldTrackSessionObservability()) return;
    if (this.liveObservabilityClosed) return;
    this.liveChainDirty = true;
    this.scheduleLiveObservabilityFlush();
  }

  private scheduleLiveObservabilityFlush(): void {
    if (this.liveObservabilityClosed || this.liveObservabilityFlushPromise) return;
    const flush = Promise.resolve().then(() => this.flushLiveObservability());
    this.liveObservabilityFlushPromise = retainRequestMemoryUntil(
      flush.finally(() => {
        this.liveObservabilityFlushPromise = null;
        if (!this.liveObservabilityClosed && (this.liveChainDirty || this.liveRoutingTraceDirty)) {
          this.scheduleLiveObservabilityFlush();
        }
      }),
      "live-observability-flush"
    );
  }

  private async flushLiveObservability(): Promise<void> {
    while (this.liveChainDirty || this.liveRoutingTraceDirty) {
      const writeChain = this.liveChainDirty;
      const writeRoutingTrace = this.liveRoutingTraceDirty && this.routingTrace !== null;
      this.liveChainDirty = false;
      this.liveRoutingTraceDirty = false;

      const chain = writeChain ? structuredClone(this.providerChain) : null;
      const activeProviders = writeChain
        ? structuredClone([...this.liveActiveProviders.values()])
        : null;
      const routingTrace = writeRoutingTrace ? structuredClone(this.routingTrace) : null;
      const writes: Promise<void>[] = [];
      if (chain) {
        writes.push(
          writeLiveChain(
            this.sessionId as string,
            this.requestSequence as number,
            chain,
            activeProviders ?? []
          )
        );
      }
      if (routingTrace) {
        writes.push(
          writeLiveRoutingTrace(
            this.sessionId as string,
            this.requestSequence as number,
            routingTrace
          )
        );
      }

      const results = await Promise.allSettled(writes);
      for (const result of results) {
        if (result.status === "rejected") {
          logger.debug("[ProxySession] Failed to persist live routing observability", {
            error: result.reason,
          });
        }
      }
    }
  }

  private persistLiveRoutingTrace(): void {
    if (!this.sessionId || this.requestSequence == null || !this.routingTrace) return;
    if (!this.shouldTrackSessionObservability()) return;
    if (this.liveObservabilityClosed) return;
    this.liveRoutingTraceDirty = true;
    this.scheduleLiveObservabilityFlush();
  }

  private advanceRoutingTraceRevision(observedAt: number): void {
    if (!this.routingTrace) return;
    this.routingTrace.updatedAt = Math.max(observedAt, this.routingTrace.updatedAt + 1);
  }

  initializeRoutingTrace(options: {
    mode: RoutingTraceMode;
    discoveryEnabled: boolean;
    eligible: boolean;
    bypassReason?: string;
    config?: RoutingTraceConfigV1;
    startedAt?: number;
  }): void {
    const now = Date.now();
    this.routingTrace = {
      version: ROUTING_TRACE_VERSION,
      mode: options.mode,
      startedAt: options.startedAt ?? this.startTime,
      updatedAt: now,
      discoveryEnabled: options.discoveryEnabled,
      eligible: options.eligible,
      ...(options.bypassReason ? { bypassReason: options.bypassReason } : {}),
      ...(options.config ? { config: structuredClone(options.config) } : {}),
      events: [
        {
          type: "request_started",
          at: now,
          elapsedMs: Math.max(0, now - (options.startedAt ?? this.startTime)),
          reason: options.bypassReason,
        },
      ],
    };
    this.persistLiveRoutingTrace();
  }

  appendRoutingTraceEvent(
    event: Omit<RoutingTraceEventV1, "at" | "elapsedMs"> &
      Partial<Pick<RoutingTraceEventV1, "at" | "elapsedMs">>
  ): void {
    if (!this.routingTrace) return;
    const at = event.at ?? Date.now();
    const normalized: RoutingTraceEventV1 = {
      ...event,
      at,
      elapsedMs: event.elapsedMs ?? Math.max(0, at - this.routingTrace.startedAt),
    };
    let changed = false;
    if (this.routingTrace.events.length < ROUTING_TRACE_MAX_EVENTS) {
      this.routingTrace.events.push(normalized);
      changed = true;
    } else {
      if (this.routingTrace.truncated !== true) {
        this.routingTrace.truncated = true;
        changed = true;
      }
      if (
        normalized.type === "winner_committed" ||
        normalized.type === "binding_finalized" ||
        normalized.type === "request_finished"
      ) {
        const replaceIndex = this.routingTrace.events.findIndex(
          (existing) =>
            existing.type !== "winner_committed" &&
            existing.type !== "binding_finalized" &&
            existing.type !== "request_finished"
        );
        if (replaceIndex >= 0) this.routingTrace.events.splice(replaceIndex, 1);
        else this.routingTrace.events.shift();
        this.routingTrace.events.push(normalized);
        changed = true;
      }
    }
    if (!changed) return;
    this.advanceRoutingTraceRevision(at);
    this.persistLiveRoutingTrace();
  }

  setRoutingTraceSummary(summary: RoutingTraceSummaryV1): void {
    if (!this.routingTrace) return;
    // A first-byte winner is not a terminal success. Keep aggregate counters
    // request-local until ResponseHandler completes stream validation.
    this.routingTraceSummaryDraft = structuredClone(summary);
  }

  finalizeRoutingTrace(
    statusCode: number,
    outcome?: RoutingTraceRequestOutcome
  ): RoutingTraceV1 | null {
    if (!this.routingTrace) return null;
    const resolvedOutcome =
      outcome ??
      (statusCode === 499
        ? this.providerChain.at(-1)?.reason === "client_abort_no_first_byte"
          ? "failed"
          : "client_abort"
        : this.routingTraceSummaryDraft?.outcome === "deadline" ||
            this.routingTrace.summary?.outcome === "deadline"
          ? "deadline"
          : statusCode >= 200 && statusCode < 400
            ? "success"
            : "failed");
    const now = Date.now();
    const summaryBase = this.routingTraceSummaryDraft ?? this.routingTrace.summary;
    if (summaryBase) {
      this.routingTrace.summary = {
        ...summaryBase,
        outcome: resolvedOutcome,
        statusCode,
        durationMs: Math.max(0, now - this.routingTrace.startedAt),
        ttftMs: this.ttftMs,
      };
    }
    const terminalEvent = this.routingTrace.events.find(
      (event) => event.type === "request_finished"
    );
    if (!terminalEvent) {
      this.appendRoutingTraceEvent({
        type: "request_finished",
        outcome: resolvedOutcome,
        statusCode,
      });
    } else {
      terminalEvent.at = now;
      terminalEvent.elapsedMs = Math.max(0, now - this.routingTrace.startedAt);
      terminalEvent.outcome = resolvedOutcome;
      terminalEvent.statusCode = statusCode;
      this.advanceRoutingTraceRevision(now);
      this.persistLiveRoutingTrace();
    }
    return this.getRoutingTrace();
  }

  getRoutingTrace(): RoutingTraceV1 | null {
    return this.routingTrace ? structuredClone(this.routingTrace) : null;
  }

  private logRoutingTraceTerminalSummary(): void {
    const summary = this.routingTrace?.summary;
    if (this.routingTraceTerminalLogged || this.routingTrace?.mode !== "discovery" || !summary) {
      return;
    }
    this.routingTraceTerminalLogged = true;
    logger.info("[DiscoveryMetric] Request aggregate", {
      event: "request_finished",
      requestId: this.messageContext?.id ?? null,
      sessionId: this.sessionId,
      keyId: this.authState?.key?.id ?? this.messageContext?.key?.id ?? null,
      outcome: summary.outcome,
      statusCode: summary.statusCode,
      winnerOrigin: summary.winnerOrigin,
      winnerProviderId: summary.winnerProviderId,
      winnerRound: summary.winnerRound,
      elapsedMs: summary.durationMs,
      ttftMs: summary.ttftMs,
      attemptsPerRequest: summary.attemptsPerRequest,
      maxActiveAttempts: summary.maxActiveAttempts,
      rounds: summary.rounds,
      providerMs: summary.providerMs,
      fallbackPromotions: summary.fallbackPromotions,
      cancelFailures: summary.cancelFailures,
    });
  }

  async closeLiveObservability(): Promise<void> {
    if (this.liveObservabilityClosePromise) return this.liveObservabilityClosePromise;
    this.scheduleLiveObservabilityFlush();
    this.liveObservabilityClosed = true;
    // 刷新/删除仍持有 this（包含正文）；响应 EOF 不能提前归还这份额度。
    this.liveObservabilityClosePromise = retainRequestMemoryUntil(
      (async () => {
        await (this.liveObservabilityFlushPromise ?? Promise.resolve());
        this.logRoutingTraceTerminalSummary();
        if (!this.sessionId || this.requestSequence == null) return;
        if (!this.shouldTrackSessionObservability()) return;
        await deleteLiveChain(this.sessionId, this.requestSequence);
      })(),
      "live-observability-close"
    );
    return this.liveObservabilityClosePromise;
  }

  /**
   * 获取决策链
   */
  getProviderChain(): ProviderChainItem[] {
    return this.providerChain;
  }

  setCurrentModelRedirect(
    providerId: number,
    redirect: NonNullable<ProviderChainItem["modelRedirect"]>
  ): void {
    this.currentModelRedirect = {
      providerId,
      redirect,
    };
  }

  clearCurrentModelRedirect(): void {
    this.currentModelRedirect = null;
  }

  getCurrentModelRedirect(providerId?: number): ProviderChainItem["modelRedirect"] | undefined {
    if (!this.currentModelRedirect) return undefined;
    if (providerId !== undefined && this.currentModelRedirect.providerId !== providerId) {
      return undefined;
    }
    return this.currentModelRedirect.redirect;
  }

  attachCurrentModelRedirectToLastChainItem(providerId: number): boolean {
    const redirect = this.getCurrentModelRedirect(providerId);
    if (!redirect) return false;

    const lastItem = this.providerChain[this.providerChain.length - 1];
    if (!lastItem || lastItem.id !== providerId) {
      return false;
    }

    lastItem.modelRedirect = redirect;
    this.persistLiveChain();
    return true;
  }

  /**
   * 获取原始模型（用户请求的，用于计费）
   * 客户端身份在全局过滤、供应商改写和最终过滤之间保持不变。
   */
  getOriginalModel(): string | null {
    return this.originalModelCaptured || this.originalModelName != null
      ? this.originalModelName
      : this.request.model;
  }

  /**
   * 获取当前模型（可能已重定向，用于转发）
   */
  getCurrentModel(): string | null {
    return this.request.model;
  }

  /** Global guard identity, never a previous provider's outgoing identity. */
  getRoutingModel(): string | null {
    return this.routingModelName !== undefined ? this.routingModelName : this.getOriginalModel();
  }

  /** Capture global routing identity without freezing later internal request transformations. */
  captureRoutingModel(): void {
    if (this.routingModelName !== undefined) return;
    this.setOriginalModel(this.getOriginalModel());
    this.routingModelName = this.request.model;
  }

  /** Fake streaming requires buffered upstream JSON regardless of request filters. */
  requireNonStreamUpstream(): void {
    this.nonStreamUpstreamRequired = true;
    this.enforceUpstreamRequestMode();
  }

  enforceUpstreamRequestMode(message = this.request.message): void {
    if (!this.nonStreamUpstreamRequired) return;
    const converted = applyNonStreamRequestMode({
      format: this.originalFormat,
      pathname: this.requestUrl.pathname,
      search: this.requestUrl.search,
      body: message,
    });
    if (
      converted.pathname !== this.requestUrl.pathname ||
      converted.search !== this.requestUrl.search
    ) {
      const next = new URL(this.requestUrl);
      next.pathname = converted.pathname;
      next.search = converted.search;
      this.requestUrl = next;
    }
  }

  /** Fresh logical state per attempt; binary buffers and multipart metadata stay paired. */
  beginProviderAttempt(): void {
    const baseline = this.routingBaseline;
    const message = baseline?.message ?? this.request.message;
    const pathname = baseline?.pathname ?? this.requestUrl.pathname;
    this.request.message = this.request.rawJson
      ? this.request.rawJson.cloneMessage(message)
      : structuredClone(message);
    if (!baseline) {
      // Transfer the pre-provider graph into the private, read-only baseline.
      // All provider attempts write only to their own copy, including shadows.
      this.captureRoutingModel();
      this.routingBaseline = {
        message,
        headers: new Headers(this.headers),
        pathname,
        buffer: this.request.buffer,
        imageRequestMetadata: cloneOpenAIImageRequestMetadata(this.request.imageRequestMetadata),
      };
    } else {
      this.request.buffer = baseline.buffer;
      this.request.imageRequestMetadata = cloneOpenAIImageRequestMetadata(
        baseline.imageRequestMetadata
      );
      this.requestUrl.pathname = baseline.pathname;
      for (const key of [...this.headers.keys()]) this.headers.delete(key);
      baseline.headers.forEach((value, key) => this.headers.set(key, value));
    }
    this.request.model = this.getRoutingModel();
    this.invalidatePricingReads();
    this.clearCurrentModelRedirect();
  }

  /** Keep only the exact applied mutation, never a provider-filtered body snapshot. */
  registerProviderRetryRectifier(
    providerId: number,
    rectify: (message: Record<string, unknown>) => unknown
  ): void {
    const entry = { providerId, rectify };
    // Hedge sessions shallow-copy this immutable registry; append by replacement.
    this.providerRetryRectifiers = this.providerRetryRectifiers
      ? [...this.providerRetryRectifiers, entry]
      : [entry];
  }

  /** Replay after provider guards so another provider never inherits these fixes. */
  applyProviderRetryRectifiers(providerId: number): void {
    if (!this.providerRetryRectifiers) return;
    for (const entry of this.providerRetryRectifiers) {
      if (entry.providerId === providerId) entry.rectify(this.request.message);
    }
  }

  /** Reflect the actual logical wire model without changing client/routing identities. */
  synchronizeRequestModel(message: Record<string, unknown> = this.request.message): void {
    this.setOriginalModel(this.getOriginalModel());
    const pathname = this.requestUrl.pathname;
    const nativeGemini = isNativeGeminiModelPath(pathname);
    const modelValues = collectRequestModelValues(message, pathname);
    if (modelValues.some((model) => typeof model !== "string" || model.trim() === "")) {
      throw new ProxyError("Request filters must preserve a non-empty string model", 400);
    }
    if (
      !nativeGemini &&
      modelValues.length === 0 &&
      ((this.originalBodyHasModel ?? this.request.model !== null) ||
        (this.routingBaseline !== undefined &&
          Object.hasOwn(this.routingBaseline.message, "model")) ||
        Object.hasOwn(this.request.message, "model"))
    ) {
      throw new ProxyError("Request filters must not remove the model", 400);
    }
    const models = (modelValues as string[]).map((model) =>
      nativeGemini ? normalizeGeminiModelName(model) : model
    );
    if (nativeGemini && models.some((model) => /[\s/:]/.test(model))) {
      throw new ProxyError("Request filters must preserve a valid Gemini model identity", 400);
    }
    const changedModels = [...new Set(models.filter((model) => model !== this.request.model))];
    if (changedModels.length > 1) {
      throw new ProxyError("Request filters produced conflicting model identities", 400);
    }
    const model = changedModels[0] ?? models[0] ?? this.request.model;
    if (nativeGemini && model) {
      rewriteGeminiRequestModels(message, model, pathname);
      this.requestUrl.pathname = rewriteGeminiModelPath(pathname, model);
    }
    if (this.request.model !== model) {
      this.request.model = model;
      this.invalidatePricingReads();
    }
  }

  getOpenAIImageRequestMetadata(): OpenAIImageRequestMetadata | null {
    return this.request.imageRequestMetadata ?? null;
  }

  isOpenAIImageMultipartRequest(): boolean {
    return isOpenAIImageMultipartRequest(this.getOpenAIImageRequestMetadata());
  }

  getEndpointPolicy(): EndpointPolicy {
    return this.endpointPolicy;
  }

  /** Normal forwarding will serialize the final message; only raw routes need new wire bytes here. */
  syncNormalizedResponseInput(action: Parameters<typeof rewriteRawJsonResponseInput>[1]): void {
    if (this.getEndpointPolicy().bypassForwarderPreprocessing && this.request.buffer) {
      this.request.buffer = rewriteRawJsonResponseInput(this.request.buffer, action);
    }
    setLazyRequestLog(this.request);
  }

  /**
   * 获取管理语义的 endpoint。
   * Remote Compaction v2 保留真实 /v1/responses wire path，但复用 v1 compact 的策略、日志和计费分类。
   */
  getManagedEndpoint(): string {
    return this.managedEndpoint ?? this.getEndpoint() ?? "/";
  }

  /**
   * 获取请求的 API endpoint（来自 URL.pathname）
   * 处理边界：若 URL 不存在则返回 null
   */
  getEndpoint(): string | null {
    try {
      const url = this.requestUrl;
      if (!url || typeof url.pathname !== "string") return null;
      return url.pathname || "/";
    } catch {
      return null;
    }
  }

  /**
   * 是否为 count_tokens 请求端点
   * - 依据 URL pathname 判断：/v1/messages/count_tokens
   */
  isCountTokensRequest(): boolean {
    const endpoint = this.getEndpoint();
    return endpoint !== null && isCountTokensEndpointPath(endpoint);
  }

  /**
   * 设置原始模型（在重定向前调用）
   * 只能设置一次，避免多次重定向覆盖
   */
  setOriginalModel(model: string | null): void {
    if (!this.originalModelCaptured && this.originalModelName == null) {
      this.originalModelCaptured = true;
      this.originalModelName = model;
    }
  }

  /**
   * 检查是否发生了模型重定向
   */
  isModelRedirected(): boolean {
    return this.originalModelName !== null && this.originalModelName !== this.request.model;
  }

  /**
   * 检查是否为 Claude Code CLI 探测请求
   * - [{"role":"user","content":"foo"}]
   * - [{"role":"user","content":"count"}]
   */
  isProbeRequest(): boolean {
    const messages = this.getMessages();

    // 必须是单条消息
    if (!Array.isArray(messages) || messages.length !== 1) {
      return false;
    }

    const firstMessage = messages[0] as Record<string, unknown>;
    const chunks = chatStringChunks(firstMessage, "content");
    if (chunks) {
      // A long literal may still be a whitespace-padded probe. Keep only the
      // possible word, not megabytes of padding or a lowercased copy.
      let word = "";
      let trailing = false;
      for (const chunk of chunks) {
        const part = word ? chunk : chunk.trimStart();
        const text = part.trimEnd();
        if (!text) {
          if (part && word) trailing = true;
          continue;
        }
        if (trailing || word.length + text.length > 5) return false;
        word += text;
        trailing = part.length !== text.length;
      }
      return /^(foo|count)$/i.test(word);
    }
    const content = firstMessage.content;

    // content 必须是字符串
    if (typeof content !== "string") {
      return false;
    }

    // 匹配探测模式（完全匹配，忽略大小写和空格）
    const trimmed = content.trim().toLowerCase();
    return trimmed === "foo" || trimmed === "count";
  }

  /**
   * 检查是否为 Claude Messages Warmup 请求（仅用于 Anthropic /v1/messages）
   *
   * 判定标准（尽量严格，降低误判）：
   * - endpoint 必须是 /v1/messages（排除 count_tokens 等）
   * - messages 仅 1 条，且 role=user
   * - content 为单个 text block
   * - text == "Warmup"（忽略大小写/首尾空格）
   * - cache_control.type == "ephemeral"
   */
  isWarmupRequest(): boolean {
    const endpoint = this.getEndpoint();
    if (endpoint !== "/v1/messages") {
      return false;
    }

    const msg = this.request.message as Record<string, unknown>;
    const messages = msg.messages;

    if (!Array.isArray(messages) || messages.length !== 1) {
      return false;
    }

    const firstMessage = messages[0];
    if (!firstMessage || typeof firstMessage !== "object") {
      return false;
    }

    const firstObj = firstMessage as Record<string, unknown>;
    if (firstObj.role !== "user") {
      return false;
    }

    const content = firstObj.content;
    if (!Array.isArray(content) || content.length !== 1) {
      return false;
    }

    const firstBlock = content[0];
    if (!firstBlock || typeof firstBlock !== "object") {
      return false;
    }

    const blockObj = firstBlock as Record<string, unknown>;
    if (blockObj.type !== "text") {
      return false;
    }

    const text = typeof blockObj.text === "string" ? blockObj.text.trim() : "";
    if (text?.toLowerCase() !== "warmup") {
      return false;
    }

    const cacheControl = blockObj.cache_control;
    if (!cacheControl || typeof cacheControl !== "object") {
      return false;
    }

    const cacheControlObj = cacheControl as Record<string, unknown>;
    return cacheControlObj.type === "ephemeral";
  }

  /**
   * 设置上次选择的决策上下文（用于记录到 providerChain）
   */
  setLastSelectionContext(context: ProviderChainItem["decisionContext"]): void {
    this._lastSelectionContext = context;
  }

  /**
   * 获取上次选择的决策上下文
   */
  getLastSelectionContext(): ProviderChainItem["decisionContext"] | undefined {
    return this._lastSelectionContext;
  }

  invalidatePricingReads(): void {
    this.pendingModelPrices = undefined;
  }

  private readModelPrice(
    pending: Map<string, Promise<ModelPrice | null>>,
    model: string
  ): Promise<ModelPrice | null> {
    const existing = pending.get(model);
    if (existing) return existing.then((price) => price && structuredClone(price));

    const read = findLatestPriceByModel(model).finally(() => pending.delete(model));
    pending.set(model, read);
    return read;
  }

  async getResolvedPricingByBillingSource(
    provider?: Provider | null,
    // Optional model override. Used by hedge-loser billing for the INITIAL provider's
    // losing attempt, whose session has been overwritten with the WINNER's model by
    // syncWinningAttemptSession — the override carries the loser's own model so it is
    // priced correctly.
    modelOverride?: PricingModelOverride
  ): Promise<ResolvedPricing | null> {
    const originalModel = modelOverride?.originalModel ?? this.getOriginalModel();
    const redirectedModel = modelOverride?.redirectedModel ?? this.request.model;
    if (!originalModel && !redirectedModel) {
      return null;
    }

    // Capture the attempt's map before awaiting settings. A retry or model
    // change replaces it, so late results cannot repopulate the new attempt.
    const pending = (this.pendingModelPrices ??= new Map());
    const providerIdentity = provider ?? this.provider;
    if (this.cachedBillingModelSource === undefined) {
      await this.loadBillingSettings();
    }

    if (!this.hasUsableBillingSettings()) {
      logger.warn("[ProxySession] Billing settings unavailable, using fallback billing source", {
        billingSettingsSource: this.billingSettingsSource,
        fallbackBillingModelSource: this.cachedBillingModelSource,
      });
    }

    const useOriginal = this.cachedBillingModelSource === "original";
    const primaryModel = useOriginal ? originalModel : redirectedModel;
    const fallbackModel = useOriginal ? redirectedModel : originalModel;

    const primaryRecord = primaryModel ? await this.readModelPrice(pending, primaryModel) : null;
    let resolved = resolvePricingForModelRecords({
      provider: providerIdentity,
      primaryModelName: primaryModel,
      fallbackModelName: null,
      primaryRecord,
      fallbackRecord: null,
    });

    if (!resolved && fallbackModel && fallbackModel !== primaryModel) {
      const fallbackRecord = await this.readModelPrice(pending, fallbackModel);
      resolved = resolvePricingForModelRecords({
        provider: providerIdentity,
        primaryModelName: primaryModel,
        fallbackModelName: fallbackModel,
        primaryRecord,
        fallbackRecord,
      });
    }

    return resolved;
  }

  async getCodexPriorityBillingSource(): Promise<CodexPriorityBillingSource> {
    if (this.cachedCodexPriorityBillingSource === undefined) {
      await this.loadBillingSettings();
    }

    return this.cachedCodexPriorityBillingSource ?? "requested";
  }

  private async loadBillingSettings(): Promise<void> {
    if (!this.billingSettingsPromise) {
      this.billingSettingsPromise = (async () => {
        try {
          const { getSystemSettings } = await import("@/repository/system-config");
          const systemSettings = await getSystemSettings();

          const billingModelSource =
            systemSettings.billingModelSource === "original" ||
            systemSettings.billingModelSource === "redirected"
              ? systemSettings.billingModelSource
              : "redirected";
          const codexPriorityBillingSource =
            systemSettings.codexPriorityBillingSource === "actual" ||
            systemSettings.codexPriorityBillingSource === "requested"
              ? systemSettings.codexPriorityBillingSource
              : "requested";

          if (billingModelSource !== systemSettings.billingModelSource) {
            logger.warn(
              `[ProxySession] Invalid billingModelSource: ${String(systemSettings.billingModelSource)}, fallback to "redirected"`
            );
          }
          if (codexPriorityBillingSource !== systemSettings.codexPriorityBillingSource) {
            logger.warn(
              `[ProxySession] Invalid codexPriorityBillingSource: ${String(systemSettings.codexPriorityBillingSource)}, fallback to "requested"`
            );
          }

          return {
            billingModelSource,
            codexPriorityBillingSource,
            source: "live" as const,
          };
        } catch (error) {
          logger.warn(
            "[ProxySession] Failed to load billing settings directly, trying cached fallback",
            {
              error,
            }
          );

          const { getCachedSystemSettingsOnlyCache } = await import("@/lib/config");
          const cachedSettings = getCachedSystemSettingsOnlyCache();
          const hasPersistedCachedSettings = cachedSettings != null && cachedSettings.id !== 0;
          if (hasPersistedCachedSettings && cachedSettings) {
            return {
              billingModelSource:
                cachedSettings.billingModelSource === "original" ? "original" : "redirected",
              codexPriorityBillingSource:
                cachedSettings.codexPriorityBillingSource === "actual" ? "actual" : "requested",
              source: "cache" as const,
            };
          }

          logger.error("[ProxySession] Billing settings unavailable after direct read failure", {
            error,
          });
          return {
            billingModelSource: "redirected" as BillingModelSource,
            codexPriorityBillingSource: "requested" as CodexPriorityBillingSource,
            source: "default" as const,
          };
        }
      })();
    }

    const settings = await this.billingSettingsPromise;
    this.cachedBillingModelSource = settings.billingModelSource;
    this.cachedCodexPriorityBillingSource = settings.codexPriorityBillingSource;
    this.billingSettingsSource = settings.source;
  }

  private hasUsableBillingSettings(): boolean {
    return (
      this.cachedBillingModelSource === "original" || this.cachedBillingModelSource === "redirected"
    );
  }
}

function formatHeadersForLog(headers: Headers): string {
  const collected: string[] = [];
  headers.forEach((value, key) => {
    collected.push(`${key}: ${value}`);
  });

  return collected.length > 0 ? collected.join("\n") : "(empty)";
}

function optimizeRequestMessage(message: Record<string, unknown>): Record<string, unknown> {
  const optimized = { ...message };

  if (Array.isArray(optimized.system)) {
    optimized.system = new Array(optimized.system.length).fill(0);
  }
  if (Array.isArray(optimized.messages)) {
    optimized.messages = new Array(optimized.messages.length).fill(0);
  }
  if (Array.isArray(optimized.tools)) {
    optimized.tools = new Array(optimized.tools.length).fill(0);
  }

  return optimized;
}

function resolveSessionManagedEndpoint(
  requestUrl: URL,
  requestMessage: Record<string, unknown>
): string {
  try {
    const pathname = requestUrl.pathname;
    if (typeof pathname === "string" && pathname.length > 0) {
      return isRemoteCompactionV2Request(pathname, requestMessage)
        ? V1_ENDPOINT_PATHS.RESPONSES_COMPACT
        : pathname;
    }
  } catch {}

  return "/";
}

/** Only protocol model-bearing fields; never inspect user content recursively. */
function collectRequestModelValues(message: Record<string, unknown>, pathname: string): unknown[] {
  const models: unknown[] = [];
  if (Object.hasOwn(message, "model")) models.push(message.model);
  if (!isNativeGeminiModelPath(pathname)) return models;
  if (getGeminiModelAction(pathname) === "batchembedcontents" && Array.isArray(message.requests)) {
    for (const request of message.requests) {
      if (request && typeof request === "object" && "model" in request) {
        models.push(request.model);
      }
    }
  }
  if (getGeminiModelAction(pathname) === "counttokens") {
    const nested = message.generateContentRequest;
    if (nested && typeof nested === "object" && "model" in nested) {
      models.push(nested.model);
    }
  }
  return models;
}

export function extractModelFromPath(pathname: string): string | null {
  if (resolveEndpointFamilyByPath(pathname)?.id === "openai-models") {
    // Preserve the existing opaque, encoded OpenAI metadata identity. Native
    // Gemini segment validation and resource normalization do not apply here.
    return /^\/v1\/models\/([^/:]+)\/?$/i.exec(pathname)?.[1] ?? null;
  }
  try {
    return extractGeminiModelFromPath(pathname);
  } catch (error) {
    if (error instanceof URIError) {
      throw new ProxyError("Gemini URL must contain a valid encoded model identity", 400);
    }
    throw error;
  }
}

/**
 * Large request body threshold (10MB)
 * When request body exceeds this size and model field is missing,
 * return a friendly error suggesting possible truncation by proxy limit.
 * Related config: next.config.ts proxyClientMaxBodySize (100MB)
 */
const LARGE_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

function parseContentLengthHeader(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Top-level fields the hub acts on, parsed whatever their size. Any other large value (a
 * recording, a document) stays the bytes received; see RawJsonBody.
 */
const OCR_READ_FIELDS: ReadonlySet<string> = new Set(["model"]);
const SPEECH_READ_FIELDS: ReadonlySet<string> = new Set([
  "model",
  "input",
  "stream",
  "timestamp_granularities",
]);

async function parseRequestBody(
  c: Context,
  isOcr: boolean,
  isAudioSpeech: boolean
): Promise<RequestBodyResult> {
  const method = c.req.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  if (!hasBody) {
    return { requestMessage: {}, requestBodyLog: "(empty)" };
  }

  const contentLength = parseContentLengthHeader(c.req.header("content-length"));
  const contentType = c.req.header("content-type") ?? null;
  const pathname = new URL(c.req.url).pathname;
  const jsonEndpoint = isOcr ? "OCR" : isAudioSpeech ? "Audio speech" : null;
  if (isAudioSpeech && contentType?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new ProxyError("Audio speech requires application/json", 415);
  }
  // 原始（可能被压缩的）入站字节：用于截断检测与 multipart 透传。
  const multipart = Boolean(
    isOpenAIImageMultipartContentType(contentType) &&
      (getOpenAIImageEndpoint(pathname) || isAudioTranscriptionEndpointPath(pathname))
  );
  const loaded = await loadRequestBody(
    c.req.raw,
    !multipart,
    // These may hold what any request may: how much a recording or document may take is the
    // provider's to say.
    jsonEndpoint ? MAX_DECOMPRESSED_REQUEST_BYTES : undefined,
    jsonEndpoint
      ? "bytes"
      : normalizeEndpointPath(pathname) === V1_ENDPOINT_PATHS.CHAT_COMPLETIONS
        ? "chat"
        : "values"
  );
  retainRequestMemory(c.req.raw, loaded.lease);
  if (jsonEndpoint) {
    const encoding = c.req.header("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity" && !loaded.encoding) {
      throw new ProxyError(`Unsupported ${jsonEndpoint} request Content-Encoding`, 400);
    }
  }
  const rawBodyBuffer = loaded.buffer;
  const receivedBodyBytes = loaded.originalByteLength;

  // Truncation detection: warn only when both conditions are met
  // 1. Absolute difference > 1MB (avoid false positives from minor discrepancies)
  // 2. Actual body < 80% of expected (significant truncation)
  // 注意：基于「接收到的原始字节」与 content-length 比较（同为压缩域），不受解压影响。
  const MIN_TRUNCATION_DIFF_BYTES = 1024 * 1024; // 1MB
  const TRUNCATION_RATIO_THRESHOLD = 0.8;
  if (
    contentLength !== null &&
    contentLength - receivedBodyBytes > MIN_TRUNCATION_DIFF_BYTES &&
    receivedBodyBytes < contentLength * TRUNCATION_RATIO_THRESHOLD
  ) {
    logger.warn("[parseRequestBody] Possible body truncation detected", {
      pathname,
      method,
      contentLength,
      actualBodyBytes: receivedBodyBytes,
      ratio: (receivedBodyBytes / contentLength).toFixed(2),
    });
  }

  if (jsonEndpoint) {
    const rawJson = RawJsonBody.from(
      new Uint8Array(rawBodyBuffer),
      isOcr ? OCR_READ_FIELDS : SPEECH_READ_FIELDS
    );
    if (rawJson === "not_json_object") {
      throw new ProxyError(`${jsonEndpoint} request body must be a JSON object`, 400);
    }
    // One key, one value: the hub and the provider must read the same one.
    if (rawJson === "duplicate_key") {
      throw new ProxyError(`${jsonEndpoint} request must not repeat a top-level field`, 400);
    }
    const parsing = new AllocationEstimate();
    rawJson.forEachParsedRange((range) => parsing.feed(range));
    const parsed = await reserveParsedValues(c.req.raw, parsing);
    const requestMessage = rawJson.message();
    parsed.shrinkTo(parsing.retainedBytes);
    loaded.lease.shrinkTo(loaded.retainedBytes);
    return {
      requestMessage,
      requestBodyLog: isOcr ? "(OCR document omitted)" : "(audio speech request body omitted)",
      rawJson,
      contentLength,
      actualBodyBytes: receivedBodyBytes,
      decodedContentEncoding: loaded.encoding ?? undefined,
    };
  }

  let requestMessage: Record<string, unknown> = {};
  let requestBodyLog: string;
  let requestBodyLogNote: string | undefined;
  let imageRequestMetadata: OpenAIImageRequestMetadata | null = null;

  if (
    isAudioTranscriptionEndpointPath(pathname) &&
    isOpenAIImageMultipartContentType(contentType)
  ) {
    const contentEncoding = c.req.header("content-encoding")?.trim().toLowerCase();
    if (contentEncoding && contentEncoding !== "identity") {
      throw new ProxyError("Compressed audio multipart requests are not supported", 400);
    }
    const parsed = parseAudioMultipartRequest(rawBodyBuffer, contentType!);
    if (!parsed) {
      throw new ProxyError(
        "Invalid audio multipart request: exactly one text model is required",
        400
      );
    }
    loaded.lease.shrinkTo(loaded.retainedBytes);
    return {
      requestMessage: parsed.requestMessage,
      requestBodyLog: "",
      lazyLog: true,
      requestBodyBuffer: rawBodyBuffer,
      contentLength,
      actualBodyBytes: receivedBodyBytes,
      audioMultipart: parsed.metadata,
    };
  }

  if (getOpenAIImageEndpoint(pathname) && isOpenAIImageMultipartContentType(contentType)) {
    const encoding = c.req.header("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity") {
      throw new ProxyError("Compressed image multipart requests are not supported", 400);
    }
    // Keep an ordered parts sidecar for validation/filters without replacing the input bytes.
    try {
      imageRequestMetadata = await parseOpenAIImageMultipartMetadata(
        new Request(c.req.url, {
          method,
          headers: c.req.raw.headers,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(rawBodyBuffer));
              controller.close();
            },
          }),
          duplex: "half",
        } as RequestInit),
        pathname,
        contentType,
        true
      );
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new ProxyError("Invalid image multipart request", 400);
    }
    if (imageRequestMetadata) {
      rememberOriginalOpenAIImageMultipart(imageRequestMetadata, rawBodyBuffer);
    }
    requestMessage = buildOpenAIImageLogicalBody(imageRequestMetadata);
    requestBodyLog = imageRequestMetadata
      ? getOpenAIImageMultipartSummary(imageRequestMetadata)
      : "(multipart image request)";
    requestBodyLogNote = "图片 multipart 请求已记录结构化摘要。";
    loaded.lease.shrinkTo(loaded.retainedBytes);

    return {
      requestMessage,
      requestBodyLog,
      requestBodyLogNote,
      requestBodyBuffer: rawBodyBuffer,
      contentLength,
      actualBodyBytes: receivedBodyBytes,
      imageRequestMetadata,
    };
  }

  if (
    normalizeEndpointPath(pathname) === V1_ENDPOINT_PATHS.SYSTEMONE &&
    contentType?.split(";", 1)[0].trim().toLowerCase() === "multipart/form-data"
  ) {
    const parsed = parseSystemOneMultipartRequest(rawBodyBuffer, contentType);
    if (!parsed) {
      throw new ProxyError("request is required", 400);
    }
    loaded.lease.shrinkTo(loaded.retainedBytes);
    return {
      requestMessage: parsed.requestMessage,
      requestBodyLog: "",
      lazyLog: true,
      requestBodyBuffer: rawBodyBuffer,
      contentLength,
      actualBodyBytes: receivedBodyBytes,
      systemOneMultipart: parsed.metadata,
      decodedContentEncoding: loaded.encoding ?? undefined,
    };
  }

  // 非 multipart：按 content-encoding（zstd/gzip/deflate/br）解压请求体，
  // 使下游模型解析、过滤、计费、日志与转发都基于明文。
  const requestBodyBuffer = loaded.buffer;
  if (loaded.indexedChat) {
    const rawJson = RawJsonBody.fromChat(new Uint8Array(requestBodyBuffer), loaded.deferred);
    if (rawJson) {
      const message = rawJson.message();
      loaded.lease.shrinkTo(loaded.retainedBytes);
      return {
        requestMessage: message,
        requestBodyLog: "",
        lazyLog: true,
        requestBodyBuffer,
        rawJson,
        contentLength,
        actualBodyBytes: receivedBodyBytes,
        decodedContentEncoding: loaded.encoding ?? undefined,
      };
    }
  }
  // Invalid, duplicated or otherwise unindexable chat: restore the ordinary full
  // working set before decoding. A capacity refusal is not a JSON syntax error.
  const finishDecode = loaded.deferred?.reserve();
  let requestBodyText = "";
  try {
    requestBodyText = new TextDecoder().decode(requestBodyBuffer);
    const parsedMessage: unknown = JSON.parse(requestBodyText);
    if (
      parsedMessage === null ||
      typeof parsedMessage !== "object" ||
      Array.isArray(parsedMessage)
    ) {
      throw new TypeError("Expected a JSON request object");
    }
    requestMessage = parsedMessage as Record<string, unknown>;
    requestBodyLog = ""; // 有消费者读取 request.log 时才生成日志视图。
  } catch {
    requestMessage = { raw: requestBodyText };
    requestBodyLog = requestBodyText;
    requestBodyLogNote = "请求体不是合法 JSON，已记录原始文本。";
  }
  finishDecode?.();
  // 解析峰值已结束。请求剩余生命周期（含长时间流式响应、过滤、重试与后台消费者）按正文结构
  // 估算的实际持有量占用额度；密集小对象的 V8 开销计入 structureBytes，不能只按字节数估算。
  loaded.lease.shrinkTo(loaded.retainedBytes);

  return {
    requestMessage,
    requestBodyLog,
    requestBodyLogNote,
    requestBodyBuffer,
    lazyLog: requestBodyLogNote === undefined,
    contentLength,
    // 维持原语义：actualBodyBytes 表示「接收到的原始（线上）字节」，供
    // isLargeRequestBody 的截断提示判断使用，不受解压后体积影响。
    actualBodyBytes: receivedBodyBytes,
    imageRequestMetadata,
    decodedContentEncoding: loaded.encoding ?? undefined,
  };
}

function setLazyRequestLog(request: ProxyRequestPayload): void {
  Object.defineProperty(request, "log", {
    configurable: true,
    enumerable: true,
    get(this: ProxyRequestPayload) {
      return JSON.stringify(optimizeRequestMessage(this.message), null, 2);
    },
    set(this: ProxyRequestPayload, value: string) {
      Object.defineProperty(this, "log", {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    },
  });
}
