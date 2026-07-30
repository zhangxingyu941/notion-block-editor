# Nexus 本地开发

## 前置条件

- Node.js 20+
- pnpm 10.12+
- PostgreSQL 16+
- Redis 7+

PostgreSQL 和 Redis 可以是本机服务，也可以由其他 Docker 容器提供；本地开发服务会按 `.env` 中的 `DATABASE_URL` 和 `REDIS_URL` 连接它们。

## 初始化

```bash
cp .env.example .env
pnpm install
pnpm auth:keygen
pnpm db:migrate
pnpm db:smoke
```

Windows PowerShell：

```powershell
Copy-Item .env.example .env
pnpm install
pnpm auth:keygen
pnpm db:migrate
pnpm db:smoke
```

`.env` 仅用于本机，私钥位于 `.secrets/`；二者均不应提交。至少设置可用的 `DATABASE_URL`、`REDIS_URL` 和长度不少于 32 字节的 `AUTH_HASH_SECRET`。

## 选择一种运行方式

不要同时运行本地 Web/协同服务和 Docker Compose 的 Web/协同服务，否则会产生 3000、3001、1234 或 1235 端口冲突。

### 本地应用开发

当 PostgreSQL 和 Redis 已按 `.env` 启动后，运行：

```bash
pnpm dev:fullstack
```

Web 默认监听 `http://localhost:3000`，协同服务默认监听 `ws://localhost:1234`。`pnpm dev:fullstack` 还会启动后台 worker，它消费邀请邮件等 PostgreSQL 队列任务。也可以分别运行 `pnpm dev`、`pnpm dev:collab` 与 `pnpm dev:worker`。

启动前运行 `pnpm db:smoke`。若出现 `ECONNREFUSED 127.0.0.1:5432`，先启动 PostgreSQL；若出现 `database "nexus" does not exist`，先运行 `pnpm db:migrate`。

### 本地 AI 基础设施

AI 功能使用两条独立配置链：共享 Embedding 服务由环境变量提供，个人 Chat 服务由已登录用户在设置弹窗中维护。浏览器不得直接连接 Provider；`AI_EMBEDDING_API_KEY`、个人 Chat Key、Provider 地址、模型名和内部提示词只允许服务端读取。

启动确定性 OpenAI 兼容假服务：

```bash
pnpm dev:ai-fake
```

假服务默认监听 `http://127.0.0.1:4010/v1`。本地 `.env` 可使用以下配置，再重启 Web：

```dotenv
AI_ENABLED=true
AI_EMBEDDING_BASE_URL=http://127.0.0.1:4010/v1
AI_EMBEDDING_API_KEY=fake-local-key
AI_EMBEDDING_MODEL=fake-embedding
```

以上变量仅启用文档索引和问题向量化。启动 Web 后，以测试账号进入侧栏底部的“设置 > 个人 Chat”，填入 `http://127.0.0.1:4010/v1`、`fake-local-key` 和 `fake-chat`；也可以先显式获取 `/models` 列表，再选择或手动输入模型 ID。个人 Key 经服务端加密保存，不写入 `.env`。

也可以只用 Compose profile 启动假服务；它仅绑定宿主机回环地址，普通 `docker compose up` 不会启动它：

```bash
docker compose --profile ai-fake up -d --build ai-fake
docker compose logs -f ai-fake
```

把场景标记放入 chat message 或 embedding input 即可复现固定行为：

| 标记 | 行为 |
|---|---|
| `[scenario:stream]` | 返回确定性 SSE 文本和 usage，默认流式请求也使用此行为 |
| `[scenario:json]` | 按请求中的 JSON Schema 基础子集生成确定性结构化结果 |
| `[scenario:slow]` | 延迟 1.5 秒，可用 `AbortSignal` 中断 |
| `[scenario:provider-error]` | 返回固定 `503` Provider 错误 |
| `[scenario:malformed]` 或 `[scenario:protocol-error]` | 返回损坏的 SSE/JSON 协议数据 |

假 Provider 的结构化输出支持 M10.3 计划使用的基础类型、`properties`、`items`、`enum`、`const`、`oneOf` 和 `anyOf`。它不实现完整 JSON Schema 规范，例如 `$ref`、`allOf`、`minimum`、`minLength`、`pattern`、`format` 和 `minItems` 约束；新增任务提取 schema 时必须补对应契约测试。

`POST /v1/embeddings` 为每个输入返回稳定的 1536 维向量。相同请求的响应字节完全一致；日志只记录场景和请求计数，不记录输入正文。假服务只用于本地、测试和镜像 smoke test，不得作为生产 Provider。

后台 worker 启动后立即释放一批过期 AI 配额预留，之后每 60 秒最多处理 100 条。停止 worker 会取消后续调度并等待当前清理结束；每条 run 使用独立事务，多个 worker 通过 PostgreSQL `FOR UPDATE SKIP LOCKED` 分摊清理。

### 完整 Docker Compose

完整 Compose 同时运行 PostgreSQL、Redis、迁移、Web、后台 worker、协同服务、Prometheus 和 Grafana，适合验收或接近生产的本地测试。首次启动前必须在 `.env` 中为 `METRICS_TOKEN` 和 `GRAFANA_ADMIN_PASSWORD` 分别生成高熵随机值：

```bash
pnpm auth:keygen
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

查看日志：

```bash
docker compose logs -f web worker collaboration prometheus grafana
```

停止服务但保留数据卷：

```bash
docker compose down
```

`docker compose down -v` 会删除 PostgreSQL、Redis、上传文件、Prometheus 和 Grafana 的全部卷，只应在确认不需要任何本地数据时使用。

## 常用检查

| 命令 | 目的 |
|---|---|
| `pnpm db:smoke` | 验证 `.env` 指向的 PostgreSQL 是否可用 |
| `pnpm test --run` | 运行单元与组件测试 |
| `pnpm test:postgres` | 运行真实 PostgreSQL 测试，需要 `TEST_DATABASE_URL` |
| `pnpm test:e2e` | 运行完整服务上的浏览器测试 |
| `pnpm exec tsc --noEmit` | 执行 TypeScript 类型检查 |
| `pnpm build` | 验证生产构建 |
| `docker compose config --quiet` | 验证 Compose 和环境变量插值 |

## 可观测性检查

`/api/health` 是无依赖的存活检查；`/api/ready` 会在 PostgreSQL 模式下执行数据库探针。本地未配置 `DATABASE_URL` 时，ready 响应会明确返回 `mode: "local"`。

```bash
curl --fail http://127.0.0.1:3000/api/health
curl --fail http://127.0.0.1:3000/api/ready
curl --fail -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:3000/api/metrics
```

指标端点必须提供 `METRICS_TOKEN`；未提供或不匹配时返回 `401`。不要把 token 放入浏览器代码、截图、日志或提交的 `.env` 文件。

完整 Compose 启动后，在浏览器访问 `http://127.0.0.1:3001`。用户名默认为 `.env` 中的 `GRAFANA_ADMIN_USER`（未设置时为 `admin`），密码为 `GRAFANA_ADMIN_PASSWORD`。Grafana 只绑定本机回环地址，不应改成 `0.0.0.0`。

预置仪表盘位于 Grafana 的 `Nexus` 文件夹：

- `Nexus / 运营总览`：Web P95、5xx、请求速率、任务积压、协同连接和依赖失败。
- `Nexus / Web 明细`：路由流量与延迟、连接池、进程资源和对象存储。
- `Nexus / Worker 明细`：队列状态、任务结果、领取失败和进程资源。
- `Nexus / Collaboration 明细`：连接、房间、Yjs 写入和 Redis 操作。
- `Nexus / AI 工作台`：AI 请求率、失败率、P95 总时延、P95 首 Token、Token 消耗和活动流。

若面板显示 `No data`，先运行 `docker compose ps` 确认 `web`、`worker`、`collaboration`、`prometheus` 和 `grafana` 均为健康状态，再在 Grafana 数据源页面检查 Prometheus。Prometheus 首次抓取最多需要约 15 秒。常用查询：

```promql
histogram_quantile(0.95, sum by (le) (rate(nexus_http_request_duration_seconds_bucket[5m])))
sum(nexus_background_jobs_queued{status="pending"})
sum(rate(nexus_redis_operations_total{result="failure"}[5m])) by (operation)
sum(rate(nexus_ai_requests_total[5m])) by (operation, outcome)
```

## 环境变量要点

| 变量 | 本地开发用途 |
|---|---|
| `DATABASE_URL` | PostgreSQL 连接，例如 `postgresql://postgres:password@127.0.0.1:5432/nexus` |
| `REDIS_URL` | Redis 连接，例如 `redis://127.0.0.1:6379` |
| `AUTH_HASH_SECRET` | 验证码、限流与邀请令牌 HMAC 密钥 |
| `AUTH_COOKIE_SECURE` | 本地 HTTP 通常设为 `false`；HTTPS 环境必须为 `true` |
| `METRICS_TOKEN` | Web、worker 和协同指标端点的 Bearer token，只提供给三个应用服务与 Prometheus |
| `GRAFANA_ADMIN_PASSWORD` | Grafana 独立管理员密码，不得与其他密钥复用 |
| `GRAFANA_PORT` | Grafana 回环地址端口，默认 `3001` |
| `NEXT_PUBLIC_COLLABORATION_URL` | 浏览器连接协同服务的 WebSocket 地址 |
| `BACKGROUND_JOB_CONCURRENCY` | 单个后台 worker 同时处理的任务数，默认 `4` |
| `SMTP_*` | 本地可使用真实 SMTP；E2E 可使用 `AUTH_MAIL_CAPTURE_FILE` 捕获邮件 |
| `AI_ENABLED` | AI 总开关，默认 `false`；其余必需配置不完整时仍保持关闭 |
| `AI_EMBEDDING_BASE_URL` | 共享 OpenAI 兼容 Embedding `/v1` 地址；本地仅允许回环或内部服务 HTTP |
| `AI_EMBEDDING_API_KEY` | 仅服务端使用的共享 Embedding Provider 密钥，假服务可填写任意非空测试值 |
| `AI_EMBEDDING_MODEL` | 共享 Embedding 模型名；文档索引和问题向量化固定使用该模型 |
| 个人 Chat 配置 | 在设置弹窗中由当前用户保存 Base URL、API Key 和模型；改写、任务提取和问答答案使用该用户的 Key |
| `AI_REQUEST_TIMEOUT_MS` | Provider 请求超时，默认 `60000` 毫秒 |
| `AI_MAX_INPUT_CHARS` / `AI_MAX_OUTPUT_TOKENS` | 单次输入/输出上限，默认 `50000` 字符和 `2048` Token |
| `AI_MAX_CONCURRENT_STREAMS_PER_USER` / `AI_REQUESTS_PER_MINUTE_PER_USER` | 用户并发流/每分钟请求限制，默认 `2` / `10` |
| `AI_DAILY_TOKENS_PER_USER` / `AI_DAILY_TOKENS_PER_WORKSPACE` | 用户/工作区每日 Token 上限，默认 `100000` / `1000000` |
| `AI_FAKE_PORT` | 本地假 Provider 端口或 Compose 回环发布端口，默认 `4010` |

完整变量说明与生产约束请查看[生产部署](deployment.md)。
