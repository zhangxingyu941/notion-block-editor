# M9.4 全服务可观测性与 Grafana 设计

日期：2026-07-27

## 目标

在已完成的 M9.3 Web API 指标基础上，引入自托管的 Prometheus 与 Grafana。运维人员应能通过一个总览仪表盘判断用户影响、后台任务健康度、协同状态和依赖故障，再进入各服务明细仪表盘定位问题。

## 范围

本阶段交付以下能力：

- 在 Docker Compose 中部署 Prometheus 和 Grafana。
- 为 Web、worker 和协同服务提供受保护的指标端点。
- 为后台任务、Yjs 持久化、Redis 传输和对象存储提供低基数指标。
- 自动配置一个运营总览仪表盘，以及 Web、worker、协同服务三个明细仪表盘。
- 提供中文运维文档和 Docker 端到端验收。

本阶段不包含 Alertmanager 或外部告警通知、应用内嵌仪表盘、新的产品 RBAC、配额、审计日志查看或导出、安全治理、备份及恢复演练。

## 部署架构

Compose 新增以下服务：

- prometheus：只运行在 Compose 内部网络，不映射主机端口。它每 15 秒抓取一次 Web、worker 和协同服务，并把时序数据保存在 prometheus_data 持久化卷中，保留 15 天。
- grafana：只把端口映射到主机回环地址，默认访问端口为 3001，状态保存在 grafana_data 持久化卷中。匿名访问关闭，GRAFANA_ADMIN_PASSWORD 为必填配置。

Web 保留 M9.3 的 GET /api/metrics。worker 在内部端口 9464 暴露 GET /metrics，协同服务在内部端口 9465 暴露 GET /metrics。这两个端口都不发布到主机。三个端点都要求使用 METRICS_TOKEN 进行 Bearer 鉴权；token 缺失、错误或为空时统一返回 401。

Prometheus 是唯一的指标抓取者。其启动脚本在 Prometheus 容器内部把 METRICS_TOKEN 写入临时文件，抓取配置通过该文件设置 Authorization。Grafana 只读取 Prometheus 数据源，不接收指标 token。

METRICS_TOKEN 只提供给 Web、worker、协同服务和 Prometheus；GRAFANA_ADMIN_PASSWORD 只提供给 Grafana。两项密钥都不得出现在浏览器 bundle、日志、指标标签、仪表盘 JSON、提交的环境文件或文档示例中。

## 指标模型

每个进程使用独立的 prom-client registry，并注册 Node.js 默认运行时指标。所有应用指标以 nexus_ 开头。标签只允许使用固定的服务名、操作、状态、结果和已注册后台任务类型。

用户、工作区、文档、协同房间、请求 ID、邮箱、资源 key、请求正文和原始错误消息不得进入指标标签。

### Web

M9.3 已有的 HTTP 请求、延迟、异常和 PostgreSQL 连接池指标保持不变。对象存储边界新增：

~~~text
nexus_object_storage_operations_total{operation,result}
~~~

operation 只能是 get、put、delete、copy 或 signed_url；result 只能是 success 或 failure。无法识别的 SDK 异常只记录为 failure，不记录异常文本。

### Worker

worker 暴露以下指标：

~~~text
nexus_background_jobs_total{job_type,outcome}
nexus_background_jobs_in_progress
nexus_background_jobs_queued{status}
nexus_background_job_claim_failures_total
~~~

job_type 只允许已注册 handler 的类型，当前为 workspace_invite_delivery；其他值统一归为 unknown。outcome 只能是 succeeded、cancelled、retrying、failed 或 lease_expired。队列状态只聚合 PostgreSQL 中 pending、running、succeeded、failed 和 cancelled 的数量，不包含任务 ID、payload 或错误信息。

worker 在任务终态和领取任务失败时发送 observer 事件。指标 sampler 从 PostgreSQL 聚合队列状态。observer 或 sampler 失败必须被隔离，不能改变任务确认、重试、finalizer 或 worker 主循环行为。

### 协同服务

协同服务暴露以下指标：

~~~text
nexus_collaboration_connections
nexus_collaboration_rooms
nexus_yjs_updates_total{result}
nexus_yjs_pending_writes
nexus_redis_operations_total{operation,result}
~~~

result 只能是 success 或 failure。Redis 的 operation 只能是 publish、subscribe、connect 或 unsubscribe。连接数和房间数从现有内存集合读取；Yjs 只暴露待写入数量及持久化结果计数。协同房间名、工作区 ID、文档 ID、更新数据和更新字节内容都不得导出。

Redis pub/sub 在现有可恢复错误路径调用可选 observer，Yjs 持久化只提供聚合统计快照。观测代码不能改变协同授权、Redis 可选传输语义、Yjs 写入顺序、flush 行为或关闭流程。

## 指标端点辅助模块

新增共享的服务指标 HTTP 辅助模块，通过传入的 registry、token 和只读 sampler 提供 GET /metrics：

- 使用 registry 的 Prometheus Content-Type，并返回 Cache-Control: no-store。
- 先验证 token 非空和字节长度，再使用 timingSafeEqual 比较 Bearer 值。
- 渲染前执行 sampler。sampler 失败时只记录固定事件，并继续返回 registry 中可用的指标。
- 监听调用方指定的内部端口。

Web 不迁移到该辅助模块，以保持已验证的 M9.3 Next.js 指标路由稳定；worker 和协同服务使用该模块。

## Prometheus 与 Grafana

Prometheus 使用固定内部目标：web:3000、worker:9464 和 collaboration:9465。抓取配置使用容器内的 token 文件，不依赖主机端口或外部服务发现。

Grafana provisioning 配置一个固定 UID 为 nexus-prometheus、地址为 http://prometheus:9090 的 Prometheus 数据源，并自动导入以下仪表盘：

1. Nexus / 运营总览：Web P95、5xx、请求速率、排队任务、协同连接、PostgreSQL waiting、Redis 失败和对象存储失败。
2. Nexus / Web：按静态路由展示请求速率、P95、状态类别和 PostgreSQL 连接池。
3. Nexus / Worker：队列状态、运行中任务、终态结果和领取任务失败。
4. Nexus / Collaboration：连接、房间、Yjs 待写入/结果和 Redis 操作结果。

总览仪表盘负责初步判断影响；三个服务明细仪表盘按固定路由、任务类型或操作进行拆分。仪表盘 JSON 不包含密钥、真实资源 ID 或告警接收方。

## 故障、回滚与运维

缺少 METRICS_TOKEN 或 GRAFANA_ADMIN_PASSWORD 时，Compose 配置校验必须失败。Prometheus 或 Grafana 失败不能阻止现有业务服务启动，但其异常应通过 Compose 健康状态和运维检查体现。

抓取失败只影响可观测性。业务服务继续维持原有行为，Prometheus 把对应目标标记为抓取失败，Grafana 显示数据缺失。

回滚时先停止 Prometheus 抓取和 Grafana 访问，再部署不包含指标端点的应用版本。如需删除观测数据，只能删除 prometheus_data 和 grafana_data，不得影响 PostgreSQL、Redis 和 uploads 数据卷。

## 测试与验收

单元测试必须证明：

1. 服务指标端点拒绝缺失、错误和空 token，并在正确 token 下返回 registry 指标。
2. worker 任务结果、队列聚合和领取失败使用固定标签，且 observer 异常不影响任务行为。
3. 协同连接、Yjs 和 Redis 聚合不泄露房间或更新内容，且 observer 异常不改变协同语义。
4. 对象存储成功/失败指标不泄露资源 key、错误文本或输入内容。

配置测试必须证明：

1. Prometheus 不映射主机端口，Grafana 只绑定回环地址。
2. token 和 Grafana 密码只进入允许的服务。
3. Prometheus/Grafana 数据卷、provisioning 文件、固定数据源 UID 和四个仪表盘均存在。

Docker 验收必须证明：

1. Web、worker、协同服务、Prometheus 和 Grafana 都处于健康状态。
2. Prometheus targets API 显示三个应用目标均为 up。
3. Prometheus 查询可从每个应用服务返回至少一条 nexus_ 指标。
4. Grafana 已自动导入数据源和四个仪表盘，并且未映射到非回环主机地址。
5. 现有 M9.3 指标鉴权和 E2E、TypeScript、全量 Vitest、PostgreSQL 集成测试、Compose 配置验证和生产构建继续通过。
