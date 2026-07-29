import type { Pool, PoolClient } from "pg";

const BACKGROUND_JOB_RETRY_DELAYS = [
  5_000,
  30_000,
  120_000,
  600_000,
] as const;

const DEFAULT_LEASE_MS = 60_000;
const MAX_CLEANUP_BATCH_SIZE = 100;
const SUCCESSFUL_JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;
const FAILED_JOB_RETENTION_MS = 30 * 24 * 60 * 60_000;

export type BackgroundJobStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface BackgroundJob<TPayload = unknown> {
  attempts: number;
  availableAt: number;
  completedAt: number | null;
  createdAt: number;
  dedupeKey: string;
  id: string;
  lastErrorCode: string | null;
  leaseExpiresAt: number | null;
  lockedBy: string | null;
  maxAttempts: number;
  payload: TPayload;
  status: BackgroundJobStatus;
  type: string;
  updatedAt: number;
}

export interface BackgroundJobClaim {
  disposition: "execute" | "finalize-expired-lease";
  job: BackgroundJob;
}

export interface EnqueueBackgroundJobInput<
  TPayload = Record<string, unknown>,
> {
  availableAt?: number;
  dedupeKey: string;
  id: string;
  maxAttempts: number;
  payload: TPayload;
  type: string;
}

export type BackgroundJobFinalizer = (
  client: PoolClient,
  job: BackgroundJob,
) => Promise<void>;

interface BackgroundJobRow {
  attempts: number;
  available_at: number;
  completed_at: number | null;
  created_at: number;
  dedupe_key: string;
  finalize_expired_lease?: boolean;
  id: string;
  last_error_code: string | null;
  lease_expires_at: number | null;
  locked_by: string | null;
  max_attempts: number;
  payload: unknown;
  status: BackgroundJobStatus;
  type: string;
  updated_at: number;
}

interface BackgroundJobQueueOptions {
  leaseMs?: number;
  now?: () => number;
}

export function backgroundJobRetryDelay(attempts: number) {
  const index = Math.min(
    Math.max(Math.trunc(attempts), 1) - 1,
    BACKGROUND_JOB_RETRY_DELAYS.length - 1,
  );
  return BACKGROUND_JOB_RETRY_DELAYS[index];
}

export function sanitizeBackgroundJobError(_error: unknown) {
  return {
    code: "background_job_failed",
    summary: "Background job execution failed",
  } as const;
}

export class PostgresBackgroundJobQueue {
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly pool: Pool;

  constructor(pool: Pool, options: BackgroundJobQueueOptions = {}) {
    this.pool = pool;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  async countByStatus(): Promise<Record<BackgroundJobStatus, number>> {
    const result = await this.pool.query<{
      count: number | string;
      status: BackgroundJobStatus;
    }>(
      "SELECT status, COUNT(*)::int AS count "
        + "FROM background_jobs GROUP BY status",
    );
    const counts: Record<BackgroundJobStatus, number> = {
      cancelled: 0,
      failed: 0,
      pending: 0,
      running: 0,
      succeeded: 0,
    };
    for (const row of result.rows) {
      counts[row.status] = Number(row.count);
    }
    return counts;
  }

  async enqueue<TPayload>(
    client: PoolClient,
    input: EnqueueBackgroundJobInput<TPayload>,
  ): Promise<BackgroundJob<TPayload>> {
    const now = this.now();
    const result = await client.query<BackgroundJobRow>(
      `INSERT INTO background_jobs (
         id, type, payload, dedupe_key, status, attempts, max_attempts,
         available_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'pending', 0, $5, $6, $7, $7)
       ON CONFLICT (dedupe_key) DO UPDATE
       SET payload = EXCLUDED.payload,
           max_attempts = EXCLUDED.max_attempts,
           available_at = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.available_at
             ELSE EXCLUDED.available_at
           END,
           status = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.status
             ELSE 'pending'
           END,
           attempts = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.attempts
             ELSE 0
           END,
           locked_by = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.locked_by
             ELSE NULL
           END,
           lease_expires_at = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.lease_expires_at
             ELSE NULL
           END,
           last_error_code = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.last_error_code
             ELSE NULL
           END,
           last_error_summary = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.last_error_summary
             ELSE NULL
           END,
           completed_at = CASE
             WHEN background_jobs.status = 'running' THEN background_jobs.completed_at
             ELSE NULL
           END,
           updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        input.id,
        input.type,
        input.payload,
        input.dedupeKey,
        input.maxAttempts,
        input.availableAt ?? now,
        now,
      ],
    );

    return backgroundJobFromRow<TPayload>(result.rows[0]);
  }

  async claimNext(workerId: string): Promise<BackgroundJobClaim | null> {
    const now = this.now();
    const result = await this.pool.query<BackgroundJobRow>(
      `WITH candidate AS (
         SELECT id, status AS previous_status, attempts AS previous_attempts,
                max_attempts
         FROM background_jobs
         WHERE (status = 'pending' AND available_at <= $1 AND attempts < max_attempts)
            OR (status = 'running' AND lease_expires_at <= $1)
         ORDER BY available_at, created_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE background_jobs AS job
       SET status = 'running',
           attempts = CASE
             WHEN candidate.previous_status = 'pending' THEN job.attempts + 1
             WHEN job.attempts < job.max_attempts THEN job.attempts + 1
             ELSE job.attempts
           END,
           locked_by = $2,
           lease_expires_at = $3,
           updated_at = $1
       FROM candidate
       WHERE job.id = candidate.id
       RETURNING job.*,
         (candidate.previous_status = 'running'
          AND candidate.previous_attempts >= candidate.max_attempts)
           AS finalize_expired_lease`,
      [now, workerId, now + this.leaseMs],
    );
    const row = result.rows[0];
    if (!row) return null;

    return {
      disposition: row.finalize_expired_lease
        ? "finalize-expired-lease"
        : "execute",
      job: backgroundJobFromRow(row),
    };
  }

  async complete(jobId: string, workerId: string): Promise<void> {
    await this.finish(jobId, workerId, "succeeded");
  }

  async cancel(jobId: string, workerId: string): Promise<void> {
    await this.finish(jobId, workerId, "cancelled");
  }

  async fail(
    jobId: string,
    workerId: string,
    error: { code: string; retryable: boolean; summary: string },
    finalizer?: BackgroundJobFinalizer,
  ): Promise<"failed" | "retrying"> {
    const client = await this.pool.connect();
    let inTransaction = false;
    try {
      await client.query("BEGIN");
      inTransaction = true;
      const now = this.now();
      const claimed = await client.query<BackgroundJobRow>(
        `SELECT *
         FROM background_jobs
         WHERE id = $1
           AND status = 'running'
           AND locked_by = $2
           AND lease_expires_at > $3
         FOR UPDATE`,
        [jobId, workerId, now],
      );
      const row = claimed.rows[0];
      if (!row) throw new Error("background_job_lease_lost");

      const job = backgroundJobFromRow(row);
      const details = storedErrorDetails(error);
      if (error.retryable && job.attempts < job.maxAttempts) {
        await client.query(
          `UPDATE background_jobs
           SET status = 'pending',
               available_at = $1,
               locked_by = NULL,
               lease_expires_at = NULL,
               last_error_code = $2,
               last_error_summary = $3,
               updated_at = $4
           WHERE id = $5`,
          [
            now + backgroundJobRetryDelay(job.attempts),
            details.code,
            details.summary,
            now,
            job.id,
          ],
        );
        await client.query("COMMIT");
        inTransaction = false;
        return "retrying";
      }

      await finalizer?.(client, job);
      await client.query(
        `UPDATE background_jobs
         SET status = 'failed',
             locked_by = NULL,
             lease_expires_at = NULL,
             last_error_code = $1,
             last_error_summary = $2,
             updated_at = $3,
             completed_at = $3
         WHERE id = $4`,
        [details.code, details.summary, now, job.id],
      );
      await client.query("COMMIT");
      inTransaction = false;
      return "failed";
    } catch (failure) {
      if (inTransaction) await client.query("ROLLBACK");
      throw failure;
    } finally {
      client.release();
    }
  }

  async cleanup(limit = MAX_CLEANUP_BATCH_SIZE): Promise<number> {
    const batchSize = Math.min(
      Math.max(Math.trunc(limit), 1),
      MAX_CLEANUP_BATCH_SIZE,
    );
    const now = this.now();
    const result = await this.pool.query<{ id: string }>(
      `WITH expired AS (
         SELECT id
         FROM background_jobs
         WHERE (status IN ('succeeded', 'cancelled') AND completed_at <= $1)
            OR (status = 'failed' AND completed_at <= $2)
         ORDER BY completed_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT $3
       )
       DELETE FROM background_jobs AS job
       USING expired
       WHERE job.id = expired.id
       RETURNING job.id`,
      [
        now - SUCCESSFUL_JOB_RETENTION_MS,
        now - FAILED_JOB_RETENTION_MS,
        batchSize,
      ],
    );
    return result.rowCount ?? 0;
  }

  private async finish(
    jobId: string,
    workerId: string,
    status: "succeeded" | "cancelled",
  ) {
    const now = this.now();
    const result = await this.pool.query<{ id: string }>(
      `UPDATE background_jobs
       SET status = $1,
           locked_by = NULL,
           lease_expires_at = NULL,
           updated_at = $2,
           completed_at = $2
       WHERE id = $3
         AND status = 'running'
         AND locked_by = $4
         AND lease_expires_at > $2
       RETURNING id`,
      [status, now, jobId, workerId],
    );
    if (result.rowCount !== 1) throw new Error("background_job_lease_lost");
  }
}

function backgroundJobFromRow<TPayload>(row: BackgroundJobRow): BackgroundJob<TPayload> {
  return {
    attempts: Number(row.attempts),
    availableAt: Number(row.available_at),
    completedAt: row.completed_at === null ? null : Number(row.completed_at),
    createdAt: Number(row.created_at),
    dedupeKey: row.dedupe_key,
    id: row.id,
    lastErrorCode: row.last_error_code,
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    lockedBy: row.locked_by,
    maxAttempts: Number(row.max_attempts),
    payload: row.payload as TPayload,
    status: row.status,
    type: row.type,
    updatedAt: Number(row.updated_at),
  };
}

function storedErrorDetails(error: {
  code: string;
  retryable: boolean;
  summary: string;
}) {
  const fallback = sanitizeBackgroundJobError(error);
  return {
    code: /^[a-z0-9_]{1,64}$/.test(error.code) ? error.code : fallback.code,
    summary: fallback.summary,
  };
}
