# Nexus

Nexus 是面向小型团队的自托管协作文档工作台。它将块编辑、结构化富文本、实时协同、工作区权限、文件附件与 PostgreSQL 持久化整合为一套完整应用，让团队能够在自己的基础设施中创建、组织、共享和长期维护知识内容。

它适合需要协作编写产品文档、项目方案、会议纪要、任务清单和内部知识库的团队。Nexus 不依赖第三方文档平台的内容托管：应用、数据库、缓存、协同服务和附件都可以由团队自行部署和管理。

## 适用场景

- 团队知识库、项目文档和会议记录的集中管理。
- 需要多人同时编辑、查看在线状态并实时同步内容的协作流程。
- 对文档可见范围、成员角色和匿名只读分享有明确要求的内部团队。
- 希望以 Markdown 或带附件的 ZIP 在团队间迁移、归档文档内容的自托管环境。

## 核心能力

| 能力域 | 提供的能力 |
|---|---|
| 块编辑 | 段落、标题、待办、引用、代码、图片、文件、表格和看板等块类型；Slash 菜单、评论、拖拽与长文档虚拟列表。 |
| 结构化富文本 | 基于 TipTap/ProseMirror 的 JSON 内容模型，支持粗体、斜体、删除线、行内代码、安全链接、人员提及和块内换行。 |
| 多块操作 | 连续或增减选择多个块，批量复制、剪切、粘贴、删除、缩进、转换类型和应用行内格式；支持鼠标、触摸与键盘拖拽。 |
| 实时协同 | 基于 Yjs 的正文、结构和在线状态同步；协同房间绑定工作区与文档，权限变化会关闭既有未授权连接。 |
| 工作区治理 | `owner`、`editor`、`viewer` 三级角色，覆盖成员邀请、角色调整、所有权转让、回收站和恢复。 |
| 文档权限与分享 | 私有、团队和链接只读三种策略；匿名链接可设置有效期、重新生成或撤销。 |
| 文档交换 | 导入 `.md` 创建文档；导出纯 Markdown，或将附件与校验清单打包为 ZIP。 |
| 认证与安全 | 邮箱密码、验证码、密码重置与可选 GitHub OAuth；配合限流、审计记录和安全会话管理。 |

## 技术亮点

- **结构化内容与兼容读取并存**：段落、标题、引用和待办以规范的 TipTap/ProseMirror JSON 保存，同时保留纯文本投影，兼顾富文本表达、搜索、历史记录与旧数据兼容。
- **协同数据可长期持久化**：Yjs 更新由 PostgreSQL 保存快照与增量记录，Redis 为多实例协同提供实时传播，服务重启后内容不会只停留在内存中。
- **授权边界贯穿 API 与协同通道**：工作区成员资格和文档策略同时约束页面、接口、附件与 WebSocket 协同连接，避免仅在前端隐藏操作入口。
- **分享链接默认最小暴露**：匿名访问只获得只读文档快照，不加载工作区导航、成员、评论、历史、任务元数据或协同服务；数据库仅保存令牌 HMAC。
- **跨文档内容迁移有安全降级**：同工作区复制可保留富文本和可访问附件；跨工作区或不安全输入会降级不可移植数据，服务端在写入前再次校验。
- **从开发到部署使用同一套运行模型**：Docker Compose 同时编排 Web、协同服务、迁移、PostgreSQL 和 Redis，便于本地验收与单机生产部署保持一致。

## 系统架构

| 服务 | 职责 |
|---|---|
| Next.js Web | 页面渲染、认证、工作区与文档 API、权限判断、附件访问和后台任务调度。 |
| 协同服务 | Yjs WebSocket 连接、Awareness 在线状态和协同房间生命周期。 |
| PostgreSQL | 用户、工作区、文档、块、权限、历史版本、协同更新、邀请与审计数据的持久化。 |
| Redis | 认证限流、会话与短期缓存、多实例协同传播。 |
| 对象存储 | 本地 Docker 卷或 S3 兼容存储中的图片、文件与附件对象。 |

## 技术栈

| 领域 | 技术 | 用途 |
|---|---|---|
| Web 应用 | Next.js 15、React 18、TypeScript | 页面、路由、API、服务端渲染与类型约束。 |
| 编辑器 | TipTap、ProseMirror | 结构化富文本、行内格式、提及与编辑器扩展。 |
| 实时协同 | Yjs、y-websocket、y-protocols | 文本同步、在线状态和协同房间协议。 |
| 数据与缓存 | PostgreSQL 16、Redis 7 | 业务数据、协同持久化、限流与多实例实时传播。 |
| 文件存储 | Docker 卷或 S3 兼容对象存储、AWS SDK | 图片、文件和附件的生命周期管理。 |
| 认证与安全 | Argon2id、JWE、HttpOnly Cookie、Arctic | 密码哈希、凭据加密、会话管理与 GitHub OAuth。 |
| 测试与质量 | Vitest、Testing Library、Playwright、TypeScript | 单元测试、组件测试、端到端测试和静态类型检查。 |
| 交付与部署 | Docker、Docker Compose、Node.js 20、pnpm | 镜像构建、服务编排与自托管运行。 |

## 快速开始

完整 Docker Compose 是体验 Nexus 的最快方式。需要 Docker、Docker Compose，以及用于生成认证密钥的 Node.js 20+ 与 pnpm 10.12+。

```bash
# 1. 创建本地环境文件，不要提交 .env
cp .env.example .env

# 2. 至少设置 PostgreSQL 密码和认证哈希密钥
# POSTGRES_PASSWORD=...
# AUTH_HASH_SECRET=...

# 3. 生成 JWE 凭据密钥
pnpm auth:keygen

# 4. 校验并启动全部服务
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

启动后默认访问地址如下：

- Web：`http://localhost:3000`
- 协同服务：`ws://localhost:1234`

Windows PowerShell：

```powershell
Copy-Item .env.example .env
pnpm auth:keygen
docker compose up -d --build
```

生产环境应在反向代理后使用 HTTPS/WSS，并配置正式域名、Cookie 安全策略、协同服务地址与持久化存储。完整环境变量、反向代理、备份与更新步骤请阅读[生产部署](docs/deployment.md)。

## 文档

- [功能与使用路径](docs/features.md)：功能边界、角色权限、邀请、分享、协同和文档交换说明。
- [本地开发](docs/development.md)：开发环境、数据库与 Redis、本地服务、Docker Compose 和常用检查。
- [生产部署](docs/deployment.md)：生产环境变量、HTTPS/WSS、Docker Compose、备份、恢复与运行维护。

## 常用命令

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 仅启动 Next.js Web 开发服务。 |
| `pnpm dev:collab` | 仅启动本地协同服务。 |
| `pnpm dev:fullstack` | 同时启动 Web 与协同服务。 |
| `pnpm db:migrate` | 执行 PostgreSQL 数据库迁移。 |
| `pnpm db:smoke` | 检查 `.env` 指向的数据库连接与基础查询。 |
| `pnpm auth:keygen` | 生成 JWE 凭据密钥。 |
| `pnpm test --run` | 运行 Vitest 测试。 |
| `pnpm test:postgres` | 运行真实 PostgreSQL 测试，需要 `TEST_DATABASE_URL`。 |
| `pnpm test:e2e` | 运行 Playwright 端到端测试。 |
| `pnpm build` | 生成 Next.js 生产构建。 |

## 项目结构

```text
src/
  app/                         Next.js 页面、路由和 API
  features/editor/             编辑器、协同、持久化和工作区交互
  server/                      认证、数据库、对象存储、后台任务和服务端领域逻辑
  shared/                      前后端共享类型与工具
docs/                          功能、开发与部署文档
e2e/                           Playwright 端到端测试
scripts/                       协同服务、迁移和运行维护脚本
docker-compose.yml             本地与生产 Compose 服务编排
Dockerfile                     Web 与协同服务的镜像构建
```

## 开源协议

MIT License

问题与建议请通过 GitHub Issues 提交。
