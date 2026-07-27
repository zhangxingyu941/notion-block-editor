import "dotenv/config";
import { Buffer } from "node:buffer";
import { BackgroundJobPayloadCipher } from "../src/server/backgroundJobPayloadCipher";
import {
  BackgroundJobWorker,
  parseBackgroundJobConcurrency,
} from "../src/server/backgroundJobWorker";
import { PostgresBackgroundJobQueue } from "../src/server/backgroundJobQueue";
import { createDatabasePool } from "../src/server/database/pool";
import { WorkspaceInviteDeliveryJobHandler } from "../src/server/workspaceInviteDeliveryJobHandler";
import { WORKSPACE_INVITE_DELIVERY_JOB_TYPE } from "../src/server/workspaceInviteDeliveryJobs";
import { createWorkspaceInviteMailerFromEnvironment } from "../src/server/workspaceInviteMailer";
import { WorkspaceInviteTokenService } from "../src/server/workspaceInviteTokens";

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
const cipher = new BackgroundJobPayloadCipher(secret);
const invitationHandler = new WorkspaceInviteDeliveryJobHandler({
  appUrl,
  cipher,
  mailer: createWorkspaceInviteMailerFromEnvironment(),
  pool,
  tokenService: new WorkspaceInviteTokenService(secret),
});
const worker = new BackgroundJobWorker({
  concurrency: parseBackgroundJobConcurrency(process.env.BACKGROUND_JOB_CONCURRENCY),
  handlers: new Map([[WORKSPACE_INVITE_DELIVERY_JOB_TYPE, invitationHandler]]),
  logger: {
    error(event, details) {
      console.error(JSON.stringify({ event, ...details }));
    },
  },
  queue,
});

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await worker.stop();
  await pool.end();
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

console.log(`background job worker started: ${worker.workerId}`);
await worker.start();
