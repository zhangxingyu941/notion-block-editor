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

export interface EnabledAiConfig {
  apiKey: string;
  baseUrl: string;
  chatModel: string;
  embeddingModel: string;
  enabled: true;
  limits: AiLimits;
  redisUrl: string;
  requestTimeoutMs: number;
}

export type AiConfig = DisabledAiConfig | EnabledAiConfig;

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

export function readAiConfig(environment: Environment = process.env): AiConfig {
  const limits = readLimits(environment);
  if (environment.AI_ENABLED?.trim().toLowerCase() !== "true") {
    return { enabled: false, limits, reason: "feature_flag_off" };
  }

  const apiKey = environment.AI_API_KEY?.trim();
  const baseUrl = environment.AI_BASE_URL?.trim();
  const chatModel = environment.AI_CHAT_MODEL?.trim();
  const embeddingModel = environment.AI_EMBEDDING_MODEL?.trim();
  const redisUrl = environment.REDIS_URL?.trim();
  if (!apiKey || !baseUrl || !chatModel || !embeddingModel || !redisUrl) {
    return { enabled: false, limits, reason: "incomplete_configuration" };
  }

  return {
    apiKey,
    baseUrl: normalizeProviderUrl(baseUrl, environment.NODE_ENV === "production"),
    chatModel,
    embeddingModel,
    enabled: true,
    limits,
    redisUrl,
    requestTimeoutMs: readPositiveInteger(environment, "AI_REQUEST_TIMEOUT_MS"),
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
    throw new Error("AI_BASE_URL must be an absolute URL");
  }

  if (production && url.protocol !== "https:") {
    throw new Error("AI_BASE_URL must use HTTPS in production");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("AI_BASE_URL must use HTTP or HTTPS");
  }
  if (url.protocol === "http:" && !isLocalDevelopmentHost(url.hostname)) {
    throw new Error("AI_BASE_URL HTTP is limited to local development services");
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
