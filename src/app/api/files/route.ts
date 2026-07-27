import { createPostgresServices } from "../../../server/applicationServices";
import { hasDatabaseConfiguration } from "../../../server/database/pool";
import { withApiObservability } from "../../../server/httpObservability";
import { createObjectStorage } from "../../../server/objectStorage";
import { createFileRouteHandlers } from "./handlers";

export const POST = withApiObservability("/api/files", async (request: Request) => {
  const objectStorage = createObjectStorage();

  if (hasDatabaseConfiguration()) {
    return createFileRouteHandlers({ ...createPostgresServices(), objectStorage }).POST(request);
  }

  return createFileRouteHandlers({ objectStorage }).POST(request);
});
