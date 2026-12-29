import type { Context } from "hono";
import { normalizeAllowedModelRule } from "@/lib/allowed-model-rules";
import { TTLMap } from "@/lib/cache/ttl-map";
import { PROVIDER_GROUP } from "@/lib/constants/provider.constants";
import { RateLimitService } from "@/lib/rate-limit";
import { sensitiveWordDetector } from "@/lib/sensitive-word-detector";
import { isProviderActiveNow } from "@/lib/utils/provider-schedule";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { findProviderById } from "@/repository/provider";
import type { Provider } from "@/types/provider";
import { musicModelId, musicProviderId } from "../music/config";
import { ProxyAuthenticator } from "../proxy/auth-guard";
import { isClientAllowed } from "../proxy/client-detector";
import { ProxyClientGuard } from "../proxy/client-guard";
import { ProxyModelGuard } from "../proxy/model-guard";
import { checkProviderGroupMatch } from "../proxy/provider-selector";
import { ProxyResponses } from "../proxy/responses";
import { ProxySession } from "../proxy/session";
import { ProxyVersionGuard } from "../proxy/version-guard";
import { videoModelId, videoProviderId } from "./config";
import { JOB_WORDS, type JobKind, type VideoActor, VideoError } from "./types";

// A downstream hub can discover capabilities while submitting at RPM 1. Give discovery
// its own bounded per-worker user counter; never refresh the minute on subsequent hits.
const discoveryWindows = new TTLMap<number, { count: number }>({ ttlMs: 60_000, maxSize: 4096 });

function admitDiscovery(userId: number, limit: number): boolean {
  const window = discoveryWindows.get(userId);
  if (!window) {
    discoveryWindows.set(userId, { count: 1 });
    return true;
  }
  if (window.count >= limit) return false;
  window.count++;
  return true;
}

async function openAIProvider(id: number): Promise<Provider | null> {
  const provider = await findProviderById(id);
  return provider?.providerType === "openai-compatible" ? provider : null;
}

// Require the same explicit identity the catalog displays. Never expand a wildcard
// or apply a chat model redirect to either new requests or persisted jobs.
function explicitlyAllows(provider: Provider, model: string): boolean {
  return (
    provider.allowedModels?.some((input) => {
      const rule = normalizeAllowedModelRule(input);
      return rule?.matchType === "exact" && rule.pattern === model;
    }) ?? false
  );
}

/** Resolve only a persisted job's original binding, independent of today's submission route. */
export async function videoProvider(id: number, model: string): Promise<Provider | null> {
  const provider = await openAIProvider(id);
  return provider && explicitlyAllows(provider, model) ? provider : null;
}

async function allowsVideo(
  session: ProxySession,
  provider: Provider,
  model: string
): Promise<boolean> {
  const key = session.authState?.key;
  if (!key || !session.authState?.user) return false;
  if ((await ProxyClientGuard.ensure(session)) || (await ProxyModelGuard.ensure(session))) {
    return false;
  }
  // Match the selector's key scope: a key without a group is in default, not all user groups.
  if (!checkProviderGroupMatch(provider.groupTag, key.providerGroup || PROVIDER_GROUP.DEFAULT)) {
    return false;
  }
  if (!isClientAllowed(session, provider.allowedClients ?? [], provider.blockedClients)) {
    return false;
  }
  return explicitlyAllows(provider, model);
}

/** The catalog has already authenticated and checked enabled/scheduled state. */
export async function canListVideo(c: Context, actor: VideoActor): Promise<boolean> {
  const { user, key, provider, model } = actor;
  if (provider.providerType !== "openai-compatible") return false;
  const session = ProxySession.forAccessCheck(c, model);
  session.setAuthState({ success: true, user, key, apiKey: null });
  return allowsVideo(session, provider, model);
}

const configured = {
  video: { model: videoModelId, provider: videoProviderId },
  music: { model: musicModelId, provider: musicProviderId },
} satisfies Record<JobKind, { model: () => string | null; provider: () => number | null }>;

export async function authorizeJob(
  c: Context,
  kind: JobKind,
  create: boolean
): Promise<VideoActor | Response> {
  const { service } = JOB_WORDS[kind];
  const model = configured[kind].model();
  const id = configured[kind].provider();
  if (!model || !id) return ProxyResponses.buildError(503, `${service} service is not configured.`);

  const session = ProxySession.forAccessCheck(c, model);
  const authError = await ProxyAuthenticator.ensure(session);
  if (authError) return authError;
  const { user, key } = session.authState ?? {};
  if (!user || !key) return ProxyResponses.buildError(401, "Authentication failed.");

  const provider = await openAIProvider(id);
  if (!provider) return ProxyResponses.buildError(503, `${service} provider is unavailable.`);
  if (!(await allowsVideo(session, provider, model))) {
    return ProxyResponses.buildError(403, `${service} access is not allowed.`);
  }
  const versionError = await ProxyVersionGuard.ensure(session);
  if (versionError) return versionError;
  if (
    create &&
    (!provider.isEnabled ||
      !isProviderActiveNow(
        provider.activeTimeStart,
        provider.activeTimeEnd,
        await resolveSystemTimezone()
      ))
  ) {
    return ProxyResponses.buildError(503, `${service} provider is not accepting submissions.`);
  }

  // Outstanding jobs and dollar reservations are enforced transactionally at submission.
  // Do not register a chat session or put a video body in the proxy's audit/replay pipeline.
  if (user.rpm && user.rpm > 0) {
    const discovery =
      c.req.method === "GET" && session.requestUrl.pathname.startsWith("/v1/models/");
    const allowed = discovery
      ? admitDiscovery(user.id, user.rpm)
      : (await RateLimitService.checkRpmLimit(user.id, "user", user.rpm)).allowed;
    if (!allowed) return ProxyResponses.buildError(429, "Request rate limit exceeded.");
  }
  return { kind, user, key, provider, model };
}

/** Every text the model reads: a video's prompt, a song's description and its lyrics. */
export async function checkVideoPrompt({ kind }: VideoActor, prompt: string): Promise<void> {
  const { service } = JOB_WORDS[kind];
  // The chat guard persists the matched text. Use only its detector and never surface a match.
  if (!sensitiveWordDetector.getStats().lastReloadTime) {
    await sensitiveWordDetector.reload();
    if (!sensitiveWordDetector.getStats().lastReloadTime) {
      throw new VideoError(503, `${service} prompt checks are unavailable.`);
    }
  }
  if (sensitiveWordDetector.detect(prompt).matched) {
    throw new VideoError(400, `${service} prompt is not allowed.`, "content_policy_violation");
  }
}
