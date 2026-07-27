# M9.2 持久化后台任务实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (- [ ]) syntax for tracking.

**Goal:** 建立 PostgreSQL 持久化后台任务队列和独立 worker，并把工作区邀请邮件改为事务内入队、异步重试和可观察最终投递状态。

**Architecture:** Web 在邀请事务中通过 WorkspaceInviteDeliveryJobProducer 写入 background_jobs；独立 BackgroundJobWorker 使用租约和 FOR UPDATE SKIP LOCKED 领取任务，并通过静态注册的 WorkspaceInviteDeliveryJobHandler 发送邮件。邀请令牌在任务 JSON 中使用 AES-256-GCM 加密，队列状态与邀请最终失败通过同一事务收敛。

**Tech Stack:** TypeScript 5.7、Node.js 20 crypto、PostgreSQL 16、pg、Next.js 15、React 18、Vitest、Playwright、Docker Compose

---

## 文件映射

**新增：**

- src/server/backgroundJobPayloadCipher.ts：敏感任务字段的 AES-256-GCM 编解码。
- src/server/backgroundJobPayloadCipher.test.ts：密文往返、篡改和泄露测试。
- src/server/backgroundJobQueue.ts：任务类型、PostgreSQL 入队、领取、状态转换和清理。
- src/server/backgroundJobQueue.test.ts：重试调度和错误脱敏的纯逻辑测试。
- src/server/backgroundJobQueue.postgres.test.ts：真实 PostgreSQL 并发领取、租约和终态事务测试。
- src/server/backgroundJobWorker.ts：静态处理器注册、单轮执行、并发循环和优雅停止。
- src/server/backgroundJobWorker.test.ts：分发、重试、永久失败和停止测试。
- src/server/workspaceInviteDeliveryJobs.ts：邀请任务载荷、事务生产者和解析。
- src/server/workspaceInviteDeliveryJobs.test.ts：幂等键、加密载荷和无明文测试。
- src/server/workspaceInviteDeliveryJobHandler.ts：邀请状态复核、SMTP 投递和终态失败回写。
- src/server/workspaceInviteDeliveryJobHandler.test.ts：发送、取消、重领和失败回写测试。
- scripts/background-worker.ts：独立 worker 入口。

**修改：**

- src/server/database/migrations.ts：新增 durable background jobs migration。
- src/server/database/migrations.test.ts：迁移幂等、字段和约束测试。
- src/server/postgresWorkspaceInviteStore.ts：创建和重发事务内入队，不再向 API 返回原始令牌。
- src/server/postgresWorkspaceInviteStore.test.ts：事务原子性和任务创建测试。
- src/server/postgresWorkspaceInviteStore.postgres.test.ts：真实数据库邀请任务测试依赖。
- src/server/applicationServices.ts：组装队列、加密器和邀请任务生产者。
- src/server/applicationServices.test.ts：服务图测试。
- src/server/workspaceInviteMailer.ts：稳定 Message-ID 和 SMTP 超时。
- src/server/workspaceInviteMailer.test.ts：Message-ID 和超时配置测试。
- src/app/api/workspaces/[workspaceId]/invites/handlers.ts：立即返回 queued 响应。
- src/app/api/workspaces/[workspaceId]/invites/route.test.ts：201/202 和无同步 SMTP 测试。
- src/app/api/workspaces/[workspaceId]/invites/route.ts：删除 mailer 和 appUrl 注入。
- src/app/api/workspaces/[workspaceId]/invites/[inviteId]/route.ts：删除 mailer 和 appUrl 注入。
- src/app/api/workspaces/[workspaceId]/invites/[inviteId]/resend/route.ts：删除 mailer 和 appUrl 注入。
- src/shared/workspaceInvites.ts：异步 mutation 响应类型。
- src/features/editor/persistence/workspaceInviteRepository.test.ts：queued 响应契约。
- src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.tsx：状态标签和五秒静默轮询。
- src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.test.tsx：轮询生命周期和状态测试。
- package.json：worker 和 dev:worker 脚本。
- scripts/dev-fullstack.mjs：本地全栈同时启动 worker。
- Dockerfile：worker 镜像目标。
- docker-compose.yml：独立 worker 服务和共享邮件捕获卷。
- .env.example：BACKGROUND_JOB_CONCURRENCY 说明。
- docs/development.md：本地 worker 使用方式。
- docs/deployment.md：发布、排空和回滚步骤。
- docs/features.md：邀请异步投递行为。
- e2e/support.ts：等待新邀请邮件和查询队列状态。
- e2e/workspace-invitations.spec.ts：异步发送、状态轮询和重发回归。

## Task 1：新增后台任务数据库结构

**Files:**

- Modify: src/server/database/migrations.ts
- Modify: src/server/database/migrations.test.ts

- [x] **Step 1: 写迁移失败测试**

在 migrations.test.ts 增加以下测试。测试先要求迁移记录、字段、幂等键和运行状态约束存在：

~~~ts
it("creates durable background jobs idempotently with lifecycle constraints", async () => {
  await migrateDatabase(pool);
  await migrateDatabase(pool);

  expect(await columnNames(pool, "background_jobs")).toEqual([
    "id",
    "type",
    "payload",
    "dedupe_key",
    "status",
    "attempts",
    "max_attempts",
    "available_at",
    "locked_by",
    "lease_expires_at",
    "last_error_code",
    "last_error_summary",
    "created_at",
    "updated_at",
    "completed_at",
  ]);

  const migration = await pool.query(
    "SELECT COUNT(*)::int AS count FROM schema_migrations WHERE id = $1",
    ["2026-07-27-durable-background-jobs"],
  );
  expect(Number(migration.rows[0].count)).toBe(1);

  await pool.query(
    "INSERT INTO background_jobs "
      + "(id, type, payload, dedupe_key, status, attempts, max_attempts, "
      + "available_at, created_at, updated_at) "
      + "VALUES ($1, $2, $3, $4, 'pending', 0, 5, 1000, 1000, 1000)",
    ["job-1", "test", {}, "dedupe-1"],
  );
  await expect(pool.query(
    "INSERT INTO background_jobs "
      + "(id, type, payload, dedupe_key, status, attempts, max_attempts, "
      + "available_at, created_at, updated_at) "
      + "VALUES ($1, $2, $3, $4, 'pending', 0, 5, 1000, 1000, 1000)",
    ["job-2", "test", {}, "dedupe-1"],
  )).rejects.toThrow();
  await expect(pool.query(
    "UPDATE background_jobs SET status = 'running' WHERE id = 'job-1'",
  )).rejects.toThrow();
});
~~~

- [x] **Step 2: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/database/migrations.test.ts
~~~

Expected: FAIL，background_jobs 不存在。

- [x] **Step 3: 添加迁移常量和结构**

在 migrations.ts 增加：

~~~ts
const DURABLE_BACKGROUND_JOBS_MIGRATION_ID =
  "2026-07-27-durable-background-jobs";

const DURABLE_BACKGROUND_JOBS_SCHEMA = [
  "CREATE TABLE background_jobs ("
    + "id TEXT PRIMARY KEY,"
    + "type TEXT NOT NULL,"
    + "payload JSONB NOT NULL,"
    + "dedupe_key TEXT NOT NULL UNIQUE,"
    + "status TEXT NOT NULL CHECK "
      + "(status IN ('pending','running','succeeded','failed','cancelled')),"
    + "attempts INTEGER NOT NULL CHECK (attempts >= 0),"
    + "max_attempts INTEGER NOT NULL CHECK "
      + "(max_attempts > 0 AND attempts <= max_attempts),"
    + "available_at BIGINT NOT NULL,"
    + "locked_by TEXT,"
    + "lease_expires_at BIGINT,"
    + "last_error_code TEXT,"
    + "last_error_summary TEXT,"
    + "created_at BIGINT NOT NULL,"
    + "updated_at BIGINT NOT NULL,"
    + "completed_at BIGINT,"
    + "CONSTRAINT background_jobs_lifecycle_check CHECK ("
      + "(status = 'pending' AND locked_by IS NULL "
        + "AND lease_expires_at IS NULL AND completed_at IS NULL)"
      + " OR "
      + "(status = 'running' AND locked_by IS NOT NULL "
        + "AND lease_expires_at IS NOT NULL AND completed_at IS NULL)"
      + " OR "
      + "(status IN ('succeeded','failed','cancelled') "
        + "AND locked_by IS NULL AND lease_expires_at IS NULL "
        + "AND completed_at IS NOT NULL)"
    + "))",
  "CREATE INDEX background_jobs_pending_idx "
    + "ON background_jobs(available_at, created_at, id) "
    + "WHERE status = 'pending'",
  "CREATE INDEX background_jobs_running_lease_idx "
    + "ON background_jobs(lease_expires_at) "
    + "WHERE status = 'running'",
  "CREATE INDEX background_jobs_completed_idx "
    + "ON background_jobs(completed_at) "
    + "WHERE status IN ('succeeded','failed','cancelled')",
];
~~~

在 migrateDatabase 的增量保存迁移之后，按现有模式查询 migration ID、执行数组并记录 applied_at。

- [x] **Step 4: 运行迁移测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/server/database/migrations.test.ts
~~~

Expected: PASS。

- [x] **Step 5: 提交**

~~~powershell
git add src/server/database/migrations.ts src/server/database/migrations.test.ts
git commit -m "feat: add durable background job schema"
~~~

## Task 2：实现敏感任务载荷加密

**Files:**

- Create: src/server/backgroundJobPayloadCipher.ts
- Create: src/server/backgroundJobPayloadCipher.test.ts

- [x] **Step 1: 写编解码失败测试**

~~~ts
import { describe, expect, it } from "vitest";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";

const secret = "background-job-test-secret-at-least-32-bytes";
const context = { jobId: "job-1", type: "workspace-invite.delivery" };

describe("BackgroundJobPayloadCipher", () => {
  it("round trips a token without serializing the plaintext", () => {
    const cipher = new BackgroundJobPayloadCipher(secret);
    const encrypted = cipher.encrypt("raw-invite-token", context);

    expect(JSON.stringify(encrypted)).not.toContain("raw-invite-token");
    expect(cipher.decrypt(encrypted, context)).toBe("raw-invite-token");
  });

  it("rejects tampering and context substitution without leaking plaintext", () => {
    const cipher = new BackgroundJobPayloadCipher(secret);
    const encrypted = cipher.encrypt("raw-invite-token", context);

    expect(() => cipher.decrypt(
      { ...encrypted, tag: encrypted.tag.replace(/^./, "A") },
      context,
    )).toThrow("invalid_background_job_payload");
    expect(() => cipher.decrypt(encrypted, { ...context, jobId: "job-2" }))
      .toThrow("invalid_background_job_payload");
  });

  it("requires a secret of at least 32 UTF-8 bytes", () => {
    expect(() => new BackgroundJobPayloadCipher("short"))
      .toThrow("Background job payload secret");
  });
});
~~~

- [x] **Step 2: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobPayloadCipher.test.ts
~~~

Expected: FAIL，模块不存在。

- [x] **Step 3: 实现 v1 AES-256-GCM 信封**

实现并导出以下公共契约：

~~~ts
export interface BackgroundJobPayloadContext {
  jobId: string;
  type: string;
}

export interface EncryptedBackgroundJobValue {
  ciphertext: string;
  iv: string;
  tag: string;
  v: 1;
}

export class BackgroundJobPayloadCipher {
  constructor(secret: string);
  encrypt(
    plaintext: string,
    context: BackgroundJobPayloadContext,
  ): EncryptedBackgroundJobValue;
  decrypt(
    envelope: EncryptedBackgroundJobValue,
    context: BackgroundJobPayloadContext,
  ): string;
}
~~~

实现规则：

- 使用 hkdfSync("sha256", secret, 空 salt, "nexus-background-job-payload-v1", 32)。
- 使用 randomBytes(12)、createCipheriv("aes-256-gcm", key, iv)。
- AAD 精确编码为 context.type + NUL + context.jobId。
- 四个信封值使用 base64url。
- 解密前严格校验 v、字符串字段和解码长度。
- 所有认证、格式和解密错误统一抛出 Error("invalid_background_job_payload")。

- [x] **Step 4: 运行测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobPayloadCipher.test.ts
pnpm exec tsc --noEmit
~~~

Expected: PASS。

- [x] **Step 5: 提交**

~~~powershell
git add src/server/backgroundJobPayloadCipher.ts src/server/backgroundJobPayloadCipher.test.ts
git commit -m "feat: encrypt sensitive background job payloads"
~~~

## Task 3：实现 PostgreSQL 任务队列

**Files:**

- Create: src/server/backgroundJobQueue.ts
- Create: src/server/backgroundJobQueue.test.ts
- Create: src/server/backgroundJobQueue.postgres.test.ts

- [x] **Step 1: 写重试时间和脱敏摘要失败测试**

~~~ts
import { describe, expect, it } from "vitest";
import {
  backgroundJobRetryDelay,
  sanitizeBackgroundJobError,
} from "./backgroundJobQueue";

it("uses the confirmed invitation retry schedule", () => {
  expect([1, 2, 3, 4].map(backgroundJobRetryDelay))
    .toEqual([5_000, 30_000, 120_000, 600_000]);
});

it("stores only a fixed code and bounded generic summary", () => {
  expect(sanitizeBackgroundJobError(
    new Error("SMTP failed for member@example.com token-secret"),
  )).toEqual({
    code: "background_job_failed",
    summary: "Background job execution failed",
  });
});
~~~

- [x] **Step 2: 写真实 PostgreSQL 队列失败测试**

在 backgroundJobQueue.postgres.test.ts 使用 createPostgresIntegrationContext，覆盖：

~~~ts
it("deduplicates enqueue and lets only one worker claim a job", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await queue.enqueue(client, jobInput("job-1", "dedupe-1"));
    await queue.enqueue(client, jobInput("job-2", "dedupe-1"));
    await client.query("COMMIT");
  } finally {
    client.release();
  }

  const [first, second] = await Promise.all([
    queue.claimNext("worker-a"),
    queue.claimNext("worker-b"),
  ]);
  expect([first, second].filter(Boolean)).toHaveLength(1);
  await expect(pool.query(
    "SELECT COUNT(*)::int AS count FROM background_jobs",
  )).resolves.toMatchObject({ rows: [{ count: 1 }] });
});

it("reclaims an expired lease and finalizes the fifth expired attempt", async () => {
  const first = await queue.claimNext("worker-a");
  expect(first?.job.attempts).toBe(1);
  now = first!.job.leaseExpiresAt!;

  const reclaimed = await queue.claimNext("worker-b");
  expect(reclaimed).toMatchObject({ disposition: "execute" });

  await pool.query(
    "UPDATE background_jobs SET attempts = max_attempts, "
      + "lease_expires_at = $1 WHERE id = $2",
    [now, reclaimed!.job.id],
  );
  const exhausted = await queue.claimNext("worker-c");
  expect(exhausted).toMatchObject({ disposition: "finalize-expired-lease" });
  expect(exhausted!.job.attempts).toBe(5);
});

function jobInput(id: string, dedupeKey: string) {
  return {
    dedupeKey,
    id,
    maxAttempts: 5,
    payload: { value: id },
    type: "test",
  };
}

async function enqueueAndClaim(
  queue: PostgresBackgroundJobQueue,
  pool: Pool,
  id: string,
  workerId: string,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await queue.enqueue(client, jobInput(id, "dedupe-" + id));
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  const claim = await queue.claimNext(workerId);
  if (!claim) throw new Error("Expected a claimed job");
  return claim;
}

async function storedJob(pool: Pool, id: string) {
  const result = await pool.query(
    "SELECT status, available_at, attempts FROM background_jobs WHERE id = $1",
    [id],
  );
  return result.rows[0];
}

async function jobStatuses(pool: Pool) {
  const result = await pool.query(
    "SELECT id, status FROM background_jobs ORDER BY id",
  );
  return Object.fromEntries(
    result.rows.map((row) => [String(row.id), String(row.status)]),
  );
}

async function seedTerminalJobs(pool: Pool, completedAt: number) {
  for (const [id, status] of [
    ["terminal-success", "succeeded"],
    ["terminal-cancel", "cancelled"],
    ["terminal-failed", "failed"],
  ] as const) {
    await pool.query(
      "INSERT INTO background_jobs "
        + "(id, type, payload, dedupe_key, status, attempts, max_attempts, "
        + "available_at, created_at, updated_at, completed_at) "
        + "VALUES ($1, 'test', '{}', $2, $3, 1, 5, $4, $4, $4, $4)",
      [id, "dedupe-" + id, status, completedAt],
    );
  }
}
~~~

在同一文件继续加入以下精确状态测试：

~~~ts
it("completes and cancels only a job owned by the worker", async () => {
  const completed = await enqueueAndClaim(queue, pool, "job-complete", "worker-a");
  await queue.complete(completed.job.id, "worker-a");
  const cancelled = await enqueueAndClaim(queue, pool, "job-cancel", "worker-a");
  await queue.cancel(cancelled.job.id, "worker-a");

  await expect(jobStatuses(pool)).resolves.toMatchObject({
    "job-cancel": "cancelled",
    "job-complete": "succeeded",
  });
  await expect(queue.complete(cancelled.job.id, "worker-b"))
    .rejects.toThrow("background_job_lease_lost");
});

it("retries at the confirmed delay and fails permanently with its finalizer", async () => {
  const claimed = await enqueueAndClaim(queue, pool, "job-retry", "worker-a");
  await expect(queue.fail(claimed.job.id, "worker-a", {
    code: "temporary",
    retryable: true,
    summary: "Temporary background job failure",
  })).resolves.toBe("retrying");
  await expect(storedJob(pool, claimed.job.id)).resolves.toMatchObject({
    available_at: now + 5_000,
    status: "pending",
  });

  now += 5_000;
  const retried = await queue.claimNext("worker-a");
  const finalizer = vi.fn(async (client: PoolClient) => {
    await client.query(
      "INSERT INTO background_job_test_markers (job_id) VALUES ($1)",
      [retried!.job.id],
    );
  });
  await expect(queue.fail(retried!.job.id, "worker-a", {
    code: "permanent",
    retryable: false,
    summary: "Permanent background job failure",
  }, finalizer)).resolves.toBe("failed");
  expect(finalizer).toHaveBeenCalledOnce();
});

it("rolls back both finalizer and failed status when finalization fails", async () => {
  const claimed = await enqueueAndClaim(queue, pool, "job-finalizer", "worker-a");
  await expect(queue.fail(claimed.job.id, "worker-a", {
    code: "permanent",
    retryable: false,
    summary: "Permanent background job failure",
  }, async () => {
    throw new Error("finalizer failed");
  })).rejects.toThrow("finalizer failed");
  await expect(storedJob(pool, claimed.job.id))
    .resolves.toMatchObject({ status: "running" });
});

it("deletes only expired terminal jobs within the batch limit", async () => {
  await seedTerminalJobs(pool, now);
  now += 31 * 24 * 60 * 60_000;
  await expect(queue.cleanup(2)).resolves.toBe(2);
  await expect(pool.query(
    "SELECT COUNT(*)::int AS count FROM background_jobs",
  )).resolves.toMatchObject({ rows: [{ count: 1 }] });
});
~~~

beforeEach 额外创建终态回调验证表：

~~~ts
await pool.query(
  "CREATE TABLE background_job_test_markers (job_id TEXT PRIMARY KEY)",
);
~~~

- [x] **Step 3: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobQueue.test.ts
$env:TEST_DATABASE_URL=$env:DATABASE_URL
pnpm test:postgres --run src/server/backgroundJobQueue.postgres.test.ts
~~~

Expected: FAIL，队列模块不存在。

- [x] **Step 4: 实现公共类型和入队/领取**

backgroundJobQueue.ts 导出：

~~~ts
export type BackgroundJobStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface BackgroundJob<TPayload = unknown> {
  attempts: number;
  availableAt: number;
  completedAt: number | null;
  createdAt: number;
  dedupeKey: string;
  id: string;
  lastErrorCode: string | null;
  leaseExpiresAt: number | null;
  lockedBy: string | null;
  maxAttempts: number;
  payload: TPayload;
  status: BackgroundJobStatus;
  type: string;
  updatedAt: number;
}

export interface BackgroundJobClaim {
  disposition: "execute" | "finalize-expired-lease";
  job: BackgroundJob;
}

export interface EnqueueBackgroundJobInput<
  TPayload = Record<string, unknown>,
> {
  availableAt?: number;
  dedupeKey: string;
  id: string;
  maxAttempts: number;
  payload: TPayload;
  type: string;
}

export type BackgroundJobFinalizer = (
  client: import("pg").PoolClient,
  job: BackgroundJob,
) => Promise<void>;
~~~

PostgresBackgroundJobQueue 构造器和方法必须精确为：

~~~ts
export class PostgresBackgroundJobQueue {
  constructor(
    pool: import("pg").Pool,
    options?: {
      leaseMs?: number;
      now?: () => number;
    },
  );

  enqueue<TPayload>(
    client: import("pg").PoolClient,
    input: EnqueueBackgroundJobInput<TPayload>,
  ): Promise<BackgroundJob<TPayload>>;
  claimNext(workerId: string): Promise<BackgroundJobClaim | null>;
  complete(jobId: string, workerId: string): Promise<void>;
  cancel(jobId: string, workerId: string): Promise<void>;
  fail(
    jobId: string,
    workerId: string,
    error: { code: string; retryable: boolean; summary: string },
    finalizer?: BackgroundJobFinalizer,
  ): Promise<"failed" | "retrying">;
  cleanup(limit?: number): Promise<number>;
}
~~~

重试和错误摘要函数精确实现为：

~~~ts
const BACKGROUND_JOB_RETRY_DELAYS = [
  5_000,
  30_000,
  120_000,
  600_000,
] as const;

export function backgroundJobRetryDelay(attempts: number) {
  const index = Math.min(
    Math.max(Math.trunc(attempts), 1) - 1,
    BACKGROUND_JOB_RETRY_DELAYS.length - 1,
  );
  return BACKGROUND_JOB_RETRY_DELAYS[index];
}

export function sanitizeBackgroundJobError(_error: unknown) {
  return {
    code: "background_job_failed",
    summary: "Background job execution failed",
  } as const;
}
~~~

实现要求：

- enqueue 使用 INSERT ... ON CONFLICT (dedupe_key) DO UPDATE SET dedupe_key = EXCLUDED.dedupe_key RETURNING。
- claimNext 使用一个 CTE、FOR UPDATE SKIP LOCKED 和 UPDATE ... RETURNING。
- 普通领取递增 attempts；第 5 次过期租约返回 finalize-expired-lease 且不递增。
- 所有完成操作都要求 id、status = running、locked_by 匹配且 lease_expires_at > now，否则抛 background_job_lease_lost。
- fail 在同一事务计算 retrying/failed；failed 时先调用 finalizer，再更新任务。
- 重试清空锁字段并按 backgroundJobRetryDelay(attempts) 设置 available_at。
- cleanup 每次最多删除 100 条；成功/取消 7 天，失败 30 天。

- [x] **Step 5: 运行队列测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobQueue.test.ts
$env:TEST_DATABASE_URL=$env:DATABASE_URL
pnpm test:postgres --run src/server/backgroundJobQueue.postgres.test.ts
pnpm exec tsc --noEmit
~~~

Expected: PASS。

- [x] **Step 6: 提交**

~~~powershell
git add src/server/backgroundJobQueue.ts src/server/backgroundJobQueue.test.ts src/server/backgroundJobQueue.postgres.test.ts
git commit -m "feat: add PostgreSQL background job queue"
~~~

## Task 4：实现 worker 运行器

**Files:**

- Create: src/server/backgroundJobWorker.ts
- Create: src/server/backgroundJobWorker.test.ts

- [x] **Step 1: 写单轮分发和失败分类测试**

~~~ts
it("dispatches one claimed job and completes it", async () => {
  queue.claimNext.mockResolvedValueOnce({
    disposition: "execute",
    job: job({ type: "known" }),
  });
  handlers.set("known", {
    execute: vi.fn().mockResolvedValue({ status: "succeeded" }),
  });

  await worker.runOnce();

  expect(queue.complete).toHaveBeenCalledWith("job-1", worker.workerId);
});

it("retries retryable errors and finalizes permanent errors", async () => {
  const handler = {
    execute: vi.fn()
      .mockRejectedValueOnce(new RetryableBackgroundJobError("smtp_delivery_failed"))
      .mockRejectedValueOnce(new PermanentBackgroundJobError("invalid_payload")),
    finalizeFailure: vi.fn(),
  };
  handlers.set("known", handler);

  await worker.runOnce();
  expect(queue.fail).toHaveBeenLastCalledWith(
    "job-1",
    worker.workerId,
    expect.objectContaining({ code: "smtp_delivery_failed", retryable: true }),
    handler.finalizeFailure,
  );
});

function job(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    attempts: 1,
    availableAt: 1_000,
    completedAt: null,
    createdAt: 1_000,
    dedupeKey: "dedupe-1",
    id: "job-1",
    lastErrorCode: null,
    leaseExpiresAt: 61_000,
    lockedBy: "worker-1",
    maxAttempts: 5,
    payload: {},
    status: "running",
    type: "known",
    updatedAt: 1_000,
    ...overrides,
  };
}
~~~

继续添加以下分支测试：

~~~ts
it("marks a handler cancellation as cancelled", async () => {
  queue.claimNext.mockResolvedValueOnce({
    disposition: "execute",
    job: job(),
  });
  handlers.set("known", {
    execute: vi.fn().mockResolvedValue({ status: "cancelled" }),
  });
  await worker.runOnce();
  expect(queue.cancel).toHaveBeenCalledWith("job-1", worker.workerId);
});

it("finalizes an expired fifth lease without executing the handler", async () => {
  const execute = vi.fn();
  const finalizeFailure = vi.fn();
  handlers.set("known", { execute, finalizeFailure });
  queue.claimNext.mockResolvedValueOnce({
    disposition: "finalize-expired-lease",
    job: job({ attempts: 5 }),
  });
  await worker.runOnce();
  expect(execute).not.toHaveBeenCalled();
  expect(queue.fail).toHaveBeenCalledWith(
    "job-1",
    worker.workerId,
    expect.objectContaining({
      code: "job_lease_expired_after_final_attempt",
      retryable: false,
    }),
    finalizeFailure,
  );
});

it("fails an unknown type permanently without logging its payload", async () => {
  queue.claimNext.mockResolvedValueOnce({
    disposition: "execute",
    job: job({ payload: { token: "secret" }, type: "unknown" }),
  });
  await worker.runOnce();
  expect(queue.fail).toHaveBeenCalledWith(
    "job-1",
    worker.workerId,
    expect.objectContaining({
      code: "unknown_background_job_type",
      retryable: false,
    }),
    undefined,
  );
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain("secret");
});

it("waits for in-flight work when stopped", async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  handlers.set("known", {
    execute: vi.fn(async () => {
      await gate;
      return { status: "succeeded" as const };
    }),
  });
  queue.claimNext.mockResolvedValueOnce({
    disposition: "execute",
    job: job(),
  });
  const running = worker.start();
  const stopping = worker.stop();
  expect(queue.complete).not.toHaveBeenCalled();
  releaseGate();
  await stopping;
  await running;
  expect(queue.complete).toHaveBeenCalledOnce();
});

it("backs off repeated database claim failures", async () => {
  const sleep = vi.fn(async (_milliseconds: number, signal: AbortSignal) => {
    if (sleep.mock.calls.length < 2) return;
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  });
  queue.claimNext
    .mockRejectedValueOnce(new Error("database down"))
    .mockRejectedValueOnce(new Error("database still down"));
  const retryingWorker = createWorker({ sleep });

  const running = retryingWorker.start();
  await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(2));
  await retryingWorker.stop();
  await running;

  expect(sleep.mock.calls.map(([milliseconds]) => milliseconds))
    .toEqual([1_000, 2_000]);
});

it("runs cleanup at startup and no more than once per hour", async () => {
  queue.claimNext.mockResolvedValue(null);
  await worker.runOnce();
  await worker.runOnce();
  expect(queue.cleanup).toHaveBeenCalledTimes(1);
  now += 60 * 60_000;
  await worker.runOnce();
  expect(queue.cleanup).toHaveBeenCalledTimes(2);
});
~~~

测试 helper 精确为：

~~~ts
function createWorker(
  overrides: Partial<BackgroundJobWorkerOptions> = {},
) {
  return new BackgroundJobWorker({
    handlers,
    logger,
    now: () => now,
    queue,
    sleep,
    workerId: "worker-1",
    ...overrides,
  });
}
~~~

- [x] **Step 2: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobWorker.test.ts
~~~

Expected: FAIL，worker 模块不存在。

- [x] **Step 3: 实现 worker 契约**

~~~ts
export interface BackgroundJobHandler {
  execute(job: BackgroundJob): Promise<
    { status: "cancelled" } | { status: "succeeded" }
  >;
  finalizeFailure?: BackgroundJobFinalizer;
}

export class RetryableBackgroundJobError extends Error {
  readonly retryable = true;
  constructor(readonly code: string);
}

export class PermanentBackgroundJobError extends Error {
  readonly retryable = false;
  constructor(readonly code: string);
}

export interface BackgroundJobWorkerOptions {
  cleanupEveryMs?: number;
  concurrency?: number;
  handlers: ReadonlyMap<string, BackgroundJobHandler>;
  idlePollMs?: number;
  logger?: {
    error(event: string, details: Record<string, string | number>): void;
  };
  now?: () => number;
  queue: Pick<
    PostgresBackgroundJobQueue,
    "cancel" | "claimNext" | "cleanup" | "complete" | "fail"
  >;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  workerId?: string;
}

export class BackgroundJobWorker {
  readonly workerId: string;
  constructor(options: BackgroundJobWorkerOptions);
  runOnce(): Promise<boolean>;
  start(): Promise<void>;
  stop(): Promise<void>;
}
~~~

runOnce 返回是否领取到任务。start 创建 concurrency 个循环；空队列等待一秒；领取数据库错误按 1、2、5、10 秒上限退避。stop 触发 AbortController，只中止等待，不强制中断正在执行的 handler。

未知类型使用 permanent code unknown_background_job_type。日志只允许 jobId、type、attempts、code 和 workerId。

start 启动时执行一次 cleanup，之后用 now 和 cleanupEveryMs 保证最多每小时执行一次；多个并发循环通过进程内 maintenance promise 共用同一次清理。

- [x] **Step 4: 运行测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobWorker.test.ts
pnpm exec tsc --noEmit
~~~

Expected: PASS。

- [x] **Step 5: 提交**

~~~powershell
git add src/server/backgroundJobWorker.ts src/server/backgroundJobWorker.test.ts
git commit -m "feat: run leased background jobs"
~~~

## Task 5：邀请事务内创建投递任务

**Files:**

- Create: src/server/workspaceInviteDeliveryJobs.ts
- Create: src/server/workspaceInviteDeliveryJobs.test.ts
- Modify: src/server/postgresWorkspaceInviteStore.ts
- Modify: src/server/postgresWorkspaceInviteStore.test.ts
- Modify: src/server/postgresWorkspaceInviteStore.postgres.test.ts
- Modify: src/server/applicationServices.ts
- Modify: src/server/applicationServices.test.ts

- [ ] **Step 1: 写生产者载荷失败测试**

~~~ts
it("enqueues an encrypted idempotent invite delivery job", async () => {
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
    const stored = await pool.query(
      "SELECT payload::text AS payload FROM background_jobs WHERE id = $1",
      [first.id],
    );
    expect(stored.rows[0].payload).not.toContain("raw-token");
  } finally {
    client.release();
  }
});
~~~

- [ ] **Step 2: 写邀请原子入队失败测试**

在 postgresWorkspaceInviteStore.test.ts 改造默认 deliveryJobs 测试替身，并增加：

~~~ts
it("rolls back the invite and audit when transactional enqueue fails", async () => {
  const failingStore = createInviteStore({
    enqueue: vi.fn().mockRejectedValue(new Error("queue unavailable")),
  });

  await expect(failingStore.createInvite({
    actorUserId: "owner-1",
    email: "recipient@example.com",
    role: "viewer",
    workspaceId: "workspace-1",
  })).rejects.toThrow("queue unavailable");

  await expect(pool.query(
    "SELECT COUNT(*)::int AS count FROM workspace_invites",
  )).resolves.toMatchObject({ rows: [{ count: 0 }] });
  await expect(pool.query(
    "SELECT COUNT(*)::int AS count FROM workspace_audit_events",
  )).resolves.toMatchObject({ rows: [{ count: 0 }] });
});
~~~

现有需要 rawToken 的测试通过 recording enqueuer 捕获 enqueue input，不再从仓储返回值读取令牌。

- [ ] **Step 3: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/workspaceInviteDeliveryJobs.test.ts src/server/postgresWorkspaceInviteStore.test.ts src/server/applicationServices.test.ts
~~~

Expected: FAIL，生产者不存在且仓储仍返回 rawToken。

- [ ] **Step 4: 实现邀请任务生产者**

~~~ts
export const WORKSPACE_INVITE_DELIVERY_JOB_TYPE =
  "workspace-invite.delivery";

export interface WorkspaceInviteDeliveryJobPayload {
  encryptedToken: EncryptedBackgroundJobValue;
  expectedTokenHash: string;
  inviteId: string;
  workspaceId: string;
}

export class WorkspaceInviteDeliveryJobProducer {
  constructor(options: {
    cipher: BackgroundJobPayloadCipher;
    idFactory?: () => string;
    now?: () => number;
    queue: Pick<PostgresBackgroundJobQueue, "enqueue">;
  });

  enqueue(
    client: PoolClient,
    input: {
      inviteId: string;
      rawToken: string;
      tokenHash: string;
      workspaceId: string;
    },
  ): Promise<BackgroundJob<WorkspaceInviteDeliveryJobPayload>>;
}
~~~

job ID 使用 background-job-UUID；dedupe key 精确为 type + 冒号 + inviteId + 冒号 + tokenHash；maxAttempts 为 5。

- [ ] **Step 5: 改造邀请仓储事务**

PostgresWorkspaceInviteStoreOptions 新增必填：

~~~ts
deliveryJobs: Pick<WorkspaceInviteDeliveryJobProducer, "enqueue">;
~~~

createInvite 和 resendInvite 在写审计之后、COMMIT 之前调用 deliveryJobs.enqueue(client, ...)。两者返回类型改为 Promise<WorkspaceInviteSummary>。删除 markDeliveryResult；后续由 job handler 直接执行受限状态更新。

所有 new PostgresWorkspaceInviteStore 调用点必须显式传入 producer 或测试替身，不提供静默 no-op 默认值。

- [ ] **Step 6: 组装 Web 服务图**

applicationServices.ts 使用 workspaceInviteSecret 创建：

~~~ts
const backgroundJobQueue = new PostgresBackgroundJobQueue(pool);
const backgroundJobPayloadCipher =
  new BackgroundJobPayloadCipher(workspaceInviteSecret);
const workspaceInviteDeliveryJobs = new WorkspaceInviteDeliveryJobProducer({
  cipher: backgroundJobPayloadCipher,
  queue: backgroundJobQueue,
});
~~~

把 producer 注入 PostgresWorkspaceInviteStore，并在返回服务图中暴露 backgroundJobQueue、backgroundJobPayloadCipher 和 workspaceInviteDeliveryJobs 供测试验证。

- [ ] **Step 7: 运行测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/server/workspaceInviteDeliveryJobs.test.ts src/server/postgresWorkspaceInviteStore.test.ts src/server/applicationServices.test.ts
pnpm exec tsc --noEmit
~~~

Expected: PASS。

- [ ] **Step 8: 提交**

~~~powershell
git add src/server/workspaceInviteDeliveryJobs.ts src/server/workspaceInviteDeliveryJobs.test.ts src/server/postgresWorkspaceInviteStore.ts src/server/postgresWorkspaceInviteStore.test.ts src/server/postgresWorkspaceInviteStore.postgres.test.ts src/server/applicationServices.ts src/server/applicationServices.test.ts
git commit -m "feat: enqueue invitation delivery transactionally"
~~~

## Task 6：实现邀请邮件任务处理器

**Files:**

- Create: src/server/workspaceInviteDeliveryJobHandler.ts
- Create: src/server/workspaceInviteDeliveryJobHandler.test.ts
- Modify: src/server/workspaceInviteMailer.ts
- Modify: src/server/workspaceInviteMailer.test.ts

- [x] **Step 1: 写当前邀请发送一次测试**

~~~ts
it("sends the current invitation once and marks it sent", async () => {
  const result = await handler.execute(job);

  expect(result).toEqual({ status: "succeeded" });
  expect(mailer.send).toHaveBeenCalledWith(expect.objectContaining({
    email: "member@example.com",
    messageId: expect.stringContaining("job-1"),
    url: expect.stringContaining("#token=raw-token"),
  }));
  await expect(inviteDelivery(pool, "invite-1")).resolves.toMatchObject({
    delivery_status: "sent",
    last_sent_at: now,
  });

  await handler.execute(job);
  expect(mailer.send).toHaveBeenCalledTimes(1);
});
~~~

- [x] **Step 2: 写取消和最终失败测试**

~~~ts
it.each(["revoked", "expired", "accepted", "declined"])(
  "cancels a %s invitation without sending",
  async (status) => {
    await setInviteStatus(pool, status);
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
  await expect(inviteDelivery(pool, "invite-1"))
    .resolves.toMatchObject({ delivery_status: "failed" });
});
~~~

继续加入以下错误和竞态测试：

~~~ts
it("cancels a task whose token was rotated", async () => {
  await rotateInviteToken(pool, "invite-1", "replacement-hash");
  await expect(handler.execute(job)).resolves.toEqual({ status: "cancelled" });
  expect(mailer.send).not.toHaveBeenCalled();
});

it("keeps delivery pending after a retryable SMTP failure", async () => {
  mailer.send.mockRejectedValueOnce(new Error("SMTP unavailable"));
  await expect(handler.execute(job)).rejects.toMatchObject({
    code: "workspace_invite_smtp_failed",
    retryable: true,
  });
  await expect(inviteDelivery(pool, "invite-1")).resolves.toMatchObject({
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
~~~

- [x] **Step 3: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/workspaceInviteDeliveryJobHandler.test.ts src/server/workspaceInviteMailer.test.ts
~~~

Expected: FAIL，handler 不存在，mailer 不接受 messageId。

- [x] **Step 4: 扩展 mailer**

WorkspaceInviteMailInput 增加 messageId: string。transport.sendMail 必须传 messageId。

workspaceInviteMailer.ts 还需导出永久配置错误：

~~~ts
export class WorkspaceInviteMailConfigurationError extends Error {
  constructor() {
    super("Workspace invitation SMTP is not configured");
    this.name = "WorkspaceInviteMailConfigurationError";
  }
}
~~~

生产环境既无 transport 也无 capture 时抛该错误。handler 将它映射为 PermanentBackgroundJobError("workspace_invite_mail_unavailable")；其他 send 错误映射为可重试错误。

createWorkspaceInviteMailerFromEnvironment 的 nodemailer transport 增加：

~~~ts
connectionTimeout: 10_000,
greetingTimeout: 10_000,
socketTimeout: 20_000,
~~~

邮件捕获文件可记录 messageId，但不得新增 token 独立字段；URL 保持既有 E2E 格式。

- [x] **Step 5: 实现 handler**

~~~ts
export class WorkspaceInviteDeliveryJobHandler
  implements BackgroundJobHandler {
  readonly finalizeFailure: BackgroundJobFinalizer;

  constructor(options: {
    appUrl: string;
    cipher: BackgroundJobPayloadCipher;
    mailer: Pick<WorkspaceInviteMailer, "send">;
    now?: () => number;
    pool: Pool;
    tokenService: WorkspaceInviteTokenService;
  });

  execute(job: BackgroundJob): Promise<
    { status: "cancelled" } | { status: "succeeded" }
  >;
}
~~~

实现顺序必须与设计一致：

1. 先解析非敏感 payload 字段，再按 job id/type 解密 token。
2. hashRawToken 必须等于 expectedTokenHash。
3. BEGIN 后 SELECT invite/workspace/inviter FOR UPDATE。
4. 状态、到期或 hash 不匹配时 COMMIT 并取消。
5. 相同 hash 已 sent 时 COMMIT 并成功，不发邮件。
6. 调用 mailer.send，messageId 使用 job.id 和 APP_URL hostname。
7. 成功 UPDATE sent、last_delivery_attempt_at、last_sent_at 后 COMMIT。
8. SMTP 抛错时 UPDATE last_delivery_attempt_at、COMMIT，再抛 RetryableBackgroundJobError("workspace_invite_smtp_failed")。
9. payload/crypto 错误转换为 PermanentBackgroundJobError("invalid_workspace_invite_delivery_payload")。

finalizeFailure 只依赖非敏感 workspaceId、inviteId、expectedTokenHash，在传入的 PoolClient 上执行受限 UPDATE。

- [x] **Step 6: 运行测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/server/workspaceInviteDeliveryJobHandler.test.ts src/server/workspaceInviteMailer.test.ts
pnpm exec tsc --noEmit
~~~

Expected: PASS。

- [x] **Step 7: 提交**

~~~powershell
git add src/server/workspaceInviteDeliveryJobHandler.ts src/server/workspaceInviteDeliveryJobHandler.test.ts src/server/workspaceInviteMailer.ts src/server/workspaceInviteMailer.test.ts
git commit -m "feat: deliver invitation jobs safely"
~~~

## Task 7：切换邀请 API 为异步契约

**Files:**

- Modify: src/shared/workspaceInvites.ts
- Modify: src/app/api/workspaces/[workspaceId]/invites/handlers.ts
- Modify: src/app/api/workspaces/[workspaceId]/invites/route.test.ts
- Modify: src/app/api/workspaces/[workspaceId]/invites/route.ts
- Modify: src/app/api/workspaces/[workspaceId]/invites/[inviteId]/route.ts
- Modify: src/app/api/workspaces/[workspaceId]/invites/[inviteId]/resend/route.ts
- Modify: src/features/editor/persistence/workspaceInviteRepository.test.ts

- [x] **Step 1: 把路由测试改为期望立即入队响应**

删除同步 mailer 测试替身和 delivery warning 用例，新增：

~~~ts
it("returns the queued invitation without waiting for SMTP", async () => {
  const response = await createHandlers().POST(
    jsonRequest({ email: "member@example.com", role: "viewer" }, owner.token),
    workspaceId,
  );

  expect(response.status).toBe(201);
  await expect(response.json()).resolves.toMatchObject({
    deliveryQueued: true,
    invite: { deliveryStatus: "pending", role: "viewer" },
  });
});

it("returns 202 when a resend is queued", async () => {
  await createHandlers().POST(
    jsonRequest({ email: "member@example.com", role: "editor" }, owner.token),
    workspaceId,
  );
  now += 60_001;

  const response = await createHandlers().resend(
    authenticatedRequest("POST", owner.token),
    workspaceId,
    "invite-1",
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toMatchObject({
    deliveryQueued: true,
    invite: { deliveryStatus: "pending" },
  });
});
~~~

- [x] **Step 2: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/app/api/workspaces/[workspaceId]/invites/route.test.ts src/features/editor/persistence/workspaceInviteRepository.test.ts
~~~

Expected: FAIL，响应仍使用 deliveryWarning 且重发为 200。

- [x] **Step 3: 修改共享类型和 handler**

~~~ts
export interface WorkspaceInviteMutationResponse {
  deliveryQueued: true;
  invite: WorkspaceInviteSummary;
}
~~~

WorkspaceInviteRouteDependencies 删除 appUrl、mailer 和 markDeliveryResult。POST 调用 createInvite 后直接返回：

~~~ts
return NextResponse.json(
  { deliveryQueued: true, invite: created },
  { status: 201 },
);
~~~

resend 直接返回相同结构，status 202。删除 deliverInvitation 和 invitationUrl。

三个 route 文件只从 createPostgresServices 取 authStore、workspaceInviteLimiter、workspaceInviteStore。

- [x] **Step 4: 更新 repository 契约测试**

测试 mutation 使用：

~~~ts
const mutation: WorkspaceInviteMutationResponse = {
  deliveryQueued: true,
  invite: sentInvite({ deliveryStatus: "pending" }),
};
~~~

保留路径和请求 body 的精确断言。

- [x] **Step 5: 运行测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/app/api/workspaces/[workspaceId]/invites/route.test.ts src/features/editor/persistence/workspaceInviteRepository.test.ts
pnpm exec tsc --noEmit
~~~

Expected: PASS。

- [x] **Step 6: 提交**

~~~powershell
git add src/shared/workspaceInvites.ts src/app/api/workspaces/[workspaceId]/invites/handlers.ts src/app/api/workspaces/[workspaceId]/invites/route.test.ts src/app/api/workspaces/[workspaceId]/invites/route.ts src/app/api/workspaces/[workspaceId]/invites/[inviteId]/route.ts src/app/api/workspaces/[workspaceId]/invites/[inviteId]/resend/route.ts src/features/editor/persistence/workspaceInviteRepository.test.ts
git commit -m "feat: expose queued invitation delivery"
~~~

## Task 8：增加邀请投递状态和静默轮询

**Files:**

- Modify: src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.tsx
- Modify: src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.test.tsx

- [x] **Step 1: 写五秒轮询失败测试**

~~~ts
it("polls silently while delivery is pending and stops after it settles", async () => {
  vi.useFakeTimers();
  inviteRepositoryMock.listSent
    .mockResolvedValueOnce([invite({ deliveryStatus: "pending" })])
    .mockResolvedValueOnce([invite({ deliveryStatus: "sent" })]);

  render(<WorkspaceInvitesTab workspaceId="workspace-1" />);
  expect(await screen.findByText("待发送")).toBeInTheDocument();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(inviteRepositoryMock.listSent).toHaveBeenCalledTimes(2);
  expect(screen.getByText("已发送")).toBeInTheDocument();
  expect(screen.queryByText("正在加载邀请...")).not.toBeInTheDocument();

  await vi.advanceTimersByTimeAsync(10_000);
  expect(inviteRepositoryMock.listSent).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});
~~~

继续加入以下界面状态和清理测试：

~~~ts
it.each([
  ["pending", "待发送"],
  ["sent", "已发送"],
  ["failed", "发送失败"],
] as const)("labels %s delivery as %s", async (deliveryStatus, label) => {
  inviteRepositoryMock.listSent.mockResolvedValue([
    invite({ deliveryStatus }),
  ]);
  render(<WorkspaceInvitesTab workspaceId="workspace-1" />);
  expect(await screen.findByText(label)).toBeInTheDocument();
});

it("reports queued creation instead of synchronous delivery", async () => {
  const user = userEvent.setup();
  inviteRepositoryMock.create.mockResolvedValue({
    deliveryQueued: true,
    invite: invite({ deliveryStatus: "pending" }),
  });
  render(<WorkspaceInvitesTab workspaceId="workspace-1" />);
  await submitInviteForm(user);
  expect(await screen.findByText("邀请已加入发送队列")).toBeInTheDocument();
});

it("clears the pending poll when unmounted or switched to another workspace", async () => {
  vi.useFakeTimers();
  inviteRepositoryMock.listSent.mockResolvedValue([
    invite({ deliveryStatus: "pending" }),
  ]);
  const view = render(<WorkspaceInvitesTab workspaceId="workspace-1" />);
  await screen.findByText("待发送");
  view.rerender(<WorkspaceInvitesTab workspaceId="workspace-2" />);
  view.unmount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(inviteRepositoryMock.listSent).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});
~~~

测试文件增加以下交互 helper：

~~~ts
async function submitInviteForm(
  user: ReturnType<typeof userEvent.setup>,
) {
  await user.type(
    screen.getByLabelText("成员邮箱"),
    "member@example.com",
  );
  await user.click(screen.getByRole("combobox", { name: "邀请角色" }));
  await user.click(await screen.findByRole("option", { name: "编辑者" }));
  await user.click(screen.getByRole("button", { name: "发送邀请" }));
}
~~~

- [x] **Step 2: 运行测试确认 RED**

Run:

~~~powershell
pnpm test --run src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.test.tsx
~~~

Expected: FAIL，没有投递标签和轮询。

- [x] **Step 3: 实现静默刷新**

把 loadInvites 拆为：

~~~ts
const loadInvites = useCallback(async (silent = false) => {
  if (!silent) setIsLoading(true);
  if (!silent) setError("");
  try {
    setInvites(await workspaceInviteRepository.listSent(workspaceId));
  } catch (caught) {
    if (!silent) setError(errorMessage(caught, "邀请记录加载失败"));
  } finally {
    if (!silent) setIsLoading(false);
  }
}, [workspaceId]);
~~~

计算 hasPendingDelivery，并使用 useEffect 在 true 时创建 5 秒 setInterval；cleanup 必须 clearInterval。

增加 DELIVERY_STATUS_LABELS，Badge 只显示待发送、已发送、发送失败，不再用业务 status 代替投递状态。业务 status 仍在终态历史区域展示。

reportMutation 使用 deliveryQueued，不读取 deliveryWarning，并显示“邀请已加入发送队列”或“邀请已重新加入发送队列”。

- [x] **Step 4: 运行测试确认 GREEN**

Run:

~~~powershell
pnpm test --run src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.test.tsx
pnpm exec tsc --noEmit
~~~

Expected: PASS；没有未清理 timer 警告。

- [x] **Step 5: 提交**

~~~powershell
git add src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.tsx src/features/editor/components/sidebar/workspace-manager/WorkspaceInvitesTab.test.tsx
git commit -m "feat: track queued invitation delivery"
~~~

## Task 9：接入独立 worker 进程和部署

**Files:**

- Create: scripts/background-worker.ts
- Modify: package.json
- Modify: scripts/dev-fullstack.mjs
- Modify: Dockerfile
- Modify: docker-compose.yml
- Modify: .env.example
- Modify: docs/development.md
- Modify: docs/deployment.md
- Modify: docs/features.md

- [x] **Step 1: 写 worker 入口所需的配置测试**

在 backgroundJobWorker.test.ts 增加并导出 parseBackgroundJobConcurrency：

~~~ts
it.each([
  [undefined, 4],
  ["1", 1],
  ["8", 8],
])("parses worker concurrency %s", (value, expected) => {
  expect(parseBackgroundJobConcurrency(value)).toBe(expected);
});

it.each(["0", "-1", "1.5", "abc"])(
  "rejects invalid worker concurrency %s",
  (value) => {
    expect(() => parseBackgroundJobConcurrency(value))
      .toThrow("BACKGROUND_JOB_CONCURRENCY");
  },
);
~~~

- [x] **Step 2: 运行配置测试确认 RED**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobWorker.test.ts
~~~

Expected: FAIL，配置解析函数不存在。

- [x] **Step 3: 创建 worker 入口**

background-worker.ts 必须：

1. import dotenv/config。
2. createDatabasePool。
3. 读取 AUTH_HASH_SECRET，生产环境缺失或小于 32 字节时立即退出。
4. 创建 PostgresBackgroundJobQueue、BackgroundJobPayloadCipher、WorkspaceInviteTokenService、WorkspaceInviteMailer 和 WorkspaceInviteDeliveryJobHandler。
5. 注册 WORKSPACE_INVITE_DELIVERY_JOB_TYPE。
6. 创建 BackgroundJobWorker 并 await start。
7. SIGINT/SIGTERM 只触发一次 shutdown，await worker.stop 和 pool.end。

package.json 增加：

~~~json
"dev:worker": "tsx scripts/background-worker.ts",
"worker": "tsx scripts/background-worker.ts"
~~~

dev-fullstack.mjs 在协同服务和 Next 服务之外启动 dev:worker。

- [x] **Step 4: 添加 Docker worker**

Dockerfile 增加与 collaboration 相同 deps 基础的 worker target：

~~~dockerfile
FROM deps AS worker
ENV NODE_ENV=production
COPY . .
USER node
CMD ["pnpm", "worker"]
~~~

docker-compose.yml 增加 worker 服务，复用 x-app-environment，并显式传入 APP_URL、SMTP_*、AUTH_MAIL_CAPTURE_*、BACKGROUND_JOB_CONCURRENCY。depends_on migrate completed 和 postgres healthy；restart unless-stopped；挂载 uploads_data 到 /app/server/data/uploads。

- [x] **Step 5: 更新配置和中文运维文档**

.env.example 增加：

~~~dotenv
# Independent PostgreSQL background worker
BACKGROUND_JOB_CONCURRENCY=4
~~~

development.md 说明 pnpm dev:fullstack 会启动 worker，单独调试使用 pnpm dev:worker。

deployment.md 增加迁移 -> worker -> web 发布顺序、查看 worker 日志、停止 Web 后排空任务的 SQL、AUTH_HASH_SECRET 更换限制和设计文档中的回滚 SQL。

features.md 把“SMTP 失败立即返回告警”更新为“邀请先进入队列，界面显示待发送/已发送/失败并允许重发”。

- [x] **Step 6: 验证配置和构建**

Run:

~~~powershell
pnpm test --run src/server/backgroundJobWorker.test.ts
pnpm exec tsc --noEmit
docker compose config --quiet
pnpm build
~~~

Expected: 全部 exit 0，Compose 包含 worker 服务。

- [x] **Step 7: 提交**

~~~powershell
git add scripts/background-worker.ts package.json scripts/dev-fullstack.mjs Dockerfile docker-compose.yml .env.example docs/development.md docs/deployment.md docs/features.md src/server/backgroundJobWorker.ts src/server/backgroundJobWorker.test.ts
git commit -m "feat: run a dedicated background worker"
~~~

## Task 10：更新异步邀请 E2E 并完成全量验收

**Files:**

- Modify: e2e/support.ts
- Modify: e2e/workspace-invitations.spec.ts

- [ ] **Step 1: 让邮件等待函数区分重发前后的 URL**

把 helper 改为：

~~~ts
export async function waitForCapturedInvite(
  email: string,
  options: { excludingUrl?: string } = {},
) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const match = [...readMailCaptures()].reverse().find((capture) =>
      capture.to === email
      && capture.purpose === "workspace-invite"
      && typeof capture.url === "string"
      && capture.url !== options.excludingUrl,
    );
    if (match && typeof match.url === "string") return match.url;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error("No new captured workspace invitation for " + email);
}
~~~

新增 queue helper：

~~~ts
export function backgroundJobCount(
  type: string,
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled",
) {
  return queryScalar(
    "SELECT COUNT(*) FROM background_jobs WHERE type = :'type' AND status = :'status'",
    { status, type },
  );
}
~~~

- [ ] **Step 2: 更新 E2E 断言**

创建邀请后先断言管理页出现“待发送”，随后轮询变为“已发送”，再读取捕获 URL。

重发测试改为：

~~~ts
const secondInviteUrl = await waitForCapturedInvite(recipient.email, {
  excludingUrl: firstInviteUrl,
});
expect(secondInviteUrl).not.toBe(firstInviteUrl);
await expectInviteUrlRejected(browser, firstInviteUrl, "invite_not_found");
await expectInviteUrlResolved(browser, secondInviteUrl);
~~~

测试结束前断言 workspace-invite.delivery 不存在 pending/running 重复任务，并保留旧链接失效、撤销和过期行为。

- [ ] **Step 3: 启动更新后的 Docker 服务**

Run:

~~~powershell
docker compose up -d --build migrate web worker collaboration
docker compose ps
~~~

Expected: postgres、redis、web、worker、collaboration 运行；migrate 成功退出。

- [ ] **Step 4: 运行关键 E2E**

Run:

~~~powershell
pnpm exec playwright test e2e/workspace-invitations.spec.ts
~~~

Expected: 全部 PASS；worker 日志无原始令牌、URL 或邮箱。

- [ ] **Step 5: 运行全量验证**

Run:

~~~powershell
pnpm test --run
$env:TEST_DATABASE_URL=$env:DATABASE_URL
pnpm test:postgres
pnpm exec tsc --noEmit
pnpm build
git diff --check
~~~

Expected:

- Vitest 0 failed。
- PostgreSQL integration 0 failed。
- TypeScript exit 0。
- Next production build exit 0。
- git diff --check 无输出。

- [ ] **Step 6: 检查验收数据和敏感信息**

Run:

~~~powershell
docker compose exec -T postgres psql -U postgres -d nexus -c "SELECT status, COUNT(*) FROM background_jobs GROUP BY status ORDER BY status"
docker compose logs worker
~~~

确认：

- 没有长期 running 的邀请任务。
- 任务 payload 不包含邮件地址、邀请 URL 或 raw token。
- worker 日志只包含 jobId、type、attempts、workerId 和固定错误码。
- sent/failed 邀请状态与任务终态一致。

- [ ] **Step 7: 提交 E2E 和验收改动**

~~~powershell
git add e2e/support.ts e2e/workspace-invitations.spec.ts
git commit -m "test: verify durable invitation delivery"
~~~

## 计划自检

- 需求覆盖：设计中的迁移、加密、幂等、租约、重试、终态回调、邀请事务、worker、API、UI、Docker、回滚和 E2E 均有对应任务。
- 范围控制：注册/重置验证码、搜索、通知、历史快照、管理后台、指标和 Redis 队列没有进入本计划。
- 类型一致性：任务类型统一为 workspace-invite.delivery；生产者载荷、handler、worker registry 和 E2E SQL 使用相同值。
- 状态一致性：队列使用 pending/running/succeeded/failed/cancelled；邀请投递继续使用 pending/sent/failed。
- 安全一致性：raw token 只在邀请事务内和 worker 解密后的内存中出现；数据库 JSON、错误字段和日志不写明文。
- 验证顺序：每项生产代码前都有失败测试，每个任务独立提交，最后执行完整测试、真实 PostgreSQL、类型检查、构建和 E2E。
