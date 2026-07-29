import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgMemTestDatabase } from "../../test/pgMemDatabase";
import { migrateDatabase } from "../database/migrations";
import { PostgresAiQuotaStore } from "./postgresAiQuotaStore";
import { PostgresAiRunStore } from "./postgresAiRunStore";

const usageDate = "2026-07-29";
const usageNow = Date.UTC(2026, 6, 29, 12);

describe("PostgresAiQuotaStore", () => {
  let pool: Pool;
  let quota: PostgresAiQuotaStore;
  let runs: PostgresAiRunStore;

  beforeEach(async () => {
    pool = createPgMemTestDatabase({ noAstCoverageCheck: true }).pool;
    await migrateDatabase(pool);
    quota = new PostgresAiQuotaStore(pool);
    runs = new PostgresAiRunStore(pool);
  });

  afterEach(async () => {
    await pool.end();
  });

  it("reserves and settles user and workspace usage exactly once", async () => {
    await createRun(runs, "run-1", "key-1");

    await quota.reserve(reservation("run-1", 100));
    await quota.reserve(reservation("run-1", 100));
    await quota.settle({
      finishedAt: usageNow + 3_000,
      inputTokens: 30,
      outputTokens: 20,
      runId: "run-1",
      status: "succeeded",
    });
    await quota.settle({
      finishedAt: usageNow + 3_000,
      inputTokens: 30,
      outputTokens: 20,
      runId: "run-1",
      status: "succeeded",
    });

    await expect(quota.usage("user", "user-1", usageDate)).resolves.toEqual({
      inputTokens: 30,
      outputTokens: 20,
      reservedTokens: 0,
    });
    await expect(quota.usage("workspace", "workspace-1", usageDate)).resolves.toEqual({
      inputTokens: 30,
      outputTokens: 20,
      reservedTokens: 0,
    });
    await expect(runs.getOwnedRun("user-1", "run-1")).resolves.toMatchObject({
      finishedAt: usageNow + 3_000,
      inputTokens: 30,
      outputTokens: 20,
      reservedTokens: 0,
      status: "succeeded",
    });
  });

  it("rolls back both subjects when either daily limit is exhausted", async () => {
    await createRun(runs, "run-1", "key-1");
    await createRun(runs, "run-2", "key-2");
    await quota.reserve(reservation("run-1", 70));

    await expect(quota.reserve(reservation("run-2", 40)))
      .rejects.toMatchObject({ code: "quota_exhausted" });

    await expect(quota.usage("user", "user-1", usageDate)).resolves.toMatchObject({
      reservedTokens: 70,
    });
    await expect(quota.usage("workspace", "workspace-1", usageDate)).resolves.toMatchObject({
      reservedTokens: 70,
    });
    await expect(runs.getOwnedRun("user-1", "run-2")).resolves.toMatchObject({
      reservedTokens: 0,
      status: "reserved",
    });
  });

  it("charges confirmed usage and records a stable failure code", async () => {
    await createRun(runs, "run-failed", "key-failed");
    await quota.reserve(reservation("run-failed", 100));

    await quota.settle({
      errorCode: "provider_unavailable",
      finishedAt: usageNow + 3_000,
      inputTokens: 3,
      outputTokens: 2,
      runId: "run-failed",
      status: "failed",
    });

    await expect(runs.getOwnedRun("user-1", "run-failed")).resolves.toMatchObject({
      errorCode: "provider_unavailable",
      inputTokens: 3,
      outputTokens: 2,
      status: "failed",
    });
  });

  it("releases expired reservations without charging tokens", async () => {
    await createRun(runs, "run-expired", "key-expired");
    await quota.reserve(reservation("run-expired", 20));

    await expect(quota.releaseExpired(usageNow + 3_000, 50)).resolves.toBe(1);

    await expect(quota.usage("user", "user-1", usageDate)).resolves.toEqual({
      inputTokens: 0,
      outputTokens: 0,
      reservedTokens: 0,
    });
    await expect(runs.getOwnedRun("user-1", "run-expired")).resolves.toMatchObject({
      finishedAt: usageNow + 3_000,
      reservedTokens: 0,
      status: "cancelled",
    });
  });

  it("skips rows locked by another quota cleanup worker", async () => {
    const client = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("SELECT * FROM ai_generation_runs")) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const cleanup = new PostgresAiQuotaStore({
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool);

    await cleanup.releaseExpired(usageNow, 10);

    const select = client.query.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => sql.includes("SELECT * FROM ai_generation_runs"));
    expect(select).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("uses a separate transaction for each expired run in the batch", async () => {
    let connectionIndex = 0;
    const connect = vi.fn().mockImplementation(async () => {
      connectionIndex += 1;
      const row = {
        error_code: null,
        expires_at: usageNow - 1,
        finished_at: null,
        id: `expired-run-${connectionIndex}`,
        input_tokens: 0,
        model_id: "chat-test",
        operation: "rewrite",
        output_tokens: 0,
        request_hash: `request-${connectionIndex}`,
        reserved_tokens: 0,
        source_block_id: null,
        source_document_id: null,
        started_at: usageNow - 2_000,
        status: "running",
        user_id: `user-${connectionIndex}`,
        workspace_id: "workspace-shared",
      };
      return {
        query: vi.fn().mockImplementation((sql: string) => ({
          rows: sql.includes("SELECT * FROM ai_generation_runs") ? [row] : [],
        })),
        release: vi.fn(),
      };
    });
    const cleanup = new PostgresAiQuotaStore({ connect } as unknown as Pool);

    await expect(cleanup.releaseExpired(usageNow, 2)).resolves.toBe(2);

    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("reports remaining settled plus reserved user quota", async () => {
    await createRun(runs, "run-remaining", "key-remaining");
    await quota.reserve(reservation("run-remaining", 35));

    await expect(quota.remainingUserTokens(
      "user-1",
      100,
      usageDate,
    )).resolves.toBe(65);
  });
});

function reservation(runId: string, tokens: number) {
  return {
    now: usageNow,
    runId,
    tokens,
    userLimit: 100,
    workspaceLimit: 100,
  };
}

async function createRun(
  store: PostgresAiRunStore,
  runId: string,
  idempotencyKey: string,
) {
  await store.createRun({
    expiresAt: usageNow + 2_000,
    idempotencyKey,
    modelId: "chat-test",
    operation: "rewrite",
    requestHash: `request-${runId}`,
    runId,
    startedAt: usageNow,
    userId: "user-1",
    workspaceId: "workspace-1",
  });
}
