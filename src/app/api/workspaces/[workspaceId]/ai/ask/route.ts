import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { AiWorkspaceQaService } from "@/server/ai/aiWorkspaceQa";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiWorkspaceQaHandlers } from "./handlers";

interface WorkspaceAiAskRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = withApiObservability("/api/workspaces/[workspaceId]/ai/ask", async (
  request: Request,
  context: WorkspaceAiAskRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return aiErrorResponse(new AiDomainError("ai_disabled"));

  const services = createPostgresServices();
  if (!services.aiOrchestrator) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const { workspaceId } = await context.params;
  const service = new AiWorkspaceQaService({
    authorization: services.documentAuthorization,
    documents: services.documentStore,
    embeddingModel: services.aiConfig.embeddingModel,
    indexStore: services.aiDocumentIndexStore,
    maxOutputTokens: services.aiConfig.limits.maxOutputTokens,
    members: services.workspaceMemberStore,
    orchestrator: services.aiOrchestrator,
  });
  return createAiWorkspaceQaHandlers({
    authStore: services.authStore,
    service,
  }).POST(request, workspaceId);
});
