import { NextResponse } from "next/server";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import type { AiRunCancellationRegistry } from "@/server/ai/aiRunCancellationRegistry";
import type { AiQuotaStore } from "@/server/ai/postgresAiQuotaStore";
import type { PostgresAiRunStore } from "@/server/ai/postgresAiRunStore";
import type { PostgresAuthStore } from "@/server/postgresAuthStore";
import { getSessionToken } from "@/server/sessionCookie";

interface AiRunHandlerDependencies {
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">;
  cancellationRegistry: Pick<AiRunCancellationRegistry, "cancel">;
  quotaStore: Pick<AiQuotaStore, "settle">;
  runStore: Pick<PostgresAiRunStore, "getOwnedRun">;
}

export function createAiRunHandlers({
  authStore,
  cancellationRegistry,
  quotaStore,
  runStore,
}: AiRunHandlerDependencies) {
  return {
    async DELETE(request: Request, runId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) return authenticationRequiredResponse();

      const run = await runStore.getOwnedRun(user.id, runId);
      if (!run) return aiErrorResponse(new AiDomainError("resource_not_found"));
      if (isTerminal(run.status)) {
        return NextResponse.json({ runId: run.id, status: run.status });
      }
      cancellationRegistry.cancel(run.id);
      const settled = await quotaStore.settle({
        inputTokens: 0,
        outputTokens: 0,
        runId: run.id,
        status: "cancelled",
      });
      return NextResponse.json({
        runId: settled.id,
        status: settled.status,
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

function isTerminal(status: string) {
  return status === "succeeded" || status === "cancelled" || status === "failed";
}
