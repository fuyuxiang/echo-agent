# 安全政策 / Security policy

[English](#report-a-vulnerability)

## 支持的版本

| 版本 | 支持状态 |
|------|---------|
| 0.3.x | :white_check_mark: 当前活跃开发 |
| < 0.3 | :x: 不再维护 |

## 报告漏洞

如果你发现了安全漏洞，**请勿在公开 Issue 中报告**。

请通过以下方式私密报告：

1. 使用 GitHub 的 [私密安全报告功能](https://github.com/fuyuxiang/echo-agent/security/advisories/new)
2. 或发送邮件至维护者（见仓库 Profile）

### 报告内容应包含

- 漏洞描述和影响范围
- 复现步骤
- 受影响的版本
- 可能的修复建议（如有）

### 响应流程

- **确认收到**：48 小时内
- **初步评估**：7 个工作日内
- **修复发布**：根据严重程度确定优先级

### 安全配置

Echo Agent 提供多层安全控制，详见文档的[安全模型](https://fuyuxiang.github.io/echo-agent/concepts/security-model/)和[安全加固](https://fuyuxiang.github.io/echo-agent/operations/security-hardening/)章节。

## 负责任的披露

我们遵循负责任的漏洞披露流程。在修复发布前，请勿公开讨论漏洞细节。我们会在修复后公开致谢报告者（除非报告者要求匿名）。

## Report a vulnerability

Please keep vulnerability details private until a fix is released. Use [GitHub private vulnerability reporting](https://github.com/fuyuxiang/echo-agent/security/advisories/new) or contact a maintainer by email using the repository profile.

Include the affected component and version, impact, steps to reproduce, and any suggested fix. The active version series is `0.3.x`. Earlier releases are no longer maintained.

Maintainers acknowledge reports within 48 hours and provide an initial assessment within seven working days. Release priority depends on severity. Reporters receive public credit after the fix unless they request anonymity.

For deployment guidance, see the [security model](https://fuyuxiang.github.io/echo-agent/en/concepts/security-model/) and [hardening guide](https://fuyuxiang.github.io/echo-agent/en/operations/security-hardening/).
