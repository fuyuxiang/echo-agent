# Skill 能力声明

在 Skill 的 `SKILL.md` 同级目录放置 `echo.skill.json`，声明包内脚本、执行依赖和需要核验的成果。运行仍受工作区授权、沙箱和用户审批约束，连接器凭据由连接器管理。

```json
{
  "schemaVersion": 1,
  "capabilities": ["document.docx.create"],
  "runtime": {
    "kind": "python",
    "entrypoints": { "create": "scripts/create.py" },
    "timeoutSeconds": 120
  },
  "requirements": { "commands": ["libreoffice"] },
  "permissions": { "filesystem": "workspace-write" },
  "artifacts": [
    {
      "id": "document",
      "pattern": "output/*.docx",
      "required": true,
      "maxBytes": 52428800
    }
  ]
}
```

此示例使用本机 `python3` 运行包内的 `scripts/create.py`，脚本需要 `libreoffice`。可选的 `runtime.command` 填写本机命令名。脚本入口使用包内相对路径，成果模式使用工作区相对路径。`permissions.network` 使用 HTTPS origin 或本机 loopback HTTP origin，`permissions.externalActions` 可声明对外发送、发布等操作。

安装和注册时会校验清单。缺少命令、连接器或账号授权时，先按预检状态完成配置。定时任务只允许提示词 Skill 或预检就绪的可执行 Skill。报告任务完成前，按运行契约核验必需产物。

字段、限制和预检实现见 [清单类型](../agent/crates/echo-agent-tools/src/implementations/skills/capability.rs)、[校验规则](../agent/crates/echo-agent-tools/src/implementations/skills/capability/validate.rs) 和 [桌面安装入口](../src-tauri/src/skill_installer.rs)。
