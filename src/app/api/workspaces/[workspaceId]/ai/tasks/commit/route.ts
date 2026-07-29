import { createPostgresServices } from "@/server/applicationServices";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { AiTaskCommitService } from "@/server/ai/aiTaskCommit";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createAiTaskCommitHandlers } from "./handlers";

interface WorkspaceAiTaskCommitRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = withApiObservability("/api/workspaces/[workspaceId]/ai/tasks/commit", async (
  request: Request,
  context: WorkspaceAiTaskCommitRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return aiErrorResponse(new AiDomainError("ai_disabled"));

  const services = createPostgresServices();
  if (!services.aiOrchestrator) return aiErrorResponse(new AiDomainError("ai_disabled"));
  const { workspaceId } = await context.params;
  const service = new AiTaskCommitService({
    authorization: services.documentAuthorization,
    documents: services.documentStore,
    members: services.workspaceMemberStore,
  });
  return createAiTaskCommitHandlers({
    authStore: services.authStore,
    service,
  }).POST(request, workspaceId);
});
