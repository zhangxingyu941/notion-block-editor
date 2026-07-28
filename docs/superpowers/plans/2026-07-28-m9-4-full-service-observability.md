# M9.4 全服务可观测性与 Grafana 开发计划

> **供执行代理使用：** 必须使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans，按任务逐项执行。步骤使用复选框跟踪。

**目标：** 为 Web、worker、协同服务、Redis、Yjs 和对象存储提供低基数 Prometheus 指标，并通过仅本机可访问的 Grafana 自动展示运营总览与服务明细。

**架构：** 保留 Web 已有的 Next.js 指标路由，新增可复用的内部指标 HTTP 服务供 worker 与协同服务使用。Prometheus 在 Compose 内部网络抓取三个应用服务，Grafana 通过文件 provisioning 自动加载数据源和四个仪表盘。

**技术栈：** TypeScript 5.7、Node.js 20、prom-client 15.1.3、PostgreSQL 16、Redis 7、Prometheus 2.55、Grafana 11、Docker Compose、Vitest、Playwright

---

## 文件映射

### 新增

- src/server/serviceMetricsServer.ts 与对应测试：受 Bearer 保护的内部指标 HTTP 服务。
- src/server/workerMetrics.ts 与对应测试：worker registry、任务结果和队列采样。
- src/server/collaborationMetrics.ts 与对应测试：协同连接、房间、Yjs 与 Redis 指标。
- ops/observability/prometheus/prometheus.yml：三个应用 target 的抓取配置。
- ops/observability/prometheus/start-prometheus.sh：在容器内安全创建 token 文件并启动 Prometheus。
- ops/observability/grafana/provisioning/datasources/prometheus.yml：固定 UID 数据源。
- ops/observability/grafana/provisioning/dashboards/dashboards.yml：仪表盘 provider。
- ops/observability/grafana/dashboards/*.json：运营总览及三个服务明细。
- e2e/observability-stack.spec.ts：通过 Grafana API 验收数据源、targets 和仪表盘。

### 修改

- src/server/backgroundJobWorker.ts、backgroundJobQueue.ts 及测试：增加 best-effort observer 与状态聚合。
- scripts/background-worker.ts：启动 worker 指标服务并在关机时关闭。
- src/server/collaborationServer.ts、collaborationPubSub.ts、yjsPersistence.ts 及测试：增加聚合统计与 observer。
- scripts/collaboration-server.ts：启动协同指标服务并注入 observer。
- src/server/httpMetrics.ts、objectStorage.ts 及测试：在 Web registry 中记录对象存储操作结果。
- docker-compose.yml、scripts/containerConfig.test.ts、.env.example：增加 Prometheus、Grafana、内部端口、密钥与数据卷。
- docs/development.md、docs/deployment.md：增加中文访问、查询、故障和回滚说明。

## Task 1：内部指标 HTTP 服务

**文件：**

- 新建：src/server/serviceMetricsServer.ts
- 新建：src/server/serviceMetricsServer.test.ts

- [ ] **Step 1：先写端点鉴权失败测试**

测试构造临时 Registry，并创建 token 为 metrics-test-token 的 handler：

~~~typescript
const endpoint = createServiceMetricsEndpoint({
  registry,
  sample: async () => undefined,
  token: "metrics-test-token",
});

expect((await invoke(endpoint, "/metrics")).status).toBe(401);
expect((await invoke(endpoint, "/metrics", "Bearer wrong")).status).toBe(401);
expect((await invoke(endpoint, "/health")).status).toBe(404);
~~~

- [ ] **Step 2：运行 RED**

运行：

~~~powershell
pnpm test --run src/server/serviceMetricsServer.test.ts
~~~

预期：因 serviceMetricsServer 模块不存在而失败。

- [ ] **Step 3：补充成功、sampler 隔离与监听测试**

测试正确 token 返回 200、Prometheus Content-Type、Cache-Control no-store 和 registry 指标；sample 抛错时固定 logger 被调用但响应仍为 200；startServiceMetricsServer 监听随机端口后可被 fetch，并可通过 close 正常关闭。

- [ ] **Step 4：实现最小模块**

公开以下接口：

~~~typescript
export function createServiceMetricsEndpoint(options: {
  logger?: { error(event: string, details: Record<string, string>): void };
  registry: Registry;
  sample?: () => void | Promise<void>;
  token: string;
}): (request: IncomingMessage, response: ServerResponse) => Promise<void>;

export async function startServiceMetricsServer(options: {
  host?: string;
  port: number;
  registry: Registry;
  sample?: () => void | Promise<void>;
  token: string;
}): Promise<{ close(): Promise<void>; port: number }>;
~~~

仅接受 GET /metrics；使用 Buffer 长度检查和 timingSafeEqual；sampler 失败只记录 event=metrics_sample_failed、service=metrics，不序列化异常。

- [ ] **Step 5：验证 GREEN 与类型**

~~~powershell
pnpm test --run src/server/serviceMetricsServer.test.ts
pnpm exec tsc --noEmit
~~~

预期：全部通过。

- [ ] **Step 6：提交**

~~~powershell
git add src/server/serviceMetricsServer.ts src/server/serviceMetricsServer.test.ts
git commit -m "feat: add protected service metrics endpoint"
~~~

## Task 2：worker 指标与队列聚合

**文件：**

- 新建：src/server/workerMetrics.ts
- 新建：src/server/workerMetrics.test.ts
- 修改：src/server/backgroundJobWorker.ts
- 修改：src/server/backgroundJobWorker.test.ts
- 修改：src/server/backgroundJobQueue.ts
- 修改：src/server/backgroundJobQueue.test.ts
- 修改：scripts/background-worker.ts

- [ ] **Step 1：先写 worker observer RED 测试**

在 BackgroundJobWorker 测试中注入 observer，并覆盖 succeeded、cancelled、retrying、failed、lease_expired 与 claim failure：

~~~typescript
const observer = {
  claimFailed: vi.fn(),
  finished: vi.fn(),
  started: vi.fn(),
};
const worker = new BackgroundJobWorker({ handlers, observer, queue });

await worker.runOnce();
expect(observer.started).toHaveBeenCalledWith("known-job");
expect(observer.finished).toHaveBeenCalledWith("known-job", "succeeded");
~~~

另加一个 observer 抛错用例，断言 queue.complete 仍被调用且 runOnce 正常返回。

- [ ] **Step 2：运行 RED**

~~~powershell
pnpm test --run src/server/backgroundJobWorker.test.ts
~~~

预期：BackgroundJobWorkerOptions 不接受 observer，断言失败。

- [ ] **Step 3：实现 best-effort observer**

新增：

~~~typescript
export interface BackgroundJobObserver {
  claimFailed(): void;
  finished(jobType: string, outcome: BackgroundJobOutcome): void;
  started(jobType: string): void;
}

export type BackgroundJobOutcome =
  | "succeeded"
  | "cancelled"
  | "retrying"
  | "failed"
  | "lease_expired";
~~~

通过不抛异常的私有 notify 包装 observer；未知 handler 使用 unknown 类型；不改变现有 queue 调用顺序。

- [ ] **Step 4：为队列状态聚合写 RED 并实现**

在 backgroundJobQueue.test.ts 插入五种状态，先断言：

~~~typescript
await expect(queue.countByStatus()).resolves.toEqual({
  cancelled: 1,
  failed: 1,
  pending: 2,
  running: 1,
  succeeded: 1,
});
~~~

确认测试因方法不存在而失败后，在 PostgresBackgroundJobQueue 中以 GROUP BY status 查询并补齐缺失状态为 0。查询只返回状态与数量。

- [ ] **Step 5：写 workerMetrics RED 并实现 registry**

测试 createWorkerMetrics 注册：

~~~text
nexus_background_jobs_total
nexus_background_jobs_in_progress
nexus_background_jobs_queued
nexus_background_job_claim_failures_total
~~~

jobType 只允许传入的 registeredJobTypes；其他值映射为 unknown。sample 调用 queue.countByStatus 并 set 五种状态。start 增加 in_progress，finished 减少并增加 outcome counter，claimFailed 增加 counter。

- [ ] **Step 6：接入 worker 进程并验证**

scripts/background-worker.ts 创建 worker metrics，把 observer 注入 BackgroundJobWorker，并以 WORKER_METRICS_PORT 默认 9464 启动 service metrics server。shutdown 顺序为 worker.stop、metrics.close、pool.end。

运行：

~~~powershell
pnpm test --run src/server/backgroundJobWorker.test.ts src/server/backgroundJobQueue.test.ts src/server/workerMetrics.test.ts
pnpm exec tsc --noEmit
~~~

- [ ] **Step 7：提交**

~~~powershell
git add src/server/backgroundJobWorker.ts src/server/backgroundJobWorker.test.ts src/server/backgroundJobQueue.ts src/server/backgroundJobQueue.test.ts src/server/workerMetrics.ts src/server/workerMetrics.test.ts scripts/background-worker.ts
git commit -m "feat: expose background worker metrics"
~~~

## Task 3：协同、Yjs 与 Redis 指标

**文件：**

- 新建：src/server/collaborationMetrics.ts
- 新建：src/server/collaborationMetrics.test.ts
- 修改：src/server/collaborationServer.ts
- 修改：src/server/collaborationServer.test.ts
- 修改：src/server/collaborationPubSub.ts
- 修改：src/server/collaborationPubSub.test.ts
- 修改：src/server/yjsPersistence.ts
- 修改：src/server/yjsPersistence.test.ts
- 修改：scripts/collaboration-server.ts

- [ ] **Step 1：为 Yjs 聚合统计写 RED**

向 PostgresYjsPersistence 注入 observer：

~~~typescript
const observer = { persisted: vi.fn() };
const persistence = new PostgresYjsPersistence(pool, { observer });

document.getText("content").insert(0, "private-room-content");
expect(persistence.getStatistics()).toEqual({ pendingWrites: 1, rooms: 1 });
await persistence.flushAll();
expect(persistence.getStatistics()).toEqual({ pendingWrites: 0, rooms: 1 });
expect(observer.persisted).toHaveBeenCalledWith("success");
~~~

失败写入断言 persisted("failure")，且 observer 抛错不替换原始数据库异常。

- [ ] **Step 2：运行 RED 并实现 Yjs observer**

~~~powershell
pnpm test --run src/server/yjsPersistence.test.ts
~~~

为每个排队的 append 维护总 pendingWrites；在 append 成功/失败后更新并通知；getStatistics 只返回 rooms 与 pendingWrites。

- [ ] **Step 3：为 Redis observer 写 RED 并实现**

RedisCollaborationPubSub options 新增：

~~~typescript
observer?: {
  operation(operation: "connect" | "publish" | "subscribe" | "unsubscribe",
    result: "success" | "failure"): void;
};
~~~

测试连接失败、publish 失败和正常 subscribe/publish/unsubscribe；断言 observer 收到固定枚举，消息中的 room 名和 payload 不进入 observer。observer 抛错时仍保持 Redis 为可选传输的现有行为。

- [ ] **Step 4：写 collaborationMetrics RED 并实现**

createCollaborationMetrics 注册连接、房间、Yjs、Redis 指标。sample 接收：

~~~typescript
sample({
  connections: collaborationServer.connections.size,
  rooms: yjsPersistence.getStatistics().rooms,
  pendingWrites: yjsPersistence.getStatistics().pendingWrites,
});
~~~

observer 记录 Yjs 和 Redis 固定枚举结果。测试渲染文本不含 private-room、workspace ID、document ID 或更新正文。

- [ ] **Step 5：接入协同进程**

scripts/collaboration-server.ts 创建 metrics，并注入 PostgresYjsPersistence 与 RedisCollaborationPubSub；在 COLLAB_METRICS_PORT 默认 9465 启动 metrics server。shutdown 顺序保持先关闭协同和 flush，再关闭指标服务、Redis、监听器和数据库。

- [ ] **Step 6：验证并提交**

~~~powershell
pnpm test --run src/server/yjsPersistence.test.ts src/server/collaborationPubSub.test.ts src/server/collaborationServer.test.ts src/server/collaborationMetrics.test.ts
pnpm exec tsc --noEmit
git add src/server/collaborationMetrics.ts src/server/collaborationMetrics.test.ts src/server/collaborationServer.ts src/server/collaborationServer.test.ts src/server/collaborationPubSub.ts src/server/collaborationPubSub.test.ts src/server/yjsPersistence.ts src/server/yjsPersistence.test.ts scripts/collaboration-server.ts
git commit -m "feat: expose collaboration service metrics"
~~~

## Task 4：对象存储指标

**文件：**

- 修改：src/server/httpMetrics.ts
- 修改：src/server/httpMetrics.test.ts
- 修改：src/server/objectStorage.ts
- 修改：src/server/objectStorage.test.ts

- [ ] **Step 1：写 observed storage RED 测试**

创建内存 ObjectStorage 和 metrics spy，验证每个方法的成功与失败：

~~~typescript
const observed = createObservedObjectStorage(storage, metrics);
await observed.putObject("workspace-secret/object.png", bytes, "image/png");
await expect(observed.getObject("workspace-secret/missing.png")).rejects.toThrow();

expect(metrics.operation).toHaveBeenCalledWith("put", "success");
expect(metrics.operation).toHaveBeenCalledWith("get", "failure");
expect(JSON.stringify(metrics.mock.calls)).not.toContain("workspace-secret");
~~~

- [ ] **Step 2：运行 RED 并实现 decorator**

~~~powershell
pnpm test --run src/server/objectStorage.test.ts
~~~

实现 createObservedObjectStorage，固定操作为 get、put、delete、delete_prefix。try/catch 记录结果后原样返回或重抛；metrics.operation 自身异常必须被吞掉。

- [ ] **Step 3：把 counter 注册到 Web registry**

扩展 PrometheusHttpMetrics：

~~~typescript
objectStorage(operation: ObjectStorageOperation, result: "success" | "failure"): void;
~~~

在 createHttpMetrics 中注册 nexus_object_storage_operations_total，并在 createObjectStorage 的最终返回值外包 createObservedObjectStorage(getHttpMetrics())。

- [ ] **Step 4：验证与提交**

~~~powershell
pnpm test --run src/server/httpMetrics.test.ts src/server/objectStorage.test.ts src/app/api/files
pnpm exec tsc --noEmit
git add src/server/httpMetrics.ts src/server/httpMetrics.test.ts src/server/objectStorage.ts src/server/objectStorage.test.ts
git commit -m "feat: observe object storage operations"
~~~

## Task 5：Prometheus、Grafana 与 Compose

**文件：**

- 新建：ops/observability/prometheus/prometheus.yml
- 新建：ops/observability/prometheus/start-prometheus.sh
- 新建：ops/observability/grafana/provisioning/datasources/prometheus.yml
- 新建：ops/observability/grafana/provisioning/dashboards/dashboards.yml
- 新建：ops/observability/grafana/dashboards/nexus-overview.json
- 新建：ops/observability/grafana/dashboards/nexus-web.json
- 新建：ops/observability/grafana/dashboards/nexus-worker.json
- 新建：ops/observability/grafana/dashboards/nexus-collaboration.json
- 修改：scripts/containerConfig.test.ts
- 修改：docker-compose.yml
- 修改：.env.example

- [ ] **Step 1：扩展 Compose RED 测试**

先要求服务集合包含 prometheus 和 grafana，并断言：

~~~typescript
expect(services.prometheus?.ports).toBeUndefined();
expect(services.grafana?.ports).toEqual([
  "127.0.0.1:${GRAFANA_PORT:-3001}:3000",
]);
expect(services.worker?.environment?.METRICS_TOKEN)
  .toBe("${METRICS_TOKEN:?Set METRICS_TOKEN}");
expect(services.collaboration?.environment?.METRICS_TOKEN)
  .toBe("${METRICS_TOKEN:?Set METRICS_TOKEN}");
expect(services.grafana?.environment?.GF_SECURITY_ADMIN_PASSWORD)
  .toBe("${GRAFANA_ADMIN_PASSWORD:?Set GRAFANA_ADMIN_PASSWORD}");
~~~

同时读取 Prometheus、Grafana YAML/JSON，断言三个 target、nexus-prometheus UID、四个 dashboard UID 和禁止的 secret 字符串。

- [ ] **Step 2：运行 RED**

~~~powershell
pnpm test --run scripts/containerConfig.test.ts
~~~

预期：prometheus/grafana 服务与配置文件不存在。

- [ ] **Step 3：实现 Prometheus 配置**

prometheus.yml 设置 global.scrape_interval=15s，三个 scrape job 分别请求 /api/metrics 或 /metrics，并使用 authorization.credentials_file=/tmp/nexus-metrics-token。start-prometheus.sh 使用 umask 077 和 printf 把环境 token 写入该文件，不输出 token，再 exec /bin/prometheus，设置 storage.tsdb.retention.time=15d。

- [ ] **Step 4：实现 Grafana provisioning 与四个仪表盘**

数据源 UID 固定 nexus-prometheus，URL 为 http://prometheus:9090，isDefault=true。dashboard provider 读取 /var/lib/grafana/dashboards。四个 JSON 使用固定 UID，所有 PromQL 只按 route、status_class、job_type、outcome、status、operation、result 或 state 聚合。

- [ ] **Step 5：修改 Compose 和环境示例**

加入 PROMETHEUS_IMAGE、GRAFANA_IMAGE、GRAFANA_ADMIN_PASSWORD 示例说明。worker 与 collaboration 注入 METRICS_TOKEN 和内部端口；prometheus 无 ports；grafana 只绑定 127.0.0.1；增加 prometheus_data、grafana_data 卷及健康检查。

- [ ] **Step 6：验证配置 GREEN**

~~~powershell
pnpm test --run scripts/containerConfig.test.ts
pnpm exec tsc --noEmit
$env:METRICS_TOKEN = "local-verification-token"
$env:GRAFANA_ADMIN_PASSWORD = "local-verification-password"
docker compose config --quiet
~~~

- [ ] **Step 7：提交**

~~~powershell
git add .env.example docker-compose.yml scripts/containerConfig.test.ts ops/observability
git commit -m "feat: provision prometheus and grafana"
~~~

## Task 6：中文运维文档与真实服务验收

**文件：**

- 新建：e2e/observability-stack.spec.ts
- 修改：e2e/web-observability.spec.ts
- 修改：docs/development.md
- 修改：docs/deployment.md

- [ ] **Step 1：先写 Grafana E2E**

通过 http://127.0.0.1:3001 和 Basic Auth 请求：

~~~typescript
expect((await grafana.get("/api/health")).status()).toBe(200);
const dashboards = await grafana.get("/api/search?tag=nexus");
expect((await dashboards.json()).map((item) => item.uid).sort()).toEqual([
  "nexus-collaboration",
  "nexus-overview",
  "nexus-web",
  "nexus-worker",
]);
~~~

再通过 Grafana datasource proxy 请求 Prometheus /api/v1/targets，断言 web、worker、collaboration 三个 health 均为 up；查询三个服务的 nexus 指标。

- [ ] **Step 2：运行 Docker RED**

~~~powershell
pnpm exec playwright test e2e/observability-stack.spec.ts
~~~

预期：旧 Compose 尚无 Grafana，连接失败。

- [ ] **Step 3：补充中文文档**

development.md 说明本地密码、http://127.0.0.1:3001、四个仪表盘及常用检查。deployment.md 说明回环绑定、反向代理前置条件、数据保留、targets 排查、PromQL、停止抓取后的回滚和仅删除观测卷的边界。

- [ ] **Step 4：启动完整 Compose 并验证 E2E**

使用 .env 中的 METRICS_TOKEN 和 GRAFANA_ADMIN_PASSWORD：

~~~powershell
docker compose up -d --build migrate web worker collaboration prometheus grafana
docker compose ps
pnpm exec playwright test e2e/web-observability.spec.ts e2e/observability-stack.spec.ts
~~~

预期：应用、Prometheus、Grafana 均健康，两个 E2E 文件通过。

- [ ] **Step 5：完整验证**

使用隔离 PostgreSQL 设置 TEST_DATABASE_URL 后运行：

~~~powershell
pnpm test --run
pnpm test:postgres
pnpm exec tsc --noEmit
docker compose config --quiet
pnpm build
git diff --check
~~~

预期：所有命令退出码为 0。允许项目既有的 Radix SelectItem act 警告，不允许新增可观测性相关警告。

- [ ] **Step 6：提交**

~~~powershell
git add e2e/observability-stack.spec.ts e2e/web-observability.spec.ts docs/development.md docs/deployment.md
git commit -m "docs: operate full observability stack"
~~~

## 计划自检

- Task 1 覆盖受保护的通用指标端点和 sampler 隔离。
- Task 2 覆盖 worker 终态、队列深度、claim failure 与进程接入。
- Task 3 覆盖协同连接、房间、Yjs、Redis 与进程接入。
- Task 4 覆盖 Web 对象存储成功/失败。
- Task 5 覆盖内部 Prometheus、仅回环 Grafana、密钥边界、数据卷和四个仪表盘。
- Task 6 覆盖中文文档、真实 targets、Grafana provisioning、全量回归和生产构建。
- Alertmanager、外部通知、安全治理、配额、审计展示、备份和恢复演练仍明确留在后续独立阶段。
