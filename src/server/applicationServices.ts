import { createHash } from "node:crypto";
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
import { AiDocumentIndexJobProducer } from "./ai/aiDocumentIndexJobs";
import { PostgresAiDocumentIndexStore } from "./ai/postgresAiDocumentIndexStore";
import {
  readAiRuntimeConfig,
  readEmbeddingConfig,
  toAiOrchestratorConfig,
} from "./ai/aiConfig";
import { AiOrchestrator } from "./ai/aiOrchestrator";
import { AiRunCancellationRegistry } from "./ai/aiRunCancellationRegistry";
import { OpenAiCompatibleProvider } from "./ai/openAiCompatibleProvider";
import { PostgresAiQuotaStore } from "./ai/postgresAiQuotaStore";
import { PostgresAiRunStore } from "./ai/postgresAiRunStore";
import { PostgresUserAiSettingsStore } from "./ai/postgresUserAiSettingsStore";
import { UserAiSettingsCipher } from "./ai/userAiSettingsCipher";
import { createUserChatServices } from "./ai/userChatServices";
import {
  createRedisAiAdmissionLimiter,
  type AiAdmissionLimiter,
} from "./ai/redisAiAdmissionLimiter";
import { getHttpMetrics } from "./httpMetrics";

let workspaceInviteLimiter: WorkspaceInviteRateLimiter | null = null;
const aiCancellationRegistry = new AiRunCancellationRegistry();
let aiAdmissionLimiterCache: {
  fingerprint: string;
  limiter: AiAdmissionLimiter;
} | null = null;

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
  const userAiSettingsCipher = new UserAiSettingsCipher(workspaceInviteSecret);
  const userAiSettingsStore = new PostgresUserAiSettingsStore(
    pool,
    userAiSettingsCipher,
  );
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
  const aiRuntimeConfig = readAiRuntimeConfig(aiEnvironment);
  const embeddingConfig = readEmbeddingConfig(aiEnvironment);
  const aiDocumentIndexStore = new PostgresAiDocumentIndexStore(pool);
  const aiDocumentIndexJobs = embeddingConfig.enabled
    ? new AiDocumentIndexJobProducer({ queue: backgroundJobQueue })
    : null;
  const documentStore = new PostgresDocumentStore(pool, documentAuthorization, {
    ...(aiDocumentIndexJobs ? { indexJobs: aiDocumentIndexJobs } : {}),
  });
  const aiRunStore = new PostgresAiRunStore(pool);
  const aiQuotaStore = new PostgresAiQuotaStore(pool);
  const embeddingAiProvider = embeddingConfig.enabled
    ? new OpenAiCompatibleProvider({
      apiKey: embeddingConfig.apiKey,
      baseUrl: embeddingConfig.baseUrl,
      embeddingModel: embeddingConfig.embeddingModel,
      requestTimeoutMs: embeddingConfig.requestTimeoutMs,
    })
    : null;
  const aiAdmissionLimiter = aiRuntimeConfig.enabled
    ? getAiAdmissionLimiter({
      hashSecret: aiEnvironment.AUTH_HASH_SECRET?.trim()
        || workspaceInviteSecret,
      leaseTtlMs: aiRuntimeConfig.requestTimeoutMs + 60_000,
      redisUrl: aiRuntimeConfig.redisUrl,
    })
    : null;
  const embeddingAiOrchestrator = embeddingConfig.enabled
    && embeddingAiProvider
    && aiAdmissionLimiter
    ? new AiOrchestrator({
      admission: aiAdmissionLimiter,
      cancellationRegistry: aiCancellationRegistry,
      config: toAiOrchestratorConfig(embeddingConfig),
      metrics: getHttpMetrics().ai,
      provider: embeddingAiProvider,
      quota: aiQuotaStore,
      runStore: aiRunStore,
    })
    : null;

  return {
    aiAdmissionLimiter,
    aiCancellationRegistry,
    aiRuntimeConfig,
    aiDocumentIndexJobs,
    aiDocumentIndexStore,
    createUserChatServices: (userId: string) => createUserChatServices({
      admissionLimiter: aiAdmissionLimiter,
      cancellationRegistry: aiCancellationRegistry,
      metrics: getHttpMetrics().ai,
      production,
      quotaStore: aiQuotaStore,
      runStore: aiRunStore,
      runtimeConfig: aiRuntimeConfig,
      settingsStore: userAiSettingsStore,
    }, userId),
    embeddingAiOrchestrator,
    embeddingAiProvider,
    embeddingConfig,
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
    userAiSettingsCipher,
    userAiSettingsStore,
  };
}

function getAiAdmissionLimiter(input: {
  hashSecret: string;
  leaseTtlMs: number;
  redisUrl: string;
}) {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([
      input.redisUrl,
      input.hashSecret,
      input.leaseTtlMs,
    ]))
    .digest("hex");
  if (aiAdmissionLimiterCache?.fingerprint === fingerprint) {
    return aiAdmissionLimiterCache.limiter;
  }
  const limiter = createRedisAiAdmissionLimiter(input);
  aiAdmissionLimiterCache = { fingerprint, limiter };
  return limiter;
}
