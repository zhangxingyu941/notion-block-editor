import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiSettingsHandlers } from "../handlers";

export const POST = withApiObservability("/api/ai/settings/models", async (request: Request) => {
  if (!hasDatabaseConfiguration()) {
    const response = aiErrorResponse(new AiDomainError("ai_disabled"));
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  const services = createPostgresServices();
  return createAiSettingsHandlers({
    authStore: services.authStore,
    embeddingConfig: services.embeddingConfig,
    production: process.env.NODE_ENV === "production",
    runtimeConfig: services.aiRuntimeConfig,
    settingsStore: services.userAiSettingsStore,
  }).POSTModels(request);
});
