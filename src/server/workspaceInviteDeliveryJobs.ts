import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { BackgroundJobPayloadCipher, EncryptedBackgroundJobValue } from "./backgroundJobPayloadCipher";
import type { BackgroundJob, PostgresBackgroundJobQueue } from "./backgroundJobQueue";

export const WORKSPACE_INVITE_DELIVERY_JOB_TYPE = "workspace-invite.delivery";

export interface WorkspaceInviteDeliveryJobPayload {
  encryptedToken: EncryptedBackgroundJobValue;
  expectedTokenHash: string;
  inviteId: string;
  workspaceId: string;
}

interface WorkspaceInviteDeliveryJobProducerOptions {
  cipher: BackgroundJobPayloadCipher;
  idFactory?: () => string;
  now?: () => number;
  queue: Pick<PostgresBackgroundJobQueue, "enqueue">;
}

export class WorkspaceInviteDeliveryJobProducer {
  private readonly cipher: BackgroundJobPayloadCipher;
  private readonly idFactory: () => string;
  private readonly now: () => number;
  private readonly queue: Pick<PostgresBackgroundJobQueue, "enqueue">;

  constructor(options: WorkspaceInviteDeliveryJobProducerOptions) {
    this.cipher = options.cipher;
    this.idFactory = options.idFactory ?? (() => `background-job-${randomUUID()}`);
    this.now = options.now ?? Date.now;
    this.queue = options.queue;
  }

  enqueue(
    client: PoolClient,
    input: {
      inviteId: string;
      rawToken: string;
      tokenHash: string;
      workspaceId: string;
    },
  ): Promise<BackgroundJob<WorkspaceInviteDeliveryJobPayload>> {
    const id = this.idFactory();
    const payload: WorkspaceInviteDeliveryJobPayload = {
      encryptedToken: this.cipher.encrypt(input.rawToken, {
        jobId: id,
        type: WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
      }),
      expectedTokenHash: input.tokenHash,
      inviteId: input.inviteId,
      workspaceId: input.workspaceId,
    };
    return this.queue.enqueue(client, {
      availableAt: this.now(),
      dedupeKey: `${WORKSPACE_INVITE_DELIVERY_JOB_TYPE}:${input.inviteId}:${input.tokenHash}`,
      id,
      maxAttempts: 5,
      payload,
      type: WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
    });
  }
}
