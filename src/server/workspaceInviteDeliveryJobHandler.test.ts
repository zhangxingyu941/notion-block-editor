import type { Pool, PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgMemPool } from "../test/pgMemDatabase";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";
import type { BackgroundJob } from "./backgroundJobQueue";
import { migrateDatabase } from "./database/migrations";
import { WorkspaceInviteDeliveryJobHandler } from "./workspaceInviteDeliveryJobHandler";
import {
  WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
  type WorkspaceInviteDeliveryJobPayload,
} from "./workspaceInviteDeliveryJobs";
import { WorkspaceInviteTokenService } from "./workspaceInviteTokens";

describe("WorkspaceInviteDeliveryJobHandler", () => {
  const rawToken = "raw-token";
  let cipher: BackgroundJobPayloadCipher;
  let handler: WorkspaceInviteDeliveryJobHandler;
  let job: BackgroundJob<WorkspaceInviteDeliveryJobPayload>;
  let mailer: { send: ReturnType<typeof vi.fn> };
  let now: number;
  let pool: Pool;
  let tokenService: WorkspaceInviteTokenService;

  beforeEach(async () => {
    now = 1_000;
    pool = createPgMemPool();
    await migrateDatabase(pool);
    cipher = new BackgroundJobPayloadCipher(
      "workspace-invite-handler-test-secret-at-least-32-bytes",
    );
    tokenService = new WorkspaceInviteTokenService(
      "workspace-invite-handler-test-secret-at-least-32-bytes",
    );
    mailer = { send: vi.fn().mockResolvedValue(undefined) };
    await seedInvite(pool, tokenService.hashRawToken(rawToken));
    job = deliveryJob(cipher, tokenService.hashRawToken(rawToken));
    handler = new WorkspaceInviteDeliveryJobHandler({
      appUrl: "https://nexus.example",
      cipher,
      mailer,
      now: () => now,
      pool,
      tokenService,
    });
  });

  afterEach(async () => {
    await pool.end();
  });

  it("sends the current invitation once and marks it sent", async () => {
    await expect(handler.execute(job)).resolves.toEqual({ status: "succeeded" });
    expect(mailer.send).toHaveBeenCalledWith(expect.objectContaining({
      email: "member@example.com",
      messageId: expect.stringContaining("job-1"),
      url: expect.stringContaining("#token=raw-token"),
    }));
    await expect(inviteDelivery(pool)).resolves.toMatchObject({
      delivery_status: "sent",
      last_sent_at: now,
    });

    await handler.execute(job);
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it.each(["revoked", "expired", "accepted", "declined"] as const)(
    "cancels a %s invitation without sending",
    async (status) => {
      await pool.query("UPDATE workspace_invites SET status = $1 WHERE id = 'invite-1'", [status]);
      await expect(handler.execute(job)).resolves.toEqual({ status: "cancelled" });
      expect(mailer.send).not.toHaveBeenCalled();
    },
  );

  it("marks only the matching token failed in the queue finalizer", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await handler.finalizeFailure(client, job);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    await expect(inviteDelivery(pool)).resolves.toMatchObject({
      delivery_status: "failed",
    });
  });

  it("cancels a task whose token was rotated", async () => {
    await pool.query("UPDATE workspace_invites SET token_hash = $1 WHERE id = 'invite-1'", ["replacement-hash"]);

    await expect(handler.execute(job)).resolves.toEqual({ status: "cancelled" });
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it("keeps delivery pending after a retryable SMTP failure", async () => {
    mailer.send.mockRejectedValueOnce(new Error("SMTP unavailable"));

    await expect(handler.execute(job)).rejects.toMatchObject({
      code: "workspace_invite_smtp_failed",
      retryable: true,
    });
    await expect(inviteDelivery(pool)).resolves.toMatchObject({
      delivery_status: "pending",
      last_delivery_attempt_at: now,
    });
  });

  it("rejects tampered ciphertext permanently without leaking the token", async () => {
    const tampered = {
      ...job,
      payload: {
        ...job.payload,
        encryptedToken: {
          ...job.payload.encryptedToken,
          tag: "invalid-tag",
        },
      },
    };

    const result = handler.execute(tampered);
    await expect(result).rejects.toMatchObject({
      code: "invalid_workspace_invite_delivery_payload",
      retryable: false,
    });
    await expect(result).rejects.not.toThrow(/raw-token|member@example\.com/);
  });
});

function deliveryJob(
  cipher: BackgroundJobPayloadCipher,
  expectedTokenHash: string,
): BackgroundJob<WorkspaceInviteDeliveryJobPayload> {
  return {
    attempts: 1,
    availableAt: 1_000,
    completedAt: null,
    createdAt: 1_000,
    dedupeKey: "workspace-invite.delivery:invite-1:hash",
    id: "job-1",
    lastErrorCode: null,
    leaseExpiresAt: 61_000,
    lockedBy: "worker-1",
    maxAttempts: 5,
    payload: {
      encryptedToken: cipher.encrypt("raw-token", {
        jobId: "job-1",
        type: WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
      }),
      expectedTokenHash,
      inviteId: "invite-1",
      workspaceId: "workspace-1",
    },
    status: "running",
    type: WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
    updatedAt: 1_000,
  };
}

async function inviteDelivery(pool: Pool) {
  const result = await pool.query(
    `SELECT delivery_status, last_delivery_attempt_at, last_sent_at
     FROM workspace_invites WHERE id = 'invite-1'`,
  );
  return result.rows[0];
}

async function seedInvite(pool: Pool, tokenHash: string) {
  await pool.query(
    "INSERT INTO app_users (id, email, display_name, created_at) VALUES ('owner-1', 'owner@example.com', 'Owner', 1000)",
  );
  await pool.query(
    "INSERT INTO editor_workspaces (id, name, updated_at, created_at) VALUES ('workspace-1', 'Product', 1000, 1000)",
  );
  await pool.query(
    "INSERT INTO workspace_invites (id, workspace_id, email, role, token_hash, status, delivery_status, invited_by, created_at, updated_at, expires_at) VALUES ('invite-1', 'workspace-1', 'member@example.com', 'viewer', $1, 'pending', 'pending', 'owner-1', 1000, 1000, 90000)",
    [tokenHash],
  );
}
