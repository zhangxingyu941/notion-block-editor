# 生产环境配置加固设计

## 范围

完善 `nexus.zhangxingyun.me` 的生产 Compose 环境，不将任何凭据输出到命令行或提交到源代码仓库。

## 配置

生产环境文件将新增高熵 `METRICS_TOKEN`、独立的 Grafana 管理员密码，以及 `GRAFANA_ADMIN_USER=admin`、`GRAFANA_PORT=3001` 和 `BACKGROUND_JOB_CONCURRENCY=4`。

所有公网 Web 流量均通过受信任的反向代理进入应用，因此还将设置 `AUTH_TRUST_PROXY=true`。`docker-compose.yml` 仅向 `web` 服务传入此变量，使认证限流和审计事件使用代理提供的真实客户端地址。生产文件还会将 Web 和协同宿主机端口绑定到 `127.0.0.1`，避免绕过反向代理直接伪造客户端地址。数据库、后台任务、上传存储和公开 URL 保持不变。

## 安全性

生成的凭据只写入被 Git 忽略的生产环境文件，不会打印或提交。此前已暴露的数据库、认证、凭据私钥和 SMTP 密钥必须在各自的服务端单独轮换；仅修改本文件不能安全地轮换正在使用的凭据。

## 验证

添加一个 Compose 配置回归测试，验证 `AUTH_TRUST_PROXY` 会传入 Web 服务。使用 `docker compose --env-file .env.production config --quiet` 校验生产配置，并运行定向测试。
