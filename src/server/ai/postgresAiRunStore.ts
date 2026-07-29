import { createHash } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import { AiDomainError, type AiErrorCode } from "./aiErrors";
import type { AiOperation, AiRunStatus } from "./aiTypes";

export interface AiRun {
  errorCode: AiErrorCode | null;
  expiresAt: number;
  finishedAt: number | null;
  id: string;
  inputTokens: number;
  modelId: string;
  operation: AiOperation;
  outputTokens: number;
  requestHash: string;
  reservedTokens: number;
  sourceBlockId: string | null;
  sourceDocumentId: string | null;
  startedAt: number;
  status: AiRunStatus;
  userId: string;
  workspaceId: string;
}

export interface CreateAiRunInput {
  expiresAt: number;
  idempotencyKey: string;
  modelId: string;
  operation: AiOperation;
  requestHash: string;
  runId: string;
  sourceBlockId?: string | null;
  sourceDocumentId?: string | null;
  startedAt: number;
  userId: string;
  workspaceId: string;
}

export interface AiRunStore {
  createRun(input: CreateAiRunInput): Promise<{ created: boolean; run: AiRun }>;
  getOwnedRun(userId: string, runId: string): Promise<AiRun | null>;
  markRunning(runId: string, expiresAt: number): Promise<AiRun>;
}

export class PostgresAiRunStore implements AiRunStore {
  constructor(private readonly pool: Pool) {}

  async createRun(input: CreateAiRunInput) {
    const idempotencyKeyHash = digest(input.idempotencyKey);
    const existingBeforeInsert = await this.findByIdempotencyKey(
      input.userId,
      input.operation,
      idempotencyKeyHash,
    );
    if (existingBeforeInsert) {
      return {
        created: false,
        run: validateReplay(existingBeforeInsert, input),
      };
    }
    const inserted = await this.pool.query(
      `INSERT INTO ai_generation_runs
         (id, user_id, workspace_id, operation, status, model_id,
          idempotency_key_hash, request_hash, source_document_id, source_block_id,
          reserved_tokens, input_tokens, output_tokens, error_code,
          started_at, finished_at, expires_at)
       VALUES
         ($1, $2, $3, $4, 'reserved', $5, $6, $7, $8, $9,
          0, 0, 0, NULL, $10, NULL, $11)
       ON CONFLICT (user_id, operation, idempotency_key_hash) DO NOTHING
       RETURNING *`,
      [
        input.runId,
        input.userId,
        input.workspaceId,
        input.operation,
        input.modelId,
        idempotencyKeyHash,
        input.requestHash,
        input.sourceDocumentId ?? null,
        input.sourceBlockId ?? null,
        input.startedAt,
        input.expiresAt,
      ],
    );
    if (inserted.rowCount === 1 && inserted.rows[0]?.id === input.runId) {
      return { created: true, run: mapRun(inserted.rows[0]) };
    }

    const existing = await this.findByIdempotencyKey(
      input.userId,
      input.operation,
      idempotencyKeyHash,
    );
    if (!existing) throw new AiDomainError("provider_unavailable");
    return { created: false, run: validateReplay(existing, input) };
  }

  async getOwnedRun(userId: string, runId: string) {
    const result = await this.pool.query(
      "SELECT * FROM ai_generation_runs WHERE id = $1 AND user_id = $2",
      [runId, userId],
    );
    return result.rows[0] ? mapRun(result.rows[0]) : null;
  }

  async markRunning(runId: string, expiresAt: number) {
    if (!Number.isSafeInteger(expiresAt)) {
      throw new Error("AI run expiry must be a safe integer");
    }
    const updated = await this.pool.query(
      `UPDATE ai_generation_runs
       SET status = 'running', expires_at = $2
       WHERE id = $1 AND status = 'reserved'
       RETURNING *`,
      [runId, expiresAt],
    );
    if (updated.rows[0]) return mapRun(updated.rows[0]);
    const current = await this.pool.query(
      "SELECT * FROM ai_generation_runs WHERE id = $1",
      [runId],
    );
    if (!current.rows[0]) throw new AiDomainError("resource_not_found");
    return mapRun(current.rows[0]);
  }

  private async findByIdempotencyKey(
    userId: string,
    operation: AiOperation,
    idempotencyKeyHash: string,
  ) {
    const result = await this.pool.query(
      `SELECT * FROM ai_generation_runs
       WHERE user_id = $1 AND operation = $2 AND idempotency_key_hash = $3`,
      [userId, operation, idempotencyKeyHash],
    );
    return result.rows[0] ? mapRun(result.rows[0]) : null;
  }
}

export function mapRun(row: QueryResultRow): AiRun {
  return {
    errorCode: row.error_code ? String(row.error_code) as AiErrorCode : null,
    expiresAt: Number(row.expires_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    id: String(row.id),
    inputTokens: Number(row.input_tokens),
    modelId: String(row.model_id),
    operation: String(row.operation) as AiOperation,
    outputTokens: Number(row.output_tokens),
    requestHash: String(row.request_hash),
    reservedTokens: Number(row.reserved_tokens),
    sourceBlockId: row.source_block_id === null ? null : String(row.source_block_id),
    sourceDocumentId: row.source_document_id === null
      ? null
      : String(row.source_document_id),
    startedAt: Number(row.started_at),
    status: String(row.status) as AiRunStatus,
    userId: String(row.user_id),
    workspaceId: String(row.workspace_id),
  };
}

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validateReplay(run: AiRun, input: CreateAiRunInput) {
  if (run.requestHash !== input.requestHash || run.workspaceId !== input.workspaceId) {
    throw new AiDomainError("source_changed");
  }
  return run;
}
