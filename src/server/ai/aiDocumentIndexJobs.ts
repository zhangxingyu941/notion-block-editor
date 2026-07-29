import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { BackgroundJob, PostgresBackgroundJobQueue } from "../backgroundJobQueue";

export const AI_DOCUMENT_INDEX_JOB_TYPE = "ai.document-index";

export interface AiDocumentIndexJobPayload {
  documentId: string;
  revision: number;
  userId: string;
  workspaceId: string;
}

interface AiDocumentIndexJobProducerOptions {
  idFactory?: () => string;
  now?: () => number;
  queue: Pick<PostgresBackgroundJobQueue, "enqueue">;
}

export class AiDocumentIndexJobProducer {
  private readonly idFactory: () => string;
  private readonly now: () => number;
  private readonly queue: Pick<PostgresBackgroundJobQueue, "enqueue">;

  constructor(options: AiDocumentIndexJobProducerOptions) {
    this.idFactory = options.idFactory ?? (() => `background-job-${randomUUID()}`);
    this.now = options.now ?? Date.now;
    this.queue = options.queue;
  }

  enqueue(
    client: PoolClient,
    payload: AiDocumentIndexJobPayload,
  ): Promise<BackgroundJob<AiDocumentIndexJobPayload>> {
    return this.queue.enqueue(client, {
      availableAt: this.now(),
      dedupeKey: `${AI_DOCUMENT_INDEX_JOB_TYPE}:${payload.workspaceId}:${payload.documentId}`,
      id: this.idFactory(),
      maxAttempts: 5,
      payload,
      type: AI_DOCUMENT_INDEX_JOB_TYPE,
    });
  }
}
