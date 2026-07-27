import type { Pool, PoolClient } from "pg";
import type { BackgroundJobHandler } from "./backgroundJobWorker";
import { PermanentBackgroundJobError, RetryableBackgroundJobError } from "./backgroundJobWorker";
import type { BackgroundJob, BackgroundJobFinalizer } from "./backgroundJobQueue";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";
import { WorkspaceInviteMailConfigurationError, type WorkspaceInviteMailer } from "./workspaceInviteMailer";
import type { WorkspaceInviteDeliveryJobPayload } from "./workspaceInviteDeliveryJobs";
import type { WorkspaceInviteTokenService } from "./workspaceInviteTokens";

export class WorkspaceInviteDeliveryJobHandler implements BackgroundJobHandler {
  readonly finalizeFailure: BackgroundJobFinalizer = async (client, job) => {
    const payload = deliveryIdentifiers(job.payload);
    if (!payload) return;
    const now = this.now();
    await client.query(
      `UPDATE workspace_invites
       SET delivery_status = 'failed',
           last_delivery_attempt_at = $1,
           updated_at = $1
       WHERE id = $2
         AND workspace_id = $3
         AND token_hash = $4
         AND status = 'pending'`,
      [now, payload.inviteId, payload.workspaceId, payload.expectedTokenHash],
    );
  };

  private readonly appUrl: string;
  private readonly cipher: BackgroundJobPayloadCipher;
  private readonly mailer: Pick<WorkspaceInviteMailer, "send">;
  private readonly now: () => number;
  private readonly pool: Pool;
  private readonly tokenService: WorkspaceInviteTokenService;

  constructor(options: {
    appUrl: string;
    cipher: BackgroundJobPayloadCipher;
    mailer: Pick<WorkspaceInviteMailer, "send">;
    now?: () => number;
    pool: Pool;
    tokenService: WorkspaceInviteTokenService;
  }) {
    this.appUrl = options.appUrl.replace(/\/+$/, "");
    this.cipher = options.cipher;
    this.mailer = options.mailer;
    this.now = options.now ?? Date.now;
    this.pool = options.pool;
    this.tokenService = options.tokenService;
  }

  async execute(
    job: BackgroundJob,
  ): Promise<{ status: "cancelled" } | { status: "succeeded" }> {
    const payload = decryptPayload(this.cipher, job);
    if (this.tokenService.hashRawToken(payload.rawToken) !== payload.expectedTokenHash) {
      throw invalidPayloadError();
    }

    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT invites.id, invites.email, invites.role, invites.token_hash,
                invites.status, invites.delivery_status, invites.expires_at,
                workspaces.name AS workspace_name, workspaces.deleted_at,
                inviters.display_name AS inviter_display_name
         FROM workspace_invites invites
         INNER JOIN editor_workspaces workspaces ON workspaces.id = invites.workspace_id
         INNER JOIN app_users inviters ON inviters.id = invites.invited_by
         WHERE invites.id = $1 AND invites.workspace_id = $2
         FOR UPDATE`,
        [payload.inviteId, payload.workspaceId],
      );
      const invite = result.rows[0];
      if (!invite || !isCurrentInvite(invite, payload, this.now())) {
        await client.query("COMMIT");
        committed = true;
        return { status: "cancelled" };
      }
      if (String(invite.delivery_status) === "sent") {
        await client.query("COMMIT");
        committed = true;
        return { status: "succeeded" };
      }

      try {
        await this.mailer.send({
          email: String(invite.email),
          inviterDisplayName: String(invite.inviter_display_name),
          messageId: messageId(job.id, this.appUrl),
          role: invite.role === "editor" ? "editor" : "viewer",
          url: `${this.appUrl}/invitations/accept#token=${encodeURIComponent(payload.rawToken)}`,
          workspaceName: String(invite.workspace_name),
        });
      } catch (error) {
        const now = this.now();
        await client.query(
          `UPDATE workspace_invites
           SET last_delivery_attempt_at = $1, updated_at = $1
           WHERE id = $2 AND token_hash = $3 AND status = 'pending'`,
          [now, payload.inviteId, payload.expectedTokenHash],
        );
        await client.query("COMMIT");
        committed = true;
        if (error instanceof WorkspaceInviteMailConfigurationError) {
          throw new PermanentBackgroundJobError("workspace_invite_mail_unavailable");
        }
        throw new RetryableBackgroundJobError("workspace_invite_smtp_failed");
      }

      const now = this.now();
      await client.query(
        `UPDATE workspace_invites
         SET delivery_status = 'sent',
             last_delivery_attempt_at = $1,
             last_sent_at = $1,
             updated_at = $1
         WHERE id = $2 AND token_hash = $3 AND status = 'pending'`,
        [now, payload.inviteId, payload.expectedTokenHash],
      );
      await client.query("COMMIT");
      committed = true;
      return { status: "succeeded" };
    } catch (error) {
      if (!committed) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

function decryptPayload(
  cipher: BackgroundJobPayloadCipher,
  job: BackgroundJob,
): Omit<WorkspaceInviteDeliveryJobPayload, "encryptedToken"> & { rawToken: string } {
  const payload = deliveryIdentifiers(job.payload);
  if (!payload || !isEncryptedToken(job.payload)) throw invalidPayloadError();
  try {
    return {
      ...payload,
      rawToken: cipher.decrypt(job.payload.encryptedToken, {
        jobId: job.id,
        type: job.type,
      }),
    };
  } catch {
    throw invalidPayloadError();
  }
}

function deliveryIdentifiers(payload: unknown): Omit<WorkspaceInviteDeliveryJobPayload, "encryptedToken"> | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = payload as Record<string, unknown>;
  if (
    typeof candidate.expectedTokenHash !== "string"
    || typeof candidate.inviteId !== "string"
    || typeof candidate.workspaceId !== "string"
  ) {
    return null;
  }
  return {
    expectedTokenHash: candidate.expectedTokenHash,
    inviteId: candidate.inviteId,
    workspaceId: candidate.workspaceId,
  };
}

function isCurrentInvite(
  invite: Record<string, unknown>,
  payload: Omit<WorkspaceInviteDeliveryJobPayload, "encryptedToken">,
  now: number,
) {
  return invite.deleted_at === null
    && String(invite.status) === "pending"
    && Number(invite.expires_at) > now
    && String(invite.token_hash) === payload.expectedTokenHash;
}

function isEncryptedToken(payload: unknown): payload is WorkspaceInviteDeliveryJobPayload {
  if (!payload || typeof payload !== "object") return false;
  const encrypted = (payload as Record<string, unknown>).encryptedToken;
  return Boolean(encrypted && typeof encrypted === "object");
}

function invalidPayloadError() {
  return new PermanentBackgroundJobError("invalid_workspace_invite_delivery_payload");
}

function messageId(jobId: string, appUrl: string) {
  return `<${jobId}@${new URL(appUrl).hostname}>`;
}
