import { NextResponse } from "next/server";
import { createPostgresServices } from "@/server/applicationServices";
import { createCollaborationDocumentWriterFromEnvironment } from "@/server/collaborationDocumentWriter";
import { hasDatabaseConfiguration } from "@/server/database/pool";
import { withApiObservability } from "@/server/httpObservability";
import { createDocumentHistoryRouteHandlers } from "./handlers";

interface DocumentHistoryRouteContext {
  params: Promise<{ documentId: string; workspaceId: string }>;
}

function unavailableResponse() {
  return NextResponse.json({ error: "历史版本需要启用 PostgreSQL 模式" }, { status: 503 });
}

export const GET = withApiObservability("/api/workspaces/[workspaceId]/history/[documentId]", async (
  request: Request,
  context: DocumentHistoryRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { documentId, workspaceId } = await context.params;
  const services = createPostgresServices();
  return createDocumentHistoryRouteHandlers({
    authStore: services.authStore,
    documentAuthorization: services.documentAuthorization,
    documentStore: services.documentStore,
  }).GET(
    request,
    workspaceId,
    documentId,
  );
});

export const POST = withApiObservability("/api/workspaces/[workspaceId]/history/[documentId]", async (
  request: Request,
  context: DocumentHistoryRouteContext,
) => {
  if (!hasDatabaseConfiguration()) return unavailableResponse();
  const { documentId, workspaceId } = await context.params;
  const services = createPostgresServices();
  return createDocumentHistoryRouteHandlers({
    authStore: services.authStore,
    documentAuthorization: services.documentAuthorization,
    documentStore: services.documentStore,
    documentWriter: createCollaborationDocumentWriterFromEnvironment(),
  }).POST(
    request,
    workspaceId,
    documentId,
  );
});
