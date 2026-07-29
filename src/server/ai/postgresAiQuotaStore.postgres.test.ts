import { afterEach, describe, expect, it } from "vitest";
import { createPostgresIntegrationContext } from "../../test/postgresIntegration";
import { PostgresAiQuotaStore } from "./postgresAiQuotaStore";
import { PostgresAiRunStore } from "./postgresAiRunStore";

const describeWithPostgres = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeWithPostgres("PostgresAiQuotaStore PostgreSQL concurrency", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("allows only one concurrent reservation when the shared quota is insufficient", async () => {
    const context = await createPostgresIntegrationContext();
    close = context.close;
    const runs = new PostgresAiRunStore(context.pool);
    const quota = new PostgresAiQuotaStore(context.pool);
    const now = Date.UTC(2026, 6, 29, 12);
    for (const index of [1, 2]) {
      await runs.createRun({
        expiresAt: now + 60_000,
        idempotencyKey: `key-${index}`,
        modelId: "chat-test",
        operation: "rewrite",
        requestHash: `request-${index}`,
        runId: `run-${index}`,
        startedAt: now,
        userId: "user-1",
        workspaceId: "workspace-1",
      });
    }

    const results = await Promise.allSettled([1, 2].map((index) => quota.reserve({
      now,
      runId: `run-${index}`,
      tokens: 70,
      userLimit: 100,
      workspaceLimit: 100,
    })));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await expect(quota.usage("user", "user-1", "2026-07-29"))
      .resolves.toMatchObject({ reservedTokens: 70 });
    await expect(quota.usage("workspace", "workspace-1", "2026-07-29"))
      .resolves.toMatchObject({ reservedTokens: 70 });
  });

  it("lets multiple cleanup workers release different expired reservations", async () => {
    const context = await createPostgresIntegrationContext();
    close = context.close;
    const runs = new PostgresAiRunStore(context.pool);
    const firstWorker = new PostgresAiQuotaStore(context.pool);
    const secondWorker = new PostgresAiQuotaStore(context.pool);
    const now = Date.UTC(2026, 6, 29, 12);
    for (const index of [1, 2, 3, 4]) {
      await runs.createRun({
        expiresAt: now + 1_000,
        idempotencyKey: `cleanup-key-${index}`,
        modelId: "chat-test",
        operation: "rewrite",
        requestHash: `cleanup-request-${index}`,
        runId: `cleanup-run-${index}`,
        startedAt: now,
        userId: "cleanup-user",
        workspaceId: "cleanup-workspace",
      });
      await firstWorker.reserve({
        now,
        runId: `cleanup-run-${index}`,
        tokens: 10,
        userLimit: 100,
        workspaceLimit: 100,
      });
    }

    const released = await Promise.all([
      firstWorker.releaseExpired(now + 2_000, 2),
      secondWorker.releaseExpired(now + 2_000, 2),
    ]);

    expect(released.sort()).toEqual([2, 2]);
    await expect(firstWorker.usage("user", "cleanup-user", "2026-07-29"))
      .resolves.toMatchObject({ reservedTokens: 0 });
    for (const index of [1, 2, 3, 4]) {
      await expect(runs.getOwnedRun("cleanup-user", `cleanup-run-${index}`))
        .resolves.toMatchObject({ status: "cancelled" });
    }
  });
});
