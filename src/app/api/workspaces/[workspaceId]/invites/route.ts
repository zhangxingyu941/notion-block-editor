import { workspaceErrorResponse } from "@/app/api/workspaceErrorResponse";
import { createPostgresServices } from "@/server/applicationServices";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { WorkspaceDomainError } from "@/server/workspaceErrors";
import { createWorkspaceInviteRouteHandlers } from "./handlers";

interface WorkspaceInviteRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export async function GET(request: Request, context: WorkspaceInviteRouteContext) {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { workspaceId } = await context.params;
  return createHandlers().GET(request, workspaceId);
}

export async function POST(request: Request, context: WorkspaceInviteRouteContext) {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { workspaceId } = await context.params;
  return createHandlers().POST(request, workspaceId);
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
