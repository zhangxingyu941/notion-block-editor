import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgMemPool } from "../test/pgMemDatabase";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";
import { PostgresBackgroundJobQueue } from "./backgroundJobQueue";
import { migrateDatabase } from "./database/migrations";
import {
  WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
  WorkspaceInviteDeliveryJobProducer,
} from "./workspaceInviteDeliveryJobs";

describe("WorkspaceInviteDeliveryJobProducer", () => {
  let pool: Pool;

  beforeEach(async () => {
    pool = createPgMemPool();
    await migrateDatabase(pool);
  });

  afterEach(async () => {
    await pool.end();
  });

  it("enqueues an encrypted idempotent invite delivery job", async () => {
    let nextId = 0;
    const cipher = new BackgroundJobPayloadCipher(
      "workspace-invite-job-test-secret-at-least-32-bytes",
    );
    const jobs = new WorkspaceInviteDeliveryJobProducer({
      cipher,
      idFactory: () => `background-job-${++nextId}`,
      now: () => 1_000,
      queue: new PostgresBackgroundJobQueue(pool, { now: () => 1_000 }),
    });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const first = await jobs.enqueue(client, {
        inviteId: "invite-1",
        rawToken: "raw-token",
        tokenHash: "token-hash",
        workspaceId: "workspace-1",
      });
      const second = await jobs.enqueue(client, {
        inviteId: "invite-1",
        rawToken: "raw-token",
        tokenHash: "token-hash",
        workspaceId: "workspace-1",
      });
      await client.query("COMMIT");

      expect(second.id).toBe(first.id);
      expect(first).toMatchObject({
        dedupeKey: `${WORKSPACE_INVITE_DELIVERY_JOB_TYPE}:invite-1:token-hash`,
        maxAttempts: 5,
        type: WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
      });
      expect(cipher.decrypt(first.payload.encryptedToken, {
        jobId: first.id,
        type: WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
      })).toBe("raw-token");
      const stored = await pool.query(
        "SELECT payload::text AS payload FROM background_jobs WHERE id = $1",
        [first.id],
      );
      expect(stored.rows[0].payload).not.toContain("raw-token");
    } finally {
      client.release();
    }
  });
});
