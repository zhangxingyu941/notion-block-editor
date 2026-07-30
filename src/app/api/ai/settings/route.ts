import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiSettingsHandlers } from "./handlers";

function handlers() {
  const services = createPostgresServices();
  return createAiSettingsHandlers({
    authStore: services.authStore,
    embeddingConfig: services.embeddingConfig,
    production: process.env.NODE_ENV === "production",
    runtimeConfig: services.aiRuntimeConfig,
    settingsStore: services.userAiSettingsStore,
  });
}

function databaseRequiredResponse() {
  const response = aiErrorResponse(new AiDomainError("ai_disabled"));
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export const GET = withApiObservability("/api/ai/settings", async (request: Request) => {
  if (!hasDatabaseConfiguration()) return databaseRequiredResponse();
  return handlers().GET(request);
});

export const PUT = withApiObservability("/api/ai/settings", async (request: Request) => {
  if (!hasDatabaseConfiguration()) return databaseRequiredResponse();
  return handlers().PUT(request);
});

export const DELETE = withApiObservability("/api/ai/settings", async (request: Request) => {
  if (!hasDatabaseConfiguration()) return databaseRequiredResponse();
  return handlers().DELETE(request);
});
