import { createPostgresServices } from "../../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../../server/database/pool";
import { withApiObservability } from "../../../../../server/httpObservability";
import {
  createDocumentShareLinkHandlers,
  documentShareServiceUnavailableResponse,
} from "../../../document-share-links/handlers";

interface DocumentShareLinkRouteContext {
  params: Promise<{ documentId: string }>;
}

function createHandlers() {
  const services = createPostgresServices();
  return createDocumentShareLinkHandlers({
    authStore: services.authStore,
    documentShareStore: services.documentShareStore,
  });
}

export const GET = withApiObservability("/api/documents/[documentId]/share-links", async (
  request: Request,
  context: DocumentShareLinkRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return documentShareServiceUnavailableResponse();
  const { documentId } = await context.params;
  return createHandlers().GET(request, documentId);
});

export const POST = withApiObservability("/api/documents/[documentId]/share-links", async (
  request: Request,
  context: DocumentShareLinkRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return documentShareServiceUnavailableResponse();
  const { documentId } = await context.params;
  return createHandlers().POST(request, documentId);
});

export const DELETE = withApiObservability("/api/documents/[documentId]/share-links", async (
  request: Request,
  context: DocumentShareLinkRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return documentShareServiceUnavailableResponse();
  const { documentId } = await context.params;
  return createHandlers().DELETE(request, documentId);
});
