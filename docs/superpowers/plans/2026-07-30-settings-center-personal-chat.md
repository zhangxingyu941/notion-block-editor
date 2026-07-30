# 设置中心与个人 Chat 配置 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将工作区配置收敛到统一设置弹窗，并让每名用户安全保存跨工作区复用的个人 Chat Provider 配置，同时保留项目级共享 Embedding 服务。

**Architecture:** 工作区设置复用现有成员、邀请和生命周期服务，新的用户级 `user_ai_settings` 只保存加密的个人 Chat 凭据。AI 调用拆为个人 Chat 与共享 Embedding 两条配置链：文本工具和答案生成由当前用户的 Provider 执行，后台索引和问题向量化由 `AI_EMBEDDING_*` 环境变量提供的项目 Provider 执行。

**Tech Stack:** Next.js App Router、React、TypeScript、PostgreSQL、Redis、OpenAI-compatible API、AES-256-GCM。

---

## 文件结构

- Create: `src/server/ai/userAiSettingsCipher.ts`，用户 API Key 的 AES-256-GCM 加密与解密。
- Create: `src/server/ai/postgresUserAiSettingsStore.ts`，用户 Chat 配置持久化与读取。
- Create: `src/server/ai/userChatServices.ts`，从用户配置组装个人 Chat Provider/编排器。
- Create: `src/app/api/ai/settings/{handlers.ts,route.ts}`，读取、保存和清除个人 Chat 配置。
- Create: `src/app/api/ai/settings/models/route.ts`，服务端模型发现。
- Create: `src/features/editor/ai/aiSettingsClient.ts`，设置 API 客户端。
- Create: `src/features/editor/components/settings/SettingsDialog.tsx`，统一设置弹窗。
- Create: `src/features/editor/components/settings/PersonalChatSettingsPanel.tsx`，个人 Chat 设置表单和模型 Select。
- Modify: `src/server/database/migrations.ts`，新增 `user_ai_settings` 迁移。
- Modify: `src/server/ai/{aiConfig.ts,openAiCompatibleProvider.ts,aiOrchestrator.ts,aiWorkspaceQa.ts}`，拆分个人 Chat 与共享 Embedding 配置和调用。
- Modify: `src/server/applicationServices.ts`、`scripts/background-worker.ts`，组装共享 Embedding 服务、个人 Chat 工厂和索引 worker。
- Modify: AI route/handler、`src/features/editor/components/{WorkspaceShell.tsx,EditorPage.tsx,WorkspaceSidebar.tsx}`、`src/features/editor/components/sidebar/{WorkspaceSwitcher.tsx,WorkspaceManagerDialog.tsx}`，接入动态用户 AI 服务与设置入口。
- Modify: `.env.example`、`docs/development.md`、`docs/deployment.md`，切换到 `AI_EMBEDDING_*` 环境变量并说明个人 Chat 配置。

本次按用户要求不新增或运行测试、TypeScript 检查、生产构建或浏览器验证；每个阶段只运行 `git diff --check` 并进行静态审阅。

### Task 1: 新增用户 Chat 设置表、加密器和仓储

**Files:**
- Create: `src/server/ai/userAiSettingsCipher.ts`
- Create: `src/server/ai/postgresUserAiSettingsStore.ts`
- Modify: `src/server/database/migrations.ts`
- Modify: `src/server/applicationServices.ts`

- [ ] 新增迁移 ID `2026-07-30-user-ai-settings`，创建 `user_ai_settings`：以 `user_id` 为主键，保存 `enabled`、`chat_base_url`、`chat_model`、密文 envelope、末四位和时间戳；`user_id` 外键删除级联。
- [ ] 实现 `UserAiSettingsCipher`：从 `AUTH_HASH_SECRET` 通过 HKDF context `nexus-user-ai-settings-v1` 派生 32 字节密钥；AAD 为 `userId + "\\0" + version`；只接受版本 1、12 字节 IV 和 16 字节 tag。
- [ ] 实现 `PostgresUserAiSettingsStore`：`get(userId)` 返回安全的配置记录；`getDecrypted(userId)` 仅供服务端组装 Provider；`save(input)` 在同一 upsert 中替换可选 Key；`clear(userId)` 删除整行。
- [ ] 将仓储和加密器加入 `createPostgresServices()` 返回对象；生产环境使用 `AUTH_HASH_SECRET`，开发环境复用现有开发主密钥后备值。
- [ ] 执行 `git diff --check`，提交：`feat: persist encrypted personal chat settings`。

### Task 2: 拆分共享 Embedding 与个人 Chat 运行时

**Files:**
- Modify: `src/server/ai/aiConfig.ts`
- Modify: `src/server/ai/openAiCompatibleProvider.ts`
- Create: `src/server/ai/userChatServices.ts`
- Modify: `src/server/applicationServices.ts`
- Modify: `src/server/ai/aiWorkspaceQa.ts`
- Modify: `scripts/background-worker.ts`

- [ ] 将原混合 `AiConfig` 分为 `EmbeddingConfig` 和 `UserChatConfig`：共享配置只读取 `AI_ENABLED`、`AI_EMBEDDING_BASE_URL`、`AI_EMBEDDING_API_KEY`、`AI_EMBEDDING_MODEL`、Redis、超时与限额；个人配置由安全仓储记录加共享运行时限额组成。
- [ ] 把 OpenAI-compatible Provider 的公共字段抽为明确的 Provider 配置，增加 `listModels(signal)`，以 `GET {baseUrl}/models` 请求并只返回稳定去重的 `data[].id` 字符串；POST Chat 和 POST Embedding 分别使用所属配置的模型与 Key。
- [ ] 在 `userChatServices.ts` 暴露 `createUserChatServices(services, userId)`：读取当前用户解密配置，校验全局开关和 Redis，构造个人 Chat Provider、限流器和编排器；缺失配置返回 `null`，不缓存用户 API Key。
- [ ] 保留共享 Embedding 编排器供 worker 和问题向量化使用；`AiWorkspaceQaService` 改为显式接收 `embeddingOrchestrator` 和 `chatOrchestrator`，分别用于问题向量化与答案生成。
- [ ] worker 只依赖共享 Embedding 配置与索引 handler；文档保存投递和启动补齐不再因某个用户没有 Chat Key 而停止。
- [ ] 执行 `git diff --check`，提交：`refactor: split personal chat and shared embedding AI services`。

### Task 3: 实现个人 Chat 设置与模型发现 API

**Files:**
- Create: `src/app/api/ai/settings/handlers.ts`
- Create: `src/app/api/ai/settings/route.ts`
- Create: `src/app/api/ai/settings/models/route.ts`
- Modify: `src/server/ai/aiErrors.ts`
- Modify: `src/app/api/ai/capabilities/{handlers.ts,route.ts}`

- [ ] `GET /api/ai/settings` 仅认证当前会话，返回 `enabled`、`chatBaseUrl`、`chatModel`、`credentialConfigured`、`credentialHint`、共享 Embedding 可用状态和可见限额；绝不返回明文、密文或共享密钥。
- [ ] `PUT /api/ai/settings` 解析精确字段 `enabled`、`chatBaseUrl`、`chatModel`、可选 `apiKey`；启用时必须完整；URL 去除尾随斜杠、禁止用户信息、查询和 fragment，生产环境限制 HTTPS 公网地址，本地开发允许 loopback。
- [ ] `DELETE /api/ai/settings` 清除当前用户整行配置；所有响应使用 `Cache-Control: no-store`。
- [ ] `POST /api/ai/settings/models` 使用请求中未保存的新 Key，或当前用户已保存的 Key；调用 Provider `GET /models`，限制响应长度和模型数量，禁止重定向，不透传 Provider 响应体；统一映射 URL、认证、超时、不可用和协议错误。
- [ ] 能力 API 在认证后动态加载当前用户 Chat 配置：纯 Chat 工具要求个人配置，工作区问答同时要求个人 Chat 与共享 Embedding。
- [ ] 文本处理、任务提取和问答路由在取得会话用户后动态创建该用户的 Chat 服务；运行取消 API 继续只依赖全局取消注册表。
- [ ] 执行 `git diff --check`，提交：`feat: add personal chat settings API`。

### Task 4: 构建统一设置弹窗并迁移工作区入口

**Files:**
- Create: `src/features/editor/ai/aiSettingsClient.ts`
- Create: `src/features/editor/components/settings/SettingsDialog.tsx`
- Create: `src/features/editor/components/settings/PersonalChatSettingsPanel.tsx`
- Modify: `src/features/editor/components/WorkspaceSidebar.tsx`
- Modify: `src/features/editor/components/WorkspaceShell.tsx`
- Modify: `src/features/editor/components/EditorPage.tsx`
- Modify: `src/features/editor/components/sidebar/WorkspaceManagerDialog.tsx`
- Modify: `src/features/editor/components/sidebar/WorkspaceSwitcher.tsx`

- [ ] 在侧边栏底部添加齿轮设置入口；设置弹窗对所有已认证成员可打开。
- [ ] 实现左侧分类：`工作区 / 常规 / 成员与权限 / 邀请 / 危险区域` 与 `个人 / Chat 服务`。桌面使用固定宽度左栏；移动端显示分类返回层级，所有文本使用 `min-width: 0` 与自动换行。
- [ ] 将工作区重命名迁入“常规”；复用现有成员、邀请和危险区域组件。editor/viewer 仅能查看允许内容；邀请和危险区域只对 owner 渲染；不得保留第二个可修改同一内容的管理入口。
- [ ] `PersonalChatSettingsPanel` 提供启用开关、Base URL、密码输入、模型组合框、显式“获取模型/重新获取”、保存和清除。模型列表始终保留可手动输入模型 ID 的选择项，加载或保存失败时不丢弃未保存输入。
- [ ] 将工作区切换器收敛为切换、新建和回收站恢复导航；移除其内的重命名、成员、邀请和删除设置入口。
- [ ] 执行 `git diff --check`，提交：`feat: centralize workspace and personal AI settings`。

### Task 5: 更新部署配置与运行文档

**Files:**
- Modify: `.env.example`
- Modify: `docker-compose.yml`
- Modify: `docs/development.md`
- Modify: `docs/deployment.md`
- Modify: `docs/features.md`

- [ ] 将旧 `AI_BASE_URL`、`AI_API_KEY`、`AI_CHAT_MODEL` 示例替换为共享 `AI_EMBEDDING_BASE_URL`、`AI_EMBEDDING_API_KEY`、`AI_EMBEDDING_MODEL`；web 和 worker 使用同一共享 Embedding 环境配置。
- [ ] 文档说明个人 Chat 配置通过设置弹窗保存，Key 加密后仅供当前用户使用；模型发现走服务端 `/models`，不将凭据放入 `NEXT_PUBLIC_*`。
- [ ] 文档标明费用归属：共享 Embedding 费用由项目 Provider Key 账户承担，用户 Chat 费用由个人 Key 账户承担；全局 `AI_ENABLED` 是紧急停用开关。
- [ ] 执行 `git diff --check`，提交：`docs: describe personal chat and shared embedding setup`。

## 自审结果

- 设计中的设置分类、权限、个人 Key、模型发现、共享 Embedding、成本归属、worker 索引和部署变量均映射到明确任务。
- 计划不保留占位步骤；所有新增服务、路由、组件和修改文件均已列出。
- 本会话明确不执行测试、TypeScript 检查、构建或浏览器验证；交付时必须报告这些验证缺口。
