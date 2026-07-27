import { createPostgresServices } from "../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../server/database/pool";
import { withApiObservability } from "../../../server/httpObservability";
import {
  createWorkspaceRouteHandlers,
  workspaceServiceUnavailableResponse,
} from "./handlers";
import { scheduleWorkspacePurge } from "./purgeScheduler";

export const GET = withApiObservability("/api/workspaces", async (request: Request) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  const services = createPostgresServices();
  const response = await createWorkspaceRouteHandlers(services).list(request);
  scheduleWorkspacePurge(() => services.workspacePurgeService.purgeExpired(3));
  return response;
});

export const POST = withApiObservability("/api/workspaces", async (request: Request) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  return createWorkspaceRouteHandlers(createPostgresServices()).create(request);
});
