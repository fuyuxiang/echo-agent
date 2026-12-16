# MCP (Model Context Protocol)

Runtime 作为 MCP 客户端，通过 stdio 启动本地工具服务，或通过 Streamable HTTP 连接远程服务。桌面端设置见[模型与扩展](../desktop/models-extensions.md)。

## 配置

```yaml
tools:
  mcp:
    enabled: true          # 总开关；false 时下面配置的服务一个都不连
  mcp_servers:
    filesystem:
      command: "npx"
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"]
      enabled: true

    web-search:
      url: "http://localhost:8080/mcp"
      headers:
        Authorization: "Bearer ${MCP_TOKEN}"
      enabled: true
```

`tools.mcp.enabled` 是总开关。每个启用的服务必须且只能选择一种连接方式。`command` 启动本地进程，`url` 指向远程端点。

服务名（`tools.mcp_servers` 的键）会参与工具名和凭据文件名，只允许字母、数字与 `.` `-` `_`。

将示例路径换成允许访问的目录，在启动 Runtime 的环境里设置 `MCP_TOKEN`。仅使用本地服务时，删除 `web-search` 条目。详见[配置参考](../reference/configuration.md)。

## 传输方式

### Stdio（子进程）

```yaml
tools:
  mcp_servers:
    my-server:
      command: "python"
      args: ["-m", "my_mcp_server"]
      env:
        API_KEY: "${MY_API_KEY}"
```

MCP 的 `env` 和 `headers` 支持 `${VAR}` 和 `$VAR` 展开。引用未设置的环境变量时会报错。此规则仅适用于这些 MCP 字段。

### Streamable HTTP（远程）

```yaml
tools:
  mcp_servers:
    remote:
      url: "https://mcp.example.com/mcp"
      enabled: true
      auth: "oauth"        # 可选：OAuth 2.1 PKCE 浏览器授权
```

远程服务可以返回 JSON 或 SSE。客户端在握手后发送 `MCP-Protocol-Version`。使用会话的服务返回 404 时，客户端重建会话，关闭时通过 `DELETE` 终止会话。

注意 `execution.networkPolicy` 的 schema 默认值为 `deny`，包内默认配置为 `allow`。显式设为 `deny` 时，HTTP 类型的 MCP 服务会被跳过；连接远程服务需要允许出站网络。

### OAuth

只有使用 `url` 的服务可以设置 `auth: "oauth"`。客户端发现受保护资源和授权服务器的元数据，按需动态注册并保存客户端信息，然后使用授权码和 PKCE 完成授权，请求中携带 RFC 8707 的 `resource` 参数。

凭据落盘为 `0600`（目录 `0700`）、原子写入。授权端点强制 HTTPS（loopback 例外），且 metadata 里声明的 endpoint 必须与 issuer 同源 —— 否则拒绝，不会把授权码和 PKCE verifier 发往另一个源。

## 工具过滤

用 `tools_include` 选择要公开的工具，留空时包含全部。`tools_exclude` 列出要排除的名称。以下片段按需合并到同一服务配置中。

```yaml
tools:
  mcp_servers:
    my-server:
      command: "python"
      args: ["-m", "my_mcp_server"]
      tools_include: ["read_file", "write_file"]  # 白名单
      tools_exclude: ["dangerous_tool"]           # 黑名单
```

## 资源与提示词

用 `mcp_resources` 列出资源、读取正文，用 `mcp_prompts` 列出并渲染提示词模板。先查看元数据，再获取需要的条目。

```
mcp_resources  action=list                    # 发现资源
               action=read   uri=config://app # 读取单个资源
               action=templates               # 列出带参数的 URI 模板
mcp_prompts    action=list                    # 发现模板(含各自的参数声明)
               action=get    name=review  arguments={...}
```

多个服务同时连接时，指定 `server` 选择来源。两个工具均标记为 `read_only`，同时受 `mcp.call` 能力策略约束。资源正文和模板消息会进入模型上下文，请按外部数据处理。

## 安全

### 信任级别与审批

Runtime 按服务配置判断是否采纳 `ToolAnnotations`。

```yaml
tools:
  mcp_servers:
    my-server:
      command: "python"
      args: ["-m", "my_mcp_server"]
      trust_level: "untrusted"   # 默认；可选 "trusted"
```

- `untrusted`（默认）：该服务的工具**至少按 `exec` 审批**。服务端声明的 `readOnlyHint` **不能**降低审批等级；`destructiveHint` 会升级到 `dangerous`。
- `trusted`：采信 annotations，`readOnlyHint` 可降到 `read_only`。**只对你自己掌控的服务使用。**

Runtime 首次发现工具时记录指纹。已记录的工具描述、参数结构或 annotations 发生变化时，默认阻止注册。

### 其他约束

- 工具名、描述以及 `inputSchema` 内的描述/标题都会做注入扫描；`tools.mcpSecurityPolicy` 为 `block`（默认）时拒绝可疑工具，`warn` 时仅告警。
- 与内置工具同名、或同一批内清洗后互相碰撞的 MCP 工具会被拒绝（碰撞时双方都拒绝，避免一个工具名指向另一个工具）。
- `inputSchema` 结构非法（如 `array` 缺 `items`）的工具在注册前就被拒绝并记录原因。
- MCP 工具携带 `mcp.call` capability，`public_gateway` 与 `daemon` 档位默认拒绝。有关例外和白名单优先级，见[安全档位矩阵](../reference/security-profile-matrix.md)。
- 受 `tools.profile` 和 `permissions.approval.mode` 约束。

## 重连与生命周期

每个服务由一个 supervisor 看护：

- 首次连接失败按 1, 2, 4, 8, 16 秒退避重试，最多 5 次；每次重试都新建 transport，失败的连接（含 stdio 子进程）会被关闭，不留孤儿进程。
- 运行期断线后重建连接：先注销该服务已注册的工具，重连成功后重新发现并注册。
- 收到 `notifications/tools/list_changed` 时重新发现工具。
- 断开连接时，等待中的调用会收到连接错误。停止服务后，Runtime 注销该服务的工具。

## 超时

- `connect_timeout`（默认 60s）：TCP 连接建立与 `initialize` 握手。
- `timeout`（默认 120s）：单次工具调用。

两者独立生效。调用超时后会向服务端发 `notifications/cancelled`，避免服务端继续为无人等待的请求消耗资源。

## 协议支持明细

客户端在 `initialize` 中请求 `2026-07-28`。协商到该版本后，客户端尝试 `server/discover`，后续 HTTP 请求省略 `Mcp-Session-Id`。协商到早期版本时发送 `notifications/initialized`。完整版本列表见[兼容性](../reference/compatibility.md)。

| 能力 | 状态 |
|---|---|
| stdio `tools/list` / `tools/call` | 可用 |
| Streamable HTTP（JSON 与 SSE） | 可用 |
| 游标分页（`nextCursor`） | 可用 |
| `tools/list_changed` | 可用 |
| 运行期重连 / 工具注销 | 可用 |
| 会话终止（DELETE）与 404 重建 | 可用 |
| `structuredContent` / audio / resource_link | 可用（渲染进工具输出） |
| OAuth 2.1 PKCE + 动态注册 | 可用 |
| `resources/*`、`prompts/*` | 可用（`mcp_resources` / `mcp_prompts` 工具） |
| sampling / elicitation / roots | 未实现（不声明该能力） |
| progress 通知 | 未消费 |
| 旧 HTTP+SSE 传输 | 不支持（已移除） |
