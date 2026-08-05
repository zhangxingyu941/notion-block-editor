import { NextResponse } from "next/server";
import {
  DocumentNotFoundError,
  type DocumentAuthorizationService,
} from "@/server/documentAuthorization";
import type { DocumentAccess } from "@/shared/documentAccess";
import type { CollaborationDocumentWriter } from "@/server/collaborationDocumentWriter";
import { getCollaborationRoomName } from "@/features/editor/collaboration/yjsWorkspaceMapping";
import type { EditorDocument } from "@/features/editor/model/block";
import type { PostgresAuthStore } from "@/server/postgresAuthStore";
import type { PostgresDocumentStore } from "@/server/postgresDocumentStore";
import {
  WorkspaceNotFoundError,
  WorkspacePermissionError,
} from "@/server/postgresWorkspaceStore";
import { getSessionToken } from "@/server/sessionCookie";

interface DocumentHistoryRouteDependencies {
  authStore: Pick<PostgresAuthStore, "getUserBySessionToken">;
  documentAuthorization: Pick<DocumentAuthorizationService, "requireWorkspaceDocumentAction">;
  documentStore: Pick<
    PostgresDocumentStore,
    "listDocumentVersions" | "prepareRestoredDocument" | "restoreDocumentVersion"
  >;
  documentWriter?: CollaborationDocumentWriter | null;
}

export function createDocumentHistoryRouteHandlers({
  authStore,
  documentAuthorization,
  documentStore,
  documentWriter,
}: DocumentHistoryRouteDependencies) {
  async function authenticate(request: Request) {
    return authStore.getUserBySessionToken(getSessionToken(request));
  }

  return {
    async GET(request: Request, workspaceId: string, documentId: string) {
      const user = await authenticate(request);
      if (!user) return unauthorizedResponse();

      try {
        const access = await documentAuthorization.requireWorkspaceDocumentAction(
          user.id,
          workspaceId,
          documentId,
          "read",
        );
        return NextResponse.json({
          versions: await documentStore.listDocumentVersions(user.id, access.publicId),
        });
      } catch (error) {
        return mapHistoryError(error);
      }
    },

    async POST(request: Request, workspaceId: string, documentId: string) {
      const user = await authenticate(request);
      if (!user) return unauthorizedResponse();

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return NextResponse.json({ error: "请求 JSON 格式不正确" }, { status: 400 });
      }

      const versionId = payload && typeof payload === "object" && "versionId" in payload
        ? (payload as { versionId?: unknown }).versionId
        : null;
      if (typeof versionId !== "string" || !versionId.trim()) {
        return NextResponse.json({ error: "版本标识不正确" }, { status: 400 });
      }

      try {
        const restored = await restoreDocument({
          documentAuthorization,
          documentStore,
          documentWriter,
          userId: user.id,
          workspaceId,
          documentId,
          versionId,
        });
        return NextResponse.json({
          document: restored.document,
          restored: true,
        });
      } catch (error) {
        return mapHistoryError(error);
      }
    },
  };
}

async function restoreDocument(input: {
  documentAuthorization: Pick<DocumentAuthorizationService, "requireWorkspaceDocumentAction">;
  documentStore: Pick<
    PostgresDocumentStore,
    "prepareRestoredDocument" | "restoreDocumentVersion"
  >;
  documentWriter?: CollaborationDocumentWriter | null;
  userId: string;
  workspaceId: string;
  documentId: string;
  versionId: string;
}): Promise<{ document: EditorDocument; access: DocumentAccess }> {
  const access = await input.documentAuthorization.requireWorkspaceDocumentAction(
    input.userId,
    input.workspaceId,
    input.documentId,
    "write",
  );

  if (input.documentWriter) {
    const restored = await input.documentStore.prepareRestoredDocument(
      input.userId,
      access.publicId,
      input.versionId,
    );
    const roomName = getCollaborationRoomName(access.workspaceId, access.documentId);
    const result = await input.documentWriter.applyDocumentToRoom(roomName, restored.document);
    if (result) {
      return {
        access,
        document: { ...restored.document, updatedAt: result.updatedAt },
      };
    }
    // 房间无待落库内容时退回 OCC（罕见：协同服未配置该房间）
  }

  const snapshot = await input.documentStore.restoreDocumentVersion(
    input.userId,
    access.publicId,
    input.versionId,
  );
  return { document: snapshot.document, access: snapshot.access };
}

function unauthorizedResponse() {
  return NextResponse.json({ error: "请先进入工作区" }, { status: 401 });
}

function mapHistoryError(error: unknown) {
  if (error instanceof DocumentNotFoundError) {
    return NextResponse.json({ error: "文档不存在或无权访问" }, { status: 404 });
  }
  if (error instanceof WorkspaceNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  if (error instanceof WorkspacePermissionError) {
    return NextResponse.json({ error: error.message }, { status: 403 });
  }
  if (error instanceof Error && error.message === "文档版本不存在") {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  throw error;
}
