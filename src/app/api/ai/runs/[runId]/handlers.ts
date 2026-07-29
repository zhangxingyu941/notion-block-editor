import { NextResponse } from "next/server";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import type { AiRunCancellationRegistry } from "@/server/ai/aiRunCancellationRegistry";
import type { PostgresAiRunStore } from "@/server/ai/postgresAiRunStore";
import type { PostgresAuthStore } from "@/server/postgresAuthStore";
import { getSessionToken } from "@/server/sessionCookie";

interface AiRunHandlerDependencies {
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">;
  cancellationRegistry: Pick<AiRunCancellationRegistry, "cancel">;
  runStore: Pick<PostgresAiRunStore, "getOwnedRun">;
}

export function createAiRunHandlers({
  authStore,
  cancellationRegistry,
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
      const cancelled = cancellationRegistry.cancel(run.id);
      return NextResponse.json({
        runId: run.id,
        status: cancelled ? "cancelled" : run.status,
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
