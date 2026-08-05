import { createPostgresServices } from "../../../../../server/applicationServices";
import { createCollaborationFlushClientFromEnvironment } from "../../../../../server/collaborationFlushClient";
import { hasDatabaseConfiguration } from "../../../../../server/database/pool";
import { withApiObservability } from "../../../../../server/httpObservability";
import {
  createDocumentRouteHandlers,
  documentServiceUnavailableResponse,
} from "../../handlers";

interface DocumentPersistRouteContext {
  params: Promise<{ documentId: string }>;
}

export const POST = withApiObservability("/api/documents/[documentId]/persist", async (
  request: Request,
  context: DocumentPersistRouteContext,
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
    flushClient: createCollaborationFlushClientFromEnvironment() ?? undefined,
  }).POSTPersist(request, documentId);
});
