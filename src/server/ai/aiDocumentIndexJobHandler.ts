import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  RetryableBackgroundJobError,
  type BackgroundJobHandler,
} from "../backgroundJobWorker";
import type { BackgroundJob } from "../backgroundJobQueue";
import type { AiOrchestrator } from "./aiOrchestrator";
import {
  hashAiDocumentChunk,
  normalizeEmbedding,
  projectAiDocumentChunks,
} from "./aiDocumentIndex";
import {
  AiDocumentIndexJobProducer,
  type AiDocumentIndexJobPayload,
} from "./aiDocumentIndexJobs";
import type { PostgresAiDocumentIndexStore } from "./postgresAiDocumentIndexStore";
import type { PostgresDocumentStore } from "../postgresDocumentStore";

interface AiDocumentIndexJobHandlerDependencies {
  documents: Pick<PostgresDocumentStore, "loadWorkspaceDocumentForIndex">;
  embeddingModel: string;
  indexJobs: Pick<AiDocumentIndexJobProducer, "enqueue">;
  indexStore: Pick<
    PostgresAiDocumentIndexStore,
    "listStaleDocuments" | "replaceCurrentRevision"
  >;
  orchestrator: Pick<AiOrchestrator, "embed">;
  pool: Pool;
}

export class AiDocumentIndexJobHandler implements BackgroundJobHandler {
  constructor(private readonly dependencies: AiDocumentIndexJobHandlerDependencies) {}

  async execute(job: BackgroundJob): Promise<{ status: "succeeded" }> {
    const payload = parsePayload(job.payload);
    const snapshot = await this.dependencies.documents.loadWorkspaceDocumentForIndex(
      payload.workspaceId,
      payload.documentId,
    );
    if (!snapshot) return { status: "succeeded" };
    if (snapshot.revision !== payload.revision) {
      throw new RetryableBackgroundJobError("document_revision_changed");
    }

    const chunks = projectAiDocumentChunks(snapshot.document);
    const vectors = chunks.length === 0
      ? []
      : (await this.dependencies.orchestrator.embed({
        idempotencyKey: `index:${job.id}:${job.attempts}`,
        operation: "index",
        requestHash: requestHash(payload, chunks.map((chunk) => hashAiDocumentChunk(chunk.text))),
        sourceDocumentId: payload.documentId,
        texts: chunks.map((chunk) => chunk.text),
        userId: payload.userId,
        workspaceId: payload.workspaceId,
      }, new AbortController().signal)).vectors;

    if (vectors.length !== chunks.length) {
      throw new RetryableBackgroundJobError("invalid_embedding_result");
    }
    const replaced = await this.dependencies.indexStore.replaceCurrentRevision({
      documentId: payload.documentId,
      documentRevision: payload.revision,
      embeddingModel: this.dependencies.embeddingModel,
      entries: chunks.map((chunk, index) => ({
        blockId: chunk.blockId,
        chunkOrder: chunk.chunkOrder,
        contentHash: hashAiDocumentChunk(chunk.text),
        documentId: payload.documentId,
        documentRevision: payload.revision,
        embedding: normalizeEmbedding(vectors[index]),
        embeddingModel: this.dependencies.embeddingModel,
        endCodePoint: chunk.endCodePoint,
        startCodePoint: chunk.startCodePoint,
        workspaceId: payload.workspaceId,
      })),
      workspaceId: payload.workspaceId,
    });
    if (!replaced) throw new RetryableBackgroundJobError("document_revision_changed");
    return { status: "succeeded" };
  }

  async enqueueStaleDocuments(): Promise<void> {
    const stale = await this.dependencies.indexStore.listStaleDocuments(
      this.dependencies.embeddingModel,
    );
    if (stale.length === 0) return;

    const client = await this.dependencies.pool.connect();
    try {
      await client.query("BEGIN");
      for (const document of stale) {
        await this.dependencies.indexJobs.enqueue(client, document);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

function parsePayload(value: unknown): AiDocumentIndexJobPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RetryableBackgroundJobError("invalid_index_job_payload");
  }
  const payload = value as Record<string, unknown>;
  if (typeof payload.documentId !== "string" || !payload.documentId
    || typeof payload.revision !== "number" || !Number.isSafeInteger(payload.revision)
    || payload.revision < 0
    || typeof payload.userId !== "string" || !payload.userId
    || typeof payload.workspaceId !== "string" || !payload.workspaceId) {
    throw new RetryableBackgroundJobError("invalid_index_job_payload");
  }
  return {
    documentId: payload.documentId,
    revision: payload.revision,
    userId: payload.userId,
    workspaceId: payload.workspaceId,
  };
}

function requestHash(payload: AiDocumentIndexJobPayload, chunkHashes: string[]) {
  return createHash("sha256").update(JSON.stringify({
    chunkHashes,
    documentId: payload.documentId,
    revision: payload.revision,
    workspaceId: payload.workspaceId,
  })).digest("hex");
}
