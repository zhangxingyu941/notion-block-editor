import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { NextResponse } from "next/server";
import type { AiLimits, AiRuntimeConfig, EmbeddingConfig } from "@/server/ai/aiConfig";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { OpenAiCompatibleProvider } from "@/server/ai/openAiCompatibleProvider";
import type {
  UserAiSettings,
  UserAiSettingsStore,
} from "@/server/ai/postgresUserAiSettingsStore";
import type { PostgresAuthStore } from "@/server/postgresAuthStore";
import { getSessionToken } from "@/server/sessionCookie";

const MAX_API_KEY_LENGTH = 2_048;
const MAX_BASE_URL_LENGTH = 2_048;
const MAX_MODEL_ID_LENGTH = 256;

interface AiSettingsDependencies {
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">;
  embeddingConfig: EmbeddingConfig;
  production: boolean;
  runtimeConfig: AiRuntimeConfig;
  settingsStore: UserAiSettingsStore;
}

interface ParsedSettingsInput {
  apiKey?: string;
  chatBaseUrl: string;
  chatModel: string;
  enabled: boolean;
}

interface ParsedModelDiscoveryInput {
  apiKey?: string;
  chatBaseUrl: string;
}

export function createAiSettingsHandlers(dependencies: AiSettingsDependencies) {
  return {
    async DELETE(request: Request) {
      const user = await getAuthenticatedUser(dependencies.authStore, request);
      if (!user) return authenticationRequiredResponse();

      await dependencies.settingsStore.clear(user.id);
      return new NextResponse(null, {
        headers: noStoreHeaders(),
        status: 204,
      });
    },

    async GET(request: Request) {
      const user = await getAuthenticatedUser(dependencies.authStore, request);
      if (!user) return authenticationRequiredResponse();

      const settings = await dependencies.settingsStore.get(user.id);
      return settingsResponse(settings, dependencies.embeddingConfig, dependencies.runtimeConfig);
    },

    async PUT(request: Request) {
      const user = await getAuthenticatedUser(dependencies.authStore, request);
      if (!user) return authenticationRequiredResponse();

      try {
        const input = await parseSettingsInput(
          await request.json().catch(() => null),
          dependencies.production,
        );
        const current = await dependencies.settingsStore.get(user.id);
        if (input.enabled && !input.apiKey && (
          !current?.credentialConfigured || current.chatBaseUrl !== input.chatBaseUrl
        )) {
          throw new AiDomainError("ai_personal_config_required");
        }
        const settings = await dependencies.settingsStore.save({
          ...input,
          userId: user.id,
        });
        return settingsResponse(settings, dependencies.embeddingConfig, dependencies.runtimeConfig);
      } catch (error) {
        return settingsErrorResponse(normalizeSettingsError(error));
      }
    },

    async POSTModels(request: Request) {
      const user = await getAuthenticatedUser(dependencies.authStore, request);
      if (!user) return authenticationRequiredResponse();
      if (!dependencies.runtimeConfig.enabled) {
        return settingsErrorResponse(new AiDomainError("ai_disabled"));
      }

      try {
        const input = await parseModelDiscoveryInput(
          await request.json().catch(() => null),
          dependencies.production,
        );
        const apiKey = input.apiKey ?? await getStoredApiKey(
          dependencies.settingsStore,
          user.id,
          input.chatBaseUrl,
        );
        const provider = new OpenAiCompatibleProvider({
          apiKey,
          baseUrl: input.chatBaseUrl,
          requestTimeoutMs: dependencies.runtimeConfig.requestTimeoutMs,
        });
        const models = await provider.listModels(request.signal);
        return noStoreJson({ models });
      } catch (error) {
        return settingsErrorResponse(normalizeSettingsError(error));
      }
    },
  };
}

async function getAuthenticatedUser(
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">,
  request: Request,
) {
  return authStore.getUserBySessionToken(getSessionToken(request));
}

async function parseSettingsInput(
  payload: unknown,
  production: boolean,
): Promise<ParsedSettingsInput> {
  if (!isRecord(payload) || !hasOnlyKeys(payload, [
    "enabled",
    "chatBaseUrl",
    "chatModel",
    "apiKey",
  ]) || typeof payload.enabled !== "boolean"
    || typeof payload.chatBaseUrl !== "string"
    || typeof payload.chatModel !== "string"
    || (payload.apiKey !== undefined && typeof payload.apiKey !== "string")) {
    throw new AiDomainError("invalid_provider_config");
  }

  const chatBaseUrl = payload.chatBaseUrl.trim();
  const chatModel = payload.chatModel.trim();
  const apiKey = payload.apiKey === undefined ? undefined : payload.apiKey.trim();
  if (
    chatBaseUrl.length > MAX_BASE_URL_LENGTH
    || chatModel.length > MAX_MODEL_ID_LENGTH
    || (apiKey !== undefined && (!apiKey || apiKey.length > MAX_API_KEY_LENGTH))
  ) {
    throw new AiDomainError("invalid_provider_config");
  }

  if (payload.enabled && (!chatBaseUrl || !chatModel)) {
    throw new AiDomainError("invalid_provider_config");
  }

  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    chatBaseUrl: chatBaseUrl
      ? await normalizeUserProviderUrl(chatBaseUrl, production)
      : "",
    chatModel,
    enabled: payload.enabled,
  };
}

async function parseModelDiscoveryInput(
  payload: unknown,
  production: boolean,
): Promise<ParsedModelDiscoveryInput> {
  if (!isRecord(payload) || !hasOnlyKeys(payload, ["chatBaseUrl", "apiKey"])
    || typeof payload.chatBaseUrl !== "string"
    || (payload.apiKey !== undefined && typeof payload.apiKey !== "string")) {
    throw new AiDomainError("invalid_provider_config");
  }

  const baseUrl = payload.chatBaseUrl.trim();
  const apiKey = payload.apiKey === undefined ? undefined : payload.apiKey.trim();
  if (!baseUrl || baseUrl.length > MAX_BASE_URL_LENGTH
    || (apiKey !== undefined && (!apiKey || apiKey.length > MAX_API_KEY_LENGTH))) {
    throw new AiDomainError("invalid_provider_config");
  }
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    chatBaseUrl: await normalizeUserProviderUrl(baseUrl, production),
  };
}

async function getStoredApiKey(
  settingsStore: UserAiSettingsStore,
  userId: string,
  chatBaseUrl: string,
) {
  let settings;
  try {
    settings = await settingsStore.getDecrypted(userId);
  } catch {
    throw new AiDomainError("ai_personal_config_required");
  }
  if (!settings || settings.chatBaseUrl !== chatBaseUrl) {
    throw new AiDomainError("ai_personal_config_required");
  }
  return settings.apiKey;
}

function settingsResponse(
  settings: UserAiSettings | null,
  embeddingConfig: EmbeddingConfig,
  runtimeConfig: AiRuntimeConfig,
) {
  return noStoreJson({
    chatBaseUrl: settings?.chatBaseUrl ?? "",
    chatModel: settings?.chatModel ?? "",
    credentialConfigured: settings?.credentialConfigured ?? false,
    credentialHint: settings?.credentialHint ? `****${settings.credentialHint}` : null,
    embeddingAvailable: embeddingConfig.enabled,
    enabled: settings?.enabled ?? false,
    limits: visibleLimits(runtimeConfig.limits),
  });
}

function visibleLimits(limits: AiLimits) {
  return {
    dailyTokensPerUser: limits.dailyTokensPerUser,
    dailyTokensPerWorkspace: limits.dailyTokensPerWorkspace,
    maxInputChars: limits.maxInputChars,
    maxOutputTokens: limits.maxOutputTokens,
  };
}

async function normalizeUserProviderUrl(value: string, production: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AiDomainError("invalid_provider_config");
  }
  if (
    url.username
    || url.password
    || url.search
    || url.hash
    || (url.protocol !== "https:" && url.protocol !== "http:")
    || (production && url.protocol !== "https:")
  ) {
    throw new AiDomainError("invalid_provider_config");
  }

  try {
    await assertPublicOrLoopbackHost(url.hostname, production);
  } catch (error) {
    if (error instanceof AiDomainError) throw error;
    throw new AiDomainError("invalid_provider_config", { cause: error });
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

async function assertPublicOrLoopbackHost(hostname: string, production: boolean) {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const literalFamily = isIP(normalized);
  const addresses = literalFamily
    ? [normalized]
    : (await lookup(normalized, { all: true, verbatim: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some((address) => !isAllowedAddress(address, production))) {
    throw new AiDomainError("invalid_provider_config");
  }
}

function isAllowedAddress(address: string, production: boolean) {
  if (isLoopbackAddress(address)) return !production;
  return isPublicAddress(address);
}

function isLoopbackAddress(address: string) {
  if (address === "::1" || address.toLowerCase() === "::ffff:127.0.0.1") return true;
  if (isIP(address) !== 4) return false;
  return Number(address.split(".")[0]) === 127;
}

function isPublicAddress(address: string) {
  if (isIP(address) === 4) return isPublicIpv4Address(address);
  if (isIP(address) === 6) return isPublicIpv6Address(address);
  return false;
}

function isPublicIpv4Address(address: string) {
  const [first, second] = address.split(".").map(Number);
  if (first === 0 || first === 10 || first === 127 || first >= 224) return false;
  if (first === 100 && second >= 64 && second <= 127) return false;
  if (first === 169 && second === 254) return false;
  if (first === 172 && second >= 16 && second <= 31) return false;
  if (first === 192 && second === 168) return false;
  if (first === 198 && (second === 18 || second === 19)) return false;
  return true;
}

function isPublicIpv6Address(address: string) {
  const normalized = address.toLowerCase();
  const mappedIpv4 = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mappedIpv4) return isPublicIpv4Address(mappedIpv4);
  return normalized !== "::"
    && normalized !== "::1"
    && !normalized.startsWith("fc")
    && !normalized.startsWith("fd")
    && !normalized.startsWith("fe8")
    && !normalized.startsWith("fe9")
    && !normalized.startsWith("fea")
    && !normalized.startsWith("feb");
}

function normalizeSettingsError(error: unknown) {
  return error instanceof AiDomainError
    ? error
    : new AiDomainError("provider_unavailable", { cause: error });
}

function settingsErrorResponse(error: AiDomainError) {
  const response = aiErrorResponse(error);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function authenticationRequiredResponse() {
  return noStoreJson({
    code: "authentication_required",
    error: "Authentication required",
  }, { status: 401 });
}

function noStoreJson(payload: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "no-store");
  return NextResponse.json(payload, { ...init, headers });
}

function noStoreHeaders() {
  return { "Cache-Control": "no-store" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]) {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}
