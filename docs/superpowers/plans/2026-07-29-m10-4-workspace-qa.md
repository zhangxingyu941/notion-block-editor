# M10.4 工作区语义问答 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为当前工作区内用户可读取且版本一致的文档建立异步 embedding 索引，并在 AI 工作台提供带可信来源引用的单轮问答。

**Architecture:** 文档写入事务投递按文档去重的索引任务；Worker 从权威文档重建 Unicode 安全分块并原子替换同 revision 向量。问答服务重新授权、过滤当前 revision/embedding 模型向量、精确计算余弦分数，再将服务器确定的来源送入既有 AI 编排器流式回答。

**Tech Stack:** Next.js App Router、React、TypeScript、PostgreSQL、M9 `background_jobs`、OpenAI 兼容 embedding/chat Provider、Redis、Vitest。

---

## 文件结构

- Create: `src/server/ai/aiDocumentIndex.ts`，可文本化投影、Unicode 分块、向量归一化和余弦分数。
- Create: `src/server/ai/postgresAiDocumentIndexStore.ts`，索引替换、候选、补齐扫描与清理。
- Create: `src/server/ai/aiDocumentIndexJobs.ts` 和 `aiDocumentIndexJobHandler.ts`，事务投递与 Worker 执行。
- Create: `src/server/ai/aiWorkspaceQa.ts`，检索、授权、来源与 SSE 映射。
- Create: `src/app/api/workspaces/[workspaceId]/ai/ask/{handlers.ts,route.ts}`，认证问答 API。
- Create: `src/features/editor/ai/{aiWorkspaceQaClient.ts,AiWorkspaceQaPanel.tsx}`，客户端协议与面板。
- Modify: `src/server/database/migrations.ts`、`src/server/ai/{aiTypes.ts,aiOrchestrator.ts}`、`src/server/{applicationServices.ts,postgresDocumentStore.ts}`、`scripts/background-worker.ts`、`docker-compose.yml`、工作台组件与 `src/styles.css`。
- Test: 每个新增服务的单元测试、索引仓储 PostgreSQL 测试、API handler 与 React 组件测试。当前用户指令禁止执行测试、类型检查、构建和浏览器验证。

### Task 1: 定义 AI 索引模式与 `index` 操作

**Files:**
- Modify: `src/server/ai/aiTypes.ts`
- Modify: `src/server/database/migrations.ts`
- Test: `src/server/database/migrations.test.ts`

- [ ] **Step 1: 写失败迁移测试**

```ts
expect(await tableColumns(pool, "ai_document_embeddings")).toEqual(expect.arrayContaining([
  "workspace_id", "document_id", "document_revision", "embedding_model",
  "block_id", "start_code_point", "end_code_point", "content_hash",
  "chunk_order", "embedding", "created_at",
]));
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录：已添加测试，但根据用户指令不执行 Vitest、TypeScript 或构建命令。

- [ ] **Step 3: 增加迁移与稳定操作**

```ts
export const AI_OPERATIONS = [
  "rewrite", "shorten", "expand", "summarize", "translate",
  "extract_tasks", "ask", "index",
] as const;

const AI_DOCUMENT_EMBEDDINGS_SCHEMA = [
  "ALTER TABLE ai_generation_runs DROP CONSTRAINT ai_generation_runs_operation_check",
  `ALTER TABLE ai_generation_runs ADD CONSTRAINT ai_generation_runs_operation_check
   CHECK (operation IN ('rewrite', 'shorten', 'expand', 'summarize', 'translate',
     'extract_tasks', 'ask', 'index'))`,
  `CREATE TABLE IF NOT EXISTS ai_document_embeddings (
     workspace_id TEXT NOT NULL REFERENCES editor_workspaces(id) ON DELETE CASCADE,
     document_id TEXT NOT NULL,
     document_revision BIGINT NOT NULL,
     embedding_model TEXT NOT NULL,
     block_id TEXT NOT NULL,
     start_code_point INTEGER NOT NULL,
     end_code_point INTEGER NOT NULL,
     content_hash TEXT NOT NULL,
     chunk_order INTEGER NOT NULL,
     embedding DOUBLE PRECISION[] NOT NULL,
     created_at BIGINT NOT NULL,
     PRIMARY KEY (workspace_id, document_id, document_revision, embedding_model, block_id, chunk_order),
     FOREIGN KEY (workspace_id, document_id)
       REFERENCES editor_documents(workspace_id, id) ON DELETE CASCADE
   )`,
  "CREATE INDEX IF NOT EXISTS ai_document_embeddings_current_idx ON ai_document_embeddings (workspace_id, embedding_model, document_id, document_revision)",
];
```

注册 `ai-document-embeddings-v1`，在现有 migration transaction 中按现有 schema migration 模式执行一次。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录迁移和真实 PostgreSQL 测试不运行。

- [ ] **Step 5: 提交模式阶段**

```bash
git add src/server/ai/aiTypes.ts src/server/database/migrations.ts src/server/database/migrations.test.ts && git commit -m "feat: add AI document embedding schema"
```

### Task 2: 实现确定性投影、分块与向量数学

**Files:**
- Create: `src/server/ai/aiDocumentIndex.ts`
- Test: `src/server/ai/aiDocumentIndex.test.ts`

- [ ] **Step 1: 写失败纯函数测试**

```ts
expect(splitCodePointText("a😀bc", 3, 1)).toEqual(["a😀b", "bc"]);
expect(projectAiDocumentChunks(document)[0]).toMatchObject({
  blockId: "block-1", startCodePoint: 0, text: "项目计划\n第一项",
});
expect(cosineSimilarity([3, 4], [6, 8])).toBe(1);
expect(() => normalizeEmbedding([0, 0])).toThrow("invalid_embedding");
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录单元测试不运行。

- [ ] **Step 3: 实现受限常量和函数**

```ts
export const AI_INDEX_CHUNK_CHARS = 1_200;
export const AI_INDEX_CHUNK_OVERLAP = 160;

export interface AiDocumentChunk {
  blockId: string;
  chunkOrder: number;
  endCodePoint: number;
  startCodePoint: number;
  text: string;
}

export function normalizeEmbedding(vector: number[]) {
  const magnitude = Math.hypot(...vector);
  if (!Number.isFinite(magnitude) || magnitude === 0) throw new Error("invalid_embedding");
  return vector.map((value) => value / magnitude);
}
```

`projectAiDocumentChunks` 仅为有块 ID 的可文本化块生成内容，每个块以文档标题为前缀；不能生成仅标题的来源。分块只按 Unicode code point 切分，`cosineSimilarity` 对长度不一致或非有限值返回无效结果。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录单元测试不运行。

- [ ] **Step 5: 提交分块阶段**

```bash
git add src/server/ai/aiDocumentIndex.ts src/server/ai/aiDocumentIndex.test.ts && git commit -m "feat: add deterministic AI document chunking"
```

### Task 3: 实现索引仓储和事务性任务投递

**Files:**
- Create: `src/server/ai/postgresAiDocumentIndexStore.ts`
- Create: `src/server/ai/aiDocumentIndexJobs.ts`
- Modify: `src/server/postgresDocumentStore.ts`
- Modify: `src/server/applicationServices.ts`
- Test: `src/server/ai/postgresAiDocumentIndexStore.postgres.test.ts`
- Test: `src/server/ai/aiDocumentIndexJobs.test.ts`

- [ ] **Step 1: 写失败版本替换和去重测试**

```ts
await jobs.enqueue(client, { documentId: "doc-1", revision: 4, userId: "user-1", workspaceId: "ws-1" });
await jobs.enqueue(client, { documentId: "doc-1", revision: 5, userId: "user-1", workspaceId: "ws-1" });
expect(await queuedPayload(pool, "ai.document-index", "doc-1")).toMatchObject({ revision: 5 });

await store.replaceRevision(inputForRevision(5));
expect(await store.listCurrentCandidates("ws-1", "embedding-test")).toHaveLength(1);
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录 PostgreSQL 测试不运行。

- [ ] **Step 3: 实现仓储、producer 和 document-store 注入**

```ts
export const AI_DOCUMENT_INDEX_JOB_TYPE = "ai.document-index";

await queue.enqueue(client, {
  dedupeKey: `${AI_DOCUMENT_INDEX_JOB_TYPE}:${input.documentId}`,
  id: idFactory(), maxAttempts: 5, payload: input, type: AI_DOCUMENT_INDEX_JOB_TYPE,
});

await client.query("DELETE FROM ai_document_embeddings WHERE document_id = $1 AND document_revision <> $2", [
  input.documentId, input.revision,
]);
```

为 `PostgresDocumentStore` 增加可选 `indexJobs`；仅在 AI 已启用且文档写入已成功的同一 transaction 内投递。应用服务必须在构造 document store 前构造 queue、索引仓储和 producer。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录仓储和事务测试不运行。

- [ ] **Step 5: 提交索引投递阶段**

```bash
git add src/server/ai/postgresAiDocumentIndexStore.ts src/server/ai/aiDocumentIndexJobs.ts src/server/postgresDocumentStore.ts src/server/applicationServices.ts src/server/ai/postgresAiDocumentIndexStore.postgres.test.ts src/server/ai/aiDocumentIndexJobs.test.ts && git commit -m "feat: queue document embedding indexes"
```

### Task 4: 复用用量控制并在 Worker 建立索引

**Files:**
- Modify: `src/server/ai/aiOrchestrator.ts`
- Create: `src/server/ai/aiDocumentIndexJobHandler.ts`
- Modify: `scripts/background-worker.ts`
- Modify: `docker-compose.yml`
- Test: `src/server/ai/aiOrchestrator.test.ts`
- Test: `src/server/ai/aiDocumentIndexJobHandler.test.ts`

- [ ] **Step 1: 写失败 embedding 计量和过期 revision 测试**

```ts
await handler.handle(indexJob({ revision: 3 }));
expect(provider.embed).toHaveBeenCalledWith(expect.objectContaining({ texts: expect.any(Array) }), expect.any(AbortSignal));
expect(await store.listByDocument("doc-1")).toEqual(expect.arrayContaining([
  expect.objectContaining({ documentRevision: 3, embeddingModel: "embedding-test" }),
]));

await handler.handle(indexJob({ revision: 2 }));
expect(provider.embed).toHaveBeenCalledTimes(1);
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录测试不运行。

- [ ] **Step 3: 实现 `AiOrchestrator.embed` 和 Job Handler**

```ts
await orchestrator.embed({
  idempotencyKey: `index:${job.id}`,
  operation: "index",
  sourceDocumentId: payload.documentId,
  texts: chunks.map((chunk) => chunk.text),
  userId: payload.userId,
  workspaceId: payload.workspaceId,
}, signal);
```

`embed` 复用 run、Redis 准入、配额预留与结算、取消和指标，以 embedding 模型记录 run。Handler 在 embedding 前和替换前重新读取权威文档；revision 已变化时正常完成任务且不写向量。成功时只原子替换目标 revision/模型行。

Worker 注册 handler，并在启动时分页调用 `enqueueStaleDocuments`。`docker-compose.yml` 的 worker 必须提供 `AI_ENABLED`、Provider、模型、限额、超时和 Redis 配置，且只在配置有效时构造 handler。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录 Worker、编排器和 Compose 验证不运行。

- [ ] **Step 5: 提交 Worker 阶段**

```bash
git add src/server/ai/aiOrchestrator.ts src/server/ai/aiDocumentIndexJobHandler.ts scripts/background-worker.ts docker-compose.yml src/server/ai/aiOrchestrator.test.ts src/server/ai/aiDocumentIndexJobHandler.test.ts && git commit -m "feat: index document embeddings in worker"
```

### Task 5: 实现可信检索与问答服务

**Files:**
- Create: `src/server/ai/aiWorkspaceQa.ts`
- Test: `src/server/ai/aiWorkspaceQa.test.ts`

- [ ] **Step 1: 写失败权限、阈值和来源测试**

```ts
await expect(service.prepare(request("发布窗口"), actor, "ws-1")).resolves.toMatchObject({
  sources: [expect.objectContaining({ blockId: "block-2", documentId: "doc-1" })],
});
await expect(service.prepare(request("无关内容"), actor, "ws-1")).resolves.toMatchObject({ disposition: "no_grounding" });
authorization.requireWorkspaceDocumentAction.mockRejectedValue(new DocumentNotFoundError());
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录服务测试不运行。

- [ ] **Step 3: 实现检索、来源和 SSE 映射**

```ts
const ranked = (await indexStore.listCurrentCandidates(workspaceId, config.embeddingModel))
  .map((candidate) => ({ candidate, score: cosineSimilarity(questionVector, candidate.embedding) }))
  .filter((entry) => entry.score >= 0.35)
  .sort((left, right) => right.score - left.score)
  .slice(0, 8);
```

问题为 1 至 2,000 code points。对每个排名候选重新调用 `requireWorkspaceDocumentAction(actor.id, workspaceId, documentId, "read")`，再按块范围从权威文档重建提示词和来源。无当前模型/revision 索引但有待处理索引时返回 `indexing`，否则 `no_grounding`；有来源时映射为 `run -> sources -> delta* -> usage -> done`，来源只能由服务端产生。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录服务测试不运行。

- [ ] **Step 5: 提交检索服务阶段**

```bash
git add src/server/ai/aiWorkspaceQa.ts src/server/ai/aiWorkspaceQa.test.ts && git commit -m "feat: retrieve grounded workspace AI answers"
```

### Task 6: 新增认证问答 API

**Files:**
- Create: `src/app/api/workspaces/[workspaceId]/ai/ask/handlers.ts`
- Create: `src/app/api/workspaces/[workspaceId]/ai/ask/route.ts`
- Test: `src/app/api/workspaces/[workspaceId]/ai/ask/handlers.test.ts`

- [ ] **Step 1: 写失败认证、JSON 终态和 SSE 测试**

```ts
const response = await handlers.POST(request({ question: "状态如何？" }), "ws-1");
expect(response.headers.get("content-type")).toContain("text/event-stream");
expect(await response.text()).toContain("event: sources");
expect(await handlers.POST(request({ question: "无依据" }), "ws-1")).toMatchObject({ status: 200 });
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录 handler 测试不运行。

- [ ] **Step 3: 实现 route 组装**

```ts
const prepared = await service.prepare(parseAiWorkspaceQaRequest(payload, idempotencyKey), user, workspaceId);
if (prepared.disposition !== "answer") return NextResponse.json(prepared);
return aiSseResponse(service.stream(prepared, request.signal));
```

route 使用 `createPostgresServices()` 组装索引仓储、文档授权、文档存储、AI 编排器和 embedding provider；认证、稳定错误和观测复用 M10.3 route 模式。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录 API 测试不运行。

- [ ] **Step 5: 提交 API 阶段**

```bash
git add src/app/api/workspaces/[workspaceId]/ai/ask/handlers.ts src/app/api/workspaces/[workspaceId]/ai/ask/route.ts src/app/api/workspaces/[workspaceId]/ai/ask/handlers.test.ts && git commit -m "feat: add grounded workspace AI ask API"
```

### Task 7: 增加浏览器问答协议与面板

**Files:**
- Create: `src/features/editor/ai/aiWorkspaceQaClient.ts`
- Create: `src/features/editor/ai/AiWorkspaceQaPanel.tsx`
- Modify: `src/features/editor/ai/AiTextToolsPanel.tsx`
- Modify: `src/features/editor/components/DocumentEditor.tsx`
- Modify: `src/features/editor/components/EditorPage.tsx`
- Modify: `src/features/editor/components/WorkspaceShell.tsx`
- Modify: `src/styles.css`
- Test: `src/features/editor/ai/aiWorkspaceQaClient.test.ts`
- Test: `src/features/editor/ai/AiWorkspaceQaPanel.test.tsx`

- [ ] **Step 1: 写失败客户端状态机、只读入口和来源跳转测试**

```ts
await expect(collect(client.ask({ question: "计划？", workspaceId: "ws-1" }))).resolves.toEqual([
  { operation: "ask", runId: "run-1", type: "run" },
  { sources: [expect.objectContaining({ blockId: "block-1" })], type: "sources" },
  { text: "答案", type: "delta" },
  { type: "done" },
]);
```

```tsx
render(<AiWorkspaceQaPanel isAvailable onOpenSource={openSource} workspaceId="ws-1" />);
await user.click(screen.getByRole("button", { name: "打开来源 项目计划" }));
expect(openSource).toHaveBeenCalledWith({ blockId: "block-2", documentId: "doc-1" });
```

- [ ] **Step 2: 当前指令下不运行失败测试**

记录 React 和客户端测试不运行。

- [ ] **Step 3: 实现客户端与工作台集成**

```ts
export type AiWorkspaceQaEvent =
  | { operation: "ask"; runId: string; type: "run" }
  | { sources: AiWorkspaceQaSource[]; type: "sources" }
  | { text: string; type: "delta" }
  | { usage: { inputTokens: number; outputTokens: number }; type: "usage" }
  | { type: "done" }
  | { code: string; retryable: boolean; type: "error" };
```

客户端只接受 `run -> sources -> delta* -> usage -> done`，解析 `indexing`/`no_grounding` JSON，重试用新 idempotency key，并通过既有 run 删除 API 取消。问答标签在数据库模式有读取权限时显示，不受当前文档写权限限制；文本和任务标签保持写权限限制。`EditorPage` 复用切换文档和 `focusBlockId` 状态打开来源。

面板支持问题、发送、停止、重试、流式回答、稳定状态和来源列表；关闭或切换标签取消活动 run。CSS 必须为长文本设置 `min-width: 0` 和 `overflow-wrap: anywhere`，移动端沿用全屏工作台且禁止横向滚动。

- [ ] **Step 4: 当前指令下不运行通过测试**

记录组件测试不运行。

- [ ] **Step 5: 提交工作台阶段**

```bash
git add src/features/editor/ai/aiWorkspaceQaClient.ts src/features/editor/ai/AiWorkspaceQaPanel.tsx src/features/editor/ai/AiTextToolsPanel.tsx src/features/editor/components/DocumentEditor.tsx src/features/editor/components/EditorPage.tsx src/features/editor/components/WorkspaceShell.tsx src/styles.css src/features/editor/ai/aiWorkspaceQaClient.test.ts src/features/editor/ai/AiWorkspaceQaPanel.test.tsx && git commit -m "feat: add grounded AI workspace Q&A workbench"
```

### Task 8: 记录发布边界与当前验证状态

**Files:**
- Create: `docs/superpowers/verification/2026-07-29-m10-4-workspace-qa.md`
- Modify: `docs/deployment.md`
- Test: 上述新增测试

- [ ] **Step 1: 写交付与回滚说明**

```md
AI 工作区问答默认由 `AI_ENABLED=false` 关闭。Worker 必须配置与 Web 相同的 AI Provider、模型、限额和 Redis 环境变量。关闭开关会停止新索引和问答请求，不删除索引或业务文档。
```

- [ ] **Step 2: 执行静态差异检查**

```bash
git diff --check
```

预期：无输出且退出码为 0。

- [ ] **Step 3: 当前指令下不运行测试、类型检查、构建或浏览器验证**

在交付记录中列出未执行项及原因，不能声称验证通过。

- [ ] **Step 4: 提交文档阶段**

```bash
git add -f docs/superpowers/verification/2026-07-29-m10-4-workspace-qa.md && git add docs/deployment.md && git commit -m "docs: record M10.4 workspace AI Q&A delivery"
```

## 自审结果

- 索引模式、Unicode 分块、事务去重、Worker 补齐、revision/模型失效、实时授权、阈值、无依据、SSE、取消、只读入口、来源跳转和发布开关均有对应任务。
- 所有任务指定了具体文件、测试位置、类型或函数签名及提交命令。
- 当前用户的“不测试、不构建”约束在每个验证步骤和最终交付记录中明确保留。
