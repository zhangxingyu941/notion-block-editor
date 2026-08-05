import { NextResponse } from "next/server";
import type { EditorDocument } from "../../../features/editor/model/block";
import { getCollaborationRoomName } from "../../../features/editor/collaboration/yjsWorkspaceMapping";
import type { CollaborationFlushClient } from "../../../server/collaborationFlushClient";
import { DocumentNotFoundError } from "../../../server/documentAuthorization";
import {
  DocumentPolicyMemberError,
  DocumentRevisionConflictError,
  type DocumentSnapshot,
} from "../../../server/postgresDocumentStore";
import { getSessionToken } from "../../../server/sessionCookie";
import {
  WorkspacePayloadValidationError,
  parseDocumentPayload,
} from "../../../server/workspacePayload";
import type { DocumentAccess, DocumentAction, DocumentPolicy } from "../../../shared/documentAccess";
import { isDocumentPolicy } from "../../../shared/documentAccess";
import { RichTextValidationError } from "../../../shared/richText";

interface DocumentAuthStore {
  getUserBySessionToken(token: string): Promise<{ id: string } | null>;
}

interface DocumentAuthorization {
  requireUserAction(userId: string, publicId: string, action: DocumentAction): Promise<DocumentAccess>;
}

interface DocumentStore {
  loadDocument(userId: string, publicId: string): Promise<DocumentSnapshot>;
  loadDocumentPolicy(userId: string, publicId: string): Promise<unknown>;
  replaceDocumentPolicy(userId: string, publicId: string, policy: DocumentPolicy): Promise<unknown>;
  saveDocument(
    userId: string,
    publicId: string,
    document: EditorDocument,
    expectedRevision: number,
    requestId: string,
  ): Promise<unknown>;
}

interface DocumentRouteDependencies {
  authStore: DocumentAuthStore;
  documentAuthorization: DocumentAuthorization;
  documentStore: DocumentStore;
  flushClient?: CollaborationFlushClient;
}

export function createDocumentRouteHandlers({
  authStore,
  documentAuthorization,
  documentStore,
  flushClient,
}: DocumentRouteDependencies) {
  return {
    async GET(request: Request, publicId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) {
        return unauthorizedResponse();
      }

      try {
        return NextResponse.json(await documentStore.loadDocument(user.id, publicId));
      } catch (error) {
        return mapDocumentError(error);
      }
    },

    async PUT(request: Request, publicId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) {
        return unauthorizedResponse();
      }

      const payload = await parseJson(request);
      if (payload instanceof NextResponse) return payload;
      const documentValue = payload && typeof payload === "object" && "document" in payload
        ? (payload as { document: unknown }).document
        : undefined;
      const expectedRevision = payload && typeof payload === "object" && "expectedRevision" in payload
        ? (payload as { expectedRevision: unknown }).expectedRevision
        : undefined;
      const requestId = payload && typeof payload === "object" && "requestId" in payload
        ? (payload as { requestId: unknown }).requestId
        : undefined;
      if (!isExpectedRevision(expectedRevision) || !isRequestId(requestId)) {
        return NextResponse.json({ error: "文档保存版本或请求标识无效" }, { status: 400 });
      }
      let document: EditorDocument;
      try {
        document = parseDocumentPayload(documentValue);
      } catch (error) {
        if (error instanceof RichTextValidationError || error instanceof WorkspacePayloadValidationError) {
          return NextResponse.json({ error: error.message }, { status: 400 });
        }
        throw error;
      }

      try {
        return NextResponse.json(await documentStore.saveDocument(
          user.id,
          publicId,
          document,
          expectedRevision,
          requestId,
        ));
      } catch (error) {
        return mapDocumentError(error);
      }
    },

    async POSTPersist(request: Request, publicId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) {
        return unauthorizedResponse();
      }

      let access: DocumentAccess;
      try {
        access = await documentAuthorization.requireUserAction(user.id, publicId, "write");
      } catch (error) {
        return mapDocumentError(error);
      }

      const roomName = getCollaborationRoomName(access.workspaceId, access.documentId);
      if (flushClient) {
        try {
          const flushed = await flushClient.flushRoom(roomName);
          if (flushed) {
            return NextResponse.json(flushed);
          }
        } catch (error) {
          return NextResponse.json(
            {
              code: "collaboration_flush_failed",
              error: error instanceof Error && error.message
                ? error.message
                : "协同服务落库失败",
            },
            { status: 502 },
          );
        }
      }

      try {
        const snapshot = await documentStore.loadDocument(user.id, publicId);
        return NextResponse.json({
          revision: snapshot.revision,
          updatedAt: snapshot.document.updatedAt,
        });
      } catch (error) {
        return mapDocumentError(error);
      }
    },

    async GETPermissions(request: Request, publicId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) {
        return unauthorizedResponse();
      }

      try {
        return NextResponse.json(await documentStore.loadDocumentPolicy(user.id, publicId));
      } catch (error) {
        return mapDocumentError(error);
      }
    },

    async PATCHPermissions(request: Request, publicId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) {
        return unauthorizedResponse();
      }

      const policy = await parseJson(request);
      if (policy instanceof NextResponse) return policy;
      if (!isDocumentPolicy(policy)) {
        return NextResponse.json({ error: "文档权限格式不正确" }, { status: 400 });
      }

      try {
        return NextResponse.json(await documentStore.replaceDocumentPolicy(user.id, publicId, policy));
      } catch (error) {
        return mapDocumentError(error);
      }
    },
  };
}

export function documentServiceUnavailableResponse() {
  return NextResponse.json({ error: "当前未启用 PostgreSQL 模式" }, { status: 503 });
}

async function parseJson(request: Request): Promise<unknown | NextResponse> {
  try {
    return await request.json();
  } catch {
    return NextResponse.json({ error: "请求 JSON 格式不正确" }, { status: 400 });
  }
}

function mapDocumentError(error: unknown): NextResponse {
  if (error instanceof DocumentNotFoundError) {
    return NextResponse.json({ error: "文档不存在或无权访问" }, { status: 404 });
  }
  if (error instanceof DocumentPolicyMemberError) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof DocumentRevisionConflictError) {
    return NextResponse.json({
      code: "document_revision_conflict",
      error: error.message,
      revision: error.current.revision,
      snapshot: error.current,
    }, { status: 409 });
  }
  throw error;
}

function isExpectedRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 128
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function unauthorizedResponse() {
  return NextResponse.json({ error: "请先进入工作区" }, { status: 401 });
}
