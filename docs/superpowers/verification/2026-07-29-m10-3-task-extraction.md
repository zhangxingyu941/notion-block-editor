# M10.3 AI 任务提取交付记录

日期：2026-07-29

## 交付内容

- 为 AI 编排器增加结构化对象运行，并复用既有配额、取消、幂等与指标路径。
- 提供从当前富文本选区或整篇文档提取任务候选项的 SSE 接口。
- 提供确认写入接口；服务端重新验证权限、版本、来源摘要、成员与任务字段，再以幂等事务创建 `todo` 块。
- 在 AI 工作台增加“提取任务”标签，支持范围选择、停止、重试、候选编辑、成员与日期设置、选择或删除，以及确认写入后的文档快照安装和首个任务定位。

## 提交记录

- `07f353d feat: add structured AI object runs`
- `0389689 feat: extract verified AI task candidates`
- `72c0cd3 feat: confirm AI task candidates as todos`
- 本次界面集成提交：`feat: add AI task extraction workbench`

## 验证说明

按当前开发指令，未执行测试、TypeScript 检查、构建或浏览器验证。本次仅执行 `git diff --check` 作为空白字符静态检查。
