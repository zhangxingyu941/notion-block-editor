import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { AiTaskExtractionService } from "@/server/ai/aiTaskExtraction";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiTaskExtractionHandlers } from "./handlers";

interface WorkspaceAiTaskExtractionRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = withApiObservability("/api/workspaces/[workspaceId]/ai/tasks/extract", async (
  request: Request,
  context: WorkspaceAiTaskExtractionRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return aiErrorResponse(new AiDomainError("ai_disabled"));

  const services = createPostgresServices();
  if (!services.aiOrchestrator) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const { workspaceId } = await context.params;
  const service = new AiTaskExtractionService({
    authorization: services.documentAuthorization,
    documents: services.documentStore,
    maxInputChars: services.aiConfig.limits.maxInputChars,
    maxOutputTokens: services.aiConfig.limits.maxOutputTokens,
    members: services.workspaceMemberStore,
    orchestrator: services.aiOrchestrator,
  });
  return createAiTaskExtractionHandlers({
    authStore: services.authStore,
    service,
  }).POST(request, workspaceId);
});
