# 安全加固

部署 Runtime 时，分别配置消息发送者身份、API 访问、工具权限和数据保护。以下示例从只监听本机的后台服务开始。

## 部署前检查

| 检查项 | 验证方式 |
| --- | --- |
| 身份与令牌 | 核对允许的用户，用各自的令牌检查普通请求和管理操作 |
| 网络 | 核对监听地址、代理、TLS、Host 和浏览器来源 |
| 工具 | 确认生效的两个档位、拒绝列表和无人值守策略 |
| 存储 | 限制工作区和密钥权限，验证备份能够恢复 |
| 运维 | 检查就绪状态、审批记录、任务终态和投递回执 |

## 认证模式

`gateway.auth.mode` 控制平台和用户身份。已配置的 API 与管理令牌检查独立生效。

| 模式 | 适用场景 | 行为 |
| --- | --- | --- |
| `open` | 隔离的本机开发环境 | 放开消息身份限制，保留已配置的令牌检查 |
| `allowlist` | 已知用户 | 按 `allowed_users` 中的身份或支持的本机身份接入 |
| `pairing` | 按需接入用户 | 用临时码绑定平台和用户，保留白名单作为后备 |

### 配对

```yaml
gateway:
  auth:
    mode: pairing
    pairing_ttl_seconds: 300
    allowed_users: ["cli:local"]
```

示例配对码有效期为 300 秒。配对成功只绑定身份，不签发 API 令牌。连续五次失败的锁定针对配对验证。`admin_users` 也不能替代 HTTP 管理令牌。

### 令牌

为 `api_tokens` 和 `admin_tokens` 分别生成随机值。默认请求头为 `X-Echo-Agent-Token`，可通过 `token_header` 修改。普通令牌用于读取与聊天，配置修改、服务管理等操作需要管理令牌。

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

将令牌放在受保护的配置文件或服务环境中。下例展示环境变量的 JSON 列表格式，使用前替换占位符。避免把真实凭据写进命令历史、日志或版本库。

```bash
export ECHO_AGENT_GATEWAY__AUTH__API_TOKENS='["replace-with-random-read-token"]'
export ECHO_AGENT_GATEWAY__AUTH__ADMIN_TOKENS='["replace-with-random-admin-token"]'
```

## 监听地址与浏览器来源

默认监听 `127.0.0.1:58123`。远程管理可用 SSH 转发。需要反向代理时，在入口终止 TLS，限制允许访问的来源，并在 `allowed_hosts` 填写浏览器实际使用的主机名。跨源前端还需配置 `allowed_origins`，包括协议和非默认端口。

```yaml
gateway:
  auth:
    allowed_hosts: ["localhost", "127.0.0.1", "agent.example.com"]
    allowed_origins: ["https://dashboard.example.com"]
```

非回环监听需要配置 `api_tokens`。反向代理的回环地址无法证明最终用户身份。原生客户端未发送 Origin 和浏览器来源标记时，令牌与身份检查仍生效。详见 [Gateway 认证](../integrations/gateway/authentication.md)与[反向代理](../integrations/gateway/reverse-proxy.md)。

## 工具和审批策略

### 运行形态

`security.profile` 在工具选择的基础上按工具名和能力增加限制。

| 值 | 用途 |
| --- | --- |
| `personal_cli` | 本机单人使用，默认值 |
| `daemon` | 常驻后台服务，默认拒绝进程执行、技能脚本与 MCP 调用 |
| `public_gateway` | 对外网关，额外限制文件写入、调度和工作流等能力 |

### 工具范围

| `tools.profile` | 范围 |
| --- | --- |
| `minimal` | 基础查询与读取 |
| `messaging` | 增加记忆和媒体生成 |
| `coding` | 增加文件写入、编排和定时任务 |
| `full` | 默认值，包含所有注册工具，仍受其他策略限制 |

`tools.deny` 优先拒绝指定工具。非空的 `tools.allow` 替代档位列表，否则 `tools.also_allow` 可在档位上增补工具。例如以下配置关闭 `cronjob`。完整判定顺序见[安全档位矩阵](../reference/security-profile-matrix.md)。

```yaml
tools:
  profile: coding
  deny: [cronjob, exec, execute_code]
  also_allow: [web_search]
```

### 风险与审批

- `READ_ONLY`、`WRITE`、`EXEC` 和 `DANGEROUS` 表示工具风险。工具获准使用后，执行时仍要经过路径、守卫和审批检查。`auto_deny` 优先于历史批准、可信通道和 `mode: off`。
- `coding` 包含 `cronjob`。启用定时任务时，逐项核对任务内容与投递目标后再授予无人值守权限。危险操作不能自行批准。保留可连接的终端客户端处理审批和追问。
- 智能审批拒绝不可用、被截断或过滤的判断结果。详见[工具与权限](../guides/tools-permissions.md)。

`sandbox` 后端复制工作目录，Python 插件在 Runtime 进程内运行。需要操作系统级隔离时，使用合适的容器或远程执行环境。工具网络策略只能限制相关能力，任意 Shell 或 SDK 流量需要部署环境另行管控。

## 文件权限与恢复

在 Linux 或 macOS 上，以下命令适用于当前用户拥有的工作区。按实际路径调整，确保服务账号仍可读取文件。

```bash
chmod 700 ~/.echo-agent ~/.echo-agent/data
chmod 600 ~/.echo-agent/echo-agent.yaml
ls -ld ~/.echo-agent ~/.echo-agent/data ~/.echo-agent/echo-agent.yaml
```

CredentialManager 默认要求加密，密钥通过配置指定的环境变量提供，或保存在 `.credential_key`。备份需保留匹配的密钥。YAML 凭据不会自动加密，常规加载器也不展开 `${VAR}`。详见[环境变量](../reference/environment-variables.md)与[安全模型](../concepts/security-model.md)。

文件检查点只覆盖部分数据。为 SQLite 创建一致性备份，同时保存记忆、源文档、技能、配置和密钥。参阅[备份与恢复](backup-restore.md)。

## 后台服务配置示例

将此片段合并到已有配置，并使用上面的令牌设置。按实际用户调整 `allowed_users`。

```yaml
security:
  profile: daemon
tools:
  profile: coding
  restrict_to_workspace: true
gateway:
  host: 127.0.0.1
  port: 58123
  auth:
    mode: allowlist
    allowed_users: ["cli:local"]
    allowed_hosts: ["localhost", "127.0.0.1"]
permissions:
  approval:
    mode: manual
    cli_auto_approve: false
    unattended_policy: deny
```

## 上线后检查

用 `echo-agent config validate` 校验配置，启动后检查就绪状态、认证与工具审计失败、任务终态及投递恢复记录。成本限制需要开启 `cost.enabled` 并设置非零预算。请求限流和资源告警按需在部署环境配置。
