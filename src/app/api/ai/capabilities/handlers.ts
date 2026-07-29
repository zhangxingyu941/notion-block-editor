import { NextResponse } from "next/server";
import { AI_USER_OPERATIONS } from "@/server/ai/aiTypes";
import type { AiConfig } from "@/server/ai/aiConfig";
import type { PostgresAiQuotaStore } from "@/server/ai/postgresAiQuotaStore";
import type { PostgresAuthStore } from "@/server/postgresAuthStore";
import { getSessionToken } from "@/server/sessionCookie";

interface AiCapabilitiesDependencies {
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">;
  config: AiConfig;
  quota: Pick<PostgresAiQuotaStore, "remainingUserTokens">;
}

export function createAiCapabilitiesHandlers({
  authStore,
  config,
  quota,
}: AiCapabilitiesDependencies) {
  return {
    async GET(request: Request) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) return authenticationRequiredResponse();

      const limits = {
        maxInputChars: config.limits.maxInputChars,
        maxOutputTokens: config.limits.maxOutputTokens,
      };
      if (!config.enabled) {
        return NextResponse.json({
          enabled: false,
          limits,
          operations: [],
          quota: { dailyTokens: 0, remainingTokens: 0 },
        });
      }

      const dailyTokens = config.limits.dailyTokensPerUser;
      return NextResponse.json({
        enabled: true,
        limits,
        operations: AI_USER_OPERATIONS,
        quota: {
          dailyTokens,
          remainingTokens: await quota.remainingUserTokens(user.id, dailyTokens),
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
