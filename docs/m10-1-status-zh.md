# M10.1 AI 基础设施完成状态

更新日期：2026-07-29

## 结论

M10.1 已完成 OpenAI 兼容 Provider、运行编排、幂等与配额、取消、SSE、能力 API、Prometheus/Grafana 和确定性假 Provider。AI 默认关闭，当前版本不开放文本改写、任务提取或文档问答的最终用户入口；这些入口分别属于 M10.2、M10.3 和 M10.4。

## 已完成范围

- 七种稳定操作：`rewrite`、`shorten`、`expand`、`summarize`、`translate`、`extract_tasks`、`ask`。
- OpenAI 兼容 `/chat/completions` SSE、JSON Schema 结构化输出和 `/embeddings` 适配。
- 跨网络 chunk/CRLF SSE 解析、完整 `[DONE]` 终止校验、usage 归一化、超时、外部取消原因和脱敏 Provider 错误；空流、无有效帧、截断流和混合 usage/delta 终帧统一失败。
- PostgreSQL 运行记录、幂等请求冲突保护、用户/工作区双主体每日 Token 预留与结算。
- Redis Lua 每用户分钟限流和并发流限制；并发租约按 Provider 超时加 60 秒计算，在 Provider 启动前原子刷新或按并发上限重新占位，同一进程复用 Redis 客户端。
- Orchestrator 固定执行准入、预留、运行、Provider、结算顺序；进入运行时刷新过期时间，并在 Provider 前及最终结算后尊重数据库取消终态；成功重放发送 `done`，取消或失败重放发送稳定 `error`。
- 已认证 `GET /api/ai/capabilities` 和仅运行所有者可用的 `DELETE /api/ai/runs/[runId]`；取消跨进程持久化，进程内 pending-cancel 覆盖注册竞态，并返回数据库竞争后的实际终态。
- 后台 worker 启动时及每 60 秒释放一批过期预留，每批最多 100 条；每条 run 独立事务，多 worker 使用 `FOR UPDATE SKIP LOCKED`。
- 低基数 Prometheus 指标和 Grafana `Nexus / AI 工作台`。
- 可在本地和 CI 复现正常、慢响应、503、损坏协议、结构化结果和 embedding 的假 Provider。

## 阶段边界

M10.1 不创建任何面向最终用户的生成按钮、编辑器 AI 菜单、任务写入或问答界面，也不创建 embedding 索引表或引入 `pgvector`。能力 API 只返回开关、操作列表、输入/输出上限和当前用户剩余额度，不返回 Provider URL、密钥、模型名或提示词版本。

Provider 只能由 Web 服务端调用。浏览器、客户端状态、公开 API 参数和 `NEXT_PUBLIC_*` 环境变量都不能接触 Provider 凭据，也不能覆盖 Provider URL 或模型。

## 服务端配置

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `AI_ENABLED` | `false` | 总开关；必需配置不完整时仍保持关闭 |
| `AI_BASE_URL` | 空 | OpenAI 兼容 `/v1` 地址；生产必须为 HTTPS |
| `AI_API_KEY` | 空 | 仅 Web 服务端读取的 Provider 密钥 |
| `AI_CHAT_MODEL` | 空 | 固定 chat 模型名 |
| `AI_EMBEDDING_MODEL` | 空 | 固定 embedding 模型名 |
| `AI_REQUEST_TIMEOUT_MS` | `60000` | 单次 Provider 请求超时毫秒数 |
| `AI_MAX_INPUT_CHARS` | `50000` | 单次输入字符上限 |
| `AI_MAX_OUTPUT_TOKENS` | `2048` | 单次输出 Token 上限 |
| `AI_MAX_CONCURRENT_STREAMS_PER_USER` | `2` | 单用户活动流上限 |
| `AI_REQUESTS_PER_MINUTE_PER_USER` | `10` | 单用户每分钟请求上限 |
| `AI_DAILY_TOKENS_PER_USER` | `100000` | 单用户每日 Token 上限 |
| `AI_DAILY_TOKENS_PER_WORKSPACE` | `1000000` | 单工作区每日 Token 上限 |
| `AI_FAKE_PORT` | `4010` | 本地假 Provider 监听或 Compose 回环发布端口 |

除 `AI_ENABLED` 外，所有数值必须为正整数。开发环境的 HTTP 只允许回环地址、`host.docker.internal` 或 Compose 内部主机名；生产环境拒绝非 HTTPS Provider。

## 数据库与幂等

迁移 ID 为 `2026-07-29-ai-infrastructure`，只新增以下表和索引：

- `ai_generation_runs`：保存用户、工作区、操作、状态、模型 ID、幂等摘要、请求摘要、可选来源 ID、预留/实际 Token、稳定错误码和时间字段。
- `ai_usage_daily`：以日期、`user|workspace` 主体类型和主体 ID 为主键，保存预留、输入、输出 Token。
- `ai_generation_runs_expiry_idx`：支持清理过期预留。
- `ai_generation_runs_user_idx`：支持按用户查询运行历史。

幂等键以 SHA-256 摘要保存；同一用户、操作和幂等键只允许一个运行。相同幂等键携带不同请求摘要时拒绝复用。用户与工作区配额在同一事务中锁定、预留和结算，终态重放不会再次调用 Provider 或重复扣量。Worker 周期性处理异常中断留下的过期预留；每条 run 使用独立事务，每轮选择有界批次并跳过其他 worker 已锁定的运行。

取消 API 会先通知当前进程的 AbortController，再以 `cancelled` 调用幂等配额结算。若控制器尚未注册，短期 pending-cancel 会在注册时立即中断。若成功、失败或另一个取消事务已经提交，API 返回该数据库终态；Orchestrator 最终结算也不会把数据库中的取消重新报告为成功。流式中间 usage 不单独持久化，因此 API 事务先完成时按当时已确认的 usage 结算，可能为 0；更精细的 Provider 计费对账不属于 M10.1。

当前 Compose 只运行一个 Web 实例，可立即传播进程内取消。多 Web 实例共享 PostgreSQL 时终态仍一致，但另一个实例内已经开始的 Provider 请求只能在完成或超时后观察到取消；跨实例即时中断需要后续增加 Redis Pub/Sub 等传播机制。

## 稳定错误

| 错误码 | HTTP | 可重试 |
|---|---:|---|
| `ai_disabled` | 503 | 否 |
| `resource_not_found` | 404 | 否 |
| `source_changed` | 409 | 否 |
| `permission_changed` | 409 | 否 |
| `input_too_large` | 413 | 否 |
| `rate_limited` | 429 | 是 |
| `quota_exhausted` | 429 | 否 |
| `provider_unavailable` | 502 | 是 |
| `invalid_model_output` | 502 | 否 |
| `provider_timeout` | 504 | 是 |

错误响应只包含稳定错误码、固定中文消息、`retryable` 和可选 `retryAfterSeconds`，不包含 Provider 正文、异常堆栈、密钥或 URL。

## 指标与面板

M10.1 新增：

```text
nexus_ai_requests_total{operation,outcome}
nexus_ai_request_duration_seconds{operation}
nexus_ai_first_token_duration_seconds{operation}
nexus_ai_tokens_total{operation,direction}
nexus_ai_active_streams
```

`outcome` 只允许 `success`、`cancelled`、`failed`、`rate_limited`、`quota_exhausted`。指标不使用用户、工作区、文档、块、运行 ID、模型名或错误正文作为标签。Grafana 面板 UID 为 `nexus-ai-workbench`。

## 假 Provider

本机启动：

```bash
pnpm dev:ai-fake
```

Compose 可选启动：

```bash
docker compose --profile ai-fake up -d --build ai-fake
```

服务提供 `POST /v1/chat/completions` 和 `POST /v1/embeddings`。场景标记包括 `[scenario:stream]`、`[scenario:json]`、`[scenario:slow]`、`[scenario:provider-error]`、`[scenario:malformed]` 和 `[scenario:protocol-error]`。相同输入产生字节级相同输出，embedding 固定为 1536 维；日志只记录场景和请求计数，不记录输入正文。假服务不得用于生产流量。

结构化输出只覆盖 M10.3 计划使用的 JSON Schema 基础子集：基础类型、`properties`、`items`、`enum`、`const`、`oneOf` 和 `anyOf`。它不宣称支持完整 JSON Schema；`$ref`、`allOf`、`minimum`、`minLength`、`pattern`、`format` 和 `minItems` 等约束必须由后续任务按真实 schema 扩展并测试。

## 隐私与供应商审核

默认不保存提示词、编辑器正文、模型答案或 Provider 原始响应。运行表只保存执行和计量元数据；日志和 Prometheus 标签同样禁止记录内容。部署者仍必须审核供应商合同、区域、子处理方、保留/删除策略以及“不用于训练”的合同承诺和实际账户配置，代码脱敏不能替代该审核。

反向代理和 CDN 必须关闭 `text/event-stream` 缓冲与缓存。Caddy 应对 Web upstream 使用 `flush_interval -1`；Nginx 应至少设置 `proxy_buffering off`、`proxy_cache off` 和足够长的读取超时。

## 验收

最终验收命令：

```bash
pnpm test --run src/server/ai src/app/api/ai scripts/fake-ai-provider.test.ts src/server/database/migrations.test.ts src/server/applicationServices.test.ts src/server/httpMetrics.test.ts src/app/api/apiObservabilityCoverage.test.ts
pnpm exec tsc --noEmit
pnpm test --run
pnpm build
docker compose config --quiet
pnpm test:postgres
```

2026-07-29 验收结果：

- M10.1 定向测试：18 个测试文件、107 个测试通过。
- 假 Provider 与容器配置：2 个测试文件、11 个测试通过。
- TypeScript：应用、假 Provider 与后台 worker 脚本检查均通过。
- 全量 Vitest：182 个测试文件、1131 个测试通过；仍有一条仓库原有的 Radix Select `act(...)` 警告。
- Next.js 生产构建：通过，产物包含 `/api/ai/capabilities` 和 `/api/ai/runs/[runId]`。
- Docker Compose 与 JSON：配置展开、package JSON 和 Grafana dashboard JSON 校验通过。
- 命令入口 smoke test：`POST /v1/embeddings` 返回 HTTP 200 和 1536 维向量，测试进程已停止。

2026-07-29 已执行 `pnpm test:postgres`，但当前环境没有 `TEST_DATABASE_URL`，因此 7 个真实 PostgreSQL 测试文件的 17 个测试全部明确跳过，其中 `postgresAiQuotaStore.postgres.test.ts` 的并发配额与多 worker 过期清理测试为 2 个跳过。该结果不能视为真实 PostgreSQL 并发测试通过；在合并或生产发布前应提供隔离的 PostgreSQL 16 测试库重新运行。

## 发布与回滚

首次发布保持 `AI_ENABLED=false`，先应用增量迁移并确认能力 API、指标和假 Provider smoke test，再完成供应商审核并分批启用。启用后重点观察错误率、P95 总时延、P95 首 Token、Token 用量和活动流。

回滚时先设置 `AI_ENABLED=false`，终止活动流，再部署旧版应用。保留 `ai_generation_runs`、`ai_usage_daily` 和迁移记录用于审计与后续恢复，不执行 `DROP TABLE`。Redis 限流键依赖 TTL 自动过期，不需要批量扫描删除。
