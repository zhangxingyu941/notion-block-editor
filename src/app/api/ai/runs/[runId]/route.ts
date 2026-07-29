import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiRunHandlers } from "./handlers";

interface AiRunRouteContext {
  params: Promise<{ runId: string }>;
}

export const DELETE = withApiObservability("/api/ai/runs/[runId]", async (
  request: Request,
  context: AiRunRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return aiErrorResponse(new AiDomainError("ai_disabled"));
  }
  const { runId } = await context.params;
  const services = createPostgresServices();
  return createAiRunHandlers({
    authStore: services.authStore,
    cancellationRegistry: services.aiCancellationRegistry,
    quotaStore: services.aiQuotaStore,
    runStore: services.aiRunStore,
  }).DELETE(request, runId);
});
