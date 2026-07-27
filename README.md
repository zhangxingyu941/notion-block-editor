

# Nexus

Nexus 是一个面向小型团队的协作文档工作台。它将块编辑、结构化富文本、工作区权限、实时协同和 PostgreSQL 持久化组合在同一个可自托管应用中。

## 核心能力

- **块编辑器**：支持段落、标题、待办事项、引用、代码块、图片、文件、表格和看板等多种块类型
- **结构化富文本**：基于 TipTap/ProseMirror 构建，支持常用行内格式、安全链接、提及(Mention)和块内换行
- **块操作与 Markdown**：多块选择、批量编辑和键盘/触摸拖拽；支持安全的 Markdown 与附件 ZIP 导入导出
- **团队协作**：Yjs 实时同步、光标感知、PostgreSQL 持久化与 Redis 多实例同步
- **工作区管理**：支持 owner、editor、viewer 三级角色；包含成员邀请、角色调整、所有权转让、回收站与恢复功能
- **文档权限**：私有、团队、链接只读三种策略，支持可过期、可撤销的匿名分享链接
- **认证机制**：邮箱密码、验证码、密码重置与可选 GitHub OAuth 登录

## 架构概览

| 服务 | 职责 |
|------|------|
| Next.js Web | 页面渲染、API 接口、认证授权、权限管理与文件访问 |
| 协同服务 | Yjs WebSocket 连接、用户状态感知与房间生命周期管理 |
| PostgreSQL | 用户数据、工作区信息、文档内容、权限配置、版本历史与 Yjs 更新持久化 |
| Redis | 认证限流、会话缓存与多实例协同发布订阅 |
| 对象存储 | 本地卷或 S3 兼容存储中的附件文件管理 |

## 快速开始

使用 Docker Compose 是体验 Nexus 最快速的方式。

### 前置条件

- Docker 和 Docker Compose
- Node.js 20+ 和 pnpm 10.12+ (用于生成认证密钥)

### 启动步骤

```bash
# 1. 复制环境变量模板
cp .env.example .env

# 2. 编辑 .env，至少设置以下环境变量：
#    - POSTGRES_PASSWORD
#    - AUTH_HASH_SECRET

# 3. 生成认证密钥
pnpm auth:keygen

# 4. 验证并启动
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

启动成功后：
- Web 地址：`http://localhost:3000`
- 协同服务地址：`ws://localhost:1234`

**Windows PowerShell 用户可使用：**

```powershell
Copy-Item .env.example .env
pnpm auth:keygen
docker compose up -d --build
```

## 文档与指南

- [功能与使用路径](docs/features.md)：角色权限、邀请机制、分享功能和协作能力说明
- [本地开发](docs/development.md)：环境准备、开发脚本、验证方法与本地服务选择
- [生产部署](docs/deployment.md)：环境变量配置、HTTPS/WSS 设置、Docker Compose 部署、备份策略和更新流程
- [M7 状态](docs/m7-status-zh.md)：文档权限与匿名分享功能的实现及验证状态
- [M8 状态](docs/m8-status-zh.md)：结构化富文本、多块操作、Markdown 文档交换与后续编辑体验路线

## 常用命令

| 命令 | 说明 |
|------|------|
| `pnpm dev` | 仅启动 Next.js Web 开发服务 |
| `pnpm dev:collab` | 仅启动本地协同服务 |
| `pnpm dev:fullstack` | 同时启动 Web 和协同服务 |
| `pnpm db:migrate` | 执行 PostgreSQL 数据库迁移 |
| `pnpm db:smoke` | 检查数据库连接与基础查询 |
| `pnpm auth:keygen` | 生成 JWE 私钥与密钥标识 |
| `pnpm test --run` | 运行 Vitest 单元测试 |
| `pnpm test:postgres` | 运行真实 PostgreSQL 环境测试 |
| `pnpm test:e2e` | 运行 Playwright 端到端测试 |
| `pnpm build` | 生成 Next.js 生产环境构建 |

## 项目结构

```
├── src/
│   ├── app/                 # Next.js 应用 (页面、API 路由、组件)
│   ├── features/editor/     # 编辑器核心功能 (块编辑、协同、富文本)
│   ├── server/              # 服务端逻辑 (认证、数据库、存储)
│   ├── shared/              # 共享类型定义和工具函数
│   └── styles.css           # 全局样式文件
├── docs/                    # 项目文档
├── e2e/                     # Playwright 端到端测试
├── scripts/                 # 工具脚本 (协同服务、数据库迁移等)
├── docker-compose.yml       # Docker Compose 配置
├── Dockerfile               # Docker 构建配置
└── package.json             # 项目依赖配置
```

## 开源协议

MIT License

---

如有问题或建议，欢迎通过 GitHub Issues 反馈。