import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiCapabilitiesHandlers } from "./handlers";

export const GET = withApiObservability("/api/ai/capabilities", async (
  request: Request,
) => {
  if (!hasDatabaseConfiguration()) {
    return aiErrorResponse(new AiDomainError("ai_disabled"));
  }
  const services = createPostgresServices();
  return createAiCapabilitiesHandlers({
    authStore: services.authStore,
    createUserChatServices: services.createUserChatServices,
    embeddingConfig: services.embeddingConfig,
    quota: services.aiQuotaStore,
    runtimeConfig: services.aiRuntimeConfig,
  }).GET(request);
});
