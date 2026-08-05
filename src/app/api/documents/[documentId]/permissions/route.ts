import { createPostgresServices } from "../../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../../server/database/pool";
import { withApiObservability } from "../../../../../server/httpObservability";
import {
  createDocumentRouteHandlers,
  documentServiceUnavailableResponse,
} from "../../handlers";

interface DocumentPermissionRouteContext {
  params: Promise<{ documentId: string }>;
}

export const GET = withApiObservability("/api/documents/[documentId]/permissions", async (
  request: Request,
  context: DocumentPermissionRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return documentServiceUnavailableResponse();
  }

  const { documentId } = await context.params;
  const services = createPostgresServices();
  return createDocumentRouteHandlers({
    authStore: services.authStore,
    documentAuthorization: services.documentAuthorization,
    documentStore: services.documentStore,
  }).GETPermissions(request, documentId);
});

export const PATCH = withApiObservability("/api/documents/[documentId]/permissions", async (
  request: Request,
  context: DocumentPermissionRouteContext,
) => {
  if (!hasDatabaseConfiguration()) {
    return documentServiceUnavailableResponse();
  }

  const { documentId } = await context.params;
  const services = createPostgresServices();
  return createDocumentRouteHandlers({
    authStore: services.authStore,
    documentAuthorization: services.documentAuthorization,
    documentStore: services.documentStore,
  }).PATCHPermissions(request, documentId);
});
