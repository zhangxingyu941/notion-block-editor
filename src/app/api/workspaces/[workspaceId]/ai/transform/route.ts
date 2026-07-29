import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { AiTextTransformService } from "@/server/ai/aiTextTransform";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiTextTransformHandlers } from "./handlers";

interface WorkspaceAiTransformRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = withApiObservability("/api/workspaces/[workspaceId]/ai/transform", async (
  request: Request,
  context: WorkspaceAiTransformRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return aiErrorResponse(new AiDomainError("ai_disabled"));

  const services = createPostgresServices();
  if (!services.aiOrchestrator) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const { workspaceId } = await context.params;
  const service = new AiTextTransformService({
    authorization: services.documentAuthorization,
    documents: services.documentStore,
    maxInputChars: services.aiConfig.limits.maxInputChars,
    maxOutputTokens: services.aiConfig.limits.maxOutputTokens,
    orchestrator: services.aiOrchestrator,
  });
  return createAiTextTransformHandlers({
    authStore: services.authStore,
    service,
  }).POST(request, workspaceId);
});
