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
  if (!services.aiRuntimeConfig.enabled) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const { workspaceId } = await context.params;
  return createAiTextTransformHandlers({
    authStore: services.authStore,
    async createService(userId) {
      const chat = await services.createUserChatServices(userId);
      if (!chat) return null;
      return new AiTextTransformService({
        authorization: services.documentAuthorization,
        documents: services.documentStore,
        maxInputChars: chat.config.limits.maxInputChars,
        maxOutputTokens: chat.config.limits.maxOutputTokens,
        orchestrator: chat.orchestrator,
      });
    },
  }).POST(request, workspaceId);
});
