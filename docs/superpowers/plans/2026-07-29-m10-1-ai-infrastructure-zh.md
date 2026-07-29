# M10.1 AI 基础设施 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不开放最终用户 AI 入口的前提下，交付可配置、可测试、可审计、受配额约束并支持取消和流式输出的 OpenAI 兼容 AI 基础设施。

**Architecture:** 新增只在服务端运行的 `src/server/ai` 边界：Provider 只处理供应商协议，Orchestrator 只处理运行生命周期，PostgreSQL Store 负责运行与每日 token 原子记账，Redis Admission Limiter 负责短窗口请求和并发流。M10.1 只暴露已认证的能力查询和运行取消 API，文本改写、任务提取和问答入口留给 M10.2～M10.4。

**Tech Stack:** Next.js 15 Route Handlers、TypeScript、原生 Fetch/ReadableStream、PostgreSQL 16、Redis 6、prom-client、Vitest、pg-mem、Docker Compose。

---

## 文件结构

- `src/server/ai/aiTypes.ts`：稳定领域类型、Provider 输入输出和 Store 契约。
- `src/server/ai/aiConfig.ts`：仅服务端读取并验证 `AI_*` 环境变量。
- `src/server/ai/aiErrors.ts`：稳定错误码、HTTP 状态与中文消息。
- `src/server/ai/openAiCompatibleProvider.ts`：OpenAI 兼容 HTTP、SSE、JSON 和 embedding 适配。
- `src/server/ai/postgresAiRunStore.ts`：运行幂等创建、状态迁移和查询。
- `src/server/ai/postgresAiQuotaStore.ts`：用户/工作区每日 token 预留、结算和释放。
- `src/server/ai/redisAiAdmissionLimiter.ts`：每用户分钟请求数与活动流并发限制。
- `src/server/ai/aiRunCancellationRegistry.ts`：Web 进程内 AbortController 注册与幂等取消。
- `src/server/ai/aiOrchestrator.ts`：按固定顺序编排准入、运行、Provider、结算和终态。
- `src/server/ai/aiSse.ts`：唯一的浏览器 SSE 事件编码器。
- `src/server/ai/aiMetrics.ts`：低基数 AI Prometheus 指标。
- `src/app/api/ai/capabilities/handlers.ts`：认证后的能力与用户额度查询。
- `src/app/api/ai/capabilities/route.ts`：数据库开关和可观测性装配。
- `src/app/api/ai/runs/[runId]/handlers.ts`：仅允许运行所有者取消。
- `src/app/api/ai/runs/[runId]/route.ts`：取消路由装配。
- `scripts/fake-ai-provider.ts`：确定性 OpenAI 兼容本地服务。
- `docs/m10-1-status-zh.md`：范围、配置、验收命令与后续阶段边界。

### Task 1：AI 领域契约、配置和稳定错误

**Files:**
- Create: `src/server/ai/aiTypes.ts`
- Create: `src/server/ai/aiConfig.ts`
- Create: `src/server/ai/aiConfig.test.ts`
- Create: `src/server/ai/aiErrors.ts`
- Create: `src/server/ai/aiErrors.test.ts`

- [ ] **Step 1: 写配置与错误映射失败测试**

```ts
import { describe, expect, it } from "vitest";
import { readAiConfig } from "./aiConfig";

describe("readAiConfig", () => {
  it("keeps AI disabled unless every required service setting is present", () => {
    expect(readAiConfig({ AI_ENABLED: "true" }).enabled).toBe(false);
  });

  it("rejects a non-HTTPS production provider", () => {
    expect(() => readAiConfig({
      AI_API_KEY: "secret",
      AI_BASE_URL: "http://provider.example/v1",
      AI_CHAT_MODEL: "chat-test",
      AI_EMBEDDING_MODEL: "embed-test",
      AI_ENABLED: "true",
      NODE_ENV: "production",
      REDIS_URL: "redis://redis:6379",
    })).toThrow("AI_BASE_URL must use HTTPS in production");
  });
});
```

```ts
import { describe, expect, it } from "vitest";
import { AiDomainError, aiErrorResponse } from "./aiErrors";

describe("AI stable errors", () => {
  it("does not expose provider details", async () => {
    const response = aiErrorResponse(new AiDomainError("provider_unavailable"));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      code: "provider_unavailable",
      error: "AI 服务暂时不可用",
      retryable: true,
    });
  });
});
```

- [ ] **Step 2: 运行测试并确认因模块不存在而失败**

Run: `pnpm test --run src/server/ai/aiConfig.test.ts src/server/ai/aiErrors.test.ts`

Expected: FAIL，Vitest 报告无法解析 `./aiConfig` 和 `./aiErrors`。

- [ ] **Step 3: 定义稳定契约与严格配置**

```ts
export const AI_OPERATIONS = [
  "rewrite", "shorten", "expand", "summarize", "translate", "extract_tasks", "ask",
] as const;
export type AiOperation = typeof AI_OPERATIONS[number];
export type AiRunStatus = "reserved" | "running" | "succeeded" | "cancelled" | "failed";
export interface AiUsage { inputTokens: number; outputTokens: number }
export interface AiTextChunk { text: string; usage?: AiUsage }
export interface AiTextInput {
  operation: AiOperation;
  system: string;
  user: string;
  maxOutputTokens: number;
}
export interface AiObjectInput<T> extends AiTextInput {
  schema: Record<string, unknown>;
  schemaName: string;
  validate(value: unknown): T;
}
export interface AiObjectResult<T> { value: T; usage: AiUsage }
export interface AiEmbeddingInput { texts: string[] }
export interface AiEmbeddingResult { vectors: number[][]; usage: AiUsage }
export interface AiProvider {
  streamText(input: AiTextInput, signal: AbortSignal): AsyncIterable<AiTextChunk>;
  generateObject<T>(input: AiObjectInput<T>, signal: AbortSignal): Promise<AiObjectResult<T>>;
  embed(input: AiEmbeddingInput, signal: AbortSignal): Promise<AiEmbeddingResult>;
}
```

`readAiConfig` 必须解析设计文档中的全部默认值，数字必须是正整数；只有 `AI_ENABLED=true`、Provider 四个必填字段和 `REDIS_URL` 全部存在时才返回 `enabled: true`。生产环境只接受 HTTPS，开发环境只额外接受 `localhost`、`127.0.0.1`、`::1` 或 Compose 服务名 HTTP 地址。`AiDomainError` 只接受设计文档第 18 节的十个稳定错误码，响应正文固定为 `{ code, error, retryable, retryAfterSeconds? }`。

- [ ] **Step 4: 运行定向测试并通过**

Run: `pnpm test --run src/server/ai/aiConfig.test.ts src/server/ai/aiErrors.test.ts`

Expected: PASS，且测试输出不包含 API key 或 Provider URL。

- [ ] **Step 5: 提交契约和配置**

```bash
git add src/server/ai/aiTypes.ts src/server/ai/aiConfig.ts src/server/ai/aiConfig.test.ts src/server/ai/aiErrors.ts src/server/ai/aiErrors.test.ts
git commit -m "feat: define M10 AI infrastructure contracts"
```

### Task 2：OpenAI 兼容 Provider

**Files:**
- Create: `src/server/ai/openAiCompatibleProvider.ts`
- Create: `src/server/ai/openAiCompatibleProvider.test.ts`

- [ ] **Step 1: 写真实 HTTP 协议失败测试**

测试用 `node:http` 在随机端口启动本地服务，记录请求并返回确定性帧：

```ts
it("streams normalized text and usage from chat completions", async () => {
  const provider = new OpenAiCompatibleProvider(configFor(server.url));
  const chunks = [];
  for await (const chunk of provider.streamText(textInput, new AbortController().signal)) {
    chunks.push(chunk);
  }
  expect(server.requests[0]).toMatchObject({
    authorization: "Bearer test-key",
    path: "/v1/chat/completions",
  });
  expect(chunks).toEqual([
    { text: "确定" },
    { text: "性结果" },
    { text: "", usage: { inputTokens: 7, outputTokens: 3 } },
  ]);
});
```

另写三个独立用例：`generateObject` 使用 `response_format.json_schema` 并调用 `validate`；`embed` 维持输入顺序；外部 signal 与内部超时都中断同一 Fetch 并映射为 `provider_timeout` 或原始取消。

- [ ] **Step 2: 运行测试并确认 Provider 不存在**

Run: `pnpm test --run src/server/ai/openAiCompatibleProvider.test.ts`

Expected: FAIL，模块 `openAiCompatibleProvider` 不存在。

- [ ] **Step 3: 实现最小 OpenAI 兼容适配层**

Provider 必须：

```ts
export class OpenAiCompatibleProvider implements AiProvider {
  constructor(private readonly config: EnabledAiConfig, private readonly fetcher = fetch) {}

  async *streamText(input: AiTextInput, signal: AbortSignal): AsyncIterable<AiTextChunk> {
    const response = await this.request("chat/completions", {
      messages: [{ role: "system", content: input.system }, { role: "user", content: input.user }],
      model: this.config.chatModel,
      max_tokens: input.maxOutputTokens,
      stream: true,
      stream_options: { include_usage: true },
    }, signal);
    for await (const payload of parseOpenAiSse(response.body!)) {
      if (payload === "[DONE]") return;
      const frame = JSON.parse(payload) as OpenAiStreamFrame;
      const text = frame.choices?.[0]?.delta?.content ?? "";
      const usage = normalizeUsage(frame.usage);
      if (text || usage) yield { text, ...(usage ? { usage } : {}) };
    }
  }
}
```

请求地址只能由配置构造；不得接受调用方 URL、header 或 model 覆盖。非 2xx、损坏 JSON、缺失 body 和不合规向量都抛稳定领域错误，供应商正文直接丢弃。SSE 解析器必须正确处理跨 chunk 的 `\n\n`/`\r\n\r\n`、多行 `data:` 和最后残帧。

- [ ] **Step 4: 运行 Provider 测试并通过**

Run: `pnpm test --run src/server/ai/openAiCompatibleProvider.test.ts`

Expected: PASS，流、结构化 JSON、embedding、取消、超时和供应商 5xx 用例全部通过。

- [ ] **Step 5: 提交 Provider**

```bash
git add src/server/ai/openAiCompatibleProvider.ts src/server/ai/openAiCompatibleProvider.test.ts
git commit -m "feat: add OpenAI compatible AI provider"
```

### Task 3：AI 运行与用量数据库迁移

**Files:**
- Modify: `src/server/database/migrations.ts`
- Modify: `src/server/database/migrations.test.ts`

- [ ] **Step 1: 写迁移失败测试**

```ts
it("creates idempotent AI run and daily usage constraints", async () => {
  await migrateDatabase(pool);
  await migrateDatabase(pool);
  expect(await columnNames(pool, "ai_generation_runs")).toEqual([
    "id", "user_id", "workspace_id", "operation", "status", "model_id",
    "idempotency_key_hash", "request_hash", "source_document_id", "source_block_id",
    "reserved_tokens", "input_tokens", "output_tokens", "error_code",
    "started_at", "finished_at", "expires_at",
  ]);
  expect(await columnNames(pool, "ai_usage_daily")).toEqual([
    "usage_date", "subject_type", "subject_id", "reserved_tokens",
    "input_tokens", "output_tokens", "updated_at",
  ]);
});
```

测试还必须插入非法 operation/status/subject_type 并断言数据库拒绝，再用相同 `(user_id, operation, idempotency_key_hash)` 插入两次并断言唯一约束拒绝第二次。

- [ ] **Step 2: 运行迁移测试并确认表不存在**

Run: `pnpm test --run src/server/database/migrations.test.ts -t "AI run"`

Expected: FAIL，`relation "ai_generation_runs" does not exist`。

- [ ] **Step 3: 添加可重复执行迁移**

在现有 durable background jobs 迁移之后增加 `2026-07-29-ai-infrastructure`，创建设计文档第 10.1、10.2 节的两张表和以下约束/索引：

```sql
CHECK (operation IN ('rewrite','shorten','expand','summarize','translate','extract_tasks','ask'))
CHECK (status IN ('reserved','running','succeeded','cancelled','failed'))
CHECK (subject_type IN ('user','workspace'))
CHECK (reserved_tokens >= 0 AND input_tokens >= 0 AND output_tokens >= 0)
UNIQUE (user_id, operation, idempotency_key_hash)
CREATE INDEX ai_generation_runs_expiry_idx ON ai_generation_runs(status, expires_at)
CREATE INDEX ai_generation_runs_user_idx ON ai_generation_runs(user_id, started_at DESC)
```

迁移仍在 `migrateDatabase` 的单一事务内执行，成功后只写一次 `schema_migrations`。

- [ ] **Step 4: 运行全部迁移测试**

Run: `pnpm test --run src/server/database/migrations.test.ts`

Expected: PASS，旧迁移测试保持通过。

- [ ] **Step 5: 提交迁移**

```bash
git add src/server/database/migrations.ts src/server/database/migrations.test.ts
git commit -m "feat: persist AI runs and daily usage"
```

### Task 4：运行 Store 与 PostgreSQL 配额原子记账

**Files:**
- Create: `src/server/ai/postgresAiRunStore.ts`
- Create: `src/server/ai/postgresAiRunStore.test.ts`
- Create: `src/server/ai/postgresAiQuotaStore.ts`
- Create: `src/server/ai/postgresAiQuotaStore.test.ts`
- Create: `src/server/ai/postgresAiQuotaStore.postgres.test.ts`

- [ ] **Step 1: 写运行幂等和配额原子性失败测试**

```ts
it("returns the existing run only when the idempotent request hash matches", async () => {
  const first = await store.createRun(input);
  const replay = await store.createRun(input);
  expect(replay).toEqual({ created: false, run: first.run });
  await expect(store.createRun({ ...input, requestHash: "different" }))
    .rejects.toMatchObject({ code: "source_changed" });
});

it("reserves and settles user and workspace usage exactly once", async () => {
  await quota.reserve({ runId, userId, workspaceId, tokens: 100, userLimit: 200, workspaceLimit: 300 });
  await quota.settle({ runId, inputTokens: 30, outputTokens: 20, status: "succeeded" });
  await quota.settle({ runId, inputTokens: 30, outputTokens: 20, status: "succeeded" });
  await expect(quota.usage("user", userId, day)).resolves.toMatchObject({
    reservedTokens: 0, inputTokens: 30, outputTokens: 20,
  });
});
```

真实 PostgreSQL 测试用 `Promise.all` 同时预留两笔会超过用户额度的运行，断言只有一笔成功且两个主体都没有部分预留。

- [ ] **Step 2: 运行测试并确认 Store 不存在**

Run: `pnpm test --run src/server/ai/postgresAiRunStore.test.ts src/server/ai/postgresAiQuotaStore.test.ts`

Expected: FAIL，两个 Store 模块不存在。

- [ ] **Step 3: 实现运行状态和事务记账**

`PostgresAiRunStore.createRun` 以 SHA-256 后的幂等键查询/插入；碰到唯一冲突后重新读取，只有 request hash 一致才返回原运行。公开方法固定为：

```ts
interface AiRunStore {
  createRun(input: CreateAiRunInput): Promise<{ created: boolean; run: AiRun }>;
  getOwnedRun(userId: string, runId: string): Promise<AiRun | null>;
  markRunning(runId: string): Promise<void>;
}
```

`PostgresAiQuotaStore` 的 `reserve`、`settle`、`releaseExpired` 都使用 `pool.connect()`、`BEGIN`、`SELECT ... FOR UPDATE`、`COMMIT/ROLLBACK`。`reserve` 同时锁定 user/workspace 两行并按固定 subject_type 顺序更新，任一额度不足时整体回滚；`settle` 锁定 run，只有非终态才把两个主体的 reserved 减去预留并把实际 token 加到 settled，同时写运行终态。不得在任何表保存正文、答案或供应商响应。

- [ ] **Step 4: 运行 pg-mem 和真实 PostgreSQL 测试**

Run: `pnpm test --run src/server/ai/postgresAiRunStore.test.ts src/server/ai/postgresAiQuotaStore.test.ts`

Expected: PASS。

Run: `pnpm test:postgres -- src/server/ai/postgresAiQuotaStore.postgres.test.ts`

Expected: 当 `TEST_DATABASE_URL` 存在时 PASS；本机未配置时测试显示 SKIP，不伪造通过。

- [ ] **Step 5: 提交 Store**

```bash
git add src/server/ai/postgresAiRunStore.ts src/server/ai/postgresAiRunStore.test.ts src/server/ai/postgresAiQuotaStore.ts src/server/ai/postgresAiQuotaStore.test.ts src/server/ai/postgresAiQuotaStore.postgres.test.ts
git commit -m "feat: enforce idempotent AI token quotas"
```

### Task 5：Redis 准入、取消注册表和 AI 编排器

**Files:**
- Create: `src/server/ai/redisAiAdmissionLimiter.ts`
- Create: `src/server/ai/redisAiAdmissionLimiter.test.ts`
- Create: `src/server/ai/aiRunCancellationRegistry.ts`
- Create: `src/server/ai/aiRunCancellationRegistry.test.ts`
- Create: `src/server/ai/aiOrchestrator.ts`
- Create: `src/server/ai/aiOrchestrator.test.ts`

- [ ] **Step 1: 写准入、取消和编排失败测试**

```ts
it("never calls the provider when quota reservation fails", async () => {
  const provider = new RecordingProvider();
  const orchestrator = createOrchestrator({ provider, quota: exhaustedQuota });
  await expect(collect(orchestrator.streamText(request, signal)))
    .rejects.toMatchObject({ code: "quota_exhausted" });
  expect(provider.calls).toHaveLength(0);
});

it("settles consumed tokens and releases the admission lease after cancellation", async () => {
  const events = await collect(orchestrator.streamText(request, abortedSignal));
  expect(events.at(-1)).toMatchObject({ type: "error", code: "provider_unavailable" });
  expect(quota.settlements).toEqual([
    expect.objectContaining({ status: "cancelled" }),
  ]);
  expect(admission.active).toBe(0);
});
```

Redis limiter 单元测试注入一个只实现 `eval` 的客户端，断言 Lua 的 key 不含原始 user ID（使用 HMAC/SHA-256 摘要）、拒绝结果映射为 `rate_limited` 且 lease release 幂等。取消注册表测试必须覆盖注册、外部取消、请求断线和已结束运行取消。

- [ ] **Step 2: 运行测试并确认模块不存在**

Run: `pnpm test --run src/server/ai/redisAiAdmissionLimiter.test.ts src/server/ai/aiRunCancellationRegistry.test.ts src/server/ai/aiOrchestrator.test.ts`

Expected: FAIL，三个实现模块不存在。

- [ ] **Step 3: 实现固定顺序编排**

编排顺序必须固定为：创建/重放运行 → Redis 准入 → PostgreSQL 配额预留 → 标记 running → 注册合并后的 AbortSignal → Provider → 结算 → 释放 Redis lease/取消注册。对外只暴露不含原文的事件：

```ts
type AiStreamEvent =
  | { type: "run"; runId: string; operation: AiOperation }
  | { type: "delta"; text: string }
  | { type: "usage"; usage: AiUsage }
  | { type: "done" }
  | { type: "error"; code: AiErrorCode; retryable: boolean };
```

`run` 是新运行的首个事件；终态恰好一个。幂等重放不再调用 Provider：终态运行返回 run 元数据后结束，非终态重复请求返回 `source_changed`。没有 usage 时统一以 `Math.ceil(codePointLength / 4)` 估算输入/输出 token。所有 `finally` 路径都释放 admission lease，Provider 错误正文不进入事件或日志。

- [ ] **Step 4: 运行编排测试并通过**

Run: `pnpm test --run src/server/ai/redisAiAdmissionLimiter.test.ts src/server/ai/aiRunCancellationRegistry.test.ts src/server/ai/aiOrchestrator.test.ts`

Expected: PASS，成功、配额不足、超时、显式取消、断线和幂等重放均只有一个终态。

- [ ] **Step 5: 提交准入与编排**

```bash
git add src/server/ai/redisAiAdmissionLimiter.ts src/server/ai/redisAiAdmissionLimiter.test.ts src/server/ai/aiRunCancellationRegistry.ts src/server/ai/aiRunCancellationRegistry.test.ts src/server/ai/aiOrchestrator.ts src/server/ai/aiOrchestrator.test.ts
git commit -m "feat: orchestrate cancellable AI runs"
```

### Task 6：SSE 编码、能力 API 和取消 API

**Files:**
- Create: `src/server/ai/aiSse.ts`
- Create: `src/server/ai/aiSse.test.ts`
- Create: `src/app/api/ai/capabilities/handlers.ts`
- Create: `src/app/api/ai/capabilities/handlers.test.ts`
- Create: `src/app/api/ai/capabilities/route.ts`
- Create: `src/app/api/ai/runs/[runId]/handlers.ts`
- Create: `src/app/api/ai/runs/[runId]/handlers.test.ts`
- Create: `src/app/api/ai/runs/[runId]/route.ts`
- Modify: `src/app/api/apiObservabilityCoverage.test.ts`
- Modify: `src/server/applicationServices.ts`
- Modify: `src/server/applicationServices.test.ts`

- [ ] **Step 1: 写 SSE 和 API 失败测试**

```ts
it("encodes named events without allowing newline injection", () => {
  expect(encodeAiSse({ type: "delta", text: "第一行\n第二行" }))
    .toBe("event: delta\ndata: {\"text\":\"第一行\\n第二行\"}\n\n");
});

it("returns no secrets from capabilities", async () => {
  const response = await handlers.GET(authenticatedRequest);
  await expect(response.json()).resolves.toEqual({
    enabled: true,
    operations: AI_OPERATIONS,
    limits: { maxInputChars: 50000, maxOutputTokens: 2048 },
    quota: { dailyTokens: 100000, remainingTokens: 99500 },
  });
  expect(await response.text()).not.toContain("test-key");
});
```

取消 API 用例覆盖无会话 `401`、他人运行/不存在运行统一 `404`、活动运行 `200 cancelled` 和终态运行 `200` 原状态。能力 API 在功能配置不完整时仍要求认证，然后返回 `enabled:false`、空 operations 和零配额，不返回 Provider URL/model/key。

- [ ] **Step 2: 运行测试并确认路由模块不存在**

Run: `pnpm test --run src/server/ai/aiSse.test.ts src/app/api/ai/capabilities/handlers.test.ts src/app/api/ai/runs/[runId]/handlers.test.ts`

Expected: FAIL，SSE 与 handlers 模块不存在。

- [ ] **Step 3: 实现 API 并装配服务**

`encodeAiSse` 必须只允许领域事件联合中的 event 名，并用单行 `JSON.stringify` 作为 data。生成 Response 的公共 helper 设置：

```ts
{
  "Cache-Control": "no-store, no-transform",
  "Content-Type": "text/event-stream; charset=utf-8",
  "X-Accel-Buffering": "no",
}
```

两个 handler 都通过 `getSessionToken(request)` 和 `authStore.getUserBySessionToken` 认证。取消先调用 `runStore.getOwnedRun`，找不到统一抛 `resource_not_found`；活动运行调用 `cancellationRegistry.cancel(runId)` 并由 quota store 以 `cancelled` 终态幂等释放预留。路由都用 `withApiObservability` 包装并在无数据库时返回稳定 `ai_disabled`。`createPostgresServices` 装配同一个进程级 cancellation registry、Provider、run/quota store、Redis limiter 和 orchestrator，但 AI 未启用时不得创建外部连接。

- [ ] **Step 4: 运行 API、装配和观测覆盖测试**

Run: `pnpm test --run src/server/ai/aiSse.test.ts src/app/api/ai/capabilities/handlers.test.ts src/app/api/ai/runs/[runId]/handlers.test.ts src/server/applicationServices.test.ts src/app/api/apiObservabilityCoverage.test.ts`

Expected: PASS，新增两个 route 均被静态观测覆盖测试识别。

- [ ] **Step 5: 提交 SSE 与 API**

```bash
git add src/server/ai/aiSse.ts src/server/ai/aiSse.test.ts src/app/api/ai/capabilities src/app/api/ai/runs src/app/api/apiObservabilityCoverage.test.ts src/server/applicationServices.ts src/server/applicationServices.test.ts
git commit -m "feat: expose AI capabilities and cancellation APIs"
```

### Task 7：AI Prometheus 指标

**Files:**
- Create: `src/server/ai/aiMetrics.ts`
- Create: `src/server/ai/aiMetrics.test.ts`
- Modify: `src/server/httpMetrics.ts`
- Modify: `src/server/httpMetrics.test.ts`
- Modify: `infra/grafana/provisioning/dashboards/nexus-ai-workbench.json`
- Modify: `infra/grafana/provisioning/dashboards/dashboards.yml`

- [ ] **Step 1: 写低基数指标失败测试**

```ts
it("renders only bounded operation and outcome labels", async () => {
  const metrics = createAiMetrics(new Registry());
  metrics.request("rewrite", "success", 0.4);
  metrics.firstToken("rewrite", 0.08);
  metrics.tokens("rewrite", "input", 20);
  metrics.activeStreams.inc();
  metrics.activeStreams.dec();
  const text = await registry.metrics();
  expect(text).toContain('nexus_ai_requests_total{operation="rewrite",outcome="success"} 1');
  expect(text).not.toContain("user-1");
  expect(text).not.toContain("model-");
});
```

- [ ] **Step 2: 运行测试并确认指标不存在**

Run: `pnpm test --run src/server/ai/aiMetrics.test.ts src/server/httpMetrics.test.ts`

Expected: FAIL，`createAiMetrics` 不存在。

- [ ] **Step 3: 实现并接入共享 Registry**

M10.1 创建以下指标：

```text
nexus_ai_requests_total{operation,outcome}
nexus_ai_request_duration_seconds{operation}
nexus_ai_first_token_duration_seconds{operation}
nexus_ai_tokens_total{operation,direction}
nexus_ai_active_streams
```

`operation` 只能来自 `AI_OPERATIONS`，`outcome` 只能是 `success|cancelled|failed|rate_limited|quota_exhausted`，`direction` 只能是 `input|output`。`createHttpMetrics` 暴露 `ai` recorder，确保 `/api/metrics` 使用原有同一个 Registry。Grafana JSON 使用中文标题，至少包含请求量、失败率、P95 时延、P95 首 token、token 消耗和活动流六个面板；查询不得引用 M10.4 才存在的索引指标。

- [ ] **Step 4: 运行指标测试并校验 Grafana JSON**

Run: `pnpm test --run src/server/ai/aiMetrics.test.ts src/server/httpMetrics.test.ts`

Expected: PASS。

Run: `Get-Content -Raw infra/grafana/provisioning/dashboards/nexus-ai-workbench.json | ConvertFrom-Json | Out-Null`

Expected: 退出码 0。

- [ ] **Step 5: 提交指标与面板**

```bash
git add src/server/ai/aiMetrics.ts src/server/ai/aiMetrics.test.ts src/server/httpMetrics.ts src/server/httpMetrics.test.ts infra/grafana/provisioning/dashboards/nexus-ai-workbench.json infra/grafana/provisioning/dashboards/dashboards.yml
git commit -m "feat: observe AI generation infrastructure"
```

### Task 8：确定性假服务、配置文档与 M10.1 验收

**Files:**
- Create: `scripts/fake-ai-provider.ts`
- Create: `scripts/fake-ai-provider.test.ts`
- Modify: `package.json`
- Modify: `.env.example`
- Modify: `docker-compose.yml`
- Modify: `docs/development.md`
- Modify: `docs/deployment.md`
- Create: `docs/m10-1-status-zh.md`

- [ ] **Step 1: 写假服务协议失败测试**

```ts
it("provides deterministic stream, JSON and embedding responses", async () => {
  const service = await startFakeAiProvider({ port: 0 });
  await expect(callChat(service.url, "[scenario:stream]")).resolves.toContain("确定性结果");
  await expect(callChat(service.url, "[scenario:provider-error]")).resolves.toMatchObject({ status: 503 });
  await expect(callEmbeddings(service.url, ["a", "b"])).resolves.toHaveLength(2);
  await service.close();
});
```

测试还覆盖 `[scenario:slow]` 可被 AbortSignal 中断，以及每次相同输入产生字节级相同输出和 1536 维 embedding。

- [ ] **Step 2: 运行测试并确认脚本不存在**

Run: `pnpm test --run scripts/fake-ai-provider.test.ts`

Expected: FAIL，`fake-ai-provider` 模块不存在。

- [ ] **Step 3: 实现假服务并补齐部署配置**

脚本导出 `startFakeAiProvider({ host, port })`，仅当作为入口执行时监听 `AI_FAKE_PORT`（默认 `4010`）。实现 `/v1/chat/completions` 和 `/v1/embeddings`，支持确定性正常流、结构化结果、慢响应、协议错误和 503 场景；日志只输出场景名和请求计数，不输出输入正文。

`package.json` 增加 `dev:ai-fake`。Compose 增加 `ai-fake` profile，并把 Web 的 `AI_*` 从宿主环境透传；默认 `AI_ENABLED=false`，因此普通 `docker compose up` 不启动或暴露 AI。`.env.example` 列出设计文档第 8 节全部变量且不填真实密钥。中文开发/部署文档明确：供应商数据保留与不训练承诺由部署者审查，浏览器永远不能直连 Provider，反向代理必须禁用 SSE 缓冲。

- [ ] **Step 4: 运行 M10.1 定向和全量验证**

Run: `pnpm test --run src/server/ai src/app/api/ai scripts/fake-ai-provider.test.ts src/server/database/migrations.test.ts src/server/applicationServices.test.ts src/server/httpMetrics.test.ts src/app/api/apiObservabilityCoverage.test.ts`

Expected: PASS。

Run: `pnpm exec tsc --noEmit`

Expected: 退出码 0。

Run: `pnpm test --run`

Expected: 全部非 PostgreSQL、非 E2E 测试 PASS。

Run: `pnpm build`

Expected: Next.js production build 完成且 `/api/ai/capabilities`、`/api/ai/runs/[runId]` 出现在 route 列表。

Run: `docker compose config --quiet`

Expected: 退出码 0，无未解析变量。

- [ ] **Step 5: 写状态文档并提交 M10.1 收尾**

`docs/m10-1-status-zh.md` 必须记录：已完成范围、未开放的 M10.2～M10.4 入口、全部 `AI_*` 配置、数据库表、稳定错误、指标、假服务启动方法、真实 PostgreSQL 测试结果和回滚原则。

```bash
git add scripts/fake-ai-provider.ts scripts/fake-ai-provider.test.ts package.json .env.example docker-compose.yml docs/development.md docs/deployment.md docs/m10-1-status-zh.md
git commit -m "docs: complete M10.1 AI infrastructure"
```

## 自检结果

- 设计覆盖：M10.1 的 Provider、编排、能力 API、运行记录、配额、错误映射、取消、SSE、开关、指标和假服务分别由 Task 1～8 覆盖。
- 阶段边界：计划不创建最终用户改写、任务提取或问答入口，不引入 `pgvector`，与 M10.1 非目标一致。
- 隐私边界：所有表、日志、指标和错误路径均禁止保存或返回提示词、正文、答案、密钥、Provider URL 和供应商原始错误。
- 占位符检查：全部步骤均包含准确文件、代码、命令和预期结果，没有待补内容或跨任务省略描述。
- 类型一致性：统一使用 `AiOperation`、`AiRunStatus`、`AiUsage`、`AiProvider`、`AiDomainError`、`AiRunStore` 和 `AiStreamEvent`；后续任务不更名。
