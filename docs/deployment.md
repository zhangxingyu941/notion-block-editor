# Nexus 生产部署

Nexus 使用 Docker Compose 运行 PostgreSQL、Redis、数据库迁移、Next.js Web、后台 worker、协同 WebSocket、Prometheus 和 Grafana。当前部署方式适合单台 Linux 服务器；建议至少 2 核 4 GB 内存。2 核 2 GB 可以低负载运行，但不适合在服务器上频繁构建镜像。

## 1. 准备服务器

安装 Docker Engine、Docker Compose 插件和 Git。服务器需要能够拉取 Node、PostgreSQL、Redis、Prometheus 和 Grafana 镜像，或在 `.env` 中配置可访问的镜像源。

克隆代码后，不要把 `.env` 或 `.secrets/` 提交到仓库：

```bash
git clone https://gitee.com/lz996/nexus.git
cd nexus
cp .env.example .env
```

## 2. 配置生产环境

在 `.env` 中至少设置下列变量：

```dotenv
POSTGRES_PASSWORD=<long-random-password>
AUTH_HASH_SECRET=<at-least-32-random-bytes>
AUTH_COOKIE_SECURE=true
AUTH_TRUST_PROXY=true
BACKGROUND_JOB_CONCURRENCY=4
METRICS_TOKEN=<long-random-prometheus-bearer-token>
GRAFANA_ADMIN_USER=admin
GRAFANA_ADMIN_PASSWORD=<independent-long-random-password>
GRAFANA_PORT=3001
AUTH_CREDENTIAL_KEY_ID=<generated-key-id>
AUTH_CREDENTIAL_PRIVATE_KEY_HOST_FILE=.secrets/auth-credential-private.pem
WEB_PORT=127.0.0.1:3000
COLLAB_EXTERNAL_PORT=127.0.0.1:1234

APP_URL=https://nexus.example.com
NEXT_PUBLIC_COLLABORATION_URL=wss://nexus.example.com/collaboration
COLLAB_ALLOWED_ORIGINS=https://nexus.example.com

# AI 默认关闭。完成供应商合同、隐私和容量审查后再改为 true。
AI_ENABLED=false
AI_EMBEDDING_BASE_URL=https://embedding-provider.example.com/v1
AI_EMBEDDING_API_KEY=<embedding-provider-secret>
AI_EMBEDDING_MODEL=<fixed-embedding-model>
AI_REQUEST_TIMEOUT_MS=60000
AI_MAX_INPUT_CHARS=50000
AI_MAX_OUTPUT_TOKENS=2048
AI_MAX_CONCURRENT_STREAMS_PER_USER=2
AI_REQUESTS_PER_MINUTE_PER_USER=10
AI_DAILY_TOKENS_PER_USER=100000
AI_DAILY_TOKENS_PER_WORKSPACE=1000000

SMTP_HOST=<smtp-host>
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=<smtp-user>
SMTP_PASSWORD=<smtp-authorization-code>
SMTP_FROM=Nexus <noreply@example.com>
```

生成 JWE 私钥：

```bash
pnpm auth:keygen
```

该命令会生成 `.secrets/auth-credential-private.pem` 并输出 `AUTH_CREDENTIAL_KEY_ID`。私钥必须保留在服务器并定期备份；不要提交或通过普通聊天、日志发送。

生产注册、密码重置和工作区邀请依赖 SMTP。若未配置 SMTP，应用可以启动，但相关邮件流程无法使用。`AUTH_HASH_SECRET` 同时保护邀请令牌和后台任务载荷；存在待处理任务时不得更换它。

### AI 生产边界

当前 AI 工作台提供文本改写、任务提取和带可信来源的工作区问答入口；所有请求仍由服务端 Provider、运行编排、配额、取消、指标和能力 API 统一约束。`AI_ENABLED=true` 只有在 `AI_EMBEDDING_BASE_URL`、`AI_EMBEDDING_API_KEY`、`AI_EMBEDDING_MODEL` 和 `REDIS_URL` 都有效时才会启用共享 Embedding；生产 Embedding Base URL 必须使用 HTTPS。

Provider 只能由 Web 服务端访问。不得把 `AI_EMBEDDING_API_KEY`、个人 Chat Key、Provider URL、模型名或内部提示词注入 `NEXT_PUBLIC_*`、浏览器代码、前端日志或 API 响应。个人 Chat Key 通过设置弹窗保存，使用 `AUTH_HASH_SECRET` 派生的 AES-256-GCM 密钥加密后仅供当前用户调用；`ai_generation_runs` 只保留状态、稳定错误码、Token 用量和运行元数据。

Redis 并发租约为 `AI_REQUEST_TIMEOUT_MS + 60000` 毫秒，避免长请求在 Provider 超时前失去并发占位。运行进入 `running` 时会以 Provider 即将启动的时间刷新同样长度的数据库过期时间，防止前置准入和锁等待压缩实际请求窗口。

`DELETE /api/ai/runs/[runId]` 会先中断当前 Web 进程内的活动流，再通过 PostgreSQL 幂等结算持久取消；与成功结算竞争时返回数据库实际终态。进程内 pending-cancel 会覆盖“先取消、后注册”的短窗口，最终成功结算也必须再次服从数据库终态。流式中间 usage 不单独落库，因此取消事务先完成时只结算当时已确认的 usage，可能为 0，不能据此推断 Provider 侧没有产生用量。

当前 Compose 拓扑为单 Web 实例，可立即中断本进程 Provider。多 Web 实例下 PostgreSQL 仍保证取消终态且原请求不会报告成功，但另一个进程中的 Provider 可能继续到响应完成或超时；要求跨实例即时中断时，必须先增加 Redis Pub/Sub 等取消传播机制。

后台 worker 在启动时和之后每 60 秒执行一次过期配额清理，每轮最多 100 条。每条 run 使用独立事务和 `FOR UPDATE SKIP LOCKED`，既支持多 worker 分摊，也避免一个批次交错锁定多组 usage 行。生产部署不能只运行 Web 而长期停用 worker，否则异常中断留下的预留只能在 worker 恢复后释放。

部署者必须独立审核供应商合同、区域、子处理方、数据保留期限、删除机制以及“不用于训练”的承诺和账户配置。本项目的代码级脱敏不能替代供应商侧合规审查。启用前还应根据预算调整用户/工作区每日配额、每分钟请求数和并发流限制，并确认告警覆盖失败率、首 Token 延迟和 Token 用量。

### M10.4 AI 工作区问答

语义问答依赖异步文档索引，因此 Web 与 `worker` 必须使用相同的 `AI_ENABLED`、`AI_EMBEDDING_*`、限额、超时和 `REDIS_URL` 配置。启用时应先确保 `worker` 已运行；它会在启动时扫描未索引或模型已变更的当前文档版本，并按文档写入后的后台任务建立索引。

问答只检索当前用户在当前工作区可读取、且 revision 与 embedding 模型均匹配的文本块。答案流中的来源由服务端确定，浏览器不会提交来源、向量或文档正文。没有可用索引但仍有待处理文档时，API 返回 `indexing`；没有可信依据时返回 `no_grounding`，两种情况都不会调用聊天模型。

设置 `AI_ENABLED=false` 会拒绝新的问答请求并停止新的索引投递，不删除已有 embedding 或业务文档。worker 会取消历史遗留的 `ai.document-index` 队列任务，而不是把它们记为未知任务失败；重新启用后，启动扫描会为当前 revision 重新投递所需任务。

Embedding 会将可转换文本发送给共享 Provider。文档索引和问题向量化的费用由 `AI_EMBEDDING_API_KEY` 所属项目账户承担；改写、任务提取和问答答案由当前用户的个人 Chat Key 支付。个人 Chat 模型列表由服务端请求 OpenAI 兼容的 `/models` 获取，用户也可以手动输入模型 ID。启用前仍须独立完成供应商合同、区域、数据保留、删除机制和“不用于训练”等合规审查；不要将文档正文、提问、回答、向量、个人 Chat Key 或 `AI_EMBEDDING_API_KEY` 写入日志、指标标签、告警摘要或工单。

## 3. 启动与验证

```bash
docker compose config --quiet
docker compose up -d --build migrate worker web collaboration prometheus grafana
docker compose ps
docker compose logs -f worker web collaboration prometheus grafana
```

`migrate` 服务会先执行幂等迁移，之后 worker、Web 与协同服务启动；worker 启动时还会回收过期 AI 配额预留。三者健康后 Prometheus 和 Grafana 才启动。部署完成后访问：

```bash
curl --fail http://127.0.0.1:3000/api/health
curl --fail http://127.0.0.1:3000/api/ready
curl --fail -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:3000/api/metrics
```

`/api/health` 只表示 Web 进程存活；`/api/ready` 在 PostgreSQL 模式下验证数据库连接。Prometheus 使用同一个 `METRICS_TOKEN` 抓取 Web、worker 和协同服务，但 token 不会进入 Grafana。不要让反向代理缓存指标响应或记录 Authorization 头。

Grafana 只绑定 `127.0.0.1:${GRAFANA_PORT:-3001}`。直接在服务器上访问 `http://127.0.0.1:3001`，或从管理终端建立 SSH 隧道：

```bash
ssh -L 3001:127.0.0.1:3001 operator@nexus.example.com
```

然后在管理终端访问 `http://127.0.0.1:3001`。不要把 Compose 端口改成公网绑定。确需通过反向代理提供 Grafana 时，必须先具备 HTTPS、额外身份认证、来源限制和访问日志脱敏，并确认代理不会记录密码或会话 Cookie。

Grafana 的 `Nexus` 文件夹自动加载运营总览、Web、Worker、Collaboration 明细以及 `Nexus / AI 工作台`。AI 面板显示分操作请求率、失败率、P95 总时延、P95 首 Token、Token 消耗和活动流。Prometheus 时序数据保存在 `prometheus_data`，默认保留 15 天；Grafana 配置和本地状态保存在 `grafana_data`。

常用查询包括：

```promql
histogram_quantile(0.95, sum(rate(nexus_http_request_duration_seconds_bucket[5m])) by (le, route))
sum(rate(nexus_http_requests_total{status_class="5xx"}[5m])) by (route)
nexus_database_pool_connections{state="waiting"}
sum(nexus_background_jobs_queued{status="pending"})
sum(rate(nexus_background_jobs_total{outcome=~"failed|lease_expired"}[5m])) by (job_type, outcome)
sum(rate(nexus_redis_operations_total{result="failure"}[5m])) by (operation)
sum(rate(nexus_object_storage_operations_total{result="failure"}[5m])) by (operation)
sum(rate(nexus_ai_requests_total[5m])) by (operation, outcome)
histogram_quantile(0.95, sum(rate(nexus_ai_first_token_duration_seconds_bucket[5m])) by (le, operation))
```

面板无数据时，先检查服务和最近日志：

```bash
docker compose ps
docker compose logs --tail=200 prometheus grafana worker collaboration web
docker compose exec prometheus wget -qO- http://127.0.0.1:9090/api/v1/targets
```

targets 中 `nexus-web`、`nexus-worker` 和 `nexus-collaboration` 必须均为 `up`。出现 `401` 时检查三个应用服务与 Prometheus 的 `METRICS_TOKEN` 是否来自同一环境值；连接拒绝时检查对应服务健康状态和内部端口 `3000`、`9464`、`9465`。

回滚包含全服务可观测性的版本前，先执行 `docker compose stop grafana prometheus` 停止访问和抓取，再部署旧版应用。若要删除观测历史，只删除 Compose 标记为 `prometheus_data` 和 `grafana_data` 的卷；不得删除 `postgres_data`、`redis_data` 或 `uploads_data`。回滚时先设置 `AI_ENABLED=false` 并部署旧版应用，保留 `ai_generation_runs`、`ai_usage_daily` 和 `user_ai_settings` 供审计或后续恢复，不执行 `DROP TABLE` 或删除迁移记录。不要把 `METRICS_TOKEN`、`GRAFANA_ADMIN_PASSWORD`、个人 Chat Key 或 `AI_EMBEDDING_API_KEY` 写进日志、告警摘要或工单。

## 4. HTTPS 与 WebSocket 反向代理

生产环境必须在 HTTPS/WSS 后运行，避免直接对公网暴露密码认证或明文 WebSocket。下面是单域名的 Caddy 示例：

```caddyfile
nexus.example.com {
  handle_path /collaboration/* {
    reverse_proxy 127.0.0.1:1234
  }

  handle {
    reverse_proxy 127.0.0.1:3000 {
      flush_interval -1
    }
  }
}
```

`handle_path` 会剥离 `/collaboration` 前缀，使协同服务收到的路径仍是 `workspace:{workspaceId}:document:{documentId}`。Caddy 会自动处理 WebSocket 升级与证书。`flush_interval -1` 会立即刷新 AI SSE chunk，避免代理缓冲导致首 Token 延迟或整段响应一次性出现。

若使用 Nginx，需将 `/collaboration/` 代理至 `127.0.0.1:1234`、保留 WebSocket 升级头并移除该路径前缀。AI 流式路由必须设置 `proxy_buffering off;`、`proxy_cache off;`、足够长的 `proxy_read_timeout`，并避免 CDN/WAF 再次缓冲 `text/event-stream`。无论使用哪种代理，都应让 `APP_URL`、`NEXT_PUBLIC_COLLABORATION_URL` 和 `COLLAB_ALLOWED_ORIGINS` 与公开域名一致。

## 5. 更新

```bash
git pull --ff-only
docker compose up -d --build
docker compose ps
```

Dockerfile 在镜像内部按 `pnpm-lock.yaml` 安装依赖，服务器宿主机不需要安装项目的 `node_modules`。如果服务器内存较小，建议由 CI 或另一台机器构建镜像后推送到镜像仓库，服务器只拉取成品镜像。

## 6. 备份与恢复

备份 PostgreSQL：

```bash
docker compose exec -T postgres pg_dump -U postgres -d nexus > nexus.sql
```

恢复 PostgreSQL：

```bash
cat nexus.sql | docker compose exec -T postgres psql -U postgres -d nexus
```

还需要备份：

- `uploads_data` Docker 卷或配置的 S3 bucket。
- `.env` 和 `.secrets/auth-credential-private.pem`。
- 生产数据库恢复演练记录。

不要执行 `docker compose down -v`，除非已验证备份且确认需要同时删除 PostgreSQL、Redis、上传文件和观测数据卷。清理 Grafana 或 Prometheus 数据时应按卷名定向删除，避免影响业务数据。

## 7. 运行维护

```bash
docker compose ps
docker stats
docker system df
df -h
free -h
```

邀请邮件由 `worker` 消费持久化队列。如果邮件没有投递，先查看 `docker compose logs worker`，再按状态查看队列：

```bash
docker compose exec -T postgres psql -U postgres -d nexus -c "SELECT status, COUNT(*) FROM background_jobs GROUP BY status ORDER BY status"
```

维护或更换 `AUTH_HASH_SECRET` 前，先停止 Web 防止新任务入队，并确认上述查询中没有 `pending` 或 `running` 任务。若需回滚到不支持后台任务的版本，先排空或明确放弃队列，再使用以下 SQL 回退模式：

```sql
DROP INDEX IF EXISTS background_jobs_completed_idx;
DROP INDEX IF EXISTS background_jobs_running_lease_idx;
DROP INDEX IF EXISTS background_jobs_pending_idx;
DROP TABLE IF EXISTS background_jobs;
DELETE FROM schema_migrations WHERE id = '2026-07-27-durable-background-jobs';
```

40 GB 系统盘在低负载早期通常足够，但 Docker 构建缓存、数据库与上传文件会持续增长。定期清理无用构建缓存，并监控磁盘使用率；上传量增加后建议迁移到 S3 兼容对象存储。
