# 部署方案

源码部署工程位于 `echo-agent-runtime/`，包括 Dashboard 的完整 `web/`、内置技能及 `deploy/` 模板，可以单独下载。纯源码需先构建前端；正式 Runtime 压缩包和 Python 安装包已附带前端产物。独立安装步骤见 [Runtime README](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/README.md)。

Echo Agent 可前台运行，也可将 Gateway 注册为系统服务。默认工作区为 `~/.echo-agent`；实际配置和数据位置以 `echo-agent config dump` 为准。

## 选择部署方式

| 目标 | 方式 | 验证 |
| --- | --- | --- |
| 本机试用 | [快速开始](../getting-started/quickstart.md) | 在 Playground 发送消息 |
| 通过 systemd 或 launchd 常驻运行 | [后台服务](background-service.md) | 查看 `echo-agent gateway status` 和日志 |
| 构建并运行容器 | [Docker Compose 模板](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/deploy/README.md) | 检查 `docker compose ps` 和就绪接口 |
| 部署到无图形界面的服务器 | 按下方服务器示例操作 | 验证一次只读工具调用 |

## Docker Compose

模板从源码构建 Dashboard 和 Runtime，默认只将端口映射到宿主机回环地址。启动前设置独立的 API 和管理令牌。需要访问项目文件时，显式挂载对应目录。

## 反向代理

Gateway 本身提供 HTTP 与 WebSocket。若需要 HTTPS、域名或代理层访问控制，使用 [Gateway 反向代理配置](../integrations/gateway/reverse-proxy.md) 中的 nginx 或 Caddy 示例。代理应转发原始 `Host` 和认证头，并支持 WebSocket 升级。健康探针的默认路径为 `/api/v1/health`。

## 多实例

为每个实例配置独立的工作区、端口和服务标识。在两个终端分别启动示例中的实例，避免同时写入同一个数据库。

```bash
echo-agent gateway --config /srv/agent-a/echo-agent.yaml --workspace /srv/agent-a
echo-agent gateway --config /srv/agent-b/echo-agent.yaml --workspace /srv/agent-b
```

两个配置中的 `gateway.port` 必须不同。实际生产环境还需分别规划令牌、数据备份和进程管理。

## 无桌面服务器：从安装到第一个工具任务

使用 Python 3.11+ 和正式 wheel 即可运行。服务器无需安装前端构建工具。

以下在独立测试工作区运行。将 wheel、模型名和令牌替换为自己的值，模型密钥放环境变量，不写入 shell 历史或 YAML：

```bash
python3.11 -m venv /srv/echo-agent/venv
/srv/echo-agent/venv/bin/python -m pip install '/absolute/path/echo_agent-0.3.8-py3-none-any.whl[openai]'
/srv/echo-agent/venv/bin/python -m pip check
mkdir -p /srv/echo-agent/workspace
```

保存 `/srv/echo-agent/echo-agent.yaml`（限制为当前服务用户可读，例如 `chmod 600`）：

```yaml
workspace: /srv/echo-agent/workspace
security:
  profile: daemon
models:
  default_model: YOUR_MODEL_ID
  providers:
    - name: openai
      api_key_env: OPENAI_API_KEY
      models: [YOUR_MODEL_ID]
      # 自托管兼容API按服务要求填写完整前缀，例如 http://127.0.0.1:8000/v1
      # api_base: http://127.0.0.1:8000/v1
gateway:
  host: 127.0.0.1
  port: 58123
  auth:
    mode: allowlist
    api_tokens: [REPLACE_WITH_RANDOM_API_TOKEN]
    admin_tokens: [REPLACE_WITH_DIFFERENT_RANDOM_ADMIN_TOKEN]
    allowed_users: ["api:operator", "cli:local", "ws:local"]
# 首个任务只需只读文件工具，无需shell或自动批准。
tools:
  profile: coding
  restrict_to_workspace: true
```

先在前台验证配置和运行，再交给服务管理器。确保当前进程已通过受保护的环境加载 `OPENAI_API_KEY`；自建无密钥兼容端点可以省略 key，必须显式设置 `api_base`。

```bash
/srv/echo-agent/venv/bin/echo-agent config validate --config /srv/echo-agent/echo-agent.yaml
/srv/echo-agent/venv/bin/echo-agent gateway --config /srv/echo-agent/echo-agent.yaml --workspace /srv/echo-agent/workspace
```

另一个服务器 shell 中检查并发起任务；先将 API token 安全放入当前 shell 的 `ECHO_API_TOKEN` 环境变量：

```bash
curl --fail http://127.0.0.1:58123/api/v1/health
curl --fail http://127.0.0.1:58123/api/v1/ready
curl --fail-with-body http://127.0.0.1:58123/api/v1/message \
  -H "Authorization: Bearer $ECHO_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: first-tool-task-001' \
  --data '{"platform":"api","user_id":"operator","chat_id":"operator","text":"请实际调用 list_dir 列出当前工作区目录，并根据工具结果回答。","wait":true,"timeout_seconds":120}'
```

检查响应中的 `status: completed` 和 `list_dir` 工具调用记录。`health` 表示服务可响应，`ready` 检查本地运行依赖和配置。工具任务还验证了模型连接。使用相同幂等键重试时，保持请求内容一致。

需要审批或澄清时，在同一授权会话中使用[终端客户端](runtime-modes.md)处理。生成下载文件见[会话产物工具](../reference/tools.md)。HTTP 响应中的 `reply.tool_deliveries` 保存工具投递，`reply.text` 保存最终回答。

停止前台进程后，再按[后台服务指南](background-service.md)安装服务。服务账号的环境需独立于 SSH 终端配置。服务启动后，用新的任务键重复上述检查。

## 技能执行与联网能力验收 { #skills-runtime-verification }

`deploy/echo-agent.yaml.example` 采用 `security.profile: daemon`、`tools.profile: coding`，
并显式添加 `also_allow: [web_fetch, skill_run, cronjob]`。`coding` 本身不包含联网或代码执行。
这不会开放通用 shell，也不会跳过执行或依赖安装审批。若已有非空 `tools.allow`，
它是独占列表，必须把所需工具加入该列表；`also_allow` 不能扩展它，显式 `deny` 仍优先。
`tools.web.enabled` 控制网络工具构造，`execution.network_policy: deny` 仍阻断原生联网工具。

用 `echo-agent status --json` 查看 `skill_run`、`web_fetch`、`web_search` 的策略原因。
原生 `web_search` 仍需配置 Brave/Tavily/SerpAPI 的 key，或 SearXNG 的 base URL。
获准执行的 web-search 与 deep-research 技能共用
360（中文优先）→ Bing RSS → DDGS 的文字搜索实现。新闻、图片仅走 DDGS；外部搜索源可能
超时、返回挑战页或失效，必须检查原始来源及正文，不能把非空结果当作相关性保证。

用户 `data/skills` 为空不代表内置技能缺失。以 `skill_view` 返回的 Linked files 为准，
用 `skill_view(name="web-search", file_path="scripts/web_search.py")` 读取，
用 `skill_run` 执行；路径相对技能根目录，不是工作区。读取技能不会安装依赖。

### 模型缓存升级

Embedder 与 Reranker 在初始化时统一展开 `~`，相对路径固定到初始化时的工作目录，
空字符串保留底层库默认值。systemd 中 `~` 指服务账号的 home，推荐配置该账号可写的绝对路径。
升级不会自动迁移或删除已有模型。

若旧缓存落在工作区的字面量 `~/.echo-agent/models/fastembed` 子目录，先停止**对应实例**，
记录旧路径和配置备份，将配置改为正确的绝对路径。在目标不存在时才把旧缓存目录整体移动到目标，
保留目录内容和权限；目标已存在时停止操作，人工核对，不能覆盖或重新下载整个模型。
重启后检查模型加载日志。回滚时停止该实例，将目录移动回记录的旧路径并恢复配置备份。

### 包验收

构建保留完整 Dashboard。CI 在源码树外分别验证 editable 基础安装、直接 wheel 的 `[skills]`
安装和 sdist 重建 wheel 的 `[all]` 安装；每个环境用空用户技能目录读取三个内置技能并执行
`print(6 * 7)`，同时核对权限限制。`scripts/validate-installed-skills.py` 使用安装环境的 Python
加 `-I` 运行；`scripts/validate-server-process.py` 另用本地受控模型检查 Gateway 工具调用链，
保存结果、模型工具记录和 SQLite quick_check。确定性测试不依赖公网或生产密钥。

## 相关文档

- [Gateway 认证](../integrations/gateway/authentication.md)
- [备份与恢复](backup-restore.md)
- [安全加固](security-hardening.md)
