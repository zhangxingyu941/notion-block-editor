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
  if (!services.aiRuntimeConfig.enabled) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const { workspaceId } = await context.params;
  return createAiTaskExtractionHandlers({
    authStore: services.authStore,
    async createService(userId) {
      const chat = await services.createUserChatServices(userId);
      if (!chat) return null;
      return new AiTaskExtractionService({
        authorization: services.documentAuthorization,
        documents: services.documentStore,
        maxInputChars: chat.config.limits.maxInputChars,
        maxOutputTokens: chat.config.limits.maxOutputTokens,
        members: services.workspaceMemberStore,
        orchestrator: chat.orchestrator,
      });
    },
  }).POST(request, workspaceId);
});
