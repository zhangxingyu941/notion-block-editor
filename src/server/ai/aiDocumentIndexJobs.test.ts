import { describe, expect, it, vi } from "vitest";
import {
  AI_DOCUMENT_INDEX_JOB_TYPE,
  AiDocumentIndexJobProducer,
} from "./aiDocumentIndexJobs";

describe("AiDocumentIndexJobProducer", () => {
  it("uses one dedupe key per workspace document and carries the newest revision", async () => {
    const enqueue = vi.fn().mockResolvedValue({ id: "job-1" });
    const jobs = new AiDocumentIndexJobProducer({
      idFactory: () => "job-1",
      now: () => 1_000,
      queue: { enqueue },
    });

    await jobs.enqueue({} as never, {
      documentId: "document-1",
      revision: 7,
      userId: "user-1",
      workspaceId: "workspace-1",
    });

    expect(enqueue).toHaveBeenCalledWith(expect.anything(), {
      availableAt: 1_000,
      dedupeKey: "ai.document-index:workspace-1:document-1",
      id: "job-1",
      maxAttempts: 5,
      payload: {
        documentId: "document-1",
        revision: 7,
        userId: "user-1",
        workspaceId: "workspace-1",
      },
      type: AI_DOCUMENT_INDEX_JOB_TYPE,
    });
  });
});
