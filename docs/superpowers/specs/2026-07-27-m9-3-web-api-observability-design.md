# M9.3 Web API 可观测性设计

## 目标

为 Nexus 的 Web API 建立可关联、可抓取且不泄露敏感信息的第一层生产观测能力：每个 API 请求获得请求 ID，完成后输出结构化 JSON 日志；Prometheus 通过受保护的 HTTP 端点抓取请求、延迟、错误和 PostgreSQL 连接池指标；存活检查和数据库就绪检查职责分离。

本设计只覆盖 Next.js Web API。后台 worker、协同 WebSocket 服务、Redis、对象存储、告警规则、日志汇聚和分布式追踪分别作为后续子阶段处理。

## 当前状态

- `/api/health` 只返回静态服务状态，不能判断 PostgreSQL 可用性。
- API 路由没有统一的请求 ID、完成日志或延迟指标。
- worker 仅在任务失败时直接写入 JSON 错误；协同服务只写入启动日志。
- Compose 已提供 Web、worker、协同服务、PostgreSQL 与 Redis，但没有指标抓取入口。

## 已确认的约束

- 指标使用 Prometheus 文本格式，由 `prom-client` 生成。
- 指标端点必须要求 `Authorization: Bearer <METRICS_TOKEN>`。
- 首期只实施 Web API，避免同时改变三种运行时模型。
- 所有日志和指标禁止包含请求正文、查询参数、Cookie、会话令牌、密码、验证码、邀请令牌、邮箱地址和文档正文。
- 路由指标必须使用静态模板，绝不使用含资源 ID 的实际 URL 作为标签值。

## 方案选择

选择应用内 `prom-client` 注册表和 API 路由包装器。

路由包装器能够在业务处理前后观测真实的状态码与耗时，并保持已有路由、认证和错误映射不变。Next 中间件只能在下游路由执行前返回 `NextResponse.next()`，不能可靠得到最终状态码和完整执行时间，因此不作为请求指标入口。自建 Prometheus 文本格式会重复实现计数器、直方图和 Node 进程指标，不采用。

## 组件边界

### 结构化日志

提供仅服务端可用的日志模块，统一输出一行 JSON。Web 请求完成日志固定为：

```json
{
  "event": "http_request_completed",
  "level": "info",
  "service": "web",
  "requestId": "b5dd7ee5-3d07-45b7-91b1-4338f95f317a",
  "method": "POST",
  "route": "/api/workspaces/[workspaceId]/documents",
  "status": 201,
  "durationMs": 42
}
```

未处理异常记录 `http_request_failed`，字段保持相同，并只写入固定 `errorCode: "unhandled_api_error"`。不记录 `Error.message`、`stack`、`cause` 或原始请求对象。日志模块不承担用户、工作区或文档内容的序列化；用户与工作区作用域待 Web API 覆盖稳定后通过显式、已脱敏的上下文接口扩展。

### 请求包装器

提供 `withApiObservability(routeTemplate, handler)`。每个业务 API 的 `GET`、`POST`、`PUT`、`PATCH`、`DELETE` 导出都使用它，传入例如 `/api/documents/[documentId]` 的静态路由模板。

包装器执行以下流程：

1. 只复用格式合法的 UUID `X-Request-Id`；缺失或非法值使用 `randomUUID()` 创建新的 ID。
2. 在业务 handler 执行前增加处理中请求 Gauge 并开始单调计时。
3. 将请求 ID 放入正常响应的 `X-Request-Id` 头。
4. 根据真实响应状态记录完成日志、计数器和耗时直方图。
5. 若 handler 抛出异常，记录固定错误代码、以 `500` 记入指标后重新抛出，保持现有 Next.js 错误行为。
6. 无论成功或失败都减少处理中请求 Gauge。

`/api/metrics`、`/api/health` 和 `/api/ready` 不进入 HTTP 指标，以避免抓取和探针请求污染业务延迟与流量数据。

### Prometheus 指标

所有指标在进程级共享注册表内创建一次，适配 Next.js 的开发热重载。标签只能是有限集合。

| 指标 | 类型 | 标签 | 含义 |
| --- | --- | --- | --- |
| `nexus_http_requests_total` | Counter | `method`, `route`, `status_class` | 已完成 API 请求数 |
| `nexus_http_request_duration_seconds` | Histogram | `method`, `route`, `status_class` | API 处理耗时；桶覆盖 5 ms 到 10 s，支持 p95 查询 |
| `nexus_http_requests_in_flight` | Gauge | `method`, `route` | 正在执行的 API 请求数 |
| `nexus_http_request_failures_total` | Counter | `method`, `route` | 抛出到 Next.js 的未处理 API 异常数 |
| `nexus_database_pool_connections` | Gauge | `state` | PostgreSQL pool 的 `total`、`idle`、`waiting` 连接数 |

注册表还收集标准 Node 进程指标。数据库 pool 指标仅在配置 `DATABASE_URL` 后采样，不会为了抓取指标而在本地模式创建数据库连接。

指标端点返回 `Content-Type: text/plain; version=0.0.4` 和 `Cache-Control: no-store`。鉴权使用字节长度检查和 `timingSafeEqual`；令牌缺失、格式错误或不匹配都返回相同的 `401` 响应，且不会写入日志。

### 健康检查

- `GET /api/health` 是无依赖存活检查，进程可处理请求时返回 `200`。
- `GET /api/ready` 是就绪检查。配置数据库时执行受超时保护的 `SELECT 1`；成功返回 `200`，失败返回 `503` 且只说明 `database: "unavailable"`。
- 非生产本地模式允许没有 `DATABASE_URL`，并以 `mode: "local"` 返回 `200`。生产模式缺少数据库配置时返回 `503`。

Redis 与对象存储检查不进入本期。它们需要与现有懒连接客户端的生命周期协调，属于后续依赖就绪阶段。

## 数据与安全边界

- 指标中绝不包含请求 ID、用户 ID、工作区 ID、文档 ID、原始路径或错误消息。
- 日志可包含随机请求 ID、HTTP 方法、静态路由、状态码和耗时；不包含身份凭据、业务正文或资源内容。
- URL 中的动态段一律由调用方提供的路由模板替代。新增路由必须在导出时指定模板，避免基于字符串替换猜测路由。
- `METRICS_TOKEN` 仅驻留服务端环境变量，不写入响应、日志、错误信息或客户端 bundle。

## 配置、部署与运维

- `.env.example` 增加 `METRICS_TOKEN` 说明，要求使用高熵随机值。
- Compose 仅向 `web` 服务注入 `METRICS_TOKEN`，生产 Compose 配置缺失该变量时失败，避免意外暴露指标。
- 部署文档说明 Prometheus 使用 Bearer token 抓取 `https://<host>/api/metrics`，并给出 p95 HTTP 延迟、5xx、处理中请求和连接池等待的查询方向。
- 开发文档说明健康端点、就绪端点与本地模式行为。
- 此功能没有数据库迁移；回滚时删除指标环境变量和对应发布版本即可。指标端点必须先停止被 Prometheus 抓取，再回滚应用版本。

## 测试与验收

单元和路由测试必须证明：

1. 缺失或非法请求 ID 被替换，合法 UUID 被复用，并在正常响应中回传。
2. 业务 API 的成功响应增加一次请求计数、正确的状态类别、耗时观察值和完成日志。
3. 抛出异常增加失败计数并记录固定错误代码，且日志序列化不包含异常消息或请求敏感字段。
4. 指标输出包含固定指标名，不含动态资源 ID、请求 ID 或任意输入正文。
5. `/api/metrics` 仅接受正确 Bearer token，错误 token、缺失 token 和未配置 token 均返回相同 `401`。
6. 存活检查不访问依赖；就绪检查分别覆盖数据库成功、数据库失败、本地未配置与生产未配置。
7. 每个 Web API 路由导出都通过包装器提供静态模板；新增路由未包装时由覆盖清单测试阻止合并。
8. TypeScript、全量 Vitest、真实 PostgreSQL 集成、Compose 配置、生产构建和关键健康/指标 E2E 均通过。

验收时，Prometheus 可用合法 token 抓取指标；非法 token 不能获取任何指标；任意业务 API 响应可关联到其 JSON 完成日志；日志、指标和错误响应中均不出现密码、验证码、邀请令牌、邮箱或文档正文。
