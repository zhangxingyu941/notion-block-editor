import "dotenv/config";
import { Buffer } from "node:buffer";
import { AiQuotaCleanupScheduler } from "../src/server/ai/aiQuotaCleanup";
import { PostgresAiQuotaStore } from "../src/server/ai/postgresAiQuotaStore";
import { BackgroundJobPayloadCipher } from "../src/server/backgroundJobPayloadCipher";
import {
  BackgroundJobWorker,
  parseBackgroundJobConcurrency,
  type BackgroundJobHandler,
} from "../src/server/backgroundJobWorker";
import { PostgresBackgroundJobQueue } from "../src/server/backgroundJobQueue";
import { createDatabasePool } from "../src/server/database/pool";
import { startServiceMetricsServer } from "../src/server/serviceMetricsServer";
import { createWorkerMetrics } from "../src/server/workerMetrics";
import { WorkspaceInviteDeliveryJobHandler } from "../src/server/workspaceInviteDeliveryJobHandler";
import { WORKSPACE_INVITE_DELIVERY_JOB_TYPE } from "../src/server/workspaceInviteDeliveryJobs";
import { createWorkspaceInviteMailerFromEnvironment } from "../src/server/workspaceInviteMailer";
import { WorkspaceInviteTokenService } from "../src/server/workspaceInviteTokens";
import { createPostgresServices } from "../src/server/applicationServices";
import { AiDocumentIndexJobHandler } from "../src/server/ai/aiDocumentIndexJobHandler";
import { AI_DOCUMENT_INDEX_JOB_TYPE } from "../src/server/ai/aiDocumentIndexJobs";

const production = process.env.NODE_ENV === "production";
const secret = process.env.AUTH_HASH_SECRET?.trim()
  || (production ? "" : "development-only-workspace-invite-secret");

if (Buffer.byteLength(secret, "utf8") < 32) {
  throw new Error("AUTH_HASH_SECRET must contain at least 32 UTF-8 bytes");
}

const appUrl = (process.env.APP_URL?.trim() || "http://localhost:3000")
  .replace(/\/+$/, "");
new URL(appUrl);

const pool = createDatabasePool();
const queue = new PostgresBackgroundJobQueue(pool);
const services = createPostgresServices(pool);
const aiQuotaCleanup = new AiQuotaCleanupScheduler({
  logger: {
    error(event, details) {
      console.error(JSON.stringify({ event, ...details }));
    },
  },
  quota: new PostgresAiQuotaStore(pool),
});
const workerMetrics = createWorkerMetrics({
  queue,
  registeredJobTypes: new Set([
    WORKSPACE_INVITE_DELIVERY_JOB_TYPE,
    AI_DOCUMENT_INDEX_JOB_TYPE,
  ]),
});
const metricsServer = await startServiceMetricsServer({
  port: Number(process.env.WORKER_METRICS_PORT ?? "9464"),
  registry: workerMetrics.registry,
  sample: workerMetrics.sample,
  token: process.env.METRICS_TOKEN ?? "",
});
const cipher = new BackgroundJobPayloadCipher(secret);
const invitationHandler = new WorkspaceInviteDeliveryJobHandler({
  appUrl,
  cipher,
  mailer: createWorkspaceInviteMailerFromEnvironment(),
  pool,
  tokenService: new WorkspaceInviteTokenService(secret),
});
const documentIndexHandler = services.embeddingConfig.enabled
  && services.embeddingAiOrchestrator
  && services.aiDocumentIndexJobs
  ? new AiDocumentIndexJobHandler({
    documents: services.documentStore,
    embeddingModel: services.embeddingConfig.embeddingModel,
    indexJobs: services.aiDocumentIndexJobs,
    indexStore: services.aiDocumentIndexStore,
    orchestrator: services.embeddingAiOrchestrator,
    pool,
  })
  : null;
const disabledDocumentIndexHandler: BackgroundJobHandler = {
  async execute() {
    return { status: "cancelled" };
  },
};
const handlers = new Map<string, BackgroundJobHandler>([
  [WORKSPACE_INVITE_DELIVERY_JOB_TYPE, invitationHandler],
  [AI_DOCUMENT_INDEX_JOB_TYPE, documentIndexHandler ?? disabledDocumentIndexHandler],
]);
const worker = new BackgroundJobWorker({
  concurrency: parseBackgroundJobConcurrency(process.env.BACKGROUND_JOB_CONCURRENCY),
  handlers,
  logger: {
    error(event, details) {
      console.error(JSON.stringify({ event, ...details }));
    },
  },
  observer: workerMetrics.observer,
  queue,
});

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.all([worker.stop(), aiQuotaCleanup.stop()]);
  await metricsServer.close();
  await pool.end();
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

console.log(`background job worker started: ${worker.workerId}`);
await aiQuotaCleanup.start();
await documentIndexHandler?.enqueueStaleDocuments();
await worker.start();
