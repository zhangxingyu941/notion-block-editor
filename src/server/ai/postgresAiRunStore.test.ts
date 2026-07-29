import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgMemPool } from "../../test/pgMemDatabase";
import { migrateDatabase } from "../database/migrations";
import { PostgresAiRunStore } from "./postgresAiRunStore";

describe("PostgresAiRunStore", () => {
  let pool: Pool;
  let store: PostgresAiRunStore;

  beforeEach(async () => {
    pool = createPgMemPool();
    await migrateDatabase(pool);
    store = new PostgresAiRunStore(pool);
  });

  afterEach(async () => {
    await pool.end();
  });

  it("returns an existing run only when the idempotent request hash matches", async () => {
    const input = runInput("run-1", "same-key");

    const first = await store.createRun(input);
    const replay = await store.createRun(input);

    expect(first).toMatchObject({ created: true, run: { id: "run-1", status: "reserved" } });
    expect(replay).toEqual({ created: false, run: first.run });
    await expect(store.createRun({
      ...input,
      requestHash: "different-request-hash",
      runId: "run-must-not-be-created",
    })).rejects.toMatchObject({ code: "source_changed" });
  });

  it("stores only a digest of the idempotency key", async () => {
    await store.createRun(runInput("run-secret", "raw-idempotency-secret"));

    const result = await pool.query(
      "SELECT idempotency_key_hash FROM ai_generation_runs WHERE id = $1",
      ["run-secret"],
    );
    expect(result.rows[0].idempotency_key_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.rows[0].idempotency_key_hash).not.toContain("raw-idempotency-secret");
  });

  it("isolates owned run lookup and permits only reserved to running transition", async () => {
    await store.createRun(runInput("run-owned", "owned-key"));

    await expect(store.getOwnedRun("other-user", "run-owned")).resolves.toBeNull();
    await expect(store.markRunning("run-owned", 3_000)).resolves.toMatchObject({
      expiresAt: 3_000,
      status: "running",
    });
    await expect(store.markRunning("run-owned", 4_000)).resolves.toMatchObject({
      expiresAt: 3_000,
      status: "running",
    });
    await expect(store.getOwnedRun("user-1", "run-owned")).resolves.toMatchObject({
      operation: "rewrite",
      requestHash: "request-hash",
      reservedTokens: 0,
      status: "running",
      userId: "user-1",
      workspaceId: "workspace-1",
    });
  });
});

function runInput(runId: string, idempotencyKey: string) {
  return {
    expiresAt: 2_000,
    idempotencyKey,
    modelId: "chat-test",
    operation: "rewrite" as const,
    requestHash: "request-hash",
    runId,
    sourceBlockId: "block-1",
    sourceDocumentId: "document-1",
    startedAt: 1_000,
    userId: "user-1",
    workspaceId: "workspace-1",
  };
}
