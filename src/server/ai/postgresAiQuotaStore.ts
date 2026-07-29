import type { Pool, PoolClient, QueryResultRow } from "pg";
import { AiDomainError, type AiErrorCode } from "./aiErrors";
import type { AiRunStatus } from "./aiTypes";
import { mapRun, type AiRun } from "./postgresAiRunStore";

export type AiQuotaSubjectType = "user" | "workspace";

export interface AiQuotaUsage {
  inputTokens: number;
  outputTokens: number;
  reservedTokens: number;
}

export interface ReserveAiQuotaInput {
  now?: number;
  runId: string;
  tokens: number;
  userLimit: number;
  workspaceLimit: number;
}

export interface SettleAiQuotaInput {
  errorCode?: AiErrorCode;
  finishedAt?: number;
  inputTokens: number;
  outputTokens: number;
  runId: string;
  status: Extract<AiRunStatus, "succeeded" | "cancelled" | "failed">;
}

export interface AiQuotaStore {
  releaseExpired(now?: number, limit?: number): Promise<number>;
  remainingUserTokens(userId: string, limit: number, usageDate?: string): Promise<number>;
  reserve(input: ReserveAiQuotaInput): Promise<void>;
  settle(input: SettleAiQuotaInput): Promise<AiRun>;
  usage(
    subjectType: AiQuotaSubjectType,
    subjectId: string,
    usageDate?: string,
  ): Promise<AiQuotaUsage>;
}

const TERMINAL_STATUSES = new Set<AiRunStatus>([
  "succeeded",
  "cancelled",
  "failed",
]);

export class PostgresAiQuotaStore implements AiQuotaStore {
  constructor(private readonly pool: Pool) {}

  async reserve(input: ReserveAiQuotaInput) {
    assertTokenCount(input.tokens);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const run = await lockRun(client, input.runId);
      if (TERMINAL_STATUSES.has(run.status)) {
        await client.query("COMMIT");
        return;
      }
      if (run.reservedTokens > 0) {
        if (run.reservedTokens !== input.tokens) {
          throw new AiDomainError("source_changed");
        }
        await client.query("COMMIT");
        return;
      }

      const usageDate = utcDate(run.startedAt);
      await ensureUsage(client, usageDate, "user", run.userId, input.now ?? Date.now());
      await ensureUsage(
        client,
        usageDate,
        "workspace",
        run.workspaceId,
        input.now ?? Date.now(),
      );
      const userUsage = await lockUsage(client, usageDate, "user", run.userId);
      const workspaceUsage = await lockUsage(
        client,
        usageDate,
        "workspace",
        run.workspaceId,
      );
      assertWithinLimit(userUsage, input.tokens, input.userLimit);
      assertWithinLimit(workspaceUsage, input.tokens, input.workspaceLimit);

      await addReservation(client, usageDate, "user", run.userId, input.tokens, input.now);
      await addReservation(
        client,
        usageDate,
        "workspace",
        run.workspaceId,
        input.tokens,
        input.now,
      );
      await client.query(
        "UPDATE ai_generation_runs SET reserved_tokens = $2 WHERE id = $1",
        [run.id, input.tokens],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async settle(input: SettleAiQuotaInput) {
    assertTokenCount(input.inputTokens);
    assertTokenCount(input.outputTokens);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const run = await lockRun(client, input.runId);
      if (!TERMINAL_STATUSES.has(run.status)) {
        await settleLockedRun(client, run, input);
      }
      const settled = await lockRun(client, input.runId);
      await client.query("COMMIT");
      return settled;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseExpired(now = Date.now(), limit = 100) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error("AI quota cleanup limit must be a positive integer");
    }
    let released = 0;
    while (released < limit && await this.releaseNextExpired(now)) {
      released += 1;
    }
    return released;
  }

  private async releaseNextExpired(now: number) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT * FROM ai_generation_runs
         WHERE status IN ('reserved', 'running') AND expires_at <= $1
         ORDER BY expires_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [now],
      );
      const row = result.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return false;
      }
      await settleLockedRun(client, mapRun(row), {
        finishedAt: now,
        inputTokens: 0,
        outputTokens: 0,
        runId: String(row.id),
        status: "cancelled",
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async usage(
    subjectType: AiQuotaSubjectType,
    subjectId: string,
    usageDate = utcDate(Date.now()),
  ) {
    const result = await this.pool.query(
      `SELECT reserved_tokens, input_tokens, output_tokens
       FROM ai_usage_daily
       WHERE usage_date = $1 AND subject_type = $2 AND subject_id = $3`,
      [usageDate, subjectType, subjectId],
    );
    return result.rows[0] ? mapUsage(result.rows[0]) : zeroUsage();
  }

  async remainingUserTokens(
    userId: string,
    limit: number,
    usageDate = utcDate(Date.now()),
  ) {
    const usage = await this.usage("user", userId, usageDate);
    return Math.max(
      0,
      limit - usage.reservedTokens - usage.inputTokens - usage.outputTokens,
    );
  }
}

async function lockRun(client: PoolClient, runId: string) {
  const result = await client.query(
    "SELECT * FROM ai_generation_runs WHERE id = $1 FOR UPDATE",
    [runId],
  );
  if (!result.rows[0]) throw new AiDomainError("resource_not_found");
  return mapRun(result.rows[0]);
}

async function ensureUsage(
  client: PoolClient,
  usageDate: string,
  subjectType: AiQuotaSubjectType,
  subjectId: string,
  now: number,
) {
  await client.query(
    `INSERT INTO ai_usage_daily
       (usage_date, subject_type, subject_id, reserved_tokens,
        input_tokens, output_tokens, updated_at)
     VALUES ($1, $2, $3, 0, 0, 0, $4)
     ON CONFLICT (usage_date, subject_type, subject_id) DO NOTHING`,
    [usageDate, subjectType, subjectId, now],
  );
}

async function lockUsage(
  client: PoolClient,
  usageDate: string,
  subjectType: AiQuotaSubjectType,
  subjectId: string,
) {
  const result = await client.query(
    `SELECT reserved_tokens, input_tokens, output_tokens
     FROM ai_usage_daily
     WHERE usage_date = $1 AND subject_type = $2 AND subject_id = $3
     FOR UPDATE`,
    [usageDate, subjectType, subjectId],
  );
  if (!result.rows[0]) throw new AiDomainError("provider_unavailable");
  return mapUsage(result.rows[0]);
}

async function addReservation(
  client: PoolClient,
  usageDate: string,
  subjectType: AiQuotaSubjectType,
  subjectId: string,
  tokens: number,
  now = Date.now(),
) {
  await client.query(
    `UPDATE ai_usage_daily
     SET reserved_tokens = reserved_tokens + $4, updated_at = $5
     WHERE usage_date = $1 AND subject_type = $2 AND subject_id = $3`,
    [usageDate, subjectType, subjectId, tokens, now],
  );
}

async function settleLockedRun(
  client: PoolClient,
  run: AiRun,
  input: SettleAiQuotaInput,
) {
  if (run.reservedTokens > 0) {
    const usageDate = utcDate(run.startedAt);
    for (const [subjectType, subjectId] of [
      ["user", run.userId],
      ["workspace", run.workspaceId],
    ] as const) {
      await client.query(
        `UPDATE ai_usage_daily
         SET reserved_tokens = reserved_tokens - $4,
             input_tokens = input_tokens + $5,
             output_tokens = output_tokens + $6,
             updated_at = $7
         WHERE usage_date = $1 AND subject_type = $2 AND subject_id = $3`,
        [
          usageDate,
          subjectType,
          subjectId,
          run.reservedTokens,
          input.inputTokens,
          input.outputTokens,
          input.finishedAt ?? Date.now(),
        ],
      );
    }
  }
  await client.query(
    `UPDATE ai_generation_runs
     SET status = $2, reserved_tokens = 0, input_tokens = $3,
         output_tokens = $4, error_code = $5, finished_at = $6
     WHERE id = $1`,
    [
      run.id,
      input.status,
      input.inputTokens,
      input.outputTokens,
      input.errorCode ?? null,
      input.finishedAt ?? Date.now(),
    ],
  );
}

function assertWithinLimit(usage: AiQuotaUsage, tokens: number, limit: number) {
  assertTokenCount(limit);
  const consumed = usage.reservedTokens + usage.inputTokens + usage.outputTokens;
  if (consumed + tokens > limit) throw new AiDomainError("quota_exhausted");
}

function assertTokenCount(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("AI token count must be a non-negative safe integer");
  }
}

function mapUsage(row: QueryResultRow): AiQuotaUsage {
  return {
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    reservedTokens: Number(row.reserved_tokens),
  };
}

function zeroUsage(): AiQuotaUsage {
  return { inputTokens: 0, outputTokens: 0, reservedTokens: 0 };
}

function utcDate(now: number) {
  return new Date(now).toISOString().slice(0, 10);
}
