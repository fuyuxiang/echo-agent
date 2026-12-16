import type { SettingsSectionId } from "@/components/SettingsPanel";

export interface SettingsSearchEntry {
  section: SettingsSectionId;
  title: string;
  category: string;
  keywords: string;
  target?: string;
}

// Entries point to real pages and stable setting IDs. No configuration values,
// credentials or conversation content enter this index.
const SETTINGS_SEARCH: SettingsSearchEntry[] = [
  { section: "general", title: "外观模式", category: "通用", keywords: "主题 浅色 深色 系统 appearance theme", target: "appearance" },
  { section: "general", title: "字体大小", category: "通用", keywords: "字号 缩放 阅读 font size", target: "font-size" },
  { section: "general", title: "输入建议", category: "通用", keywords: "输入框 预测 下一条消息 草稿 Tab 显示输入建议 建议模型 预测模型 恢复自动选择 suggestions predictions", target: "composer-predictions" },
  { section: "general", title: "关闭窗口后继续运行", category: "通用", keywords: "后台运行 托盘 退出 任务 自动化", target: "background" },
  { section: "shortcuts", title: "快捷键", category: "偏好", keywords: "键盘 shortcut 发送 换行 语音输入 Alt Option", target: "shortcuts" },
  { section: "notify-channels", title: "桌面通知", category: "通知", keywords: "桌面提醒 系统 勿扰 权限", target: "desktop-notifications" },
  { section: "notify-channels", title: "在通知中显示任务标题", category: "通知", keywords: "名称 隐私 锁屏 预览", target: "notification-content" },
  { section: "notify-channels", title: "推送到其他应用", category: "通知", keywords: "外部 通知渠道 Slack Discord Webhook", target: "external-notifications" },
  { section: "agent-mail", title: "通知记录", category: "通知", keywords: "提醒 历史 未读 失败 授权" },
  { section: "model", title: "模型目录", category: "模型", keywords: "添加模型 模型与连接 模型连接 API Key Base URL OpenAI Anthropic 模型名称 接口", target: "model-settings" },
  { section: "model", title: "应用默认模型", category: "模型", keywords: "切换模型 自动选择 全局 default", target: "default-model" },
  { section: "memory", title: "使用记忆", category: "记忆", keywords: "长期记忆 偏好 记住 关闭 开关", target: "memory-preference" },
  { section: "memory", title: "管理记忆", category: "记忆", keywords: "个人信息 项目 约定 跟进 更正 忘记 导入 导出", target: "memory-management" },
  { section: "memory", title: "记忆状态与排查", category: "记忆", keywords: "整理与检索 整理状态 最近检索 查看状态 提取", target: "memory-status" },
  { section: "security", title: "操作权限", category: "安全与权限", keywords: "浏览器与电脑操作 网页 系统授权 系统权限 辅助功能 屏幕录制", target: "automation-permissions" },
  { section: "security", title: "允许电脑和浏览器操作", category: "安全与权限", keywords: "电脑操控 总开关 开启 禁用 自动化", target: "automation-control" },
  { section: "security", title: "高级权限规则", category: "安全与权限", keywords: "自定义工具规则 允许 拒绝 询问 权限规则 工具权限 自定义权限 bash 命令", target: "permission-rules" },
  { section: "agent-settings", title: "子代理最大层级", category: "高级设置", keywords: "开发者选项 执行参数 嵌套 深度 分派 agent", target: "subagents" },
  { section: "agent-settings", title: "重新加载配置", category: "高级设置", keywords: "配置未生效 刷新 MCP 连接器 技能 模型", target: "reload" },
  { section: "agent-settings", title: "接入监控服务", category: "高级设置", keywords: "诊断数据上报 遥测 OTLP 端点 日志 排查", target: "diagnostics" },
  { section: "assistant", title: "我的助理", category: "偏好", keywords: "个性化 称呼 助理名称 回复风格 长期指令 提醒 免打扰", target: "assistant-personalization" },
  { section: "weixin-channel", title: "微信连接", category: "连接与数据", keywords: "远程 对话 消息通道 绑定 扫码" },
  { section: "cloud-storage", title: "云存储", category: "连接与数据", keywords: "WebDAV 文件 传输 上传 下载 存储源" },
  { section: "usage", title: "模型用量", category: "连接与数据", keywords: "用量统计 tokens 费用 趋势 请求" },
  { section: "usage", title: "用量提醒与限额", category: "模型用量", keywords: "配额 上限 每日 每月 token", target: "usage-limits" },
  { section: "usage", title: "成本估算费率", category: "模型用量", keywords: "单价 费用 美元 输入 输出", target: "usage-rates" },
  { section: "usage", title: "用量明细与导出", category: "模型用量", keywords: "调用记录 请求 CSV JSON 最近轮次", target: "usage-records" },
  { section: "data", title: "备份与还原", category: "数据管理", keywords: "创建备份 导出 导入 项目 任务对话 备份与恢复 本机数据 换机 迁移 ZIP", target: "backups" },
  { section: "data", title: "完整数据备份与恢复", category: "数据管理", keywords: "选择备份文件 旧版 ZIP 恢复并重启 工作区成果", target: "full-backup" },
  { section: "data", title: "旧版工作台资料", category: "数据管理", keywords: "旧草稿 队列 迁移 档案 核验", target: "legacy-workspace" },
  { section: "data", title: "本地数据目录", category: "数据管理", keywords: "文件夹 存储位置 路径", target: "data-directory" },
  { section: "archived", title: "已归档会话", category: "数据管理", keywords: "任务 恢复 删除 聊天 历史" },
  { section: "help", title: "版本与更新", category: "帮助与更新", keywords: "升级 检查 安装 下载 关于", target: "updates" },
  { section: "help", title: "常见问题与使用帮助", category: "帮助与更新", keywords: "文档 排查 支持 问题", target: "help-faq" },
];

export function searchSettings(query: string): SettingsSearchEntry[] {
  const phrase = query.trim().toLocaleLowerCase();
  if (!phrase) return [];
  const terms = phrase.split(/\s+/);
  const matchRank = (entry: SettingsSearchEntry) => {
    const title = entry.title.toLocaleLowerCase();
    if (title === phrase) return 3;
    if (title.startsWith(phrase)) return 2;
    return title.includes(phrase) ? 1 : 0;
  };
  return SETTINGS_SEARCH.filter(entry => {
    const text = `${entry.title} ${entry.category} ${entry.keywords}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => matchRank(b) - matchRank(a));
}
