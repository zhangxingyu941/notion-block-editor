import { createPostgresServices } from "../../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../../server/database/pool";
import { withApiObservability } from "../../../../../server/httpObservability";
import {
  createWorkspaceRouteHandlers,
  workspaceServiceUnavailableResponse,
} from "../../handlers";

interface WorkspaceSelectionRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = withApiObservability("/api/workspaces/[workspaceId]/select", async (
  request: Request,
  context: WorkspaceSelectionRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  const { workspaceId } = await context.params;
  return createWorkspaceRouteHandlers(createPostgresServices()).select(request, workspaceId);
});
