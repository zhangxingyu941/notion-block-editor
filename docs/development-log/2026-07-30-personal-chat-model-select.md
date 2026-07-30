# 个人 Chat 模型选择开发日志

日期：2026-07-30

代码提交：`4b40c81 feat: add selectable personal chat models`

## 变更

- 个人 Chat 设置中的模型控件由浏览器 `datalist` 改为 Radix `Select`。
- 模型发现结果仅绑定当前填写的 Chat Base URL；URL 变更时会清空旧 Provider 的模型列表。
- 保留“手动指定模型 ID”模式，用于 Provider 未返回的私有或自定义模型。
- Select 菜单限制移动端宽度并允许长模型 ID 换行，避免横向溢出。
- 计划文档：`docs/superpowers/plans/2026-07-30-personal-chat-model-select-zh.md`。

## Embedding 诊断记录

- 共享 Embedding 配置已被运行中的 Web 与 worker 读取。
- 对当前 Provider 的 `/embeddings` 最小诊断请求返回 HTTP 404，错误类型为 `model_not_found`。
- `/models` 请求成功，但未返回任何 Embedding 模型 ID；当前 Key/项目不能使用已配置的 Embedding 模型。
- 在提供可用的 Embedding Provider、Key 和模型 ID 前，应保持 `AI_ENABLED=false`，避免后台索引任务持续失败。

## 验证

- 已执行 `git diff --check`，无空白错误。
- 已静态确认旧 `datalist`、`personal-chat-models` 和 `setChatModel` 引用已移除。
- 按当前开发约束，未执行单元测试、TypeScript 检查、生产构建或浏览器验证。

## 密钥边界

- 本地 `.env` 被 Git 忽略，未纳入上述提交。
- 日志不记录 Provider API Key、密文、向量或文档正文。
