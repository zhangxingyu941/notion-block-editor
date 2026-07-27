import { workspaceErrorResponse } from "@/app/api/workspaceErrorResponse";
import { createPostgresServices } from "@/server/applicationServices";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { WorkspaceDomainError } from "@/server/workspaceErrors";
import { createWorkspaceInviteRouteHandlers } from "../handlers";

interface WorkspaceInviteRouteContext {
  params: Promise<{ inviteId: string; workspaceId: string }>;
}

export const DELETE = withApiObservability("/api/workspaces/[workspaceId]/invites/[inviteId]", async (
  request: Request,
  context: WorkspaceInviteRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { inviteId, workspaceId } = await context.params;
  return createHandlers().DELETE(request, workspaceId, inviteId);
});

function createHandlers() {
  const { authStore, workspaceInviteLimiter, workspaceInviteStore } = createPostgresServices();
  return createWorkspaceInviteRouteHandlers({
    authStore,
    inviteStore: workspaceInviteStore,
    limiter: workspaceInviteLimiter,
  });
}

function unavailableResponse() {
  return workspaceErrorResponse(new WorkspaceDomainError(
    "service_unavailable",
    "Workspace invitation service is unavailable",
  ))!;
}
