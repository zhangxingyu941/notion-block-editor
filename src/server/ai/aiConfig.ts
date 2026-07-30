export interface AiLimits {
  dailyTokensPerUser: number;
  dailyTokensPerWorkspace: number;
  maxConcurrentStreamsPerUser: number;
  maxInputChars: number;
  maxOutputTokens: number;
  requestsPerMinutePerUser: number;
}

export interface DisabledAiConfig {
  enabled: false;
  limits: AiLimits;
  reason: "feature_flag_off" | "incomplete_configuration";
}

export interface EnabledAiRuntimeConfig {
  enabled: true;
  limits: AiLimits;
  redisUrl: string;
  requestTimeoutMs: number;
}

export type AiRuntimeConfig = DisabledAiConfig | EnabledAiRuntimeConfig;

export interface EnabledEmbeddingConfig extends EnabledAiRuntimeConfig {
  apiKey: string;
  baseUrl: string;
  embeddingModel: string;
}

export type EmbeddingConfig = DisabledAiConfig | EnabledEmbeddingConfig;

export interface UserChatConfig extends EnabledAiRuntimeConfig {
  apiKey: string;
  baseUrl: string;
  chatModel: string;
}

export interface AiOrchestratorConfig {
  limits: AiLimits;
  modelId: string;
  requestTimeoutMs: number;
}

export interface UserChatSettingsInput {
  apiKey: string;
  chatBaseUrl: string;
  chatModel: string;
  enabled: boolean;
}

type Environment = Record<string, string | undefined>;

const DEFAULTS = {
  AI_DAILY_TOKENS_PER_USER: 100_000,
  AI_DAILY_TOKENS_PER_WORKSPACE: 1_000_000,
  AI_MAX_CONCURRENT_STREAMS_PER_USER: 2,
  AI_MAX_INPUT_CHARS: 50_000,
  AI_MAX_OUTPUT_TOKENS: 2_048,
  AI_REQUEST_TIMEOUT_MS: 60_000,
  AI_REQUESTS_PER_MINUTE_PER_USER: 10,
} as const;

export function readAiRuntimeConfig(
  environment: Environment = process.env,
): AiRuntimeConfig {
  const limits = readLimits(environment);
  if (environment.AI_ENABLED?.trim().toLowerCase() !== "true") {
    return { enabled: false, limits, reason: "feature_flag_off" };
  }

  const redisUrl = environment.REDIS_URL?.trim();
  if (!redisUrl) {
    return { enabled: false, limits, reason: "incomplete_configuration" };
  }

  return {
    enabled: true,
    limits,
    redisUrl,
    requestTimeoutMs: readPositiveInteger(environment, "AI_REQUEST_TIMEOUT_MS"),
  };
}

export function readEmbeddingConfig(
  environment: Environment = process.env,
): EmbeddingConfig {
  const runtime = readAiRuntimeConfig(environment);
  if (!runtime.enabled) return runtime;

  const apiKey = environment.AI_EMBEDDING_API_KEY?.trim();
  const baseUrl = environment.AI_EMBEDDING_BASE_URL?.trim();
  const embeddingModel = environment.AI_EMBEDDING_MODEL?.trim();
  if (!apiKey || !baseUrl || !embeddingModel) {
    return {
      enabled: false,
      limits: runtime.limits,
      reason: "incomplete_configuration",
    };
  }

  return {
    ...runtime,
    apiKey,
    baseUrl: normalizeProviderUrl(baseUrl, environment.NODE_ENV === "production"),
    embeddingModel,
  };
}

export function createUserChatConfig(
  settings: UserChatSettingsInput,
  runtime: AiRuntimeConfig,
  production: boolean,
): UserChatConfig | null {
  if (!runtime.enabled || !settings.enabled) return null;
  const apiKey = settings.apiKey.trim();
  const chatBaseUrl = settings.chatBaseUrl.trim();
  const chatModel = settings.chatModel.trim();
  if (!apiKey || !chatBaseUrl || !chatModel) return null;

  try {
    return {
      ...runtime,
      apiKey,
      baseUrl: normalizeProviderUrl(chatBaseUrl, production),
      chatModel,
    };
  } catch {
    return null;
  }
}

export function toAiOrchestratorConfig(
  config: EnabledEmbeddingConfig | UserChatConfig,
): AiOrchestratorConfig {
  return {
    limits: config.limits,
    modelId: "embeddingModel" in config ? config.embeddingModel : config.chatModel,
    requestTimeoutMs: config.requestTimeoutMs,
  };
}

function readLimits(environment: Environment): AiLimits {
  return {
    dailyTokensPerUser: readPositiveInteger(environment, "AI_DAILY_TOKENS_PER_USER"),
    dailyTokensPerWorkspace: readPositiveInteger(
      environment,
      "AI_DAILY_TOKENS_PER_WORKSPACE",
    ),
    maxConcurrentStreamsPerUser: readPositiveInteger(
      environment,
      "AI_MAX_CONCURRENT_STREAMS_PER_USER",
    ),
    maxInputChars: readPositiveInteger(environment, "AI_MAX_INPUT_CHARS"),
    maxOutputTokens: readPositiveInteger(environment, "AI_MAX_OUTPUT_TOKENS"),
    requestsPerMinutePerUser: readPositiveInteger(
      environment,
      "AI_REQUESTS_PER_MINUTE_PER_USER",
    ),
  };
}

function readPositiveInteger(
  environment: Environment,
  name: keyof typeof DEFAULTS,
) {
  const raw = environment[name];
  if (raw === undefined) return DEFAULTS[name];
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function normalizeProviderUrl(value: string, production: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("AI provider base URL must be an absolute URL");
  }

  if (production && url.protocol !== "https:") {
    throw new Error("AI provider base URL must use HTTPS in production");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("AI provider base URL must use HTTP or HTTPS");
  }
  if (url.protocol === "http:" && !isLocalDevelopmentHost(url.hostname)) {
    throw new Error("AI provider HTTP is limited to local development services");
  }

  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function isLocalDevelopmentHost(hostname: string) {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "::1"
    || normalized === "host.docker.internal"
    || !normalized.includes(".");
}
