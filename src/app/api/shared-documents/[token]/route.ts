import { createPostgresServices } from "../../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../../server/database/pool";
import { withApiObservability } from "../../../../server/httpObservability";
import {
  createSharedDocumentHandlers,
  sharedServiceUnavailableResponse,
} from "../handlers";

interface SharedDocumentRouteContext {
  params: Promise<{ token: string }>;
}

export const GET = withApiObservability("/api/shared-documents/[token]", async (
  _request: Request,
  context: SharedDocumentRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return sharedServiceUnavailableResponse();
  const { token } = await context.params;
  return createSharedDocumentHandlers({
    documentShareStore: createPostgresServices().documentShareStore,
  }).GET(token);
});
