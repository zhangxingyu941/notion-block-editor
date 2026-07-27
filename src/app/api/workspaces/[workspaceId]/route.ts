import { createPostgresServices } from "../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../server/database/pool";
import { withApiObservability } from "../../../../server/httpObservability";
import {
  createWorkspaceRouteHandlers,
  workspaceServiceUnavailableResponse,
} from "../handlers";
import { createWorkspaceLifecycleRouteHandlers } from "../lifecycleHandlers";

interface WorkspaceRouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const GET = withApiObservability("/api/workspaces/[workspaceId]", async (
  request: Request,
  context: WorkspaceRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  const { workspaceId } = await context.params;
  return createWorkspaceRouteHandlers(createPostgresServices()).load(request, workspaceId);
});

export const PATCH = withApiObservability("/api/workspaces/[workspaceId]", async (
  request: Request,
  context: WorkspaceRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  const { workspaceId } = await context.params;
  return createWorkspaceRouteHandlers(createPostgresServices()).rename(request, workspaceId);
});

export const PUT = withApiObservability("/api/workspaces/[workspaceId]", async (
  request: Request,
  context: WorkspaceRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  const { workspaceId } = await context.params;
  return createWorkspaceRouteHandlers(createPostgresServices()).save(request, workspaceId);
});

export const DELETE = withApiObservability("/api/workspaces/[workspaceId]", async (
  request: Request,
  context: WorkspaceRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return workspaceServiceUnavailableResponse();
  }

  const { workspaceId } = await context.params;
  const services = createPostgresServices();
  return createWorkspaceLifecycleRouteHandlers({
    authStore: services.authStore,
    lifecycleStore: services.workspaceLifecycleStore,
    workspaceStore: services.workspaceStore,
  }).DELETE(request, workspaceId);
});
