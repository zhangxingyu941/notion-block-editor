import { NextResponse } from "next/server";
import { AI_USER_OPERATIONS } from "@/server/ai/aiTypes";
import type { AiRuntimeConfig, EmbeddingConfig } from "@/server/ai/aiConfig";
import type { PostgresAiQuotaStore } from "@/server/ai/postgresAiQuotaStore";
import type { UserChatServices } from "@/server/ai/userChatServices";
import type { PostgresAuthStore } from "@/server/postgresAuthStore";
import { getSessionToken } from "@/server/sessionCookie";

interface AiCapabilitiesDependencies {
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">;
  createUserChatServices(userId: string): Promise<UserChatServices | null>;
  embeddingConfig: EmbeddingConfig;
  quota: Pick<PostgresAiQuotaStore, "remainingUserTokens">;
  runtimeConfig: AiRuntimeConfig;
}

export function createAiCapabilitiesHandlers({
  authStore,
  createUserChatServices,
  embeddingConfig,
  quota,
  runtimeConfig,
}: AiCapabilitiesDependencies) {
  return {
    async GET(request: Request) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) return authenticationRequiredResponse();

      const limits = {
        maxInputChars: runtimeConfig.limits.maxInputChars,
        maxOutputTokens: runtimeConfig.limits.maxOutputTokens,
      };
      if (!runtimeConfig.enabled) {
        return NextResponse.json({
          embeddingAvailable: false,
          enabled: false,
          limits,
          operations: [],
          quota: { dailyTokens: 0, remainingTokens: 0 },
        });
      }

      const chatServices = await createUserChatServices(user.id).catch(() => null);
      const enabled = chatServices !== null;
      const dailyTokens = runtimeConfig.limits.dailyTokensPerUser;
      return NextResponse.json({
        embeddingAvailable: embeddingConfig.enabled,
        enabled,
        limits,
        operations: enabled
          ? AI_USER_OPERATIONS.filter((operation) => operation !== "ask" || embeddingConfig.enabled)
          : [],
        quota: {
          dailyTokens,
          remainingTokens: enabled
            ? await quota.remainingUserTokens(user.id, dailyTokens)
            : 0,
        },
      });
    },
  };
}

function authenticationRequiredResponse() {
  return NextResponse.json({
    code: "authentication_required",
    error: "Authentication required",
  }, { status: 401 });
}
