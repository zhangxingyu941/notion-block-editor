import { workspaceErrorResponse } from "@/app/api/workspaceErrorResponse";
import { createPostgresServices } from "@/server/applicationServices";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { WorkspaceDomainError } from "@/server/workspaceErrors";
import { createWorkspaceInviteRouteHandlers } from "./handlers";

interface WorkspaceInviteRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const GET = withApiObservability("/api/workspaces/[workspaceId]/invites", async (
  request: Request,
  context: WorkspaceInviteRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { workspaceId } = await context.params;
  return createHandlers().GET(request, workspaceId);
});

export const POST = withApiObservability("/api/workspaces/[workspaceId]/invites", async (
  request: Request,
  context: WorkspaceInviteRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { workspaceId } = await context.params;
  return createHandlers().POST(request, workspaceId);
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
