# 个人 Chat 模型 Select 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标：** 将个人 Chat 设置中的模型输入从浏览器 `datalist` 建议改为基于当前 Base URL 发现结果的明确 `Select`，同时保留手动填写模型 ID 的能力。

**架构：** 不修改已经认证、校验并限制响应的 `POST /api/ai/settings/models`。前端面板维护“已发现模型选择”和“手动模型 ID”两种表单模式；模型列表只对当前填写的 Base URL 有效，URL 改变时立即清空旧列表，防止跨 Provider 误选。

**技术栈：** React、TypeScript、Radix Select、现有 AI 设置客户端、Tailwind CSS。

---

## 文件结构

- Modify: `src/features/editor/components/settings/PersonalChatSettingsPanel.tsx`，管理模型选择模式、调用现有模型发现 API，并渲染可访问的 Select 与手动输入。
- Create: `docs/superpowers/plans/2026-07-30-personal-chat-model-select-zh.md`，记录此实现计划和验证限制。

### Task 1: 建立与 Provider URL 绑定的模型表单状态

**Files:**
- Modify: `src/features/editor/components/settings/PersonalChatSettingsPanel.tsx`

- [x] 将现有单一 `chatModel` 表单状态拆为已选择模型、手动模型 ID 和手动模式标识；保存请求始终发送当前模式解析出的一个 `chatModel` 字段，不改变服务端 API。
- [x] 加载已保存配置时，先将其模型 ID 作为手动值保存；发现模型后，若列表包含该 ID，自动切换为 Select 模式，否则保留手动模式。
- [x] Base URL 修改时清空发现结果并回退到手动模式，保留当前可保存模型 ID；清除配置时重置两种模型状态和已发现模型列表。

### Task 2: 用 Select 呈现发现结果并保留手动入口

**Files:**
- Modify: `src/features/editor/components/settings/PersonalChatSettingsPanel.tsx`

- [x] 使用 `@/components/ui/select` 的 `Select`、`SelectTrigger`、`SelectContent`、`SelectItem` 和 `SelectValue` 显示从当前 Base URL 获取的模型；选择条目后写入已选择模型状态。
- [x] 使用复选框作为二元的“手动指定模型 ID”模式切换；启用时显示 `Input`，禁用时显示 Select。没有发现模型时自动保留手动模式。
- [x] 保持“获取模型/重新获取”命令和加载状态；在 Select 菜单中对长模型 ID 使用受限宽度和断行，避免弹窗或移动视口产生横向滚动。

### Task 3: 静态审查与交付记录

**Files:**
- Modify: `docs/superpowers/plans/2026-07-30-personal-chat-model-select-zh.md`

- [x] 使用 `rg` 确认旧的 `datalist` 标记和引用已经移除，且没有新的重复 API 客户端或 Provider 配置路径。
- [x] 执行 `git diff --check`，预期没有输出且退出码为 0。
- [x] 按当前用户约束，不执行单元测试、TypeScript 检查、生产构建或浏览器验证；交付时明确列出这些未执行项。

## 自审结果

- 模型发现仍由服务端处理，个人 API Key 不进入前端日志、公开环境变量或新的 API 响应。
- 保存 API 的字段保持 `chatBaseUrl`、`chatModel`、`enabled` 和可选 `apiKey`，没有兼容映射或第二条配置链。
- 模型列表不会在 Base URL 改变后继续显示，手动模型 ID 仍可用于 Provider 未列出的模型。
