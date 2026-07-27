import { workspaceErrorResponse } from "@/app/api/workspaceErrorResponse";
import { createPostgresServices } from "@/server/applicationServices";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { WorkspaceDomainError } from "@/server/workspaceErrors";
import { createWorkspaceInviteRouteHandlers } from "../../handlers";

interface WorkspaceInviteResendRouteContext {
  params: Promise<{ inviteId: string; workspaceId: string }>;
}

export async function POST(request: Request, context: WorkspaceInviteResendRouteContext) {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { inviteId, workspaceId } = await context.params;
  return createHandlers().resend(request, workspaceId, inviteId);
}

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
