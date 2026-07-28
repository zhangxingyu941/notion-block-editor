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

## 3. 启动与验证

```bash
docker compose config --quiet
docker compose up -d --build migrate worker web collaboration prometheus grafana
docker compose ps
docker compose logs -f worker web collaboration prometheus grafana
```

`migrate` 服务会先执行幂等迁移，之后 worker、Web 与协同服务启动；三者健康后 Prometheus 和 Grafana 才启动。部署完成后访问：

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

Grafana 的 `Nexus` 文件夹自动加载运营总览及 Web、Worker、Collaboration 三个明细仪表盘。Prometheus 时序数据保存在 `prometheus_data`，默认保留 15 天；Grafana 配置和本地状态保存在 `grafana_data`。

常用查询包括：

```promql
histogram_quantile(0.95, sum(rate(nexus_http_request_duration_seconds_bucket[5m])) by (le, route))
sum(rate(nexus_http_requests_total{status_class="5xx"}[5m])) by (route)
nexus_database_pool_connections{state="waiting"}
sum(nexus_background_jobs_queued{status="pending"})
sum(rate(nexus_background_jobs_total{outcome=~"failed|lease_expired"}[5m])) by (job_type, outcome)
sum(rate(nexus_redis_operations_total{result="failure"}[5m])) by (operation)
sum(rate(nexus_object_storage_operations_total{result="failure"}[5m])) by (operation)
```

面板无数据时，先检查服务和最近日志：

```bash
docker compose ps
docker compose logs --tail=200 prometheus grafana worker collaboration web
docker compose exec prometheus wget -qO- http://127.0.0.1:9090/api/v1/targets
```

targets 中 `nexus-web`、`nexus-worker` 和 `nexus-collaboration` 必须均为 `up`。出现 `401` 时检查三个应用服务与 Prometheus 的 `METRICS_TOKEN` 是否来自同一环境值；连接拒绝时检查对应服务健康状态和内部端口 `3000`、`9464`、`9465`。

回滚包含全服务可观测性的版本前，先执行 `docker compose stop grafana prometheus` 停止访问和抓取，再部署旧版应用。若要删除观测历史，只删除 Compose 标记为 `prometheus_data` 和 `grafana_data` 的卷；不得删除 `postgres_data`、`redis_data` 或 `uploads_data`。不要把 `METRICS_TOKEN` 或 `GRAFANA_ADMIN_PASSWORD` 写进日志、告警摘要或工单。

## 4. HTTPS 与 WebSocket 反向代理

生产环境必须在 HTTPS/WSS 后运行，避免直接对公网暴露密码认证或明文 WebSocket。下面是单域名的 Caddy 示例：

```caddyfile
nexus.example.com {
  handle_path /collaboration/* {
    reverse_proxy 127.0.0.1:1234
  }

  handle {
    reverse_proxy 127.0.0.1:3000
  }
}
```

`handle_path` 会剥离 `/collaboration` 前缀，使协同服务收到的路径仍是 `workspace:{workspaceId}:document:{documentId}`。Caddy 会自动处理 WebSocket 升级与证书。

若使用 Nginx，需将 `/collaboration/` 代理至 `127.0.0.1:1234`、保留 WebSocket 升级头并移除该路径前缀。无论使用哪种代理，都应让 `APP_URL`、`NEXT_PUBLIC_COLLABORATION_URL` 和 `COLLAB_ALLOWED_ORIGINS` 与公开域名一致。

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
