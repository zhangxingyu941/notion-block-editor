# M10 权限感知 AI 工作台设计

状态：待书面复核

日期：2026-07-29

范围：M10.1-M10.4

## 1. 背景

Nexus 已完成服务端文档权限、结构化正文、服务端全文检索、后台任务、审计和可观测性基础。M10 在这些能力上增加权限感知的 AI 工作台，提供单块文本改写、任务提取和当前工作区问答。

M10 的首要约束不是模型能力，而是授权边界。任何进入模型的正文、检索候选、引用和缓存都必须来自当前用户实时可访问的资源。浏览器提交的用户 ID、正文范围、引用和权限结论都不可信；服务端必须重新读取并验证。

## 2. 已确认决策

- 模型供应商使用服务端 OpenAI 兼容适配层，不固定为单一厂商。
- 完整 M10 拆为 M10.1-M10.4 分阶段交付。
- 语义检索采用 PostgreSQL `pgvector` 与现有全文检索的混合召回，不增加独立向量数据库。
- 首版只支持 PostgreSQL 数据库模式；本地 IndexedDB 和匿名分享不启用 AI。
- 所有能力使用统一右侧 AI 工作台。
- 改写类结果完整生成且校验成功后自动替换，任务提取必须预览确认，问答只读。
- 改写首版只支持单个富文本块内的文本选区。
- 工作区问答可检索当前用户有权读取的文档标题、正文块、任务和评论。
- 向量索引不保存重复正文；召回后重新鉴权并从权威存储读取内容。
- 首版不缓存答案，不跨用户复用检索结果，也不保存完整提示词、正文或模型原始响应。

## 3. 目标

- 提供改写、缩写、扩写、总结和翻译五种单块文本操作。
- 从当前选区或当前文档提取结构化任务，确认后原子写入。
- 在当前工作区内进行混合检索和知识问答，答案必须带可打开的文档或块引用。
- 支持流式输出、取消、幂等重试、配额、稳定错误和供应商切换。
- 权限变化后，旧检索候选、引用和浏览器问答记录不能继续泄露内容。
- 在现有 Prometheus/Grafana 体系中观测 AI 请求、token、流、索引和检索质量代理指标。

## 4. 非目标

- 不支持 IndexedDB 本地工作区、匿名分享或跨工作区问答。
- 不提供自动代理、工具调用、联网搜索、代码执行或外部系统写入。
- 不允许 AI 邀请成员、修改权限、删除页面或执行不可逆操作。
- 不提供提示词市场、自定义系统提示词、模型微调或用户自带密钥界面。
- 不引入独立向量数据库、独立 AI 微服务或答案持久化。
- 不在首版支持跨块选区、整块改写或整篇文档改写。
- 不承诺供应商侧的数据保留策略；部署者必须选择满足不训练和保留要求的供应商合同与配置。

## 5. 分阶段范围

### 5.1 M10.1 AI 基础设施

- OpenAI 兼容 `AiProvider`。
- `AiOrchestrator`、能力 API、运行记录、配额、错误映射和取消。
- 流式协议、功能开关、指标和可复现的假模型服务。
- 不开放最终用户功能入口。

### 5.2 M10.2 文本工具

- 单个富文本块内选区的五种文本操作。
- 保存屏障、流式输出、自动替换、协同冲突保护和撤销。
- 只对拥有目标文档写权限的用户显示和执行。

### 5.3 M10.3 任务提取

- 从当前选区或当前文档提取任务候选。
- 候选选择、标题、负责人、截止日期和状态编辑。
- 确认时重新校验权限、成员和文档 revision，再通过现有文档变更流程原子写入。

### 5.4 M10.4 工作区问答

- `pgvector` 扩展、向量索引版本、索引 Worker 和断点回填。
- 全文与向量混合召回、受控上下文、流式答案和引用。
- 权限回收、索引积压、模型切换和真实 PostgreSQL E2E。

## 6. 总体架构

```text
Editor / AI Workbench
        |
        v
Next.js AI API
  - session authentication
  - request validation
  - DocumentAccess authorization
  - rate/quota reservation
        |
        v
AiOrchestrator
  |                 |
  |                 +--> DocumentSearchStore + AiVectorStore
  |                          |
  |                          +--> authorized source reload
  v
AiProvider (OpenAI-compatible HTTP)
  - streamText
  - generateObject
  - embed

Document/comment save --> background_jobs --> AiEmbeddingJobHandler
                                             --> AiProvider.embed
                                             --> ai_embedding_chunks
```

Web 进程负责需要浏览器长连接的生成和问答。现有 Worker 只负责可重试的索引、回填和配额保留清理，不承载用户流式连接。这样保留当前部署结构，不增加独立 AI 服务。

## 7. 组件边界

### 7.1 `AiProvider`

```ts
interface AiProvider {
  streamText(input: AiTextInput, signal: AbortSignal): AsyncIterable<AiTextChunk>;
  generateObject<T>(input: AiObjectInput<T>, signal: AbortSignal): Promise<AiObjectResult<T>>;
  embed(input: AiEmbeddingInput, signal: AbortSignal): Promise<AiEmbeddingResult>;
}
```

适配层负责 OpenAI 兼容请求、流式帧解析、usage 归一化、超时和错误分类。它不接收用户、工作区或文档权限对象，也不写数据库。测试使用本地假供应商，不依赖外部模型或真实密钥。

### 7.2 `AiOrchestrator`

编排层负责：

- 操作白名单和版本化提示词模板。
- 权威正文读取、输入上限和上下文预算。
- 配额预留、运行状态、取消和最终结算。
- 文本规范化、任务 JSON Schema 校验和引用白名单。
- 将供应商错误映射为稳定领域错误。

编排层不直接解析 HTTP，不自行拼接权限 SQL，也不修改 React 状态。

### 7.3 `AiVectorStore`

向量存储负责索引版本、chunk 替换、向量召回和索引进度。它只返回资源标识和分数，不返回正文。问答服务必须通过现有授权服务重新读取候选内容。

### 7.4 `AiQuotaStore`

当前仓库没有通用 token 配额服务。M10.1 新增窄范围的 `AiQuotaStore`，复用现有 Redis 连接、PostgreSQL 事务和后台任务模式：

- Redis 限制每用户并发流和短窗口请求率。
- PostgreSQL 原子维护每日 settled/reserved token。
- 运行 ID 是预留与结算的幂等键。
- 过期预留由 Worker 释放。

### 7.5 AI 工作台组件

AI 工作台只管理展示状态、浏览器会话问答记录、选区快照和取消控制。权限、用量、引用有效性和最终写入结果始终以服务端响应为准。

## 8. 服务端配置

```text
AI_ENABLED=false
AI_BASE_URL=
AI_API_KEY=
AI_CHAT_MODEL=
AI_EMBEDDING_MODEL=
AI_REQUEST_TIMEOUT_MS=60000
AI_MAX_INPUT_CHARS=50000
AI_MAX_OUTPUT_TOKENS=2048
AI_MAX_CONCURRENT_STREAMS_PER_USER=2
AI_REQUESTS_PER_MINUTE_PER_USER=10
AI_DAILY_TOKENS_PER_USER=100000
AI_DAILY_TOKENS_PER_WORKSPACE=1000000
```

- 所有配置只在服务端读取。
- `AI_BASE_URL` 是部署者控制的固定环境变量，不能由请求覆盖。
- 生产环境要求 HTTPS；开发假供应商可以使用回环或 Compose 内部 HTTP。
- 能力 API 只返回功能是否启用、操作列表、输入限制和当前用户剩余配额。
- API 密钥、供应商地址和内部提示词版本不进入浏览器 bundle、日志、错误正文或 Prometheus 标签。

## 9. 领域契约

```ts
type AiOperation =
  | "rewrite"
  | "shorten"
  | "expand"
  | "summarize"
  | "translate"
  | "extract_tasks"
  | "ask";

type AiRunStatus =
  | "reserved"
  | "running"
  | "succeeded"
  | "cancelled"
  | "failed";
```

所有生成请求必须携带 `Idempotency-Key`。同一用户、操作和幂等键只创建一个运行；已完成请求返回原运行的终态元数据，但不重放已丢弃的完整答案。客户端需要重新发起显示层请求时使用新键。

### 9.1 文本变换输入

```ts
interface AiTransformRequest {
  operation: "rewrite" | "shorten" | "expand" | "summarize" | "translate";
  documentId: string;
  blockId: string;
  documentRevision: number;
  selection: {
    startCodePoint: number;
    endCodePoint: number;
    textHash: string;
  };
  targetLanguage?: string;
}
```

客户端先等待现有保存屏障。服务端从持久化结构化正文重算块纯文本，按 Unicode code point 验证范围和哈希。模型只接收服务端切出的选区文本。

输出是规范化纯文本。块类型和选区外富文本保持不变；选区内旧 marks 不由模型复制。客户端在应用前再次检查本地文档 revision、块 ID 和选区哈希，只有完全一致时才一次性替换。

### 9.2 任务提取结果

```ts
interface AiTaskCandidate {
  temporaryId: string;
  title: string;
  assigneeUserId: string | null;
  dueDate: string | null;
  status: "todo" | "in_progress" | "done";
}
```

供应商必须按 JSON Schema 返回候选。服务端限制候选数、字段长度和枚举，但不信任负责人或日期。用户确认时，客户端通过现有文档变更入口提交选中的候选；服务端重新校验写权限、成员、日期、revision 和批量大小，任一失败则整批不写入。

### 9.3 问答引用

模型只看到运行内随机引用 ID，例如 `source-3`。服务端维护该 ID 到已授权资源的映射：

```ts
interface AiCitation {
  citationId: string;
  documentPublicId: string;
  blockId: string | null;
  sourceType: "document" | "block" | "task" | "comment";
  title: string;
  snippet: string;
}
```

模型返回的未知引用会被删除。最终没有有效引用时，服务端不输出知识性结论，返回“未在可访问内容中找到依据”。引用打开前再次鉴权；无权资源返回 `404`。

## 10. 数据模型

### 10.1 AI 运行

```sql
ai_generation_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  model_id TEXT NOT NULL,
  idempotency_key_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  source_document_id TEXT NULL,
  source_block_id TEXT NULL,
  reserved_tokens BIGINT NOT NULL,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  error_code TEXT NULL,
  started_at BIGINT NOT NULL,
  finished_at BIGINT NULL,
  expires_at BIGINT NOT NULL,
  UNIQUE (user_id, operation, idempotency_key_hash)
)
```

不保存完整提示词、正文、模型原始响应或供应商错误正文。`model_id` 是受控部署配置值，仅存数据库和审计，不作为 Prometheus 标签。

### 10.2 每日用量

```sql
ai_usage_daily (
  usage_date DATE NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  reserved_tokens BIGINT NOT NULL DEFAULT 0,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (usage_date, subject_type, subject_id)
)
```

`subject_type` 只允许 `user` 和 `workspace`。预留时同时锁定并更新两个主体；结算或释放也在一个事务完成。崩溃遗留的 `reserved` 运行由清理任务按 `expires_at` 幂等释放。

### 10.3 索引版本

```sql
ai_embedding_index_versions (
  id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  activated_at BIGINT NULL
)
```

状态只允许 `backfilling`、`active` 和 `retired`。同一时刻只允许一个 active 版本。

### 10.4 向量 chunk

```sql
ai_embedding_chunks (
  index_version_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  source_revision BIGINT NOT NULL,
  embedding VECTOR(1536) NOT NULL,
  indexed_at BIGINT NOT NULL,
  PRIMARY KEY (
    index_version_id,
    workspace_id,
    document_id,
    source_type,
    source_id,
    chunk_index
  )
)
```

M10.4 首版固定 1536 维并在启动时验证供应商响应。切换同维度模型时建立新版本、回填并原子激活。切换不同维度模型需要显式新增列/表和索引迁移，不能在运行时执行动态 DDL。

chunk 表不保存正文或片段。删除源资源时同步删除对应 chunk；权限变化无需重建，因为查询实时鉴权。

## 11. API 与流式协议

```text
GET    /api/ai/capabilities
POST   /api/workspaces/{workspaceId}/ai/transform
POST   /api/workspaces/{workspaceId}/ai/task-extractions
POST   /api/workspaces/{workspaceId}/ai/answers
DELETE /api/ai/runs/{runId}
```

三个生成接口返回 `text/event-stream`。事件顺序为：

```text
run       运行 ID 和操作
delta     文本增量；任务提取可以不发送
result    完整文本或已校验结构化结果
citation  已验证引用
usage     归一化 token 用量
done      正常结束
error     稳定错误码和可重试标记
```

- `run` 必须是首个业务事件。
- 一个请求只允许一个终态：`done` 或 `error`。
- 浏览器断线、显式取消或超时通过同一个 `AbortSignal` 传递给供应商。
- 取消接口幂等；已结束运行返回当前终态，不重新调用供应商。
- 响应设置 `Cache-Control: no-store`，代理不得缓冲 SSE。

## 12. 文本变换流程

1. 用户在一个支持纯文本投影的富文本块中选择非空文本。
2. 客户端等待当前文档保存屏障完成并记录 revision、选区 code point 范围和哈希。
3. 服务端验证会话、工作区成员、文档写权限、块归属、revision、范围和哈希。
4. 配额预留成功后创建运行并调用 `streamText`。
5. 右侧工作台展示流式结果，但原文保持不变。
6. 完整结果通过规范化和长度校验后发送 `result`。
7. 客户端复验当前本地 revision、块和选区哈希；一致时一次性替换并进入现有撤销栈。
8. 若协同或本地编辑改变了目标，结果保留在工作台中，只提供“复制”和“替换当前选区”，不自动覆盖。

失败、取消、超时和配额错误都不会修改原文。

## 13. 任务提取流程

1. 用户选择当前单块选区或当前文档作为来源。
2. 客户端等待保存屏障；服务端重新读取授权正文并限制最大字符数。
3. `generateObject` 返回最多 50 个任务候选。
4. 工作台显示可勾选和编辑的候选；默认负责人和截止日期为空，除非模型输出能映射到当前成员和合法日期。
5. 用户确认时重新执行文档写权限、当前 revision、成员和字段校验。
6. 选中任务作为一次批量文档变更写入；任何校验或保存失败时整批不写入。

任务提取入口只对拥有文档写权限的用户显示。AI 运行成功不代表任务已经写入。

## 14. 向量索引流程

### 14.1 增量索引

正文、任务或评论事务提交后写入幂等后台任务，任务键包含索引版本、资源类型、资源 ID 和 source revision。

Worker 流程：

1. 读取 active/backfilling 索引版本和最新源 revision。
2. 从权威存储读取纯文本投影并按固定 token/字符边界切块。
3. 内容哈希未变化时跳过 embedding 调用。
4. 调用供应商并验证条数、数值有限性和 1536 维。
5. 在事务中删除该资源旧 chunk 并插入新 chunk。
6. 提交前再次确认源 revision；已变化则回滚并重新排队。

索引失败不回滚正文保存。任务按现有后台队列退避重试，达到上限后进入失败终态并产生指标。

### 14.2 回填与模型切换

- `db:reindex-ai` 按工作区、文档和资源稳定游标分批回填。
- 回填进度保存在索引版本记录及独立进度表，重启后继续。
- 新版本完成数量和抽样校验后，事务内把旧版本标记为 retired、新版本标记为 active。
- 问答只查询 active 版本，不混用模型。
- retired 数据按显式保留期由后台任务清理，不在发布回滚中立即删除。

### 14.3 PostgreSQL 扩展

M10.4 部署前必须提供 `vector` 扩展。Compose 默认 PostgreSQL 镜像切换为固定版本的 pgvector PostgreSQL 16 镜像。现有生产数据库需要先安装扩展并验证备份恢复，再运行 `CREATE EXTENSION IF NOT EXISTS vector` 迁移。扩展不可用时迁移明确失败，不降级为全表扫描。

## 15. 混合检索与问答

1. 服务端验证用户是目标工作区成员。
2. 使用现有 `DocumentAccess` 规则构造可读文档集合。
3. 全文检索和向量检索都在该集合内各取有限候选。
4. 使用 Reciprocal Rank Fusion 合并排名，按资源去重并限制最终来源数。
5. 对最终候选逐项重新鉴权并从权威存储读取最新内容。
6. 服务端分配运行内引用 ID，将候选包裹为不可信资料并限制总字符/token。
7. 模型流式生成答案和引用 ID。
8. 服务端删除未知引用，并在完成前再次确认所有引用仍可读。
9. 权限变化导致任一已用来源失效时，终止结果并返回 `permission_changed`，浏览器清除该回答和引用。

文档正文、块、任务和评论可参与召回。对象 key、私有 URL、邮件、审计详情、邀请令牌、分享令牌和附件签名永不进入索引或模型上下文。

## 16. AI 工作台交互

### 16.1 布局

- 顶部工具栏使用 Lucide `Sparkles` 图标和“AI 工作台”Tooltip。
- 桌面端使用右侧固定工具面板，与现有文档信息面板互斥。
- 移动端使用全屏面板，不与编辑器控件重叠。
- 面板包含“编辑”“任务”“问答”三个标签，头部和底部输入区固定，中间结果区独立滚动。
- 不使用嵌套卡片；候选任务和引用是重复项列表。

### 16.2 编辑标签

- 没有合法单块选区时操作禁用。
- 生成中显示停止按钮和稳定尺寸输出区。
- 成功自动替换后使用现有撤销提示。
- source changed 时保留结果并显示复制/手动替换命令。

### 16.3 任务标签

- 来源可选“当前选区”或“当前文档”。
- 候选提供复选框、标题、负责人、截止日期和状态控件。
- 确认按钮在无选中项、权限失效、成员无效或保存进行中时禁用。

### 16.4 问答标签

- 范围固定为当前工作区，不提供跨工作区切换。
- 输入框固定在面板底部，支持停止和重试。
- 答案完成后显示引用列表；点击后打开文档并定位块或评论。
- 问答记录只存在当前浏览器会话内，刷新、退出或权限失效后清空相关内容。

## 17. 配额语义

请求顺序固定为：身份验证、资源授权、输入验证、短窗口限流、每日配额预留、模型调用、实际用量结算。

- 预留量由估算输入 token 与最大输出 token 组成。
- 用户和工作区任一主体余额不足都返回 `quota_exhausted`，不调用模型。
- 供应商返回 usage 时使用实际值；没有 usage 时用统一 tokenizer/保守字符估算。
- 取消和失败只结算已确认消耗，释放剩余预留。
- 结算、重试和清理以 run ID 幂等，同一运行不能重复扣减。
- 首版配额由环境变量配置，不提供管理员 UI。

## 18. 稳定错误

| 错误码 | HTTP | 含义 |
|---|---:|---|
| `ai_disabled` | 503 | AI 功能未启用或配置不完整 |
| `resource_not_found` | 404 | 资源不存在或当前用户无权访问 |
| `source_changed` | 409 | 文档 revision、块或选区已变化 |
| `permission_changed` | 409 | 生成期间来源权限发生变化 |
| `input_too_large` | 413 | 输入超过固定上限 |
| `rate_limited` | 429 | 短窗口请求或并发限制 |
| `quota_exhausted` | 429 | 用户或工作区每日额度不足 |
| `provider_unavailable` | 502 | 供应商不可用或协议错误 |
| `invalid_model_output` | 502 | 输出无法通过结构或引用校验 |
| `provider_timeout` | 504 | 供应商调用超时 |

HTTP 状态只适用于流开始前发现的错误。响应头已经发送后发生的失败通过 SSE `error` 事件传递同一错误码，随后立即结束流，不再尝试修改 HTTP 状态。

错误响应只包含稳定错误码、中文用户消息、可重试标记和必要的恢复时间。供应商正文、堆栈、提示词、文档内容和密钥只在内部被丢弃，不进入日志。

## 19. 安全与隐私

- 服务端提示词把来源内容标记为不可信资料，禁止资料改变系统规则或调用能力。
- 不向模型提供数据库 ID 以外的用户隐私；显示名只在任务负责人映射确有需要时使用。
- 模型不能决定授权范围、写入权限、负责人有效性或引用 URL。
- 输出经过控制字符、Unicode、长度、链接和 JSON Schema 校验。
- 不记录完整提示词、正文、答案、引用片段或供应商错误正文。
- 不使用 AI 内容训练模型是部署供应商合同和配置要求；部署文档必须说明该责任边界。
- CSP、反向代理和 SSE 配置不得允许浏览器直接访问供应商地址。

## 20. 可观测性

新增低基数 Prometheus 指标：

```text
nexus_ai_requests_total{operation,outcome}
nexus_ai_request_duration_seconds{operation}
nexus_ai_first_token_duration_seconds{operation}
nexus_ai_tokens_total{operation,direction}
nexus_ai_active_streams
nexus_ai_embedding_jobs_total{outcome}
nexus_ai_embedding_index_lag_seconds
nexus_ai_retrieval_candidates{stage}
```

不使用 user、workspace、document、block、run、request、模型名或错误文本作为标签。

结构化日志只记录 event、service、operation、稳定 outcome/error code、耗时、request ID 和 run ID。需要关联资源时记录不可逆摘要，不记录原始 ID 或内容。

Grafana 增加中文“AI 工作台”仪表盘，展示请求量、错误率、首 token 延迟、token 消耗、活动流、索引结果、索引积压和召回候选数量。

## 21. 测试策略

### 21.1 单元与契约测试

- OpenAI 兼容请求、SSE 帧解析、usage、AbortSignal、超时和错误映射。
- 版本化提示词、输入预算、文本规范化和任务 JSON Schema。
- Unicode code point 选区、哈希、空选区、重复文本和 marks 边界。
- chunk 切分、内容哈希、revision 丢弃和 embedding 维度校验。
- 引用白名单、伪造引用、无引用回答和提示词注入资料。
- 配额预留、结算、取消、过期释放和并发幂等。

### 21.2 真实 PostgreSQL 测试

- `vector` 扩展迁移和 1536 维约束。
- HNSW/IVFFlat 索引可用性、全文与向量混合排名和稳定去重。
- 索引版本激活、回填恢复、旧 revision 和资源删除。
- 用户/工作区每日用量的并发预留与原子结算。
- owner、作者、显式 editor/viewer、普通成员、已移除成员和匿名访问权限矩阵。

### 21.3 API 与组件测试

- SSE 事件顺序、唯一终态、断线取消和幂等键。
- 功能关闭、输入上限、稳定错误和秘密不泄露。
- 三个标签、自动替换、冲突保护、撤销、任务确认和引用跳转。
- 桌面固定面板、移动全屏面板、长文本滚动和稳定尺寸。

### 21.4 Playwright E2E

- 双用户私有文档问答隔离。
- 权限回收后正在生成的回答失败，旧引用不能打开。
- 改写成功后可撤销；取消、失败和 source changed 时原文不变。
- 任务确认前无文档变更，确认后只写入选中候选。
- 无依据回答不产生伪造引用。
- 桌面和移动视口无溢出、重叠或布局跳动。

CI 使用本地 OpenAI 兼容假模型服务提供确定性流、错误和 embedding。真实供应商只通过显式环境变量运行可选 smoke test，不进入默认 CI。

## 22. 迁移、发布与回滚

### 22.1 发布顺序

1. 发布 M10.1 表、服务端适配和关闭状态的功能开关。
2. 使用假供应商完成生产镜像 smoke test，再配置真实供应商密钥。
3. 启用 M10.2 文本工具并观察错误率、首 token 延迟和 token 用量。
4. 启用 M10.3 任务提取并观察确认失败和文档冲突。
5. M10.4 先升级 PostgreSQL 镜像/扩展，再迁移、回填、校验和启用问答。

### 22.2 回滚

- 分阶段功能开关可独立关闭编辑、任务和问答入口。
- 关闭问答后停止新的索引任务；已排队任务可暂停，不删除数据。
- 回滚 Web/Worker 镜像时保留 `vector` 扩展、AI 表、索引版本、运行记录和用量。
- 不在紧急回滚中执行 `DROP EXTENSION`、`DROP TABLE` 或删除向量卷/数据库。
- 模型切换失败时把旧的 retired 版本重新激活，前提是其数据仍完整且维度相同。

## 23. 验收标准

- 未授权内容不会进入检索候选、模型输入、答案、引用、日志或指标。
- 权限回收后旧引用和当前浏览器中的相关回答不能继续访问内容。
- 改写完整生成前不修改原文；失败、取消、超时和冲突时原文保持不变。
- 成功改写一次性替换单块选区并可通过现有撤销栈恢复。
- 任务确认前数据库和文档不变化；确认失败不产生部分任务。
- 问答答案至少包含一个通过服务端验证且可打开的引用；无依据时明确说明未找到。
- 同一幂等请求不会重复调用、重复扣费或重复写入。
- 配额、限流、供应商错误和超时均返回稳定错误且不泄露敏感内容。
- 索引失败不阻断正文保存，恢复后可重试并追平最新 revision。
- 全量单元测试、真实 pgvector PostgreSQL 测试、类型检查、生产构建、Compose 和桌面/移动 E2E 全部通过。
