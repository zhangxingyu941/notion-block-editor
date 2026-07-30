# 设置中心与个人 Chat 配置设计

状态：已确认，待实施

日期：2026-07-30

范围：统一设置中心、个人 Chat Provider、共享 Embedding 基础设施

## 1. 目标与范围

本阶段新增统一设置弹窗，将当前散落在工作区管理弹窗中的工作区名称、成员与权限、邀请和危险操作集中到同一个设置入口，并新增每名用户独立的 Chat Provider 配置。设置弹窗使用左侧分类导航，只管理当前工作区；用户切换工作区后，工作区设置内容随当前工作区变化。

每名用户维护一套跨工作区复用的个人 Chat 配置，包括启用状态、OpenAI-compatible Base URL、API Key 和 Chat 模型。共享文档索引继续使用项目统一的 Embedding Provider，避免不同用户的向量落入不兼容的向量空间。

本阶段不新增账户资料、外观、通知或编辑器偏好设置；不把快速搜索、任务中心、模板、最近更新和工作区切换迁入设置。已删除工作区没有“当前工作区”上下文，其恢复入口继续属于工作区选择器的生命周期操作，不作为当前工作区设置分类。

## 2. 设置中心信息架构

侧边栏底部新增统一“设置”入口。所有已认证用户都可以打开设置，因为个人 Chat 配置属于用户本人；工作区配置继续服从现有 owner/editor/viewer 权限。

左侧导航分为两组：

```text
工作区
  常规
  成员与权限
  邀请
  危险区域

个人
  Chat 服务
```

“常规”显示当前工作区名称和当前用户角色；owner 可以重命名，editor/viewer 只读。“成员与权限”复用现有成员列表、角色调整和所有权转让能力；所有成员可以查看，只有 owner 可以修改。“邀请”和“危险区域”只向 owner 显示，继续复用既有权限、审计、最后一名 owner 保护、软删除和恢复约束。

现有工作区切换器收敛为列表、切换、新建和已删除工作区恢复入口，不再承载重命名、成员、邀请或删除配置。原 `WorkspaceManagerDialog` 的配置职责迁入新设置弹窗，既有成员、邀请和危险区域组件优先复用，不复制同类表单。

弹窗桌面端采用左侧导航和右侧内容区；移动端切换为分类列表进入详情的两级结构。按钮、字段、状态和错误文本必须自动换行，内容区只允许纵向滚动，不出现页面级横向滚动。

## 3. 配置所有权

个人 Chat 配置属于用户，不属于工作区：

- 用户在任意工作区修改后，其所有工作区立即使用同一配置。
- 用户只能读取、修改和清除自己的配置。
- 工作区 owner 无权查看或修改其他成员的个人 API Key。
- API Key 保存成功后，API 和页面均不再返回完整值。

共享 Embedding 配置属于部署基础设施，通过服务端环境变量提供：

```text
AI_ENABLED
AI_EMBEDDING_BASE_URL
AI_EMBEDDING_API_KEY
AI_EMBEDDING_MODEL
```

文档后台索引和问题向量化均使用这套共享配置，费用计入共享 Key 所属的项目运营方 Provider 账户。文本改写、缩短、扩写、总结、翻译、任务提取和问答答案生成使用当前用户的个人 Chat 配置，费用计入该用户个人 Key 所属账户。

`AI_ENABLED` 只作为运营方的全局紧急停用开关，默认关闭时禁止所有 AI 调用和新索引；它不替代用户在设置弹窗中的个人启用状态。共享 Embedding Key 不进入浏览器、普通 API 响应、日志或指标。Chat 配置不再依赖全局 `AI_BASE_URL`、`AI_API_KEY`、`AI_CHAT_MODEL`；实施时删除这些字段在 Chat 调用链中的读取，避免同一能力存在两套配置来源。全局请求超时、输入输出上限、并发、频率和每日用量限制仍属于服务端运营边界，不作为普通用户可编辑项。

## 4. 数据模型与密钥加密

新增 `user_ai_settings` 表，以 `user_id` 为主键并通过外键关联 `app_users`：

```text
user_id
enabled
chat_base_url
chat_model
api_key_ciphertext
api_key_iv
api_key_tag
encryption_version
api_key_last_four
created_at
updated_at
```

API Key 使用独立的 `UserAiSettingsCipher` 在服务端执行 AES-256-GCM 加密。密钥由 `AUTH_HASH_SECRET` 通过独立 HKDF context 派生，AAD 绑定 `user_id` 和版本号；用户间复制密文、篡改 IV/tag 或错误主密钥均必须解密失败。`AUTH_HASH_SECRET` 是部署主密钥，不是 AI Provider 配置，不能存入数据库或由设置页面修改。

数据库不保存 API Key 明文。`api_key_last_four` 只用于向用户展示凭据提示；日志、审计、指标、错误和后台任务负载不得包含明文 Key、密文、Base URL 查询参数或 Provider 原始错误体。清除个人配置时删除整行，避免残留可恢复密文。

## 5. 个人 Chat 设置 API

新增受认证的用户级端点：

```text
GET    /api/ai/settings
PUT    /api/ai/settings
DELETE /api/ai/settings
POST   /api/ai/settings/models
```

`GET` 返回 `enabled`、`chatBaseUrl`、`chatModel`、`credentialConfigured`、`credentialHint` 和共享 Embedding 的可用状态，不返回 API Key、密文、Embedding Key 或内部错误。

`PUT` 使用与界面一致的字段名 `enabled`、`chatBaseUrl`、`chatModel` 和可选 `apiKey`。提供 `apiKey` 时替换并重新加密凭据；未提供时保留已有凭据。首次启用必须同时具有有效 Base URL、模型和凭据。`DELETE` 原子删除当前用户整套个人 Chat 配置。

`POST /api/ai/settings/models` 接收 `chatBaseUrl` 和可选的新 `apiKey`。未提供新 Key 时使用当前用户已保存的凭据；服务端请求规范化 Base URL 下的 `GET /models`，只提取 OpenAI-compatible `data[].id` 字符串，去重并稳定排序后返回。不得根据模型名称猜测模型能力或重命名 Provider 字段。

模型发现请求必须先认证用户，再验证目标 URL。生产环境只允许 HTTPS 公网地址，禁止 URL 用户信息、查询、片段、非 HTTP(S) 协议、重定向以及解析到 loopback、link-local、私网或保留地址的目标；本地开发可以显式使用 loopback。Provider 超时、认证失败、协议错误和无模型结果映射为稳定错误码，不透传 Provider 响应体。

## 6. Chat 设置交互

“个人 > Chat 服务”显示：

- 个人 AI 启用开关。
- Chat Base URL 输入框。
- 个人 API Key 密码输入框或“已配置”提示。
- Chat 模型可搜索 Select。
- 获取/重新获取模型操作。
- 保存更改和清除个人配置操作。
- 共享 Embedding 服务“可用/未配置”只读状态。

Base URL 和 Key 完整后，用户显式点击“获取模型”；界面不在每次输入时自动请求 Provider。加载成功后 Select 展示原始模型 ID，并提供搜索。部分 OpenAI-compatible Provider 不实现 `/models` 或隐藏模型，因此 Select 必须允许用户手动填写准确模型 ID；手动值与保存字段仍统一为 `chatModel`，不增加别名字段。

模型获取成功可作为地址和凭据的连通性反馈，但不声明该模型必然支持流式 Chat 或结构化输出。首次实际调用若不兼容，继续使用稳定 Provider/协议错误。保存期间禁用重复提交；失败时保留用户未保存输入和已有加密凭据，不因模型获取失败自动清除配置。

## 7. AI 服务拆分

现有同时包含 Chat 与 Embedding 的 `AiConfig` 拆为两条明确配置链：

- `UserChatConfig`：从当前已认证用户的 `user_ai_settings` 动态读取，构造个人 Chat Provider 和 Chat 编排器。
- `EmbeddingConfig`：从共享环境变量读取，供 Web 的问题向量化和 worker 的文档索引使用。

文本处理、任务提取和答案生成必须先完成会话认证，再加载当前用户 Chat 配置，禁止在身份未知时创建个人 Provider。应用服务不能在进程启动时缓存某个用户的 API Key；可以按不包含 Key 的配置指纹缓存无敏感结构，但凭据读取和解密必须保持用户隔离。

工作区问答分两段执行：问题 embedding 和候选检索使用共享 Embedding 配置，最终答案流使用提问用户的 Chat 配置。文档保存投递和 worker 启动补齐不再依赖个人 Chat 配置；只要共享 Embedding 配置完整且全局基础设施开关允许，worker 就能统一建立索引。

能力 API 在认证后按当前用户返回可用操作：个人 Chat 未启用或不完整时不开放改写、任务提取和答案生成；共享 Embedding 未配置时不开放工作区问答，但不影响纯 Chat 文本工具。页面不得把个人 Base URL、模型或凭据状态传播给其他用户。

## 8. 用量、错误与安全边界

个人 Chat 调用继续按当前用户和工作区进行准入、幂等、取消、Token 结算和每日配额统计。共享 embedding 调用仍记录触发用户和工作区用于低基数运营统计，但 Provider 费用归属项目共享账户；文档正文、问题、答案、向量和 Provider 原始响应不得写入运行日志或指标标签。

个人配置缺失返回稳定 `ai_personal_config_required`；共享 Embedding 未配置返回 `embedding_unavailable`；模型获取失败区分 URL 无效、认证失败、超时、Provider 不可用和协议无效。面向浏览器的错误只包含稳定错误码与中文提示，不能包含 Key、Provider 响应体、内部网络地址或堆栈。

提交个人 Key 的设置 API 只允许通过受信 HTTPS 入口使用；生产环境拒绝不安全代理配置。API 响应设置禁止缓存，并沿用 CSRF/同源与会话 Cookie 安全边界。模型发现使用短超时、响应体上限和模型数量上限，防止 Provider 通过超大响应占用服务资源。

## 9. 迁移与兼容

数据库迁移只新增 `user_ai_settings`，不从旧全局 `AI_API_KEY` 自动复制到用户记录，因为无法安全判断该 Key 应属于哪个用户。发布后旧全局 Chat 配置停止参与用户调用；用户首次打开 Chat 服务设置时看到未配置状态并自行保存个人配置。

共享 Embedding 变量从原混合配置中独立命名。部署升级时，运营方必须在启动 worker 前设置完整的 `AI_EMBEDDING_BASE_URL`、`AI_EMBEDDING_API_KEY` 和 `AI_EMBEDDING_MODEL`。Embedding 模型变化会沿用现有模型/revision 失效规则逐步重建索引，不删除业务文档。

前端迁移删除旧工作区管理弹窗中的重命名、成员、邀请和危险区域入口，仅保留工作区选择、新建与已删除工作区恢复流程。迁移完成后不得同时保留两个可修改同一设置的入口。

## 10. 验收边界

自动化覆盖应包含：用户配置隔离、API Key 加密与篡改失败、保存响应不泄露 Key、保留/替换/清除凭据语义、URL/SSRF 防护、模型列表解析与上限、手动模型 ID、个人 Chat 与共享 Embedding Provider 路由、问答双 Provider 调用、能力降级、owner/editor/viewer 设置权限、设置弹窗分类和移动端布局。

实施会遵守当前会话约束，不运行测试、TypeScript 检查、生产构建或浏览器验证；完成状态必须明确记录这些验证未执行，不能据此宣称完整发布验收通过。
