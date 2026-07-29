import type { Pool } from "pg";
import { getDatabasePool } from "./database/pool";
import {
  DocumentAuthorizationService,
  PostgresDocumentAuthorizationRecords,
} from "./documentAuthorization";
import { PostgresAuthStore } from "./postgresAuthStore";
import { PostgresWorkspaceInviteStore } from "./postgresWorkspaceInviteStore";
import { PostgresWorkspaceLifecycleStore } from "./postgresWorkspaceLifecycleStore";
import { PostgresWorkspaceMemberStore } from "./postgresWorkspaceMemberStore";
import { PostgresWorkspaceStore } from "./postgresWorkspaceStore";
import { PostgresDocumentStore } from "./postgresDocumentStore";
import { PostgresAttachmentStore } from "./postgresAttachmentStore";
import { getRedisSessionCache } from "./redisSessionCache";
import { createObjectStorage } from "./objectStorage";
import { createWorkspaceInviteMailerFromEnvironment } from "./workspaceInviteMailer";
import { createWorkspaceInviteRateLimiter } from "./workspaceInviteRateLimiter";
import type { WorkspaceInviteRateLimiter } from "./workspaceInviteRateLimiter";
import { WorkspaceInviteTokenService } from "./workspaceInviteTokens";
import { WorkspacePurgeService } from "./workspacePurgeService";
import { DocumentShareTokenService } from "./documentShareTokens";
import { PostgresDocumentShareStore } from "./postgresDocumentShareStore";
import { BlockClipboardPasteService } from "./blockClipboardPasteService";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";
import { PostgresBackgroundJobQueue } from "./backgroundJobQueue";
import { WorkspaceInviteDeliveryJobProducer } from "./workspaceInviteDeliveryJobs";
import { readAiConfig } from "./ai/aiConfig";
import { AiOrchestrator } from "./ai/aiOrchestrator";
import { AiRunCancellationRegistry } from "./ai/aiRunCancellationRegistry";
import { OpenAiCompatibleProvider } from "./ai/openAiCompatibleProvider";
import { PostgresAiQuotaStore } from "./ai/postgresAiQuotaStore";
import { PostgresAiRunStore } from "./ai/postgresAiRunStore";
import { createRedisAiAdmissionLimiter } from "./ai/redisAiAdmissionLimiter";
import { getHttpMetrics } from "./httpMetrics";

let workspaceInviteLimiter: WorkspaceInviteRateLimiter | null = null;
const aiCancellationRegistry = new AiRunCancellationRegistry();

interface CreatePostgresServicesOptions {
  aiEnvironment?: Record<string, string | undefined>;
}

export function createPostgresServices(
  pool: Pool = getDatabasePool(),
  options: CreatePostgresServicesOptions = {},
) {
  const workspaceStore = new PostgresWorkspaceStore(pool);
  const documentAuthorization = new DocumentAuthorizationService(
    new PostgresDocumentAuthorizationRecords(pool),
  );
  const documentStore = new PostgresDocumentStore(pool, documentAuthorization);
  const attachmentStore = new PostgresAttachmentStore(pool);
  const objectStorage = createObjectStorage();
  const blockClipboardPasteService = new BlockClipboardPasteService(pool, {
    attachmentStore,
    authorization: documentAuthorization,
    objectStorage,
  });
  const production = process.env.NODE_ENV === "production";
  const workspaceInviteSecret = process.env.AUTH_HASH_SECRET?.trim()
    || (production
      ? ""
      : "development-only-workspace-invite-secret");
  const workspaceInviteTokenService = new WorkspaceInviteTokenService(workspaceInviteSecret);
  const backgroundJobQueue = new PostgresBackgroundJobQueue(pool);
  const backgroundJobPayloadCipher = new BackgroundJobPayloadCipher(workspaceInviteSecret);
  const workspaceInviteDeliveryJobs = new WorkspaceInviteDeliveryJobProducer({
    cipher: backgroundJobPayloadCipher,
    queue: backgroundJobQueue,
  });
  const documentShareTokenService = new DocumentShareTokenService(workspaceInviteSecret);
  const documentShareStore = new PostgresDocumentShareStore(pool, {
    attachmentStore,
    authorization: documentAuthorization,
    objectStorage,
    tokenService: documentShareTokenService,
  });
  const workspaceInviteStore = new PostgresWorkspaceInviteStore(pool, {
    deliveryJobs: workspaceInviteDeliveryJobs,
    tokenService: workspaceInviteTokenService,
  });
  const workspaceMemberStore = new PostgresWorkspaceMemberStore(pool);
  const workspaceLifecycleStore = new PostgresWorkspaceLifecycleStore(pool);
  const workspacePurgeService = new WorkspacePurgeService({
    lifecycleStore: workspaceLifecycleStore,
    objectStorage,
  });
  const authStore = new PostgresAuthStore(pool, workspaceStore, {
    authCodeSecret: process.env.AUTH_HASH_SECRET,
    sessionCache: getRedisSessionCache(),
  });
  workspaceInviteLimiter ??= createWorkspaceInviteRateLimiter({
    hashSecret: workspaceInviteSecret,
    production,
    redisUrl: process.env.REDIS_URL,
  });
  const workspaceInviteMailer = createWorkspaceInviteMailerFromEnvironment();
  const aiEnvironment = options.aiEnvironment ?? process.env;
  const aiConfig = readAiConfig(aiEnvironment);
  const aiRunStore = new PostgresAiRunStore(pool);
  const aiQuotaStore = new PostgresAiQuotaStore(pool);
  const aiProvider = aiConfig.enabled
    ? new OpenAiCompatibleProvider(aiConfig)
    : null;
  const aiAdmissionLimiter = aiConfig.enabled
    ? createRedisAiAdmissionLimiter({
      hashSecret: aiEnvironment.AUTH_HASH_SECRET?.trim()
        || aiConfig.apiKey,
      redisUrl: aiConfig.redisUrl,
    })
    : null;
  const aiOrchestrator = aiConfig.enabled && aiProvider && aiAdmissionLimiter
    ? new AiOrchestrator({
      admission: aiAdmissionLimiter,
      cancellationRegistry: aiCancellationRegistry,
      config: aiConfig,
      metrics: getHttpMetrics().ai,
      provider: aiProvider,
      quota: aiQuotaStore,
      runStore: aiRunStore,
    })
    : null;

  return {
    aiAdmissionLimiter,
    aiCancellationRegistry,
    aiConfig,
    aiOrchestrator,
    aiProvider,
    aiQuotaStore,
    aiRunStore,
    authStore,
    attachmentStore,
    backgroundJobPayloadCipher,
    backgroundJobQueue,
    blockClipboardPasteService,
    documentAuthorization,
    documentShareStore,
    documentShareTokenService,
    documentStore,
    objectStorage,
    workspaceInviteLimiter,
    workspaceInviteDeliveryJobs,
    workspaceInviteMailer,
    workspaceInviteStore,
    workspaceInviteTokenService,
    workspaceLifecycleStore,
    workspaceMemberStore,
    workspacePurgeService,
    workspaceStore,
  };
}
