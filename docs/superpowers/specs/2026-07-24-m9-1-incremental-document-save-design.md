# M9.1 增量文档保存设计

**状态：** 已确认

**日期：** 2026-07-24

## 目标

把远程文档保存从“删除整篇文档块后重新插入”改为带乐观并发控制、可重试幂等和块级 SQL 差量同步的事务写入，确保并发保存不会覆盖其他成员已经提交的文档或块。

## 范围

本阶段包含：

- PostgreSQL 文档 revision 和幂等请求记录。
- `/api/documents/:publicId` 的条件保存协议与冲突响应。
- 文档元数据、块、父子关系和评论的定向插入、更新和删除。
- 旧 `/api/workspaces/:workspaceId` 保存接口的兼容改造，使其按文档 ID 集合执行同步，不再清空整个工作区。
- 远程客户端的 revision 基线、request ID 重试和冲突提示。
- 数据库迁移、API、仓储、客户端和并发回归测试。

本阶段不包含：

- 自动三方合并或冲突内容合并 UI。
- 后台任务队列、邮件投递、搜索索引和通知异步化。
- Yjs 协议或协同房间数据模型重写。
- 本地 IndexedDB 保存协议改造。

## 架构边界

- `editor_documents` 是文档元数据和 revision 的权威源。
- `editor_blocks`、`block_relationships`、`block_comments` 是块内容、层级关系和评论的权威源。
- Yjs 负责协同房间的实时更新及其现有持久化；Yjs 更新不直接回写 PostgreSQL 文档表。
- REST 保存只通过文档 revision 进行条件提交，避免旧客户端快照覆盖已经提交的新数据。
- `/api/documents/:publicId` 保持为远程文档客户端的写入入口；创建和删除文档继续使用现有文档级事务接口。
- 旧工作区保存接口保留兼容性，但内部改为按文档集合同步。未变化的文档及其他成员的活动文档偏好不受影响。

## 数据模型

### 文档 revision

为 `editor_documents` 增加：

```sql
revision BIGINT NOT NULL DEFAULT 1
```

新建文档的初始 revision 为 `1`。每次成功的文档写入严格加 `1`，revision 由服务端事务生成，客户端时间戳不参与版本判断。

### 幂等请求

新增 `document_write_requests`：

```sql
CREATE TABLE document_write_requests (
  workspace_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  resulting_revision BIGINT NOT NULL,
  response JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, document_id, request_id)
)
```

记录保存请求第一次成功提交的 revision 和完整 `DocumentSnapshot` 响应。重试时返回该响应，不重复创建历史版本、块、评论或关系。请求记录必须按工作区和文档隔离；清理策略在后续运维阶段单独定义。

## HTTP 协议

### 加载

`GET /api/documents/:publicId` 的响应在现有 `access` 和 `document` 外增加：

```ts
type DocumentSnapshot = {
  access: DocumentAccess;
  document: EditorDocument;
  revision: number;
};
```

### 条件保存

`PUT /api/documents/:publicId` 请求体为：

```ts
type SaveDocumentRequest = {
  document: EditorDocument;
  expectedRevision: number;
  requestId: string;
};
```

服务端校验：

- `requestId` 必须是 1 到 128 个 ASCII 字符，格式为 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`。
- `expectedRevision` 必须是大于等于 1 的安全整数。
- `document` 继续使用现有工作区、文档、块和富文本白名单校验。

成功响应为提交后的完整 `DocumentSnapshot`，包含新 revision。

### 冲突

当 `expectedRevision` 不等于数据库当前 revision 时，返回 HTTP `409`：

```json
{
  "code": "document_revision_conflict",
  "error": "文档已被其他成员更新，请重新加载后再提交",
  "revision": 12,
  "snapshot": { "access": {}, "document": {}, "revision": 12 }
}
```

事务不会在冲突路径执行任何写入。客户端不得用冲突快照覆盖仍未保存的本地编辑。

## 保存事务

服务端按以下顺序执行单个 PostgreSQL 事务：

1. 校验用户对文档的写权限并开始事务。
2. 使用 `SELECT ... FOR UPDATE` 锁定工作区和文档行，读取当前 revision。
3. 查询 `document_write_requests`。如果 request ID 已存在，返回记录中的首次成功响应。
4. 比较 `expectedRevision`。不一致则回滚并返回当前快照及 409。
5. 计算服务器 `updatedAt`：取服务器当前时间与当前文档 `updatedAt + 1` 的较大值。
6. 更新标题、模板、置顶状态和 revision。
7. 读取当前文档的块、关系和评论，按规范化字段计算差量：
   - 新块执行 `INSERT`。
   - 类型、富文本、数据、任务字段、父级、位置或更新时间变化的块执行定向 `UPDATE`。
   - 输入文档中不存在的块执行定向 `DELETE`。
   - 只更新受影响父块的关系记录，只删除输入中明确不存在的评论。
8. 写入去重的 `document_versions` 快照。
9. 读取提交后的规范化快照，将完整响应写入 `document_write_requests`。
10. 提交事务并返回响应。

块删除依靠现有 workspace/document 复合键和外键级联清理评论、关系；事务内不会执行整篇文档的块表清空。

## 旧工作区保存兼容策略

`PUT /api/workspaces/:workspaceId` 在第一阶段继续接受完整 `EditorWorkspace`，但服务端按以下规则同步：

- 读取并锁定当前工作区可见文档集合。
- 对相同文档 ID 调用文档差量同步逻辑。
- 对新增文档执行现有创建事务。
- 对输入中缺失且当前用户有权删除的文档执行文档删除事务。
- 保留未变化文档、文档 public ID、作者和其他成员的活动文档偏好。

该接口后续可标记为兼容路径；远程编辑器的普通保存优先使用文档接口。

## 客户端行为

- 文档加载时记录 revision 作为保存基线。
- 每次逻辑保存生成一个 request ID；同一次保存的网络重试复用该 ID。
- 保存成功后用服务端文档、服务器时间和新 revision 更新本地基线。
- 收到 `document_revision_conflict` 时保留本地未保存内容，将保存状态置为冲突，并显示重新加载入口。
- 重新加载由用户确认触发，加载成功后以服务端快照建立新的基线。
- 本地模式、Markdown 导入导出、创建/删除文档和现有 Yjs 协同行为保持不变。

## 迁移和回滚

- 新迁移先增加 `revision` 默认值和 `document_write_requests` 表，再部署兼容代码。
- 旧数据自动获得 revision `1`，不需要全表内容回填。
- 回滚应用代码时，旧保存逻辑仍可读取新列；回滚迁移前必须确认没有使用幂等表的线上请求，数据库迁移回滚脚本在实现阶段补充并演练。
- 迁移测试覆盖空数据库、已有文档数据库和重复执行迁移。

## 测试和验收

- 数据库迁移：revision 默认值、幂等主键和重复迁移。
- 文档存储：只更新变化块；新增/删除块不影响其他文档；关系和评论无孤儿；重复 request ID 不重复版本或副作用。
- 并发：两个客户端从同一 revision 保存时仅一个成功，另一个得到 409；成功者新增的块和文档仍存在。
- API：revision 字段、请求校验、401/403/404/409 错误映射。
- 客户端：保存成功推进基线；冲突不覆盖本地状态；重试复用 request ID。
- 回归：全量 Vitest、`pnpm exec tsc --noEmit`、`pnpm build` 和现有 Markdown/协同 E2E。

M9.1 第一批的完成标准是：远程文档保存不再整表重写；并发冲突不覆盖其他成员的更新；重复请求不会重复创建版本、块、评论或关系。
