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
  if (!services.aiRuntimeConfig.enabled) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const embeddingConfig = services.embeddingConfig;
  const embeddingOrchestrator = services.embeddingAiOrchestrator;
  if (!embeddingOrchestrator || !embeddingConfig.enabled) {
    return aiErrorResponse(new AiDomainError("embedding_unavailable"));
  }
  const { workspaceId } = await context.params;
  return createAiWorkspaceQaHandlers({
    authStore: services.authStore,
    async createService(userId) {
      const chat = await services.createUserChatServices(userId);
      if (!chat) return null;
      return new AiWorkspaceQaService({
        authorization: services.documentAuthorization,
        chatOrchestrator: chat.orchestrator,
        documents: services.documentStore,
        embeddingModel: embeddingConfig.embeddingModel,
        embeddingOrchestrator,
        indexStore: services.aiDocumentIndexStore,
        maxOutputTokens: chat.config.limits.maxOutputTokens,
        members: services.workspaceMemberStore,
      });
    },
  }).POST(request, workspaceId);
});
