import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  ReceivedWorkspaceInvite,
  WorkspaceInviteRole,
  WorkspaceInviteSummary,
} from "../shared/workspaceInvites";
import { WorkspaceAuditStore } from "./workspaceAuditStore";
import { WorkspaceDomainError } from "./workspaceErrors";
import { WorkspaceInviteTokenService } from "./workspaceInviteTokens";
import type { WorkspaceInviteDeliveryJobProducer } from "./workspaceInviteDeliveryJobs";

const INVITE_DURATION_MS = 24 * 60 * 60_000;
const TERMINAL_HISTORY_DURATION_MS = 30 * 24 * 60 * 60_000;

interface PostgresWorkspaceInviteStoreOptions {
  auditEventIdFactory?: () => string;
  deliveryJobs: Pick<WorkspaceInviteDeliveryJobProducer, "enqueue">;
  idFactory?: () => string;
  now?: () => number;
  tokenService: WorkspaceInviteTokenService;
}

interface LockedWorkspace {
  deletedAt: number | null;
  id: string;
  name: string;
}

interface OwnerAccess {
  displayName: string;
}

interface RecipientInviteInput {
  inviteId: string;
  tokenHash: string | null;
  userEmail: string;
  userId: string;
}

export class PostgresWorkspaceInviteStore {
  private readonly auditStore: WorkspaceAuditStore;
  private readonly deliveryJobs: Pick<WorkspaceInviteDeliveryJobProducer, "enqueue">;
  private readonly idFactory: () => string;
  private readonly now: () => number;
  private readonly tokenService: WorkspaceInviteTokenService;

  constructor(
    private readonly pool: Pool,
    options: PostgresWorkspaceInviteStoreOptions,
  ) {
    this.deliveryJobs = options.deliveryJobs;
    this.idFactory = options.idFactory ?? (() => `invite-${randomUUID()}`);
    this.now = options.now ?? Date.now;
    this.tokenService = options.tokenService;
    this.auditStore = new WorkspaceAuditStore(
      options.auditEventIdFactory ?? (() => `workspace-audit-${randomUUID()}`),
      this.now,
    );
  }

  async createInvite(input: {
    actorUserId: string;
    workspaceId: string;
    email: string;
    role: WorkspaceInviteRole;
  }): Promise<{
    invite: WorkspaceInviteSummary;
    rawToken: string;
    workspaceName: string;
  }> {
    const email = normalizeEmail(input.email);
    const role = validateRole(input.role);
    const rawToken = this.tokenService.createRawToken();
    const tokenHash = this.tokenService.hashRawToken(rawToken);
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      const workspace = await this.lockWorkspace(client, input.workspaceId);
      const actor = await this.requireOwner(client, input.actorUserId, workspace);
      await this.expirePendingInvites(client, workspace);

      const member = await client.query(
        `SELECT members.user_id
         FROM workspace_members members
         INNER JOIN app_users users ON users.id = members.user_id
         WHERE members.workspace_id = $1 AND users.email = $2
         LIMIT 1`,
        [workspace.id, email],
      );
      if (member.rows[0]) {
        throw new WorkspaceDomainError("already_member", "This user is already a workspace member");
      }

      const pending = await client.query(
        `SELECT id
         FROM workspace_invites
         WHERE workspace_id = $1 AND email = $2 AND status = 'pending'
         LIMIT 1`,
        [workspace.id, email],
      );
      if (pending.rows[0]) {
        throw new WorkspaceDomainError("invite_pending", "A pending invitation already exists for this email");
      }

      const now = this.now();
      const inviteId = this.idFactory();
      const expiresAt = now + INVITE_DURATION_MS;
      await client.query(
        `INSERT INTO workspace_invites
         (id, workspace_id, email, role, token_hash, status, delivery_status, invited_by,
          created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', 'pending', $6, $7, $7, $8)`,
        [
          inviteId,
          workspace.id,
          email,
          role,
          tokenHash,
          input.actorUserId,
          now,
          expiresAt,
        ],
      );
      await this.auditStore.write(client, {
        actorUserId: input.actorUserId,
        eventType: "workspace_invite_created",
        metadata: { role },
        targetId: inviteId,
        targetType: "workspace_invite",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      });
      await this.deliveryJobs.enqueue(client, {
        inviteId,
        rawToken,
        tokenHash,
        workspaceId: workspace.id,
      });
      await client.query("COMMIT");

      return {
        invite: {
          createdAt: now,
          deliveryStatus: "pending",
          email,
          expiresAt,
          id: inviteId,
          invitedBy: { displayName: actor.displayName, id: input.actorUserId },
          lastSentAt: null,
          role,
          status: "pending",
          updatedAt: now,
          workspaceId: workspace.id,
        },
        rawToken,
        workspaceName: workspace.name,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async resendInvite(
    actorUserId: string,
    workspaceId: string,
    inviteId: string,
  ): Promise<{
    invite: WorkspaceInviteSummary;
    rawToken: string;
    workspaceName: string;
  }> {
    const rawToken = this.tokenService.createRawToken();
    const tokenHash = this.tokenService.hashRawToken(rawToken);

    return this.mutatePendingInvite(
      actorUserId,
      workspaceId,
      inviteId,
      async (client, workspace, invite) => {
        const now = this.now();
        const id = String(invite.id);
        const lastDeliveryAttemptAt = optionalTimestamp(invite.last_delivery_attempt_at);
        if (
          lastDeliveryAttemptAt !== null
          && now - lastDeliveryAttemptAt < 60_000
        ) {
          throw new WorkspaceDomainError(
            "invite_rate_limited",
            "Please wait before resending this invitation",
            Math.ceil((60_000 - (now - lastDeliveryAttemptAt)) / 1_000),
          );
        }

        const expiresAt = now + INVITE_DURATION_MS;
        await client.query(
          `UPDATE workspace_invites
           SET token_hash = $1, delivery_status = 'pending', expires_at = $2,
               last_delivery_attempt_at = $3, updated_at = $3
           WHERE id = $4`,
          [tokenHash, expiresAt, now, id],
        );
        await this.auditStore.write(client, {
          actorUserId,
          eventType: "workspace_invite_resent",
          metadata: { status: "pending" },
          targetId: id,
          targetType: "workspace_invite",
          workspaceId: workspace.id,
          workspaceName: workspace.name,
        });
        await this.deliveryJobs.enqueue(client, {
          inviteId: id,
          rawToken,
          tokenHash,
          workspaceId: workspace.id,
        });

        return {
          invite: await this.toInviteSummary(client, {
            ...invite,
            delivery_status: "pending",
            expires_at: expiresAt,
            last_delivery_attempt_at: now,
            token_hash: tokenHash,
            updated_at: now,
          }),
          rawToken,
          workspaceName: workspace.name,
        };
      },
    );
  }

  async revokeInvite(
    actorUserId: string,
    workspaceId: string,
    inviteId: string,
  ): Promise<void> {
    await this.mutatePendingInvite(
      actorUserId,
      workspaceId,
      inviteId,
      async (client, workspace, invite) => {
        const now = this.now();
        const id = String(invite.id);
        await client.query(
          `UPDATE workspace_invites
           SET status = 'revoked', revoked_at = $1, updated_at = $1
           WHERE id = $2`,
          [now, id],
        );
        await this.auditStore.write(client, {
          actorUserId,
          eventType: "workspace_invite_revoked",
          metadata: { status: "revoked" },
          targetId: id,
          targetType: "workspace_invite",
          workspaceId: workspace.id,
          workspaceName: workspace.name,
        });
      },
    );
  }

  async resolveRawToken(rawToken: string): Promise<ReceivedWorkspaceInvite> {
    const tokenHash = this.tokenService.hashRawToken(rawToken);
    const client = await this.pool.connect();
    let committed = false;

    try {
      await client.query("BEGIN");
      const matchResult = await client.query(
        `SELECT id, workspace_id
         FROM workspace_invites
         WHERE token_hash = $1
         LIMIT 1`,
        [tokenHash],
      );
      const match = matchResult.rows[0];
      if (!match) {
        throw new WorkspaceDomainError("invite_not_found", "Invitation not found");
      }

      const workspace = await this.lockWorkspace(client, String(match.workspace_id));
      this.requireActiveWorkspaceForToken(workspace);
      await this.expirePendingInvites(client, workspace);
      const invite = await this.lockInvite(client, workspace.id, String(match.id));
      if (String(invite.token_hash) !== tokenHash) {
        throw new WorkspaceDomainError("invite_not_found", "Invitation not found");
      }

      const terminalError = terminalInviteError(String(invite.status));
      if (terminalError) {
        await client.query("COMMIT");
        committed = true;
        throw terminalError;
      }

      const resolved = await this.toReceivedInvite(client, workspace, invite);
      await client.query("COMMIT");
      committed = true;
      return resolved;
    } catch (error) {
      if (!committed) {
        await client.query("ROLLBACK");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async resolveInviteContext(input: RecipientInviteInput): Promise<ReceivedWorkspaceInvite> {
    return this.mutateRecipientInvite(
      input,
      (client, workspace, invite) => this.toReceivedInvite(client, workspace, invite),
    );
  }

  async markDeliveryResult(
    actorUserId: string,
    workspaceId: string,
    inviteId: string,
    expectedRawToken: string,
    deliveryStatus: "sent" | "failed",
  ): Promise<WorkspaceInviteSummary | null> {
    const expectedTokenHash = this.tokenService.hashRawToken(expectedRawToken);

    return this.mutatePendingInvite(
      actorUserId,
      workspaceId,
      inviteId,
      async (client, _workspace, invite) => {
        if (String(invite.token_hash) !== expectedTokenHash) {
          return null;
        }

        const now = this.now();
        const id = String(invite.id);
        const lastSentAt = deliveryStatus === "sent" ? now : invite.last_sent_at;
        const updated = await client.query(
          `UPDATE workspace_invites
           SET delivery_status = $1, last_delivery_attempt_at = $2, last_sent_at = $3,
               updated_at = $2
           WHERE id = $4 AND status = 'pending' AND token_hash = $5
           RETURNING id`,
          [deliveryStatus, now, lastSentAt, id, expectedTokenHash],
        );
        if (!updated.rows[0]) {
          return null;
        }

        return this.toInviteSummary(client, {
          ...invite,
          delivery_status: deliveryStatus,
          last_delivery_attempt_at: now,
          last_sent_at: lastSentAt,
          updated_at: now,
        });
      },
    );
  }

  async listOwnerInvites(
    actorUserId: string,
    workspaceId: string,
  ): Promise<WorkspaceInviteSummary[]> {
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      const workspace = await this.lockWorkspace(client, workspaceId);
      await this.requireOwner(client, actorUserId, workspace);
      await this.expirePendingInvites(client, workspace);

      const result = await client.query(
        `SELECT invites.id, invites.workspace_id, invites.email, invites.role, invites.status,
                invites.delivery_status, invites.created_at, invites.updated_at, invites.expires_at,
                invites.last_sent_at, inviters.id AS invited_by_id,
                inviters.display_name AS invited_by_display_name
         FROM workspace_invites invites
         INNER JOIN app_users inviters ON inviters.id = invites.invited_by
         WHERE invites.workspace_id = $1
           AND (
             invites.status = 'pending'
             OR (
               invites.status IN ('accepted', 'declined', 'revoked', 'expired')
               AND invites.updated_at >= $2
             )
           )
         ORDER BY invites.created_at DESC, invites.id DESC`,
        [workspace.id, this.now() - TERMINAL_HISTORY_DURATION_MS],
      );
      await client.query("COMMIT");

      return result.rows.map(toWorkspaceInviteSummary);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async assertOwnerAccess(actorUserId: string, workspaceId: string): Promise<void> {
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      const workspace = await this.lockWorkspace(client, workspaceId);
      await this.requireOwner(client, actorUserId, workspace);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listReceivedInvites(
    userId: string,
    emailInput: string,
  ): Promise<ReceivedWorkspaceInvite[]> {
    const email = normalizeEmail(emailInput);
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      const userResult = await client.query(
        "SELECT email FROM app_users WHERE id = $1 FOR UPDATE",
        [userId],
      );
      const user = userResult.rows[0];
      if (!user || String(user.email) !== email) {
        throw new WorkspaceDomainError("invite_email_mismatch", "Invitation email does not match this user");
      }

      await this.expirePendingInvitesForEmail(client, email);
      const result = await client.query(
        `SELECT invites.id, invites.workspace_id, workspaces.name AS workspace_name,
                inviters.id AS invited_by_id, inviters.display_name AS invited_by_display_name,
                invites.role, invites.email, invites.expires_at
         FROM workspace_invites invites
         INNER JOIN editor_workspaces workspaces ON workspaces.id = invites.workspace_id
         INNER JOIN app_users inviters ON inviters.id = invites.invited_by
         WHERE invites.email = $1
           AND invites.status = 'pending'
           AND invites.expires_at > $2
           AND workspaces.deleted_at IS NULL
         ORDER BY invites.created_at DESC, invites.id DESC`,
        [email, this.now()],
      );
      await client.query("COMMIT");

      return result.rows.map((row) => ({
        expiresAt: Number(row.expires_at),
        id: String(row.id),
        invitedBy: {
          displayName: String(row.invited_by_display_name),
          id: String(row.invited_by_id),
        },
        maskedEmail: maskEmail(String(row.email)),
        role: row.role as WorkspaceInviteRole,
        workspaceId: String(row.workspace_id),
        workspaceName: String(row.workspace_name),
      }));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async acceptInvite(input: RecipientInviteInput): Promise<{ workspaceId: string }> {
    return this.mutateRecipientInvite(input, async (client, workspace, invite) => {
      const now = this.now();
      await client.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         VALUES ($1, $2, $3, $4)`,
        [workspace.id, input.userId, String(invite.role), now],
      );
      await client.query(
        `INSERT INTO workspace_document_preferences
           (user_id, workspace_id, active_document_id, updated_at)
         VALUES ($1, $2, NULL, $3)`,
        [input.userId, workspace.id, now],
      );
      await client.query(
        `UPDATE workspace_invites
         SET status = 'accepted', accepted_by = $1, accepted_at = $2, updated_at = $2
         WHERE id = $3`,
        [input.userId, now, String(invite.id)],
      );
      await this.auditStore.write(client, {
        actorUserId: input.userId,
        eventType: "workspace_invite_accepted",
        metadata: { role: String(invite.role), status: "accepted" },
        targetId: String(invite.id),
        targetType: "workspace_invite",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      });

      return { workspaceId: workspace.id };
    });
  }

  async declineInvite(input: RecipientInviteInput): Promise<void> {
    await this.mutateRecipientInvite(input, async (client, workspace, invite) => {
      const now = this.now();
      await client.query(
        `UPDATE workspace_invites
         SET status = 'declined', declined_by = $1, declined_at = $2, updated_at = $2
         WHERE id = $3`,
        [input.userId, now, String(invite.id)],
      );
      await this.auditStore.write(client, {
        actorUserId: input.userId,
        eventType: "workspace_invite_declined",
        metadata: { status: "declined" },
        targetId: String(invite.id),
        targetType: "workspace_invite",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      });
    });
  }

  private async mutatePendingInvite<T>(
    actorUserId: string,
    workspaceId: string,
    inviteId: string,
    mutation: (
      client: PoolClient,
      workspace: LockedWorkspace,
      invite: Record<string, unknown>,
    ) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let committed = false;

    try {
      await client.query("BEGIN");
      const workspace = await this.lockWorkspace(client, workspaceId);
      await this.requireOwner(client, actorUserId, workspace);
      await this.expirePendingInvites(client, workspace);
      const invite = await this.lockInvite(client, workspace.id, inviteId);
      const terminalError = terminalInviteError(String(invite.status));
      if (terminalError) {
        await client.query("COMMIT");
        committed = true;
        throw terminalError;
      }

      const result = await mutation(client, workspace, invite);
      await client.query("COMMIT");
      committed = true;
      return result;
    } catch (error) {
      if (!committed) {
        await client.query("ROLLBACK");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async mutateRecipientInvite<T>(
    input: RecipientInviteInput,
    mutation: (
      client: PoolClient,
      workspace: LockedWorkspace,
      invite: Record<string, unknown>,
    ) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let committed = false;
    let expiryApplied = false;

    try {
      await client.query("BEGIN");
      const matchResult = await client.query(
        `SELECT id, workspace_id
         FROM workspace_invites
         WHERE id = $1
         LIMIT 1`,
        [input.inviteId],
      );
      const match = matchResult.rows[0];
      if (!match) {
        throw new WorkspaceDomainError("invite_not_found", "Invitation not found");
      }

      // Lock the workspace first so direct membership grants serialize with invite acceptance.
      const workspace = await this.lockWorkspace(client, String(match.workspace_id));
      let invite = await this.lockInvite(client, workspace.id, String(match.id));
      if (input.tokenHash !== null && String(invite.token_hash) !== input.tokenHash) {
        throw new WorkspaceDomainError("invite_not_found", "Invitation not found");
      }

      await this.requireRecipient(client, input, invite);
      await this.requireActiveWorkspaceForRecipient(client, input.userId, workspace);
      await this.expirePendingInvites(client, workspace);
      expiryApplied = true;
      invite = await this.lockInvite(client, workspace.id, String(match.id));
      const terminalError = terminalInviteError(String(invite.status));
      if (terminalError) {
        throw terminalError;
      }

      const member = await client.query(
        `SELECT user_id
         FROM workspace_members
         WHERE workspace_id = $1 AND user_id = $2
         LIMIT 1`,
        [workspace.id, input.userId],
      );
      if (member.rows[0]) {
        throw new WorkspaceDomainError("already_member", "This user is already a workspace member");
      }

      const result = await mutation(client, workspace, invite);
      await client.query("COMMIT");
      committed = true;
      return result;
    } catch (error) {
      if (!committed) {
        if (expiryApplied && error instanceof WorkspaceDomainError) {
          await client.query("COMMIT");
          committed = true;
        } else {
          await client.query("ROLLBACK");
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async lockWorkspace(client: PoolClient, workspaceId: string): Promise<LockedWorkspace> {
    const result = await client.query(
      `SELECT id, name, deleted_at
       FROM editor_workspaces
       WHERE id = $1
       FOR UPDATE`,
      [workspaceId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new WorkspaceDomainError("workspace_not_found", "Workspace not found");
    }
    return {
      deletedAt: optionalTimestamp(row.deleted_at),
      id: String(row.id),
      name: String(row.name),
    };
  }

  private async lockInvite(
    client: PoolClient,
    workspaceId: string,
    inviteId: string,
  ): Promise<Record<string, unknown>> {
    const result = await client.query(
      `SELECT id, workspace_id, email, role, token_hash, status, delivery_status, invited_by,
              created_at, updated_at, expires_at, last_delivery_attempt_at, last_sent_at
       FROM workspace_invites
       WHERE id = $1 AND workspace_id = $2
       FOR UPDATE`,
      [inviteId, workspaceId],
    );
    const invite = result.rows[0];
    if (!invite) {
      throw new WorkspaceDomainError("invite_not_found", "Invitation not found");
    }
    return invite;
  }

  private async toInviteSummary(
    client: PoolClient,
    invite: Record<string, unknown>,
  ): Promise<WorkspaceInviteSummary> {
    const inviterResult = await client.query(
      "SELECT id, display_name FROM app_users WHERE id = $1",
      [invite.invited_by],
    );
    const inviter = inviterResult.rows[0];
    if (!inviter) {
      throw new WorkspaceDomainError("invite_not_found", "Invitation inviter not found");
    }
    return toWorkspaceInviteSummary({
      ...invite,
      invited_by_display_name: inviter.display_name,
      invited_by_id: inviter.id,
    });
  }

  private async toReceivedInvite(
    client: PoolClient,
    workspace: LockedWorkspace,
    invite: Record<string, unknown>,
  ): Promise<ReceivedWorkspaceInvite> {
    const inviterResult = await client.query(
      "SELECT id, display_name FROM app_users WHERE id = $1",
      [invite.invited_by],
    );
    const inviter = inviterResult.rows[0];
    if (!inviter) {
      throw new WorkspaceDomainError("invite_not_found", "Invitation inviter not found");
    }
    return {
      expiresAt: Number(invite.expires_at),
      id: String(invite.id),
      invitedBy: {
        displayName: String(inviter.display_name),
        id: String(inviter.id),
      },
      maskedEmail: maskEmail(String(invite.email)),
      role: invite.role as WorkspaceInviteRole,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
    };
  }

  private async requireRecipient(
    client: PoolClient,
    input: RecipientInviteInput,
    invite: Record<string, unknown>,
  ) {
    const email = normalizeEmail(input.userEmail);
    const userResult = await client.query(
      "SELECT email FROM app_users WHERE id = $1 FOR UPDATE",
      [input.userId],
    );
    const user = userResult.rows[0];
    if (
      !user
      || normalizeEmail(String(user.email)) !== email
      || String(invite.email) !== email
    ) {
      throw new WorkspaceDomainError("invite_email_mismatch", "Invitation email does not match this user");
    }
  }

  private async requireOwner(
    client: PoolClient,
    actorUserId: string,
    workspace: LockedWorkspace,
  ): Promise<OwnerAccess> {
    const result = await client.query(
      `SELECT members.role, users.display_name
       FROM workspace_members members
       INNER JOIN app_users users ON users.id = members.user_id
       WHERE members.workspace_id = $1 AND members.user_id = $2
       LIMIT 1`,
      [workspace.id, actorUserId],
    );
    const row = result.rows[0];
    if (!row) {
      if (workspace.deletedAt !== null) {
        throw new WorkspaceDomainError("workspace_not_found", "Workspace not found");
      }
      throw new WorkspaceDomainError("workspace_forbidden", "Only workspace owners can manage invitations");
    }
    if (workspace.deletedAt !== null) {
      throw new WorkspaceDomainError("workspace_deleted", "Workspace has been deleted");
    }
    if (row.role !== "owner") {
      throw new WorkspaceDomainError("workspace_forbidden", "Only workspace owners can manage invitations");
    }
    return { displayName: String(row.display_name) };
  }

  private requireActiveWorkspaceForToken(workspace: LockedWorkspace) {
    if (workspace.deletedAt !== null) {
      throw new WorkspaceDomainError("workspace_not_found", "Workspace not found");
    }
  }

  private async requireActiveWorkspaceForRecipient(
    client: PoolClient,
    userId: string,
    workspace: LockedWorkspace,
  ) {
    if (workspace.deletedAt === null) return;

    const membership = await client.query(
      `SELECT 1
       FROM workspace_members
       WHERE workspace_id = $1 AND user_id = $2
       LIMIT 1`,
      [workspace.id, userId],
    );
    if (membership.rows[0]) {
      throw new WorkspaceDomainError("workspace_deleted", "Workspace has been deleted");
    }
    throw new WorkspaceDomainError("workspace_not_found", "Workspace not found");
  }

  private async expirePendingInvites(client: PoolClient, workspace: LockedWorkspace) {
    const now = this.now();
    const result = await client.query(
      `UPDATE workspace_invites
       SET status = 'expired', updated_at = $1
       WHERE workspace_id = $2
         AND status = 'pending'
         AND expires_at <= $1
       RETURNING id`,
      [now, workspace.id],
    );
    await this.writeExpiredInviteAudits(client, result.rows, workspace);
  }

  private async expirePendingInvitesForEmail(client: PoolClient, email: string) {
    const now = this.now();
    const result = await client.query(
      `UPDATE workspace_invites
       SET status = 'expired', updated_at = $1
       WHERE email = $2
         AND status = 'pending'
         AND expires_at <= $1
         AND workspace_id IN (
           SELECT id
           FROM editor_workspaces
           WHERE deleted_at IS NULL
         )
       RETURNING id, workspace_id`,
      [now, email],
    );
    const workspaceNames = new Map<string, string>();
    for (const row of result.rows) {
      const workspaceId = String(row.workspace_id);
      if (!workspaceNames.has(workspaceId)) {
        const workspace = await client.query(
          "SELECT name FROM editor_workspaces WHERE id = $1",
          [workspaceId],
        );
        workspaceNames.set(workspaceId, String(workspace.rows[0]?.name ?? ""));
      }
      await this.auditStore.write(client, {
        actorUserId: null,
        eventType: "workspace_invite_expired",
        metadata: { status: "expired" },
        targetId: String(row.id),
        targetType: "workspace_invite",
        workspaceId,
        workspaceName: workspaceNames.get(workspaceId) ?? "",
      });
    }
  }

  private async writeExpiredInviteAudits(
    client: PoolClient,
    invites: Array<Record<string, unknown>>,
    workspace: LockedWorkspace,
  ) {
    for (const invite of invites) {
      await this.auditStore.write(client, {
        actorUserId: null,
        eventType: "workspace_invite_expired",
        metadata: { status: "expired" },
        targetId: String(invite.id),
        targetType: "workspace_invite",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      });
    }
  }
}

function terminalInviteError(status: string): WorkspaceDomainError | null {
  switch (status) {
    case "accepted":
      return new WorkspaceDomainError(
        "invite_already_accepted",
        "This invitation has already been accepted",
      );
    case "declined":
      return new WorkspaceDomainError("invite_declined", "This invitation was declined");
    case "expired":
      return new WorkspaceDomainError("invite_expired", "This invitation has expired");
    case "revoked":
      return new WorkspaceDomainError("invite_revoked", "This invitation was revoked");
    case "pending":
      return null;
    default:
      return new WorkspaceDomainError("invite_not_found", "Invitation not found");
  }
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function optionalTimestamp(value: unknown) {
  if (value === null || value === undefined) {
    return null;
  }
  const timestamp = Number(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function validateRole(role: WorkspaceInviteRole) {
  if (role !== "editor" && role !== "viewer") {
    throw new WorkspaceDomainError("invite_role_invalid", "Invitation role must be editor or viewer");
  }
  return role;
}

function maskEmail(email: string) {
  const atIndex = email.indexOf("@");
  if (atIndex <= 0) {
    return "***";
  }
  return `${email.slice(0, 1)}***${email.slice(atIndex)}`;
}

function toWorkspaceInviteSummary(row: Record<string, unknown>): WorkspaceInviteSummary {
  return {
    createdAt: Number(row.created_at),
    deliveryStatus: row.delivery_status as WorkspaceInviteSummary["deliveryStatus"],
    email: String(row.email),
    expiresAt: Number(row.expires_at),
    id: String(row.id),
    invitedBy: {
      displayName: String(row.invited_by_display_name),
      id: String(row.invited_by_id),
    },
    lastSentAt: row.last_sent_at === null || row.last_sent_at === undefined
      ? null
      : Number(row.last_sent_at),
    role: row.role as WorkspaceInviteRole,
    status: row.status as WorkspaceInviteSummary["status"],
    updatedAt: Number(row.updated_at),
    workspaceId: String(row.workspace_id),
  };
}
