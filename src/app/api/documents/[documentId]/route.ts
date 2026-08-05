import { createPostgresServices } from "../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../server/database/pool";
import { withApiObservability } from "../../../../server/httpObservability";
import {
  createDocumentRouteHandlers,
  documentServiceUnavailableResponse,
} from "../handlers";

interface DocumentRouteContext {
  params: Promise<{ documentId: string }>;
}

export const GET = withApiObservability("/api/documents/[documentId]", async (
  request: Request,
  context: DocumentRouteContext,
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
  }).GET(request, documentId);
});

export const PUT = withApiObservability("/api/documents/[documentId]", async (
  request: Request,
  context: DocumentRouteContext,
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
  }).PUT(request, documentId);
});
