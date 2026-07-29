import type { Pool, PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostgresIntegrationContext } from "../test/postgresIntegration";
import {
  PostgresBackgroundJobQueue,
  type EnqueueBackgroundJobInput,
} from "./backgroundJobQueue";

const describeWithPostgres = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeWithPostgres("PostgresBackgroundJobQueue", () => {
  let close: () => Promise<void>;
  let now: number;
  let pool: Pool;
  let queue: PostgresBackgroundJobQueue;

  beforeEach(async () => {
    const context = await createPostgresIntegrationContext();
    close = context.close;
    pool = context.pool;
    now = 1_000;
    queue = new PostgresBackgroundJobQueue(pool, { now: () => now });
    await pool.query(
      "CREATE TABLE background_job_test_markers (job_id TEXT PRIMARY KEY)",
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await close();
  });

  it("deduplicates enqueue and lets only one worker claim a job", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await queue.enqueue(client, jobInput("job-1", "dedupe-1"));
      await queue.enqueue(client, jobInput("job-2", "dedupe-1"));
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const [first, second] = await Promise.all([
      queue.claimNext("worker-a"),
      queue.claimNext("worker-b"),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    await expect(pool.query(
      "SELECT COUNT(*)::int AS count FROM background_jobs",
    )).resolves.toMatchObject({ rows: [{ count: 1 }] });
    await expect(pool.query(
      "SELECT payload FROM background_jobs",
    )).resolves.toMatchObject({ rows: [{ payload: { value: "job-2" } }] });
  });

  it("reclaims an expired lease and finalizes the fifth expired attempt", async () => {
    await enqueue(queue, pool, jobInput("job-lease", "dedupe-lease"));
    const first = await queue.claimNext("worker-a");
    expect(first?.job.attempts).toBe(1);
    now = first!.job.leaseExpiresAt!;

    const reclaimed = await queue.claimNext("worker-b");
    expect(reclaimed).toMatchObject({ disposition: "execute" });

    await pool.query(
      "UPDATE background_jobs SET attempts = max_attempts, "
        + "lease_expires_at = $1 WHERE id = $2",
      [now, reclaimed!.job.id],
    );

    const exhausted = await queue.claimNext("worker-c");
    expect(exhausted).toMatchObject({ disposition: "finalize-expired-lease" });
    expect(exhausted!.job.attempts).toBe(5);
  });

  it("completes and cancels only a job owned by the worker", async () => {
    const completed = await enqueueAndClaim(queue, pool, "job-complete", "worker-a");
    await queue.complete(completed.job.id, "worker-a");
    const cancelled = await enqueueAndClaim(queue, pool, "job-cancel", "worker-a");
    await queue.cancel(cancelled.job.id, "worker-a");

    await expect(jobStatuses(pool)).resolves.toMatchObject({
      "job-cancel": "cancelled",
      "job-complete": "succeeded",
    });
    await expect(queue.complete(cancelled.job.id, "worker-b"))
      .rejects.toThrow("background_job_lease_lost");
  });

  it("retries at the confirmed delay and fails permanently with its finalizer", async () => {
    const claimed = await enqueueAndClaim(queue, pool, "job-retry", "worker-a");
    await expect(queue.fail(claimed.job.id, "worker-a", {
      code: "temporary",
      retryable: true,
      summary: "Temporary background job failure",
    })).resolves.toBe("retrying");
    await expect(storedJob(pool, claimed.job.id)).resolves.toMatchObject({
      available_at: now + 5_000,
      status: "pending",
    });

    now += 5_000;
    const retried = await queue.claimNext("worker-a");
    const finalizer = vi.fn(async (client: PoolClient) => {
      await client.query(
        "INSERT INTO background_job_test_markers (job_id) VALUES ($1)",
        [retried!.job.id],
      );
    });
    await expect(queue.fail(retried!.job.id, "worker-a", {
      code: "permanent",
      retryable: false,
      summary: "Permanent background job failure",
    }, finalizer)).resolves.toBe("failed");

    expect(finalizer).toHaveBeenCalledOnce();
    await expect(pool.query(
      "SELECT job_id FROM background_job_test_markers",
    )).resolves.toMatchObject({ rows: [{ job_id: retried!.job.id }] });
  });

  it("rolls back both finalizer and failed status when finalization fails", async () => {
    const claimed = await enqueueAndClaim(queue, pool, "job-finalizer", "worker-a");

    await expect(queue.fail(claimed.job.id, "worker-a", {
      code: "permanent",
      retryable: false,
      summary: "Permanent background job failure",
    }, async (client) => {
      await client.query(
        "INSERT INTO background_job_test_markers (job_id) VALUES ($1)",
        [claimed.job.id],
      );
      throw new Error("finalizer failed");
    })).rejects.toThrow("finalizer failed");

    await expect(storedJob(pool, claimed.job.id))
      .resolves.toMatchObject({ status: "running" });
    await expect(pool.query(
      "SELECT job_id FROM background_job_test_markers",
    )).resolves.toMatchObject({ rows: [] });
  });

  it("deletes only expired terminal jobs within the batch limit", async () => {
    await seedTerminalJobs(pool, now);
    now += 31 * 24 * 60 * 60_000;

    await expect(queue.cleanup(2)).resolves.toBe(2);
    await expect(pool.query(
      "SELECT COUNT(*)::int AS count FROM background_jobs",
    )).resolves.toMatchObject({ rows: [{ count: 1 }] });
  });
});

function jobInput(id: string, dedupeKey: string): EnqueueBackgroundJobInput {
  return {
    dedupeKey,
    id,
    maxAttempts: 5,
    payload: { value: id },
    type: "test",
  };
}

async function enqueue(
  queue: PostgresBackgroundJobQueue,
  pool: Pool,
  input: EnqueueBackgroundJobInput,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await queue.enqueue(client, input);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function enqueueAndClaim(
  queue: PostgresBackgroundJobQueue,
  pool: Pool,
  id: string,
  workerId: string,
) {
  await enqueue(queue, pool, jobInput(id, "dedupe-" + id));
  const claim = await queue.claimNext(workerId);
  if (!claim) throw new Error("Expected a claimed job");
  return claim;
}

async function storedJob(pool: Pool, id: string) {
  const result = await pool.query(
    "SELECT status, available_at, attempts FROM background_jobs WHERE id = $1",
    [id],
  );
  return {
    ...result.rows[0],
    attempts: Number(result.rows[0].attempts),
    available_at: Number(result.rows[0].available_at),
  };
}

async function jobStatuses(pool: Pool) {
  const result = await pool.query(
    "SELECT id, status FROM background_jobs ORDER BY id",
  );
  return Object.fromEntries(
    result.rows.map((row) => [String(row.id), String(row.status)]),
  );
}

async function seedTerminalJobs(pool: Pool, completedAt: number) {
  for (const [id, status] of [
    ["terminal-success", "succeeded"],
    ["terminal-cancel", "cancelled"],
    ["terminal-failed", "failed"],
  ] as const) {
    await pool.query(
      "INSERT INTO background_jobs "
        + "(id, type, payload, dedupe_key, status, attempts, max_attempts, "
        + "available_at, created_at, updated_at, completed_at) "
        + "VALUES ($1, 'test', '{}', $2, $3, 1, 5, $4, $4, $4, $4)",
      [id, "dedupe-" + id, status, completedAt],
    );
  }
}
