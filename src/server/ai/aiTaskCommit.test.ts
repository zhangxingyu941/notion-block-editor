import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { AiTaskCommitService, parseAiTaskCommitRequest } from "./aiTaskCommit";
import { AiDomainError } from "./aiErrors";
import type { DocumentSnapshot } from "../postgresDocumentStore";

const access = {
  accessMode: "workspace" as const,
  canManage: true,
  canRead: true,
  canWrite: true,
  documentId: "document-1",
  publicId: "public-document-1",
  role: "owner" as const,
  source: "workspace-owner" as const,
  workspaceId: "workspace-1",
};

const baseDocument = {
  blocks: [
    {
      assignee: "",
      checked: false,
      children: [],
      comments: [],
      content: "源段落",
      createdAt: 1000,
      data: null,
      dueDate: "",
      headingLevel: 1,
      id: "block-source",
      parentId: null,
      richText: null,
      status: "unset",
      type: "paragraph",
      updatedAt: 1000,
    },
  ],
  id: "document-1",
  title: "AI 任务文档",
  updatedAt: 1000,
};

function documentHashForBaseDocument() {
  const projection = JSON.stringify(["block-source", "paragraph", "源段落"]);
  return createHash("sha256").update(projection).digest("hex");
}

function snapshot(revision: number): DocumentSnapshot {
  return {
    access,
    document: { ...baseDocument, updatedAt: 1000 },
    revision,
  } as unknown as DocumentSnapshot;
}

function createDependencies(overrides: Partial<{
  documentWriter: { applyDocumentToRoom: ReturnType<typeof vi.fn> } | null;
  findWriteRequestResponse: ReturnType<typeof vi.fn>;
  loadDocument: ReturnType<typeof vi.fn>;
  recordWriteRequest: ReturnType<typeof vi.fn>;
  saveDocument: ReturnType<typeof vi.fn>;
}> = {}) {
  return {
    authorization: {
      requireWorkspaceDocumentAction: vi.fn().mockResolvedValue(access),
    },
    documentWriter: overrides.documentWriter ?? null,
    documents: {
      findWriteRequestResponse: overrides.findWriteRequestResponse ?? vi.fn().mockResolvedValue(null),
      loadDocument: overrides.loadDocument ?? vi.fn().mockResolvedValue(snapshot(3)),
      recordWriteRequest: overrides.recordWriteRequest ?? vi.fn().mockResolvedValue(undefined),
      saveDocument: overrides.saveDocument ?? vi.fn(),
    },
    members: {
      listMembers: vi.fn().mockResolvedValue([{ id: "user-1", displayName: "张三", role: "editor" }]),
    },
    now: () => 2000,
    blockIdFactory: () => "block-todo-new",
  };
}

function createRequest(): ReturnType<typeof parseAiTaskCommitRequest> {
  return parseAiTaskCommitRequest(
    {
      documentId: "document-1",
      documentRevision: 3,
      source: { documentHash: documentHashForBaseDocument(), kind: "document" },
      tasks: [{ title: "新任务", assigneeId: null, dueDate: null }],
    },
    "idempotency-key-1",
  );
}

describe("AiTaskCommitService collaboration route", () => {
  it("applies the document through the collaboration writer when configured", async () => {
    const applyDocumentToRoom = vi.fn().mockResolvedValue({ revision: 4, updatedAt: 2000 });
    const dependencies = createDependencies({
      documentWriter: { applyDocumentToRoom },
    });
    const service = new AiTaskCommitService(dependencies);

    const result = await service.commit(createRequest(), { id: "actor-1" }, "workspace-1");

    expect(applyDocumentToRoom).toHaveBeenCalledWith(
      "workspace:workspace-1:document:document-1",
      expect.objectContaining({ id: "document-1", updatedAt: 2000 }),
    );
    expect(result.revision).toBe(4);
    expect(result.document.updatedAt).toBe(2000);
    expect(dependencies.documents.recordWriteRequest).toHaveBeenCalledWith(
      "workspace-1",
      "document-1",
      "idempotency-key-1",
      4,
      expect.objectContaining({ revision: 4 }),
      2000,
    );
    expect(dependencies.documents.saveDocument).not.toHaveBeenCalled();
  });

  it("returns the stored response when the idempotency key was already recorded", async () => {
    const applyDocumentToRoom = vi.fn();
    const stored: DocumentSnapshot = {
      access,
      document: { ...baseDocument, updatedAt: 2500 },
      revision: 7,
    } as unknown as DocumentSnapshot;
    const dependencies = createDependencies({
      documentWriter: { applyDocumentToRoom },
      findWriteRequestResponse: vi.fn().mockResolvedValue(stored),
    });
    const service = new AiTaskCommitService(dependencies);

    const result = await service.commit(createRequest(), { id: "actor-1" }, "workspace-1");

    expect(result).toBe(stored);
    expect(applyDocumentToRoom).not.toHaveBeenCalled();
    expect(dependencies.documents.loadDocument).not.toHaveBeenCalled();
  });

  it("throws source_changed when the baseline revision is stale", async () => {
    const applyDocumentToRoom = vi.fn();
    const dependencies = createDependencies({
      documentWriter: { applyDocumentToRoom },
      loadDocument: vi.fn().mockResolvedValue(snapshot(8)),
    });
    const service = new AiTaskCommitService(dependencies);

    await expect(
      service.commit(createRequest(), { id: "actor-1" }, "workspace-1"),
    ).rejects.toMatchObject({ name: "AiDomainError" });
    expect(applyDocumentToRoom).not.toHaveBeenCalled();
  });

  it("falls back to OCC saveDocument when no writer is configured", async () => {
    const dependencies = createDependencies({
      saveDocument: vi.fn().mockResolvedValue(snapshot(4)),
    });
    const service = new AiTaskCommitService(dependencies);

    const result = await service.commit(createRequest(), { id: "actor-1" }, "workspace-1");

    expect(dependencies.documents.saveDocument).toHaveBeenCalledWith(
      "actor-1",
      "public-document-1",
      expect.objectContaining({ id: "document-1" }),
      3,
      "idempotency-key-1",
    );
    expect(result.revision).toBe(4);
  });

  it("maps an apply failure to provider_unavailable", async () => {
    const applyDocumentToRoom = vi.fn().mockRejectedValue(new Error("collab down"));
    const dependencies = createDependencies({
      documentWriter: { applyDocumentToRoom },
    });
    const service = new AiTaskCommitService(dependencies);

    await expect(
      service.commit(createRequest(), { id: "actor-1" }, "workspace-1"),
    ).rejects.toMatchObject({ name: "AiDomainError" });
  });
});
