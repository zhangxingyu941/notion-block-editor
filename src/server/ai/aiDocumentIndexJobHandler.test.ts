import { describe, expect, it, vi } from "vitest";
import { AiDocumentIndexJobHandler } from "./aiDocumentIndexJobHandler";

describe("AiDocumentIndexJobHandler", () => {
  it("normalizes embeddings and replaces only the requested current revision", async () => {
    const replaceCurrentRevision = vi.fn().mockResolvedValue(true);
    const handler = new AiDocumentIndexJobHandler({
      documents: {
        loadWorkspaceDocumentForIndex: vi.fn().mockResolvedValue({
          document: documentFixture(),
          revision: 3,
        }),
      },
      embeddingModel: "embedding-test",
      indexJobs: { enqueue: vi.fn() },
      indexStore: { listStaleDocuments: vi.fn(), replaceCurrentRevision },
      orchestrator: {
        embed: vi.fn().mockResolvedValue({
          usage: { inputTokens: 2, outputTokens: 0 },
          vectors: [[3, 4]],
        }),
      },
      pool: {} as never,
    });

    await expect(handler.execute(job())).resolves.toEqual({ status: "succeeded" });
    expect(replaceCurrentRevision).toHaveBeenCalledWith(expect.objectContaining({
      documentRevision: 3,
      entries: [expect.objectContaining({ embedding: [0.6, 0.8] })],
    }));
  });

  it("retries when the authoritative document revision changed", async () => {
    const handler = new AiDocumentIndexJobHandler({
      documents: { loadWorkspaceDocumentForIndex: vi.fn().mockResolvedValue({ document: documentFixture(), revision: 4 }) },
      embeddingModel: "embedding-test",
      indexJobs: { enqueue: vi.fn() },
      indexStore: { listStaleDocuments: vi.fn(), replaceCurrentRevision: vi.fn() },
      orchestrator: { embed: vi.fn() },
      pool: {} as never,
    });

    await expect(handler.execute(job())).rejects.toThrow("document_revision_changed");
  });
});

function job() {
  return {
    attempts: 1,
    availableAt: 1,
    completedAt: null,
    createdAt: 1,
    dedupeKey: "ai.document-index:workspace-1:document-1",
    id: "job-1",
    lastErrorCode: null,
    leaseExpiresAt: 10,
    lockedBy: "worker-1",
    maxAttempts: 5,
    payload: {
      documentId: "document-1",
      revision: 3,
      userId: "user-1",
      workspaceId: "workspace-1",
    },
    status: "running" as const,
    type: "ai.document-index",
    updatedAt: 1,
  };
}

function documentFixture() {
  return {
    blocks: [{
      assignee: "",
      checked: false,
      children: [],
      comments: [],
      content: "发布窗口",
      createdAt: 1,
      data: null,
      dueDate: "",
      headingLevel: 1 as const,
      id: "block-1",
      parentId: null,
      richText: null,
      status: "unset" as const,
      type: "paragraph" as const,
      updatedAt: 1,
    }],
    id: "document-1",
    title: "项目计划",
    updatedAt: 1,
  };
}
