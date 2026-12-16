# 用 Docker Compose 部署 Runtime

[English](README.en.md) · [直接安装 Python 包](../README.md)

本目录中的 [Compose 文件](compose.yaml)从 Runtime 源码构建镜像，包含 Dashboard 和 OpenAI 兼容服务依赖。准备好 Docker、Compose 和可用模型，在 `echo-agent-runtime/deploy/` 下执行。

## 1. 准备配置

首次部署时从[示例](echo-agent.yaml.example)创建配置，已有配置请先备份。

```bash
cp echo-agent.yaml.example echo-agent.yaml
```

- 将 `YOUR_MODEL_ID` 两处替换为模型 ID。兼容服务按需设置 `api_base`。在运行 Compose 的环境中提供 `OPENAI_API_KEY`。
- 为 `api_tokens` 和 `admin_tokens` 分别生成随机令牌，按实际调用方调整 `allowed_users`。
- 将容器内的 `gateway.host` 改为 `0.0.0.0`。Compose 默认只将端口映射到宿主机的 `127.0.0.1`。
- 配置文件以只读方式挂载。确认容器用户 UID 10001 可以读取该文件，并限制其他用户访问。

## 2. 启动与验证

```bash
docker compose config --quiet
docker compose up --build -d
docker compose ps
curl --fail http://127.0.0.1:58123/api/v1/ready
```

等待启动完成，确认就绪检查返回 HTTP 200。打开 [Playground](http://127.0.0.1:58123/playground)，使用匹配的身份和令牌发送测试消息，验证模型连接。服务未就绪时执行 `docker compose logs -f echo-agent`。

## 3. 管理任务和数据

模板启用调度器，在 `coding` 工具档位上显式加入 `web_fetch`、`skill_run` 和 `cronjob`。创建定时任务后，核对下次运行时间和无人值守授权，再手动触发并检查投递。工具审批、显式拒绝与独占白名单仍然生效。

| 数据 | 位置 |
| --- | --- |
| 配置 | 宿主机 `./echo-agent.yaml` |
| 工作区 | `echo-agent-data` 卷挂载到 `/data/workspace` |
| 模型缓存 | 容器内 `/home/echoagent/.echo-agent/models`，跨容器保留需额外挂载 |

升级或迁移前先停止写入，备份工作区、配置及外部路径。定期用服务账号检查可用磁盘空间。使用 `docker compose stop` 停止服务，`docker compose start` 恢复运行。更多步骤见[部署指南](https://fuyuxiang.github.io/echo-agent/operations/deployment/)。
