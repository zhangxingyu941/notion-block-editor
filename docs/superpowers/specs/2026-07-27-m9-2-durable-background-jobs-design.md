# M9.2 持久化后台任务与邀请邮件异步投递设计

**状态：** 已确认

**日期：** 2026-07-27

## 目标

为 Nexus 增加基于 PostgreSQL 的持久化后台任务队列和独立 worker，使业务写入与任务入队能够在同一事务提交，并将工作区邀请邮件从请求内同步发送迁移到可重试的异步投递。

本阶段完成后：

- 邀请创建或重发不会等待 SMTP。
- 邀请数据、审计事件和投递任务不会出现部分提交。
- worker 重启、并发运行或任务暂时失败时，任务仍可恢复执行。
- 同一次邀请投递不会因为重复 API 请求或重复入队产生多个有效任务。
- 邀请被撤销、过期或重发后，旧任务不会发送仍然有效的旧链接。
- 用户能在邀请管理界面看到待发送、已发送和发送失败状态。

## 范围

本阶段包含：

- 通用 PostgreSQL 后台任务表、入队、领取、租约、重试、完成、取消、最终失败和清理能力。
- 任务敏感载荷加密和脱敏错误记录。
- 独立 Node.js worker 进程和 Docker Compose worker 服务。
- 工作区邀请创建、重发与任务入队的事务整合。
- 工作区邀请邮件处理器和最终投递状态回写。
- 邀请 API 的异步响应语义和邀请管理界面的投递状态轮询。
- 数据库迁移、单元测试、PostgreSQL 集成测试、关键 E2E、部署和回滚文档。

本阶段不包含：

- 注册验证码和密码重置邮件异步化。
- 搜索索引、应用内通知和历史快照任务迁移。
- Redis/BullMQ 或 PostgreSQL 到 Redis 的 outbox 转发层。
- 任务管理后台、人工重放界面、指标、告警和错误聚合平台。
- 多密钥载荷解密和在线密钥轮换。
- SMTP 服务商级别的严格 exactly-once 保证。

## 方案选择

采用 PostgreSQL 事务队列，不增加 Redis 执行队列。

邀请、审计事件和后台任务都依赖 PostgreSQL。把任务写入同一 PostgreSQL 事务，可以直接保证业务状态与任务入队原子提交。Redis 队列虽然提供成熟的调度能力，但 PostgreSQL 与 Redis 之间没有原子事务；若要消除双写窗口，仍需增加 outbox 和转发器。本阶段的任务规模不需要承担这套额外链路。

worker 通过 `FOR UPDATE SKIP LOCKED` 领取任务。该方案支持多个 worker 实例并行运行，同时保持实现边界清晰，符合当前单体 PostgreSQL 部署结构。

## 架构组件

### 后台任务存储

`PostgresBackgroundJobQueue` 只负责通用任务生命周期：

- 幂等入队。
- 领取到期任务和回收过期租约。
- 标记成功、取消、重试和最终失败。
- 在最终失败事务中执行任务类型提供的终态回调。
- 分批清理已完成的历史任务。

该组件不导入邀请、邮件或前端类型。

### 敏感载荷编解码

`BackgroundJobPayloadCipher` 负责加密和解密任务中的敏感字段。邀请任务只把工作区 ID、邀请 ID、预期令牌哈希和加密令牌放入任务载荷，不复制邮箱、邀请人名称或工作区名称。worker 在执行时从当前数据库记录读取邮件展示字段。

### 邀请投递任务

`WorkspaceInviteDeliveryJobs` 同时提供生产者和处理器：

- 生产者在邀请仓储已经开启的事务中写入任务。
- 处理器重新读取并锁定邀请，验证当前状态和令牌，再调用 `WorkspaceInviteMailer`。
- 处理器在成功、取消和最终失败时更新邀请投递状态。

### worker 运行器

`BackgroundJobWorker` 持有静态任务类型注册表，将已领取任务分发给明确的处理器。数据库内容不能指定模块路径或动态执行代码。运行器负责并发槽位、轮询、错误分类和优雅退出。

### 独立进程

`scripts/background-worker.ts` 负责解析环境配置、创建数据库连接、邮件传输、任务注册表和 worker，处理 `SIGINT`、`SIGTERM` 后关闭连接池。

## 数据模型

新增 `background_jobs` 表：

| 字段 | 类型 | 约束和用途 |
| --- | --- | --- |
| `id` | `TEXT` | 主键，由应用生成 UUID 前缀 ID |
| `type` | `TEXT` | 任务类型，例如 `workspace-invite.delivery` |
| `payload` | `JSONB` | 经过结构校验的任务载荷；敏感字段单独加密 |
| `dedupe_key` | `TEXT` | 全局唯一幂等键 |
| `status` | `TEXT` | `pending`、`running`、`succeeded`、`failed`、`cancelled` |
| `attempts` | `INTEGER` | 已领取执行次数，领取时递增 |
| `max_attempts` | `INTEGER` | 最大执行次数，邀请邮件固定为 5 |
| `available_at` | `BIGINT` | 下次允许领取时间 |
| `locked_by` | `TEXT` | 当前 worker ID，仅运行中任务有值 |
| `lease_expires_at` | `BIGINT` | 当前租约过期时间 |
| `last_error_code` | `TEXT` | 固定、脱敏的错误码 |
| `last_error_summary` | `TEXT` | 截断后的脱敏摘要，不保存载荷或 SMTP 正文 |
| `created_at` | `BIGINT` | 创建时间 |
| `updated_at` | `BIGINT` | 最后状态更新时间 |
| `completed_at` | `BIGINT` | 成功、失败或取消的终态时间 |

约束要求：

- `dedupe_key` 唯一。
- 次数非负，`max_attempts` 大于零，`attempts` 不得大于 `max_attempts`。
- `running` 状态必须同时具有 `locked_by` 和 `lease_expires_at`。
- 非 `running` 状态不保留锁字段。
- 终态必须具有 `completed_at`；非终态不具有 `completed_at`。
- `last_error_summary` 在应用层限制长度，禁止直接写入原始异常对象。

索引至少覆盖：

- `pending` 任务的 `available_at, created_at, id`。
- `running` 任务的 `lease_expires_at`。
- 终态任务的 `completed_at`，用于分批清理。

### 幂等键

邀请投递任务的幂等键格式为：

```text
workspace-invite.delivery:<inviteId>:<tokenHash>
```

同一令牌重复入队时，由唯一约束返回已有任务，不创建第二条记录。重发邀请会轮换令牌，因此产生新幂等键和新任务。令牌哈希不能用于接受邀请，不属于 bearer secret，但仍不写入日志。

## 敏感载荷加密

邀请原始令牌当前只以 HMAC 哈希存入 `workspace_invites`，后台任务不能把它降级为数据库明文。

任务先生成 `jobId`，再使用下列规则加密原始令牌：

- 算法：AES-256-GCM。
- 密钥：从 `AUTH_HASH_SECRET` 通过 HKDF-SHA256 派生，使用独立上下文 `nexus-background-job-payload-v1`。
- 随机数：每次加密生成 96 位随机 IV。
- 附加认证数据：`jobId` 和任务 `type`，防止密文跨任务替换。
- 信封：版本、IV、密文和认证标签使用 base64url 编码后写入 JSONB。

解密只返回通用 `invalid_background_job_payload`，不区分密钥错误、认证标签错误或载荷篡改。错误和日志都不能包含密文、明文、邮箱或邀请链接。

生产环境必须提供至少 32 字节的 `AUTH_HASH_SECRET`。更换该值前必须排空邀请邮件任务；多密钥轮换在后续安全阶段单独设计。

## 领取、租约与并发

worker 在一个短事务内执行以下领取流程：

1. 选择一个 `pending` 且 `available_at <= now` 的任务，或一个 `running`、租约已过期且尚未用尽次数的任务。
2. 使用 `FOR UPDATE SKIP LOCKED` 避免多个 worker 等待同一行。
3. 按 `available_at, created_at, id` 排序，避免新任务长期挤压旧任务。
4. 更新为 `running`，设置 `locked_by` 和 `lease_expires_at`，并将 `attempts` 加一。
5. 提交领取事务后才调用具体处理器。

worker ID 使用主机名、进程 ID 和随机 UUID 组合，避免重启后复用旧所有者标识。

第一版租约为 60 秒。SMTP 使用 10 秒连接超时、10 秒 greeting 超时和 20 秒 socket 超时，必须保持短于租约。即使旧 worker 超出租约，邀请处理器的数据库行锁仍会串行化同一邀请的发送判断；后领取的 worker 等待前一处理器提交后，会看到已发送或已变化的状态，不执行第二次正常发送。

若一个 `running` 任务在第 5 次执行时租约过期，worker 不再把 `attempts` 增加到 6。它使用固定错误码 `job_lease_expired_after_final_attempt` 执行最终失败事务和任务终态回调。这样既遵守最大执行次数，也不会让任务永久停留在 `running`。

## 重试和错误分类

邀请任务最多执行 5 次，失败后的再次执行间隔为：

1. 5 秒。
2. 30 秒。
3. 2 分钟。
4. 10 分钟。

可重试错误包括：

- SMTP 连接失败或超时。
- SMTP 临时服务错误。
- 处理期间的数据库瞬时错误。

永久错误包括：

- 未注册的任务类型。
- 任务载荷结构无效。
- 敏感载荷无法认证或解密。
- 生产环境没有可用 SMTP 或显式邮件捕获配置。

永久错误不等待剩余次数，直接进入 `failed`。可重试错误在用尽次数后进入 `failed`。

任务最终失败时，队列在同一数据库事务中：

1. 锁定任务行并确认当前 worker 仍持有有效执行权。
2. 调用邀请任务提供的终态回调。
3. 仅当邀请仍为当前令牌的待发送邀请时，将其 `delivery_status` 更新为 `failed`。
4. 把任务更新为 `failed` 并清除租约。
5. 提交事务。

这样不会出现任务已经最终失败但邀请永久停留在 `pending` 的窗口。

## 邀请事务和任务载荷

### 创建邀请

`PostgresWorkspaceInviteStore.createInvite` 在同一事务中：

1. 校验所有者、成员和重复待处理邀请。
2. 生成原始令牌与令牌哈希。
3. 写入 `workspace_invites`，初始 `delivery_status = 'pending'`。
4. 写入邀请创建审计事件。
5. 使用当前 `PoolClient` 写入邀请投递任务。
6. 提交事务。

仓储返回邀请摘要，不再把原始令牌或工作区名称返回给 API handler。

### 重发邀请

`resendInvite` 在同一事务中轮换令牌、延长有效期、恢复 `delivery_status = 'pending'`、写审计和新任务。旧任务继续存在，但 worker 校验令牌哈希时会将其取消。重发仍保留当前 60 秒冷却规则。

### 撤销、过期和接受

撤销、过期、接受或拒绝邀请后不需要扫描任务表。worker 取得任务时锁定邀请并检查业务状态，不满足发送条件就返回取消结果。队列将任务标记为 `cancelled`，不把业务取消当作失败。

## 邀请处理器

邀请处理器按以下顺序执行：

1. 校验任务载荷结构并解密令牌。
2. 重新计算令牌哈希，必须同时匹配载荷中的预期哈希。
3. 开启事务并用 `SELECT ... FOR UPDATE` 锁定邀请及所需工作区、邀请人记录。
4. 若邀请不存在、不是 `pending`、已过期或令牌哈希已变化，提交无业务变更并返回取消。
5. 若相同令牌已经标记为 `sent`，返回成功，不再次发送。
6. 通过 `WorkspaceInviteMailer` 发送邮件。
7. 成功后在当前事务把邀请更新为 `sent`，设置 `last_delivery_attempt_at` 和 `last_sent_at`。
8. SMTP 显式失败时记录本次尝试时间，保持 `pending`，提交后向 worker 返回可重试错误。

每个任务使用稳定的 RFC `Message-ID`，由任务 ID 和应用邮件域生成。正常重试复用同一 Message-ID，帮助 SMTP 服务和客户端识别重复逻辑邮件。

SMTP 没有通用幂等协议。如果进程在 SMTP 已接受邮件、数据库成功状态尚未提交的极小窗口崩溃，重试仍可能产生重复邮件。系统通过唯一任务、稳定 Message-ID、邀请行锁和成功状态复核缩小重复窗口，但不宣称严格 exactly-once。

## worker 生命周期

worker 使用静态处理器注册表：

```text
workspace-invite.delivery -> WorkspaceInviteDeliveryJobHandler
```

运行规则：

- 默认并发为 4，可通过 `BACKGROUND_JOB_CONCURRENCY` 设置正整数。
- 空队列时每秒再次轮询。
- 单个处理器异常只影响当前任务，不退出进程。
- 数据库整体不可用时在上限内退避，不进行无间隔重连。
- 收到 `SIGINT` 或 `SIGTERM` 后停止领取新任务，等待正在执行的任务结束，再关闭连接池。
- 未识别类型按永久错误处理，记录任务 ID、类型和错误码，不记录载荷。

成功和取消任务保留 7 天，最终失败任务保留 30 天。worker 定期按小批量删除超期终态任务，避免长事务和表无限增长。

## API 语义

邀请创建 API：

- 成功创建邀请和任务时返回 `201`。
- 响应中的邀请为 `deliveryStatus: "pending"`。
- 响应包含 `deliveryQueued: true`。
- 不等待 SMTP，不再返回同步 SMTP 失败告警。

邀请重发 API：

- 成功轮换令牌和创建任务时返回 `202`。
- 响应同样包含 `deliveryQueued: true` 和 pending 邀请摘要。

只有数据库事务或任务入队失败才使请求失败。SMTP 暂时不可用不会回滚已创建邀请。

共享类型调整为：

```ts
export interface WorkspaceInviteMutationResponse {
  deliveryQueued: true;
  invite: WorkspaceInviteSummary;
}
```

删除不再使用的 `deliveryWarning` 兼容字段，避免客户端同时维护同步与异步两套语义。

## 前端状态

邀请管理页对投递状态使用三个明确标签：

- `pending`：待发送。
- `sent`：已发送。
- `failed`：发送失败。

创建和重发成功提示改为“邀请已加入发送队列”。只要当前页面存在 `deliveryStatus = 'pending'` 的邀请，就每 5 秒静默重新加载邀请列表：

- 静默刷新不展示整页加载状态，不移动表单焦点。
- 所有邀请离开 pending 后停止轮询。
- 对话框卸载或工作区变化时清除定时器。
- 最终失败后保留现有重发入口；重发轮换令牌并创建新任务。

## 配置和部署

worker 复用：

- `DATABASE_URL`、`DATABASE_SSL`
- `AUTH_HASH_SECRET`
- `APP_URL`
- `SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE`、`SMTP_USER`、`SMTP_PASSWORD`、`SMTP_FROM`
- `AUTH_MAIL_CAPTURE_FILE`、`AUTH_MAIL_CAPTURE_ALLOW_PRODUCTION`

新增可选 `BACKGROUND_JOB_CONCURRENCY`，默认 4。轮询周期、租约、最大尝试次数和保留期在第一版保持代码常量，减少部署配置面。

Docker 增加独立 `worker` 构建目标和 Compose 服务。worker：

- 等待迁移完成和 PostgreSQL 健康。
- 使用 `restart: unless-stopped`。
- 在 E2E 环境与 Web 服务共享邮件捕获文件所在卷。
- 不公开网络端口。

发布顺序为：

1. 运行数据库迁移。
2. 启动或更新 worker。
3. 启动或更新 Web。

## 迁移和回滚

迁移只新增 `background_jobs` 表、约束和索引，不改写已有数据。迁移使用现有 schema migration 锁和版本记录，重复执行不得重复建表或索引。

应用回滚步骤：

1. 停止新版本 Web，防止继续入队。
2. 排空任务；若无法排空，记录仍为 pending/running 的邀请任务。
3. 停止 worker。
4. 部署旧版 Web，旧版恢复请求内同步发送。
5. 对未投递邀请使用旧版重发流程轮换令牌。

数据库表可在应用回滚后保留。确需回滚 schema 时，确认没有 worker 和新 Web 实例后执行：

```sql
DROP TABLE IF EXISTS background_jobs;
DELETE FROM schema_migrations
WHERE id = '2026-07-27-durable-background-jobs';
```

## 测试策略

### 迁移测试

- 创建表、状态约束、锁约束、幂等唯一约束和三个生命周期索引。
- 重复执行迁移只保留一条 migration 记录。
- 在真实 PostgreSQL 上验证 `FOR UPDATE SKIP LOCKED` 查询。

### 密码学测试

- 正常加密和解密往返。
- 篡改 IV、密文、认证标签和附加认证数据均失败。
- 错误密钥失败。
- 抛出的错误和序列化结果不包含原始令牌。

### 队列测试

- 同一幂等键重复入队只产生一条任务。
- 两个 worker 不能同时领取同一任务。
- 租约过期任务可以重新领取。
- 成功和取消清除租约并进入正确终态。
- 可重试错误按 5 秒、30 秒、2 分钟、10 分钟调度。
- 永久错误和用尽次数进入最终失败。
- 最终失败回调与任务状态原子提交。
- 保留期清理只删除符合条件的终态任务。

### 邀请测试

- 邀请、审计和任务在同一事务提交或回滚。
- 重发产生新令牌和新任务，重复调用不会复用旧有效链接。
- 当前 pending 邀请发送一次后标记 sent。
- 已发送的同令牌任务重领时不再次调用 mailer。
- 已撤销、过期、接受、拒绝或令牌已轮换的任务被取消。
- 暂时发送失败保持 pending 并重试，最终失败原子更新邀请为 failed。
- 日志、队列表和错误字段不包含原始令牌或邀请 URL。

### API 和前端测试

- 创建立即返回 201、pending 和 `deliveryQueued: true`，不调用同步 mailer。
- 重发立即返回 202 和新的 pending 邀请。
- pending 存在时每 5 秒静默刷新。
- 状态变为 sent/failed 后停止轮询，组件卸载时清除定时器。
- 三种投递状态使用准确标签，最终失败保留重发操作。

### E2E 和发布验证

- Docker worker 从邀请创建任务中写入邮件捕获文件，收件人可接受邀请。
- 重发后旧邮件链接失效，新邮件链接可接受。
- 并发 worker 场景中同一任务只有一个有效执行者。
- 运行全量 Vitest、PostgreSQL 测试、TypeScript 类型检查、生产构建和关键 Playwright。

## 验收标准

M9.2 第一批完成标准是：

1. 邀请创建、审计和任务入队原子提交。
2. 邀请 API 不等待 SMTP，用户可观察投递最终状态。
3. worker 重启、租约过期和多实例并发不会丢失任务或正常重复发送同一邀请。
4. 明确的暂时失败会自动重试，最终失败可由用户重发恢复。
5. 撤销、过期和令牌轮换后的旧任务不会发送有效旧链接。
6. 队列、日志和错误字段不保存明文邀请令牌、邀请 URL 或邮件正文。
7. 独立 worker 可通过 Docker Compose 部署和优雅关闭。
