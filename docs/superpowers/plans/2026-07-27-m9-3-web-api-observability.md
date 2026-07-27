# M9.3 Web API 可观测性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为所有 Web API 增加请求 ID、JSON 完成日志、Prometheus 指标、受保护指标端点和 PostgreSQL 就绪检查。

**Architecture:** 使用进程级 `prom-client` 注册表和可注入的 HTTP 包装器。每个业务 API 导出声明静态路由模板，包装器记录真实状态码和耗时，但不改变已有业务 handler、认证或错误映射。指标与探针路由不计入业务流量。

**Tech Stack:** TypeScript 5.7、Next.js 15、Node.js 20、`crypto`、`pg`、`prom-client`、Vitest、Playwright、Docker Compose。

---

## 文件映射

### 新增

- `src/server/httpObservability.ts` 与 `src/server/httpObservability.test.ts`：请求 ID、JSON 日志、HTTP 包装器和单元测试。
- `src/server/httpMetrics.ts` 与 `src/server/httpMetrics.test.ts`：共享 Prometheus 注册表、HTTP 和连接池指标。
- `src/app/api/metrics/handlers.ts`、`route.ts`、`route.test.ts`：Bearer 保护的指标端点。
- `src/server/databaseReadiness.ts` 与 `databaseReadiness.test.ts`：数据库就绪状态检查。
- `src/app/api/ready/route.ts` 与 `route.test.ts`：就绪端点。
- `src/app/api/apiObservabilityCoverage.test.ts`：业务 API 路由覆盖清单。
- `e2e/web-observability.spec.ts`：健康、就绪、指标和请求 ID 端到端验收。

### 修改

- `package.json`、`pnpm-lock.yaml`：增加 `prom-client@15.1.3`。
- `src/app/api/health/route.ts`、`route.test.ts`：明确无依赖 liveness 行为。
- 全部现有业务 `src/app/api/**/route.ts`：导出改为 `withApiObservability("<static route>", handler)`。
- `scripts/containerConfig.test.ts`、`docker-compose.yml`、`.env.example`：仅 Web 服务注入 `METRICS_TOKEN`。
- `docs/development.md`、`docs/deployment.md`：探针、Prometheus 抓取、查询与回滚说明。

## Task 1: 建立 HTTP 观测核心

**Files:**
- Create: `src/server/httpObservability.ts`
- Create: `src/server/httpObservability.test.ts`
- Create: `src/server/httpMetrics.ts`
- Create: `src/server/httpMetrics.test.ts`
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

- [ ] **Step 1: 写入包装器失败测试**

在 `httpObservability.test.ts` 先引用尚不存在的目标 API：

```ts
import { describe, expect, it, vi } from "vitest";
import { createHttpObservability } from "./httpObservability";

it("generates a request id and records only a static route", async () => {
  const metrics = { complete: vi.fn(), fail: vi.fn(), start: vi.fn(), stop: vi.fn() };
  const logger = { error: vi.fn(), info: vi.fn() };
  const wrapper = createHttpObservability({
    logger,
    metrics,
    now: vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(1042),
    requestIdFactory: () => "b5dd7ee5-3d07-45b7-91b1-4338f95f317a",
  });
  const response = await wrapper.wrap("/api/workspaces/[workspaceId]", async () =>
    new Response(null, { status: 201 }),
  )(new Request("http://localhost/api/workspaces/workspace-secret"));

  expect(response.headers.get("X-Request-Id")).toBe("b5dd7ee5-3d07-45b7-91b1-4338f95f317a");
  expect(metrics.complete).toHaveBeenCalledWith({
    durationSeconds: 0.042,
    method: "GET",
    route: "/api/workspaces/[workspaceId]",
    statusClass: "2xx",
  });
  expect(JSON.stringify(logger.info.mock.calls)).not.toContain("workspace-secret");
});

it("records a fixed error code without serializing an exception message", async () => {
  const metrics = { complete: vi.fn(), fail: vi.fn(), start: vi.fn(), stop: vi.fn() };
  const logger = { error: vi.fn(), info: vi.fn() };
  const wrapper = createHttpObservability({ logger, metrics, now: () => 1000 });
  const handler = wrapper.wrap("/api/auth/session", async () => {
    throw new Error("password=secret-token");
  });

  await expect(handler(new Request("http://localhost/api/auth/session", {
    headers: { "X-Request-Id": "invalid" }, method: "POST" },
  ))).rejects.toThrow("password=secret-token");
  expect(metrics.fail).toHaveBeenCalledWith({ method: "POST", route: "/api/auth/session" });
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain("secret-token");
});
```

- [ ] **Step 2: 确认 RED**

```powershell
pnpm test --run src/server/httpObservability.test.ts
```

Expected: FAIL，因为 `./httpObservability` 不存在。

- [ ] **Step 3: 安装依赖**

```powershell
pnpm add prom-client@15.1.3
```

确认 `prom-client` 在 `dependencies`，并且只由 pnpm 更新锁文件。

- [ ] **Step 4: 实现 Prometheus 适配器和包装器**

在 `httpMetrics.ts` 暴露以下端口和生产实现：

```ts
export interface HttpMetrics {
  complete(input: { durationSeconds: number; method: string; route: string; statusClass: "2xx" | "3xx" | "4xx" | "5xx" }): void;
  fail(input: { method: string; route: string }): void;
  start(input: { method: string; route: string }): void;
  stop(input: { method: string; route: string }): void;
}

export function getHttpMetrics(): HttpMetrics;
export function renderPrometheusMetrics(): Promise<string>;
export function prometheusContentType(): string;
```

用 `globalThis` 缓存 Registry，注册默认 Node 指标以及：

```ts
nexus_http_requests_total{method,route,status_class}
nexus_http_request_duration_seconds{method,route,status_class}
nexus_http_requests_in_flight{method,route}
nexus_http_request_failures_total{method,route}
nexus_database_pool_connections{state}
```

直方图 buckets 固定为 `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]`。pool collector 仅在 `hasDatabaseConfiguration()` 为真时读取 `getDatabasePool().totalCount`、`idleCount`、`waitingCount`，标签分别为 `total`、`idle`、`waiting`。

在 `httpObservability.ts` 实现：

```ts
export function createHttpObservability(options?: {
  logger?: { error(event: string, details: Record<string, unknown>): void; info(event: string, details: Record<string, unknown>): void };
  metrics?: HttpMetrics;
  now?: () => number;
  requestIdFactory?: () => string;
}): {
  wrap<Context>(route: string, handler: (request: Request, context: Context) => Response | Promise<Response>):
    (request: Request, context: Context) => Promise<Response>;
};

export const withApiObservability = createHttpObservability().wrap;
```

只复用 RFC 4122 UUID 形式的 `X-Request-Id`，其余值用 `randomUUID()` 替换。handler 返回后设置响应头、完成 Counter/Histogram 和 `http_request_completed` JSON；抛错时记录固定 `unhandled_api_error`、失败 Counter 和 `500` 指标后重新抛出。日志只包含 `durationMs`、`event`、`level`、`method`、`requestId`、`route`、`service`、`status` 和固定 `errorCode`。

- [ ] **Step 5: 增加真实指标测试并确认 GREEN**

在 `httpMetrics.test.ts` 通过临时 Registry 验证指标文本出现静态模板而不出现 `workspace-secret`，并验证三个 pool 状态 Gauge。运行：

```powershell
pnpm test --run src/server/httpObservability.test.ts src/server/httpMetrics.test.ts
pnpm exec tsc --noEmit
```

Expected: PASS。

- [ ] **Step 6: 提交**

```powershell
git add package.json pnpm-lock.yaml src/server/httpObservability.ts src/server/httpObservability.test.ts src/server/httpMetrics.ts src/server/httpMetrics.test.ts
git commit -m "feat: add web request observability"
```

## Task 2: 实现指标端点和数据库就绪检查

**Files:**
- Create: `src/app/api/metrics/handlers.ts`
- Create: `src/app/api/metrics/route.ts`
- Create: `src/app/api/metrics/route.test.ts`
- Create: `src/server/databaseReadiness.ts`
- Create: `src/server/databaseReadiness.test.ts`
- Create: `src/app/api/ready/route.ts`
- Create: `src/app/api/ready/route.test.ts`
- Modify: `src/app/api/health/route.test.ts`

- [ ] **Step 1: 写入指标鉴权失败测试**

```ts
const GET = createMetricsRouteHandler({
  contentType: () => "text/plain; version=0.0.4; charset=utf-8",
  metricsToken: "metrics-test-token",
  render: async () => "nexus_http_requests_total 1\n",
});

expect((await GET(new Request("http://localhost/api/metrics"))).status).toBe(401);
expect((await GET(new Request("http://localhost/api/metrics", {
  headers: { Authorization: "Bearer incorrect" },
}))).status).toBe(401);
const response = await GET(new Request("http://localhost/api/metrics", {
  headers: { Authorization: "Bearer metrics-test-token" },
}));
expect(response.status).toBe(200);
expect(response.headers.get("Cache-Control")).toBe("no-store");
await expect(response.text()).resolves.toContain("nexus_http_requests_total");
```

增加 `metricsToken: ""` 的断言，验证其响应也为 `401`。

- [ ] **Step 2: 写入 readiness 失败测试**

在 `databaseReadiness.test.ts` 要求：开发本地未配置返回 `{ database: "not_configured", mode: "local", ready: true }`；生产未配置返回 `{ database: "not_configured", ready: false }`；成功时调用精确 SQL `SELECT 1` 并返回 `{ database: "ready", ready: true }`；失败返回 `{ database: "unavailable", ready: false }`，不出现数据库错误文本。

- [ ] **Step 3: 确认 RED**

```powershell
pnpm test --run src/app/api/metrics/route.test.ts src/server/databaseReadiness.test.ts src/app/api/ready/route.test.ts
```

Expected: FAIL，因为指标 handler、readiness 模块和路由不存在。

- [ ] **Step 4: 实现最小端点**

`createMetricsRouteHandler` 用长度检查和 `timingSafeEqual` 比较：

```ts
function hasMetricsAuthorization(request: Request, metricsToken: string) {
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${metricsToken}`);
  return metricsToken.length > 0
    && actual.length === expected.length
    && timingSafeEqual(actual, expected);
}
```

失败统一 `new Response(null, { status: 401 })`；成功只返回 Prometheus Content-Type、`Cache-Control: no-store` 和指标文本。生产路由读取 `process.env.METRICS_TOKEN`、`renderPrometheusMetrics` 和 `prometheusContentType`。

`databaseReadiness.ts` 接收 `{ configured, pool, production }`，只执行 `pool.query("SELECT 1")`，捕获后仅返回固定状态。`ready/route.ts` 在 `hasDatabaseConfiguration()` 时才调用 `getDatabasePool()`；`health/route.ts` 不增加任何依赖访问。

- [ ] **Step 5: 确认 GREEN**

```powershell
pnpm test --run src/app/api/metrics/route.test.ts src/server/databaseReadiness.test.ts src/app/api/ready/route.test.ts src/app/api/health/route.test.ts
pnpm exec tsc --noEmit
```

Expected: PASS。

- [ ] **Step 6: 提交**

```powershell
git add src/app/api/metrics src/app/api/ready src/server/databaseReadiness.ts src/server/databaseReadiness.test.ts src/app/api/health/route.test.ts
git commit -m "feat: expose protected metrics and readiness"
```

## Task 3: 接入认证、公开和顶层 API

**Files:**
- Create: `src/app/api/apiObservabilityCoverage.test.ts`
- Modify: `src/app/api/auth/credential-challenge/route.ts`
- Modify: `src/app/api/auth/oauth/config/route.ts`
- Modify: `src/app/api/auth/oauth/github/route.ts`
- Modify: `src/app/api/auth/oauth/github/callback/route.ts`
- Modify: `src/app/api/auth/password/forgot/route.ts`
- Modify: `src/app/api/auth/password/reset/route.ts`
- Modify: `src/app/api/auth/register/route.ts`
- Modify: `src/app/api/auth/session/route.ts`
- Modify: `src/app/api/auth/verify-email/route.ts`
- Modify: `src/app/api/files/route.ts`
- Modify: `src/app/api/files/[...key]/route.ts`
- Modify: `src/app/api/shared-documents/[token]/route.ts`
- Modify: `src/app/api/shared-files/[shareId]/[keyToken]/route.ts`
- Modify: `src/app/api/workspace-invites/route.ts`
- Modify: `src/app/api/workspace-invites/accept/route.ts`
- Modify: `src/app/api/workspace-invites/decline/route.ts`
- Modify: `src/app/api/workspace-invites/resolve/route.ts`
- Modify: `src/app/api/workspace-invites/[inviteId]/accept/route.ts`
- Modify: `src/app/api/workspace-invites/[inviteId]/decline/route.ts`
- Modify: `src/app/api/workspaces/route.ts`
- Modify: `src/app/api/workspaces/trash/route.ts`

- [ ] **Step 1: 写入第一批路由覆盖失败测试**

用 `node:fs/promises` 从 `src/app/api` 读取路由源文件，并断言每个指定路由含静态模板：

```ts
expect(await readRoute("auth/session/route.ts")).toContain(
  'withApiObservability("/api/auth/session",',
);
expect(await readRoute("files/[...key]/route.ts")).toContain(
  'withApiObservability("/api/files/[...key]",',
);
expect(await readRoute("shared-documents/[token]/route.ts")).toContain(
  'withApiObservability("/api/shared-documents/[token]",',
);
```

并要求每个文件匹配 `export const (GET|POST|PUT|PATCH|DELETE) = withApiObservability(`。递归扫描 helper 排除 `health/route.ts`、`metrics/route.ts`、`ready/route.ts`；此任务只检查本任务列表，下一任务扩展为完整清单。

- [ ] **Step 2: 确认 RED**

```powershell
pnpm test --run src/app/api/apiObservabilityCoverage.test.ts
```

Expected: FAIL，第一批路由仍为普通 `async function`。

- [ ] **Step 3: 保持业务语句不变，改为包装导出**

每个文件导入 `withApiObservability`，并保留原有控制流。例如：

```ts
export const POST = withApiObservability("/api/auth/session", async (request: Request) => {
  if (!hasDatabaseConfiguration()) {
    return NextResponse.json({ error: "当前未启用 PostgreSQL 模式" }, { status: 503 });
  }
  const { authStore } = createPostgresServices();
  return createSessionRouteHandlers(
    authStore,
    getAuthRequestSecurity(authStore),
    getAuthCredentialDecryptor(),
  ).POST(request);
});
```

动态路由保留 Context 类型：

```ts
export const GET = withApiObservability(
  "/api/shared-documents/[token]",
  async (_request: Request, context: SharedDocumentRouteContext) => {
    const { token } = await context.params;
    return createSharedDocumentRouteHandler(createPostgresServices().documentShareStore)(token);
  },
);
```

不包装 metrics、health、ready，不修改任何 `handlers.ts`。

- [ ] **Step 4: 确认 GREEN 并提交**

```powershell
pnpm test --run src/app/api/apiObservabilityCoverage.test.ts src/app/api/auth src/app/api/files src/app/api/workspace-invites
pnpm exec tsc --noEmit
git add src/app/api/apiObservabilityCoverage.test.ts src/app/api/auth src/app/api/files src/app/api/shared-documents src/app/api/shared-files src/app/api/workspace-invites src/app/api/workspaces/route.ts src/app/api/workspaces/trash/route.ts
git commit -m "feat: observe public api requests"
```

Expected: 测试和类型检查 PASS，提交仅含第一批路由。

## Task 4: 接入文档和工作区 API

**Files:**
- Modify: `src/app/api/apiObservabilityCoverage.test.ts`
- Modify: `src/app/api/documents/[documentId]/route.ts`
- Modify: `src/app/api/documents/[documentId]/permissions/route.ts`
- Modify: `src/app/api/documents/[documentId]/share-links/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/deletion-summary/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/documents/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/documents/[documentId]/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/documents/[documentId]/block-paste/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/documents/[documentId]/markdown-export/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/history/[documentId]/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/invites/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/invites/[inviteId]/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/invites/[inviteId]/resend/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/leave/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/markdown-import/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/members/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/members/[memberId]/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/ownership-transfer/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/restore/route.ts`
- Modify: `src/app/api/workspaces/[workspaceId]/select/route.ts`

- [ ] **Step 1: 扩展为全部业务路由的 RED 覆盖清单**

把 Task 3 的清单扩展到上述每个文件，至少断言：

```ts
'withApiObservability("/api/workspaces/[workspaceId]",'
'withApiObservability("/api/workspaces/[workspaceId]/documents/[documentId]/block-paste",'
'withApiObservability("/api/workspaces/[workspaceId]/invites/[inviteId]/resend",'
'withApiObservability("/api/documents/[documentId]/share-links",'
```

测试最后比较递归扫描的业务 `route.ts` 相对路径集合和显式清单集合，防止新增 API 未选择包装或明确排除。

```powershell
pnpm test --run src/app/api/apiObservabilityCoverage.test.ts
```

Expected: FAIL，因为文档和工作区 API 尚未调用包装器。

- [ ] **Step 2: 包装全部剩余业务 API**

使用 Task 3 的相同模式，保留所有 Context 和 `await context.params`。每个方法独立包装，不能把方法名隐藏在共享函数中：

```ts
export const DELETE = withApiObservability(
  "/api/workspaces/[workspaceId]/documents/[documentId]",
  async (request: Request, context: WorkspaceDocumentItemRouteContext) => {
    const { documentId, workspaceId } = await context.params;
    const services = createPostgresServices();
    return createWorkspaceDocumentRouteHandlers(services).DELETE(
      request,
      workspaceId,
      documentId,
    );
  },
);
```

多方法路由使用同一静态模板；真实 `workspaceId`、`documentId`、`inviteId` 和 `memberId` 只保留在既有业务调用中。

- [ ] **Step 3: 确认 GREEN 并提交**

```powershell
pnpm test --run src/app/api/apiObservabilityCoverage.test.ts src/app/api/documents src/app/api/workspaces
pnpm exec tsc --noEmit
git add src/app/api/apiObservabilityCoverage.test.ts src/app/api/documents src/app/api/workspaces
git commit -m "feat: observe workspace api requests"
```

Expected: 路由清单与扫描集合一致，测试和类型检查 PASS。

## Task 5: 配置、文档和真实服务验收

**Files:**
- Modify: `scripts/containerConfig.test.ts`
- Modify: `docker-compose.yml`
- Modify: `.env.example`
- Modify: `docs/development.md`
- Modify: `docs/deployment.md`
- Create: `e2e/web-observability.spec.ts`

- [ ] **Step 1: 写入 Compose RED 测试**

扩展 `containerConfig.test.ts`：

```ts
expect(services.web?.environment?.METRICS_TOKEN)
  .toBe("${METRICS_TOKEN:?Set METRICS_TOKEN}");
expect(services.worker?.environment?.METRICS_TOKEN).toBeUndefined();
```

读取 `.env.example`，断言它包含 `METRICS_TOKEN=` 和高熵随机值说明。

- [ ] **Step 2: 写入 Docker E2E RED 测试**

在 `e2e/web-observability.spec.ts`：

```ts
test("protects metrics and returns a correlated API response", async ({ request }) => {
  expect((await request.get("/api/health")).status()).toBe(200);
  expect((await request.get("/api/ready")).status()).toBe(200);
  expect((await request.get("/api/metrics")).status()).toBe(401);
  const metrics = await request.get("/api/metrics", {
    headers: { Authorization: `Bearer ${requiredMetricsToken()}` },
  });
  expect(metrics.status()).toBe(200);

  const response = await request.get("/api/auth/session", {
    headers: { "X-Request-Id": "a62480ba-788d-4d50-b8cc-c8e331f8dc68" },
  });
  expect(response.headers()["x-request-id"])
    .toBe("a62480ba-788d-4d50-b8cc-c8e331f8dc68");
  await expect.poll(async () => (await metrics.text()).includes("nexus_http_requests_total")).toBe(true);
});
```

`requiredMetricsToken()` 只读取 E2E 进程环境；缺失立即抛错，不能输出 token 值。

- [ ] **Step 3: 确认 RED**

```powershell
pnpm test --run scripts/containerConfig.test.ts
pnpm exec playwright test e2e/web-observability.spec.ts
```

Expected: Compose 测试 FAIL，因为 Web 未配置指标变量；E2E FAIL，因为端点尚不可用或 token 未配置。

- [ ] **Step 4: 实现配置和中文运维说明**

在 `web.environment` 增加且只增加：

```yaml
METRICS_TOKEN: ${METRICS_TOKEN:?Set METRICS_TOKEN}
```

`.env.example` 增加：

```dotenv
# Prometheus bearer token. Generate a high-entropy random value; never expose it in browser code or logs.
METRICS_TOKEN=replace-with-a-long-random-metrics-token
```

`development.md` 说明 `/api/health`、`/api/ready`、本地模式和 Authorization 抓取。`deployment.md` 增加 token 配置、抓取示例、`histogram_quantile(0.95, sum(rate(nexus_http_request_duration_seconds_bucket[5m])) by (le, route))`、5xx、pool waiting 与停止抓取后回滚流程。

- [ ] **Step 5: 启动带临时 token 的 Compose 并确认 GREEN E2E**

```powershell
$env:METRICS_TOKEN = "e2e-metrics-token-only-for-local-verification"
docker compose up -d --build migrate web worker collaboration
pnpm test --run scripts/containerConfig.test.ts
pnpm exec playwright test e2e/web-observability.spec.ts
Remove-Item Env:METRICS_TOKEN
```

Expected: PASS，且不会修改 `.env`。

- [ ] **Step 6: 完整验证并提交**

使用隔离临时 PostgreSQL 容器设置 `TEST_DATABASE_URL` 后运行：

```powershell
pnpm test --run
pnpm test:postgres
pnpm exec tsc --noEmit
docker compose config --quiet
pnpm build
git diff --check
```

Expected: 所有命令 exit 0。允许已有 Radix `SelectItem act(...)` 警告，不允许新增观测相关警告。

```powershell
git add scripts/containerConfig.test.ts docker-compose.yml .env.example docs/development.md docs/deployment.md e2e/web-observability.spec.ts
git commit -m "docs: operate web observability"
```

## 计划自检

- 规格中的请求 ID、固定 JSON 日志、静态标签、Prometheus、Bearer 保护、liveness/readiness、pool、Compose、中文文档、回滚和 E2E 均有任务覆盖。
- 路由覆盖清单在两批路由接入时先失败后通过，避免漏掉公开、认证、共享、文档或工作区 API。
- Redis、对象存储、worker 和协同服务未混入本期范围。
