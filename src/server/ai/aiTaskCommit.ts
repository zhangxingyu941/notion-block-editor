import { randomUUID } from "node:crypto";
import type { EditorDocument } from "../../features/editor/model/block";
import { getCollaborationRoomName } from "../../features/editor/collaboration/yjsWorkspaceMapping";
import type { CollaborationDocumentWriter } from "../collaborationDocumentWriter";
import {
  createBlock,
  insertBlockAfter,
  touchDocument,
} from "../../features/editor/model/documentBlockOperations";
import type { WorkspaceMemberSummary } from "../../shared/workspaceMembers";
import type { DocumentAccess } from "../../shared/documentAccess";
import type { DocumentAuthorizationService } from "../documentAuthorization";
import {
  DocumentRevisionConflictError,
  type DocumentSnapshot,
  type PostgresDocumentStore,
} from "../postgresDocumentStore";
import type { PostgresWorkspaceMemberStore } from "../postgresWorkspaceMemberStore";
import { AiDomainError } from "./aiErrors";
import {
  isAiTaskSource,
  readVerifiedTaskSource,
  validateTaskResult,
  type AiTaskCandidate,
  type AiTaskSource,
} from "./aiTaskExtraction";

export interface AiTaskCommitRequest {
  documentId: string;
  documentRevision: number;
  idempotencyKey: string;
  source: AiTaskSource;
  tasks: AiTaskCandidate[];
}

interface AiTaskCommitDocuments {
  findWriteRequestResponse: PostgresDocumentStore["findWriteRequestResponse"];
  loadDocument: PostgresDocumentStore["loadDocument"];
  recordWriteRequest: PostgresDocumentStore["recordWriteRequest"];
  saveDocument: PostgresDocumentStore["saveDocument"];
}

interface AiTaskCommitDependencies {
  authorization: Pick<DocumentAuthorizationService, "requireWorkspaceDocumentAction">;
  blockIdFactory?: () => string;
  documentWriter?: CollaborationDocumentWriter | null;
  documents: AiTaskCommitDocuments;
  members: Pick<PostgresWorkspaceMemberStore, "listMembers">;
  now?: () => number;
}

const IDENTIFIER_MAX_LENGTH = 256;
const IDEMPOTENCY_KEY_MAX_LENGTH = 256;

export function parseAiTaskCommitRequest(
  payload: unknown,
  idempotencyKey: string,
): AiTaskCommitRequest {
  if (!isValidIdentifier(idempotencyKey, IDEMPOTENCY_KEY_MAX_LENGTH) || !isRecord(payload)
    || !hasOnlyKeys(payload, ["documentId", "documentRevision", "source", "tasks"])
    || !isValidIdentifier(payload.documentId)
    || !isNonNegativeSafeInteger(payload.documentRevision)
    || !isAiTaskSource(payload.source)
    || !Array.isArray(payload.tasks)) {
    throw new AiDomainError("invalid_model_output");
  }

  return {
    documentId: payload.documentId,
    documentRevision: payload.documentRevision,
    idempotencyKey,
    source: payload.source,
    tasks: payload.tasks as AiTaskCandidate[],
  };
}

export class AiTaskCommitService {
  private readonly blockIdFactory: () => string;
  private readonly now: () => number;

  constructor(private readonly dependencies: AiTaskCommitDependencies) {
    this.blockIdFactory = dependencies.blockIdFactory ?? (() => `block-${randomUUID()}`);
    this.now = dependencies.now ?? Date.now;
  }

  async commit(
    request: AiTaskCommitRequest,
    actor: { id: string },
    workspaceId: string,
  ): Promise<DocumentSnapshot> {
    const access = await this.dependencies.authorization.requireWorkspaceDocumentAction(
      actor.id,
      workspaceId,
      request.documentId,
      "write",
    );

    if (this.dependencies.documentWriter) {
      return this.commitViaCollaboration(request, actor, access);
    }

    return this.commitViaOcc(request, actor, access);
  }

  private async commitViaCollaboration(
    request: AiTaskCommitRequest,
    actor: { id: string },
    access: DocumentAccess,
  ): Promise<DocumentSnapshot> {
    const existing = await this.dependencies.documents.findWriteRequestResponse(
      access.workspaceId,
      access.documentId,
      request.idempotencyKey,
    );
    if (existing) {
      return existing;
    }

    const snapshot = await this.dependencies.documents.loadDocument(actor.id, access.publicId);
    if (snapshot.revision !== request.documentRevision) {
      throw new AiDomainError("source_changed");
    }

    readVerifiedTaskSource(snapshot.document.blocks, request.source);
    const members = await this.dependencies.members.listMembers(actor.id, access.workspaceId);
    const tasks = validateTaskResult({ tasks: request.tasks }, members);
    if (tasks.length === 0) throw new AiDomainError("invalid_model_output");

    const document = materializeTasks(
      snapshot.document,
      request.source,
      tasks,
      new Map(members.map((member) => [member.id, member])),
      this.now,
      this.blockIdFactory,
    );

    const roomName = getCollaborationRoomName(access.workspaceId, access.documentId);
    let result;
    try {
      result = await this.dependencies.documentWriter!.applyDocumentToRoom(roomName, document);
    } catch (error) {
      throw new AiDomainError("provider_unavailable", { cause: error });
    }
    if (!result) {
      throw new AiDomainError("provider_unavailable");
    }

    const response: DocumentSnapshot = {
      access,
      document: { ...document, updatedAt: result.updatedAt },
      revision: result.revision,
    };
    try {
      await this.dependencies.documents.recordWriteRequest(
        access.workspaceId,
        access.documentId,
        request.idempotencyKey,
        result.revision,
        response,
        result.updatedAt,
      );
    } catch {
      // 幂等记录失败不阻断已成功的 apply；最坏情况是重放时多一次 source_changed
    }
    return response;
  }

  private async commitViaOcc(
    request: AiTaskCommitRequest,
    actor: { id: string },
    access: DocumentAccess,
  ): Promise<DocumentSnapshot> {
    const snapshot = await this.dependencies.documents.loadDocument(actor.id, access.publicId);
    if (snapshot.revision !== request.documentRevision) {
      return this.replayOrRejectStaleRequest(actor.id, access.publicId, snapshot.document, request);
    }

    readVerifiedTaskSource(snapshot.document.blocks, request.source);
    const members = await this.dependencies.members.listMembers(actor.id, access.workspaceId);
    const tasks = validateTaskResult({ tasks: request.tasks }, members);
    if (tasks.length === 0) throw new AiDomainError("invalid_model_output");

    const document = materializeTasks(
      snapshot.document,
      request.source,
      tasks,
      new Map(members.map((member) => [member.id, member])),
      this.now,
      this.blockIdFactory,
    );
    try {
      return await this.dependencies.documents.saveDocument(
        actor.id,
        access.publicId,
        document,
        request.documentRevision,
        request.idempotencyKey,
      );
    } catch (error) {
      if (error instanceof DocumentRevisionConflictError) {
        throw new AiDomainError("source_changed", { cause: error });
      }
      throw error;
    }
  }

  private async replayOrRejectStaleRequest(
    actorId: string,
    publicId: string,
    currentDocument: EditorDocument,
    request: AiTaskCommitRequest,
  ) {
    try {
      return await this.dependencies.documents.saveDocument(
        actorId,
        publicId,
        currentDocument,
        request.documentRevision,
        request.idempotencyKey,
      );
    } catch (error) {
      if (error instanceof DocumentRevisionConflictError) {
        throw new AiDomainError("source_changed", { cause: error });
      }
      throw error;
    }
  }
}

function materializeTasks(
  document: EditorDocument,
  source: AiTaskSource,
  tasks: AiTaskCandidate[],
  members: Map<string, WorkspaceMemberSummary>,
  now: () => number,
  nextBlockId: () => string,
) {
  if (source.kind === "document") {
    const timestamp = now();
    const blocks = [
      ...document.blocks,
      ...tasks.map((task) => createTodoBlock(task, members, timestamp, nextBlockId())),
    ];
    return touchDocument(document, blocks, timestamp);
  }

  let nextDocument = document;
  let anchorBlockId = source.blockId;
  for (const task of tasks) {
    const timestamp = now();
    const blockId = nextBlockId();
    const inserted = insertBlockAfter(nextDocument, anchorBlockId, timestamp, blockId, "todo");
    const insertedBlock = inserted.blocks.find((block) => block.id === blockId);
    if (!insertedBlock) throw new AiDomainError("provider_unavailable");
    const todo = {
      ...createTodoBlock(task, members, timestamp, blockId),
      parentId: insertedBlock.parentId,
    };
    nextDocument = {
      ...inserted,
      blocks: inserted.blocks.map((block) => block.id === blockId ? todo : block),
    };
    anchorBlockId = blockId;
  }
  return nextDocument;
}

function createTodoBlock(
  task: AiTaskCandidate,
  members: Map<string, WorkspaceMemberSummary>,
  now: number,
  blockId: string,
) {
  return {
    ...createBlock("todo", now, task.title, blockId),
    assignee: task.assigneeId ? members.get(task.assigneeId)?.displayName ?? "" : "",
    dueDate: task.dueDate ?? "",
    status: "todo" as const,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: string[]) {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isValidIdentifier(value: unknown, maxLength = IDENTIFIER_MAX_LENGTH): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
