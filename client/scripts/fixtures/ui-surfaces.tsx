import { AssistantWelcome, AssistantWeixinDialog } from "../../src/components/AssistantWelcome";
import { useAssistantActions } from "@/components/AssistantActions";
import { defaultAssistantPreferences } from "../../src/lib/assistant-client";
import type { WeixinStatus } from "../../src/lib/weixin-client";
import { replyQuotePayload } from "../../src/lib/user-message";
import { BrowserPreview } from "../../src/components/BrowserPreview";
import { AboutDialog } from "../../src/components/AboutDialog";
import { FeedbackDialog } from "../../src/components/FeedbackDialog";
import { UpdateDialog } from "../../src/components/UpdateDialog";
import { useUpdateStore } from "../../src/stores/update-store";
import { DesignSystemReview } from "./design-system-review";
import { ColorSystemReview } from "./color-system-review";
import { QueueAdmissionReview } from "./queue-admission-review";
import { ToastReview } from "./toast-review";
import { Toast } from "../../src/components/Toast";
import { useToastQueue } from "../../src/lib/use-toast-queue";
import { ContentMenusReview } from "./content-menus-review";
import { SearchOverlay } from "../../src/components/SearchOverlay";
import "../../src/styles/index.css";
// Development-only visual fixture. Native calls use isolated in-memory data;
// this module is never imported by the production entry point.
import React, { useState, useEffect, useRef, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { SidebarLayoutContext, useAppSidebarLayout } from "../../src/lib/sidebar-layout";
import { SidebarResizeHandle } from "../../src/components/SidebarResizeHandle";
import { ThemeProvider } from "../../src/components/ThemeProvider";
import { SettingsPanel, type SettingsSectionId } from "../../src/components/SettingsPanel";
import { WorkBackupDialog } from "../../src/components/WorkBackupDialog";
import { useWorkBackup } from "../../src/lib/work-backup";
import { PlaceholderPage } from "../../src/components/PlaceholderPage";
import { ProjectDetailView } from "../../src/components/ProjectDetailView";
import { OrganizationMemoryPanel } from "../../src/components/OrganizationMemoryPanel";
import { useSubagentStore } from "../../src/stores/subagent-store";
import { usePermissionStore } from "../../src/stores/permission-store";
import { useQuestionStore } from "../../src/stores/question-store";
import { questionReviewRequest } from "./question-review";
import { ChatView } from "../../src/components/ChatView";
import { Sidebar } from "../../src/components/Sidebar";
import { TitleBar } from "../../src/components/TitleBar";
import { SessionNavigation } from "../../src/components/SessionHeader";
import { PageChromeProvider } from "../../src/components/PageToolbar";
import { AutomationEditPage } from "../../src/components/automation/AutomationEditPage";
import { AutomationPanel } from "../../src/components/AutomationPanel";
import type { Automation } from "../../src/lib/types";
import { buildDraft, draftFromAutomation } from "../../src/components/automation/schedule-utils";
import { useAutomationEditorStore } from "../../src/stores/automation-editor-store";
import { createAutomationTemplates } from "../../src/components/automation/template-config";
import { WorkspacePicker } from "../../src/components/WorkspacePicker";
import { GlobalTooltip } from "../../src/components/GlobalTooltip";
import { TasksPanel } from "../../src/components/TasksPanel";
import { MeetingMinutesPanel } from "../../src/components/MeetingMinutesPanel";
import { PermissionPicker } from "../../src/components/PermissionPicker";
import { HomePage } from "../../src/components/HomePage";
import { ProjectsPanel } from "../../src/components/ProjectsPanel";
import ModalReview from "./modal-review";
import ResultReviewFixture from "./result-review";
import DetailReview from "./detail-review";
import TrustReview, { trustReviewPending, trustReviewError } from "./trust-review";
import ExecutionReviewFixture, { executionReviewFinalMarkdown } from "./execution-review";
import { useSessionStore } from "../../src/stores/session-store";
import { useSessionsStore } from "../../src/stores/sessions-store";
import { useProjectsStore } from "../../src/stores/projects-store";
import { useGroupStore } from "../../src/features/groups/group-store";
import { useMessageQueueStore } from "../../src/stores/message-queue-store";
import { ATTACHMENTS_META_KEY } from "../../src/lib/user-message";
import { applyFontSize, readFontSize } from "../../src/lib/font-size";
import { APP_VERSION } from "../../src/lib/app-version";

import { modelSettingsNativeReview } from "./model-settings-native-review";
import { securitySettingsNativeReview } from "./security-settings-native-review";

const query = new URLSearchParams(location.search);
if (query.has("typography")) applyFontSize(readFontSize());
const modelSettingsReview = modelSettingsNativeReview(query);
const securitySettingsReview = securitySettingsNativeReview(query);
const recoveryReview = { permissionResolutions: 0, modeChanges: 0 };
Object.assign(window, { recoveryReview });
const modelTestCalls: string[] = [];
const draftModelTestCalls: string[] = [];
Object.assign(window, { modelTestCalls });
if (query.get("surface") === "update") useUpdateStore.setState({ status: "error", error: "暂时无法检查更新，请保留现有工作并稍后重试。" });
if (query.get("surface") === "runtime") query.set("executionView", "runtime");
localStorage.setItem("echoagent.theme", query.get("theme") ?? "light");
let memory = { enabled: true, initialInjectionEnabled: true, saveOnEnd: true, watcherEnabled: true,
  autoFlushEnabled: true, dreamEnabled: true, retrievalMode: "local", revision: "1",
  retrievalSummary: "仅在本机进行全文检索；摘要和整理仍使用会话模型" };
let channels: import("../../src/lib/notify-channels").NotifyChannel[] = [];
let notificationTitlePreview = false;
let closeToTray = query.get("background") !== "off";
let notificationChannelReadFailed = false;
let notificationDesktopReadFailed = false;
if (query.get("notificationState") === "configured") channels = [
  { id: "review-webhook", label: "团队任务动态", kind: "slack-webhook", endpoint: "https://hooks.example.test/private-review-token", enabled: true },
  { id: "review-email", label: "旧邮件配置", kind: "email", enabled: true },
];
let notificationEntries: import("../../src/lib/types").NotificationEntry[] = query.get("notificationState") === "records" ? [
  { id: 1, kind: "permission", title: "整理报告需要授权", body: "打开任务查看请求并决定是否允许", severity: "warn", read: false, sessionId: "review-task", requestId: "review-permission", at: "2026-10-18T10:00:00Z" },
  { id: 2, kind: "session_complete", title: "任务《本周工作报告整理》已完成", body: "打开任务查看结果", severity: "info", read: false, sessionId: "review-task", at: "2026-10-18T09:00:00Z" },
  { id: 3, kind: "mcp_status", title: "文档工具连接失败", body: JSON.stringify({ status: "disconnected", message: "review-technical-details" }), severity: "warn", read: true, at: "2026-10-18T08:00:00Z" },
  { id: 4, kind: "models_update", title: "模型目录已更新", severity: "info", read: true, at: "2026-10-18T07:00:00Z" },
] : [];

let automationFlowTask: Automation = { ...buildDraft(undefined, "/review/EchoAgent"), id: "review-automation", name: "保留草稿与通知导航验收任务", prompt: "整理交付报告", status: "PAUSED", createdAt: "2026-10-17T00:00:00Z" };
const collectionAudit = query.get("collectionAudit") === "1";
if (collectionAudit) {
  useProjectsStore.setState({ projects: ["产品需求全流程", "市场调研与竞品分析", "团队知识库"].map((name, index) => ({
    id: `collection-project-${index}`, name, createdAt: new Date().toISOString(),
    instructions: "整理项目资料，持续跟进任务、讨论与交付成果。", cwd: "/review/EchoAgent",
    connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [],
    members: index === 0 ? ["发布负责人 · 林"] : [], conversations: [],
  })) });
}
let automationFlowRemoved = query.get("state") === "removed";
if (query.get("surface") === "automation-flow" && automationFlowRemoved) {
  useAutomationEditorStore.getState().begin(draftFromAutomation(automationFlowTask), automationFlowTask);
}
let agents: unknown[] = [];
const extensionState = query.get("extensionState");
const extensionCount = extensionState === "long" ? 48 : ["populated", "error"].includes(extensionState ?? "") ? 3 : 0;
const extensionNames = ["需求评审", "文档整理", "数据分析"];
const extensionName = (index: number) => `${extensionNames[index % extensionNames.length]} ${String(index + 1).padStart(2, "0")}`;
if (extensionCount) agents = Array.from({ length: extensionCount }, (_, index) => ({
  name: extensionName(index), description: "检查工作目标与交付结果，整理可以继续使用的建议。", scope: "user",
  path: `/review/agents/expert-${index}.md`, raw: "检查工作目标与交付结果。", modelTags: ["default"], avatar: index % 20 + 1,
}));
let extensionSkills = Array.from({ length: extensionCount }, (_, index) => ({
  name: `review-skill-${index}`, displayName: extensionName(index), description: "梳理需求、检查实现并生成可验证的交付报告。",
  scope: index % 2 ? "plugin" : "user", enabled: true, path: `/review/skills/skill-${index}/SKILL.md`,
}));
let extensionPlugins = Array.from({ length: extensionCount }, (_, index) => ({
  id: `user/review-${index}`, name: extensionName(index), description: "提供任务所需的技能、专家与工具。",
  root: `/review/plugins/plugin-${index}`, scope: "user", enabled: true, trusted: true,
  version: "1.0.0", skillCount: 2, agentCount: 1, mcpServerCount: 1,
  ...(query.get("pluginManagement") === "1" ? {management:{uninstallable:index===0,removable:index===1,packagePlugins:[extensionName(index)],removalPath:`/review/plugins/plugin-${index}`,pathPlugins:[extensionName(index)]}} : {}),
}));
if (query.get("pluginDescriptions") === "1") extensionPlugins = extensionPlugins.map((plugin, index) => ({
  ...plugin,
  description: index === 0
    ? `${"把工作目标、项目资料和交付要求整理成完整的执行计划，检查结果并保留可追溯的来源。".repeat(10)}\n\n完整说明的最后一段。`
    : index === 1 ? "简短说明" : "提供任务所需的技能、专家与工具，并保留完整的使用说明。",
}));
let extensionConnectors = Array.from({ length: extensionCount }, (_, index) => ({
  name: `review-mcp-${index}`, displayName: extensionName(index), transport: "stdio", target: `review-tool-${index}`,
  enabled: true, source: "user", status: "ready", live: true, editable: true, setupValues: {}, args: [], env: {},
  tools: [{ name: "review", displayName: "检查交付结果", description: "检查需求和产物的一致性。", enabled: true }],
}));
let extensionConfig = JSON.stringify({ mcpServers: { "review-tool": { command: "review-tool" } } }, null, 2);
const extensionAttempts: Record<string, number> = {};
if (extensionState && extensionCount) useSessionStore.getState().setSession("review-extension-session");
let rules: unknown[] = [];
let organizationScopeAttempts = 0;
let organizationConnectionReady = Promise.resolve();
let resumeOrganizationConnection: (() => void) | undefined;
const pauseOrganizationConnection = () => {
  organizationConnectionReady = new Promise<void>(resolve => { resumeOrganizationConnection = resolve; });
};
if (query.get("orgLoading") === "1") pauseOrganizationConnection();
Object.assign(window, { organizationConnectionReview: {
  pause: pauseOrganizationConnection,
  resume: () => resumeOrganizationConnection?.(),
} });
const orgUser = { id: "review-user", username: "review", displayName: "界面检查", role: "member", clearance: 1 };
const orgScopes = [
  { id: "mine", kind: "personal", name: "我的空间", canPublishDocuments: true },
  { id: "team", kind: "team", name: "产品研发团队", canPublishDocuments: true },
];
const orgCapability = query.get("orgCapability");
if (orgCapability === "no-scope") orgScopes.splice(1);
if (query.get("orgName")) orgScopes.push({ id: "org", kind: "org", name: query.get("orgName")!, canPublishDocuments: true });
const orgDocuments = [
  { id: "review-docx", title: "自动化分析报告功能介绍.docx", sourceType: "docx", status: "ready", byteSize: 453740, scopeId: "team", scopeKind: "team", scopeName: "产品研发团队", ownerId: "another-user", chunkCount: 12, tags: [], updatedAt: 1 },
  { id: "review-xlsx", title: "指标体系模型设计模板.xlsx", sourceType: "xlsx", status: "ready", byteSize: 379494, scopeId: "team", scopeKind: "team", scopeName: "产品研发团队", ownerId: "another-user", chunkCount: 1899, tags: [], updatedAt: 1 },
  { id: "review-pptx", title: "指标体系构建方法论.pptx", sourceType: "pptx", status: "ready", byteSize: 1572864, scopeId: "team", scopeKind: "team", scopeName: "产品研发团队", ownerId: "another-user", chunkCount: 2, tags: [], updatedAt: 1 },
];
const orgMany = query.get("orgState") === "many";
const orgEmpty = query.get("orgState") === "empty";
const orgKeywordOnly = query.get("orgKeywordOnly") === "1";
const orgSemanticPartial = query.get("orgSemanticPartial") === "1";
let orgLoggedIn = true;
const orgLibraryCalls: unknown[] = [];
Object.assign(window, { orgLibraryCalls });
const organizationExpertGeneration = 7;
const orgExpertCapabilities = {
  tools: ["read_file"], disallowedTools: ["shell"], discoverSkills: false, inheritSkills: true,
  mcpServers: ["reports"], mcpInheritance: { named: ["reports"] }, agentsMd: true,
  injectDefaultTools: true, promptMode: "extend",
};
const orgExpertFixture = {
  id: "org-review-expert", name: "研发协作专家",
  description: query.has("longExpertDescription") ? "查看需求和交付标准。".repeat(300) : "梳理需求和交付检查。",
  scopeId: "team", scopeName: "产品研发团队", scopeKind: "team", ownerName: "验收发布人",
  prompt: "请整理验收要求。\n逐项核对结果。", skills: ["文档检查"], capabilities: orgExpertCapabilities,
};
const orgLocalExpertFixture = {
  name: "本机评审专家", description: "整理验收记录", scope: "user",
  path: "/review/agents/local-expert.md", raw: "---\nname: 本机评审专家\n---\n整理验收记录。",
};
const orgExpertCalls: unknown[] = [];
let orgExpertRevision = 1;
let orgExpertLocalVersion = 0;
let orgExpertUploaded = false;
let orgExpertWithdrawn = false;
Object.assign(window, { orgExpertCalls, bumpOrgExpertRevision: () => { orgExpertRevision++; } });
const currentOrgExpert = () => ({
  ...orgExpertFixture, revision: orgExpertRevision, updatedAt: orgExpertRevision, state: "published",
  canWithdraw: false, installation: orgExpertLocalVersion === orgExpertRevision ? "installed"
    : orgExpertLocalVersion > 0 ? "updateAvailable" : "available",
});
const uploadedOrgExpert = () => ({
  ...currentOrgExpert(), id: "uploaded-expert", name: orgLocalExpertFixture.name,
  ownerName: orgUser.displayName, description: orgLocalExpertFixture.description, prompt: "整理验收记录。",
  revision: orgExpertWithdrawn ? 2 : 1, state: orgExpertWithdrawn ? "withdrawn" : "published",
  canWithdraw: !orgExpertWithdrawn, installation: "available",
});
const orgScopeSample = (index: number) => index % 3 === 0
  ? { scopeId: "mine", scopeKind: "personal", scopeName: "我的空间" }
  : { scopeId: "team", scopeKind: "team", scopeName: "产品研发团队" };
let orgSkillSamples = Array.from({length:orgMany?67:0},(_,index)=>({
  skillId:`skill-${index}`,versionId:`version-${index}`,name:`${["需求评审","发布验证","接口诊断","文档整理"][index%4]} ${index+1}${index===0?" · 核心业务流程交付校验":""}`,
  description:"检查需求、实现与交付结果的一致性，生成可以继续使用的验证报告。",version:"1.2.0",mandatory:index%5===0,enabled:index%5===0||index%2===0,allowPersonalOverride:true,updatedAt:1,...orgScopeSample(index),
  deviceInstallation: index%5===0 || index%2===0
    ? { state: "installed", version: "1.2.0" }
    : { state: "notInstalled", version: null },
}));
const orgSkillInstallFailure = query.get("orgSkillInstallFailure") === "1";
const orgDocumentSamples = orgEmpty?[]:orgMany?Array.from({length:126},(_,index)=>({...orgDocuments[index%3],id:`document-${index}`,title:`${index+1}. ${index===125?"末页记录：":""}${orgDocuments[index%3].title}`,ownerId:index%2?"review-user":"other-user",...orgScopeSample(index)})):orgDocuments;
if (orgKeywordOnly || orgSemanticPartial) orgDocumentSamples.slice(0, 1).forEach(item => Object.assign(item, {ftsStatus:"ready",vectorStatus:"degraded",chunkCount:33,vectorChunkCount:orgSemanticPartial?32:0}));
const orgSkillSubmissionSamples = Array.from({length:orgMany?113:0},(_,index)=>({id:`skill-submission-${index}`,name:`接口诊断提交 ${index+1}`,version:"1.2.0",state:"approved",scanStatus:"passed",createdAt:1,...orgScopeSample(index)}));
const orgDocumentSubmissionSamples = Array.from({length:orgMany?121:0},(_,index)=>({id:`doc-submission-${index}`,title:`交付报告 ${index+1}.md`,sourceType:"md",byteSize:100,state:"approved",scanStatus:"passed",createdAt:1,...orgScopeSample(index)}));
if (query.get("orgPending") === "1") {
  for (const samples of [orgSkillSubmissionSamples, orgDocumentSubmissionSamples]) {
    samples.slice(0, 3).forEach((item, index) => Object.assign(item, {
      state: "pending", scanStatus: index === 0 ? "passed" : index === 1 ? undefined : "scanning",
    }));
  }
}
if (["conversation", "conversation-layout", "workbench", "queue"].includes(query.get("surface") ?? "")) {
  const chat = useSessionStore.getState();
  chat.setSession("review-conversation");
  if (query.get("surface") === "queue") {
    useMessageQueueStore.setState({ queues: { "review-conversation": Array.from({ length: 20 }, (_, index) => ({
      id: `queue-review-${index}`, text: `待发送消息 ${index + 1}：核对中文文件与任务交付结果。`,
      attachments: index === 19 ? ["/review/中文附件.docx"] : [], status: "queued", createdAt: Date.now(),
    })) } });
  }
  if (query.has("scheduledReplay")) {
    const sessionId = "review-conversation";
    const promptId = "scheduled-prompt";
    const events = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "核实资料后生成本次定时任务报告。", _meta: { promptIndex: 0 } }, _meta: { eventId: "scheduled-user" } },
      { sessionUpdate: "tool_call", toolCallId: "scheduled-tool", title: "核实定时任务资料", status: "in_progress", _meta: { eventId: "scheduled-tool-start", promptId } },
      { sessionUpdate: "tool_call_update", toolCallId: "scheduled-tool", status: "completed", _meta: { eventId: "scheduled-tool-done", promptId } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## 本次唯一结论\n\n已核实资料，定时任务执行完成。" }, _meta: { eventId: "scheduled-answer", promptId } },
      { sessionUpdate: "turn_completed", prompt_id: promptId, stop_reason: "end_turn", _meta: { eventId: "scheduled-complete", promptId } },
    ];
    const emit = (index: number, replay = false) => chat.applyUpdate({ ...events[index], __sessionId: sessionId,
      _meta: { ...events[index]._meta, isReplay: replay } } as Parameters<typeof chat.applyUpdate>[0]);
    chat.setSession("review-other");
    chat.startStreaming(sessionId, promptId);
    emit(0); // Legacy canonical echo deliberately has no promptId.
    chat.setSession(sessionId); // A cached history load must not suppress live progress.
    Object.assign(window, { scheduledTranscriptReview: {
      progress: () => { emit(1); emit(2); emit(3); },
      complete: () => {
        emit(4);
        chat.clearReplaySuppression(sessionId);
        useSessionsStore.getState().upsert({ sessionId, status: "completed" });
      },
      replay: () => { for (let copy = 0; copy < 6; copy++) events.forEach((_, index) => emit(index, true)); },
    } });
  } else for (const prompt of [
    "评审投影仪性能与内存泄漏，先看一下实现结构。",
    "这个服务端的启动方式是什么？",
    "手机扫码连接投影 IP 时，局域网发现怎么实现？",
    "检查蓝牙遥控器和手机端的控制逻辑。",
    "APK 打包后怎样验证 WebView 与原生服务的通信？",
    "梳理当前功能的主要风险和下一步计划。",
    "把重要结论整理成一份简短的评审记录。",
  ]) {
    chat.pushUser(prompt, [], "review-conversation");
    chat.pushAssistant("已检查相关实现，并记录了需要继续确认的细节。\n\n下一步可以针对这个问题继续深入。 ".repeat(3));
  }
  const messages = useSessionStore.getState().messages;
  chat.setSession("review-other");
  chat.setMessages(messages.map((message) => ({ ...message, id: `other-${message.id}` })));
  chat.setSession("review-conversation");
  useSessionsStore.setState({ independent: [
    { sessionId: "review-conversation", title: "请检查最新任务和运行状态", cwd: "", status: "working", pinned: true, updatedAt: new Date().toISOString() },
    { sessionId: "review-other", title: "等待授权的另外一个任务", cwd: "", status: "awaiting_permission", updatedAt: new Date().toISOString() },
    { sessionId: "review-done", title: "最近完成的历史任务", cwd: "", status: "completed", updatedAt: new Date().toISOString() },
    { sessionId: "review-news", title: "关注当天 AI 领域的重要动态", cwd: "", status: "completed", updatedAt: new Date(Date.now() - 53 * 60000).toISOString() },
    { sessionId: "review-reading", title: "趣味冷知识随机问答", cwd: "", status: "stopped", updatedAt: new Date(Date.now() - 12 * 3600000).toISOString() },
    { sessionId: "review-weather", title: "查询北京当日天气", cwd: "", status: "completed", updatedAt: new Date(Date.now() - 13 * 3600000).toISOString() },
    { sessionId: "review-choice", title: "随机挑选一个有趣的冷知识", cwd: "", status: "completed", updatedAt: new Date(Date.now() - 25 * 3600000).toISOString() },
    { sessionId: "review-model", title: "比较新模型的编程能力", cwd: "", status: "completed", updatedAt: new Date(Date.now() - 26 * 3600000).toISOString() },
    { sessionId: "review-plugin", title: "添加搜索插件并检查连接配置", cwd: "", status: "failed", updatedAt: new Date(Date.now() - 48 * 3600000).toISOString() },
    { sessionId: "review-writing", title: "部署 writing-dna skill 与验证", cwd: "", status: "completed", updatedAt: new Date(Date.now() - 72 * 3600000).toISOString() },
  ], tasksOpen: true, loading: false, currentSessionId: "review-conversation" });
  if (query.has("planReview")) {
    if (query.has("pausedQueueReview")) useMessageQueueStore.setState({ queues: { "review-conversation": [{
      id: "paused-plan-review", text: "检查计划后恢复这条交付消息", status: "paused", createdAt: Date.now(),
    }] } });
    const plan = { entries: [{ content: "检查当前实现与交付结果", priority: "high" as const, status: "pending" as const }] };
    chat.setPlan(plan);
    chat.requestPlanApproval({ requestId: "review-plan", sessionId: "review-conversation", toolCallId: "review-plan-tool" });
    if (query.get("planReview") === "dirty") chat.setPlan(plan, { localRevision: true });
  }
  if (query.has("recovery")) {
    chat.startStreaming("review-conversation", "recovery-turn");
    chat.markComplete({ sessionId: "review-conversation", promptId: "recovery-turn", stopReason: "cancelled", cancellationCategory: "PermissionRejected" });
  }
}
if (query.get("surface") === "sidebar-scroll" || query.has("sidebarCatalog")) {
  const variant = query.get("sidebarCatalog") ?? query.get("variant") ?? "both";
  const taskCount = variant === "fits" ? 8 : ["projects", "short"].includes(variant) ? 2 : 54;
  const projectCount = ["tasks", "short", "fits"].includes(variant) ? 2 : 18;
  useGroupStore.setState({ groups: Array.from({length: Math.min(100, Number(query.get("groups")) || 0)}, (_, index) => ({
    id:`sidebar-group-${index}`, name:`群聊 ${index + 1}`, goal:"侧栏协作", cwd:"/review/EchoAgent", sourceSessionId:null, sourceTeamId:null,
    coordinatorId:"coordinator", members:[], messages:[], works:[], decisions:[], archived:false, pinned:false, paused:false,
    revision:1, updatedAt:100-index,
  })) });
  useSessionsStore.setState({
    independent: Array.from({ length: taskCount }, (_, index) => ({
      sessionId: `sidebar-task-${index}`,
      title: `任务 ${String(index + 1).padStart(2, "0")} · 检查目录与列表滚动`,
      cwd: "/review/EchoAgent",
      status: "completed" as const,
      updatedAt: new Date(Date.now() - index * 3600000).toISOString(),
    })),
    tasksOpen: true,
    projectsOpen: true,
    loading: false,
    currentSessionId: "sidebar-task-0",
  });
  useProjectsStore.setState({
    projects: Array.from({ length: projectCount }, (_, index) => ({
      id: `sidebar-project-${index}`,
      name: `项目 ${String(index + 1).padStart(2, "0")} · EchoAgent 工作区`,
      cwd: `/review/project-${index}`,
      createdAt: new Date().toISOString(),
      connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [],
      conversations: index === 0 && query.has("projectSessions") ? Array.from({length: 14}, (_, session) => ({
        sessionId: `sidebar-child-${session}`, title: `项目会话 ${session + 1}`, createdAt: new Date().toISOString(),
      })) : [],
    })),
  });
  if (query.has("projectSessions")) {
    useSessionsStore.setState(state => ({ independent: [
      ...state.independent,
      { sessionId: "sidebar-child-0", title: "项目会话 1", cwd: "/review/alternate-project-workspace" },
    ] }));
  }
  if (query.get("sessionTimes") === "1") {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    useSessionsStore.setState({ independent: [
      { sessionId: "sidebar-task-0", title: "数字会话标识", cwd: "/review/EchoAgent", status: "completed", updatedAt: ago(5) },
      { sessionId: "sidebar-task-1", title: "核对很长的会话标题与运行状态，确认悬浮卡显示完整标题且操作按钮不会遮挡文字", cwd: "/review/EchoAgent", pinned: true, status: "awaiting_permission", updatedAt: ago(59) },
      { sessionId: "sidebar-task-2", title: "北京今天天气怎么样", cwd: "/review/EchoAgent", status: "working", updatedAt: ago(0) },
      { sessionId: "sidebar-task-3", title: "检查失败的资料整理任务", cwd: "/review/EchoAgent", status: "failed", updatedAt: ago(120) },
      { sessionId: "sidebar-task-4", title: "", cwd: "/review/EchoAgent", status: "paused" },
      { sessionId: "sidebar-task-5", title: "历史讨论与交付文件归档", cwd: "/review/EchoAgent", status: "completed", updatedAt: new Date(new Date().getFullYear() - 1, 11, 31).toISOString() },
      { sessionId: "sidebar-project-session", title: "项目中的方案讨论与细节确认", cwd: "/review/EchoAgent", status: "awaiting_answer", pinned: true, updatedAt: ago(59) },
    ] });
    const project = useProjectsStore.getState().projects[0];
    useProjectsStore.setState({ projects: [{ ...project, name: "产品设计", conversations: [{ sessionId: "sidebar-project-session", title: "项目中的方案讨论与细节确认", createdAt: ago(120) }] }] });
  }
}
if (query.get("surface") === "workbench") {
  const chat = useSessionStore.getState();
  const state = query.get("state") || "complete";
  useSessionsStore.setState({ tasksOpen: true });
  const longTitle = "梳理 EchoAgent Desktop 的任务交付、权限控制与工作区体验 · Review desktop workspace navigation and delivery";
  useSessionsStore.getState().upsert({ sessionId: "review-conversation", title: longTitle });
  if (state === "empty") chat.setMessages([]);
  if (["files", "collaboration"].includes(state)) chat.setMessages([...chat.messages, {
    id: "workbench-tool", role: "assistant", complete: true, parts: [{ kind: "tool_call", toolCall: {
      toolCallId: "review-write", title: "更新任务交付说明", kind: "edit", status: "completed",
      content: [{ type: "diff", diff: { path: "/review/EchoAgent/report.md", old: "旧内容", new: "# 交付记录\n已完成界面整改" } }],
    } }, { kind: "text", text: "已更新交付记录，并保留权限确认与执行控制。" }],
  }]);
  if (state === "artifact-links") chat.setMessages([...chat.messages, {
    id: "workbench-artifact-links", role: "assistant", complete: true, parts: [
      { kind: "tool_call", toolCall: {
        toolCallId: "review-declare-site", title: "声明交付文件", kind: "plan", toolName: "todo_write", status: "completed",
        rawInput: { expectedOutputs: ["site/index.html", "使用 说明.md"] }, content: [],
      } },
      { kind: "tool_call", toolCall: {
        toolCallId: "review-write-artifacts", title: "生成交付文件", kind: "edit", status: "completed",
        content: ["site/index.html", "使用 说明.md", ...(query.has("workspaceAudit") ? ["src/internal.ts", ".cache/build.log"] : [])]
          .map(path => ({ type: "diff" as const, diff: { path, old: "", new: "验收内容" } })),
      } },
      { kind: "text", text: "交付网页 `site/index.html`，见 [`使用说明`](./使用%20说明.md)。参考文件 `notes.md`。" },
    ],
  }]);
  if (state === "plan") chat.setPlan({ entries: [
    { content: "审查真实业务入口", status: "completed", priority: "high" },
    { content: "验证工作台交互与交付", status: "in_progress", priority: "high" },
  ] });
  if (["running", "permission", "question", "paused", "browser-paused", "computer-paused"].includes(state)) chat.startStreaming("review-conversation", "workbench-run");
  if (state === "question") {
    useSessionsStore.getState().upsert({ sessionId: "review-conversation", title: "制作一份中年打工人的养生 PPT", status: "awaiting_question" });
    useQuestionStore.getState().request(questionReviewRequest(query.get("questionVariant"), query.get("questionMode") === "plan"));
  }
  if (state === "permission") {
    const kind = query.get("permissionCase");
    const approvalCommand = query.get("commandFormat") === "powershell"
      ? `$f = "C:\\Users\\Taurus\\.echo-agent\\sessions\\${"%5C%E6%97%A5%E5%B8%B8".repeat(20)}\\mcp\\call_cached_result.txt"; $lines = Get-Content $f; foreach ($n in 46,96,146,196) { $lines[$n-1] }`
      : `python3 scripts/check-delivery.py --workspace /review/EchoAgent/${"很长的目录/".repeat(12)}`;
    const approvalTitle = Array.from(`Execute \`${approvalCommand}\``);
    useSessionsStore.getState().upsert({ sessionId: "review-conversation", status: "awaiting_permission" });
    usePermissionStore.getState().request({ requestId: "workbench-permission", sessionId: "review-conversation", toolCallId: "review-write",
      toolKind: kind === "history" ? "other" : kind === "command" ? "execute" : "edit",
      title: kind === "history" ? "conversation_history" : kind === "command" ? approvalTitle.length > 512 ? `${approvalTitle.slice(0, 512).join("")}\n[truncated]` : approvalTitle.join("") : "是否允许写入工作目录中的交付记录？",
      rawInput: kind === "history" ? { sessionId: "review-conversation", limit: 10 }
        : kind === "command" ? { command: approvalCommand, description: "核对已有资料，继续整理交付结果。", cwd: "/review/EchoAgent" }
        : { path: "/review/EchoAgent/交付记录.md", content: "本轮交付记录" },
      options: [
        { optionId: "allow", kind: "allow", title: "允许一次" }, { optionId: "deny", kind: "deny", title: "拒绝" },
        query.get("permissionOptions") === "short"
          ? { optionId: "reject-always", kind: "deny_always", title: "Always reject" }
          : { optionId: "allow-path", kind: "allow_always", title: `Always allow: /review/EchoAgent/${query.get("permissionOptions") === "long" ? "需要逐段检查的目录/".repeat(12) : ""}交付记录.md` },
      ],
    });
  }
  if (["paused", "browser-paused", "computer-paused"].includes(state)) { chat.requestControl("review-conversation", "pause"); chat.confirmControl("review-conversation", "pause"); }
  if (state === "browser-paused" || state === "computer-paused") chat.setAgentMode(state === "browser-paused" ? "browser_use" : "computer_use", "review-conversation");
  if (query.get("automationMode") === "browser_use" || query.get("automationMode") === "computer_use") chat.setAgentMode(query.get("automationMode") as "browser_use" | "computer_use", "review-conversation");
  if (state === "failed") chat.setError("隔离验收：本轮任务失败，可以重试。");
  if (state === "collaboration") useSubagentStore.getState().applyEvent({ sessionId: "review-conversation", subagentId: "review-child", childSessionId: "review-child", phase: "spawned", description: "核对交付文档", status: "running" });
}
if (query.has("continuation")) {
  const chat = useSessionStore.getState();
  chat.setSession("review-conversation");
  chat.setMessages([0,1,2].flatMap(index => [
    {id:`continuation-user-${index}`,role:"user" as const,complete:true,promptIndex:index,promptId:`continuation-turn-${index}`,
      parts:[{kind:"text" as const,text:["帮我优化登录页的体验","弹窗与独立页面怎么选？","继续完善独立页面方案"][index]}]},
    {id:`continuation-answer-${index}`,role:"assistant" as const,complete:true,promptId:`continuation-turn-${index}`,
      parts:[{kind:"text" as const,text:["可以先确定登录流程、异常提示和验证码的体验。","建议先用独立页面，方便处理验证码和第三方登录。如果希望保留当前浏览状态，也可以继续探索弹窗方案。","后续的独立页面方案：保留输入内容，并明确展示登录失败的原因。"][index]}]},
  ]));
  useSessionsStore.getState().upsert({sessionId:"review-conversation",title:"登录页交互优化",cwd:"/Users/review/项目/EchoAgent/一个很长的任务工作目录/desktop-client"});
}
const browserTaskOverrides = new Map<string, Record<string, unknown>>();
const emptyBrowserPanel = {
  tabs: [] as { id: number; title: string; url: string }[],
  activeId: null as number | null,
  developmentEndpoints: [],
  canGoBack: false,
  canGoForward: false,
};
const browserPanels = new Map<string, typeof emptyBrowserPanel>();
let automationApprovalResolved = false;
let workspaceTaskListAttempted = false;
const pendingWorkspaceGit = new Map<string, (error: Error) => void>();
const workbenchCalls: unknown[] = [];
const workspacePickerCalls: unknown[] = [];
Object.assign(window, { workspacePickerCalls });
Object.assign(window, { workbenchCalls });
const callbacks = new Map();
const reviewListeners = new Map<number, { event: string; handler: number }>();
let reviewListenerId = 0;
const emitReviewEvent = (event: string, payload: unknown) => {
  for (const [id, listener] of reviewListeners) if (listener.event === event) callbacks.get(listener.handler)?.({event,id,payload});
};
const assistantSurface = query.get("surface") ?? "";
const assistantReview = ["weixin-connected", "weixin-offline", "weixin-expired", "weixin-pending", "weixin-unbound"].includes(assistantSurface);
const unboundWeixin: WeixinStatus = {
  bindingPresent: false, connected: false, online: false, allowedWorkspaces: [], sharedSessions: [], pendingReplies: 0,
};
let reviewWeixin: WeixinStatus = unboundWeixin;
let reviewPreferences = defaultAssistantPreferences;
if (assistantReview) {
  useSessionStore.getState().setSession("assistant-fixture");
  const offline = assistantSurface === "weixin-offline";
  const expired = assistantSurface === "weixin-expired";
  if (assistantSurface !== "weixin-unbound") reviewWeixin = {
    bindingPresent: true, connected: true, botId: "review-bot", activeSession: "review-session-12345678",
    activeSessionTitle: "准备发布说明", allowedWorkspaces: ["/review/EchoAgent"], defaultWorkspace: "/review/EchoAgent",
    sharedSessions: [{ sessionId: "review-session-12345678", title: "准备发布说明", cwd: "/review/EchoAgent" }],
    contextReady: assistantSurface !== "weixin-pending", online: !offline && !expired, sessionExpired: expired,
    pendingReplies: offline ? 3 : 0, lastError: offline ? "微信连接超时" : expired ? "微信会话已失效，可重新扫码绑定" : undefined,
  };
  Object.assign(window, { updateReviewWeixin: (patch: Partial<WeixinStatus>) => {
    reviewWeixin = { ...reviewWeixin, ...patch };
    emitReviewEvent("weixin://status-changed", null);
  } });
}
let networkApproval: {sessionId: string; resolve: () => void; reject: (error: Error) => void} | null = null;
const networkApprovalRequest = () => networkApproval ? {requestId:"review-network-approval",sessionId:networkApproval.sessionId,
  tool:"automation_set_private_network",title:"允许访问本机和内网",description:"请确认当前任务确实需要访问本地服务和内网站点。",details:{allowed:true}} : null;

const planReviewOutcomes: unknown[] = [];
const openedWorkspacePaths: string[] = [];
let trustResolved = false;
let modelImportAttempts = 0;
const workspacePermissionKey = "ui-review.workspace-desktop-permission";
// Keep the new-task preference and existing task snapshots separate on reload.
let desktopPermissionMode = query.has("workspaceAudit") ? sessionStorage.getItem(workspacePermissionKey) ?? "ask" : "ask";
const taskPermissionModes = new Map<string, string>();
function reviewPermissionStatus(sessionId?: string) {
  const permissionMode = sessionId ? taskPermissionModes.get(sessionId) ??
    (query.has("workspaceAudit") && sessionStorage.getItem(`${workspacePermissionKey}.${sessionId}`) || "ask") : desktopPermissionMode;
  return { sessionId, permissionMode, configuredPermissionMode: permissionMode, autoModeAvailable: true,
    alwaysApproveAvailable: true, locked: false, runtimeSyncState: sessionId ? "synced" : "offline",
    runtimeAppliedMode: sessionId ? permissionMode : undefined };
}
function saveReviewTaskMode(sessionId: string, mode: string) {
  taskPermissionModes.set(sessionId, mode);
  if (query.has("workspaceAudit")) sessionStorage.setItem(`${workspacePermissionKey}.${sessionId}`, mode);
}
Object.assign(window, {
  planReviewOutcomes,
  openedWorkspacePaths,
  __TAURI_INTERNALS__: {
    transformCallback: (callback: unknown) => { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
    unregisterCallback: (id: number) => callbacks.delete(id),
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    invoke: async (command: string, args: any = {}) => {
      if (modelSettingsReview?.commands.has(command)) return modelSettingsReview.invoke(command, args);
      if (securitySettingsReview?.commands.has(command)) return securitySettingsReview.invoke(command, args);
      if (query.get("surface") === "workbench") workbenchCalls.push({command, args});
      if (command === "agent_resolve_permission") recoveryReview.permissionResolutions++;
      if (command === "permission_mode_set" || command === "desktop_permission_mode_set") recoveryReview.modeChanges++;
      if (extensionState === "error" && ["agents_list", "skills_list", "plugins_list", "mcp_list"].includes(command)) {
        extensionAttempts[command] = (extensionAttempts[command] ?? 0) + 1;
        if (extensionAttempts[command] === 1) throw new Error("隔离验收：列表暂不可用");
      }
      if (command === "retrieval_models_status") {
        const state = (window as any).__retrievalModelState ?? query.get("retrievalModels") ?? "ready";
        const ready = state === "ready";
        return { state, source: ready ? "bundled" : "missing", downloadedBytes: ready ? 400_000_000 : 0,
          totalBytes: 400_000_000, embeddingReady: ready, rerankerReady: ready };
      }
      switch (command) {
        case "app_update_check": return { currentVersion: APP_VERSION, checkedAt: new Date().toISOString() };
        case "agent_session_workspace_status": return {cwd:args.cwd, loaded:true, status: query.get("workspace") === "missing" && !(window as any).workspaceReady ? "missing" : "ready", message: query.get("workspace") === "missing" ? "原目录已被移动" : null};
        case "filesystem_pick_directory": workspacePickerCalls.push(args); return query.get("pickedFolder") ?? null;
        case "projects_prepare_workspace": return `/review/EchoAgent/Projects/${args.projectId}`;
        case "open_path": openedWorkspacePaths.push(args.path); return null;
        case "org_local_kb_sources_get": return query.has("knowledgeSources")
          ? [{ id: "review-knowledge", kind: "local-folder", root: "/review/知识库", label: "评审资料", enabled: true }]
          : [];
        case "personal_knowledge_search": {
          if (!query.has("knowledgeSources")) return null;
          const ready = ((window as any).__retrievalModelState ?? query.get("retrievalModels")) === "ready";
          return {
            items: [{ id: "review-policy", source: "review-knowledge", title: "差旅政策", snippet: "高铁出行可报销二等座", url: "/review/知识库/差旅政策.md" }],
            retrievalMode: ready ? "hybrid-reranked" : "keyword",
            degradedReason: ready ? null : "本次已使用关键词索引",
            index: { state: ready ? "ready" : "degraded", fileCount: 1, chunkCount: 1, embeddedChunkCount: ready ? 1 : 0, pendingEmbeddingCount: ready ? 0 : 1, embeddingModel: "review", rerankModel: "review" },
          };
        }
        case "export_text_file": return "/review/exported-session.md";
        case "agent_set_session_pinned": return args.pinned;
        case "agent_set_session_archived": return args.archived;
        case "session_fork": return "review-forked-session";
        case "session_continue": {
          if (query.get("delayContinuation") === "1") await new Promise<void>(resolve => { (window as any).releaseContinuation = resolve; });
          const calls = (window as any).continuationAttempts = ((window as any).continuationAttempts ?? 0) + 1;
          if (query.get("rejectContinuation") === "1" && calls === 1) throw new Error("隔离验收：临时复制失败");
          const source = useSessionsStore.getState().independent.find(row => row.sessionId === args.sessionId)!;
          const index = args.targetPromptIndex ?? 2;
          const title = `${source.title} · ${args.beforePrompt ? "编辑重发" : "新方向"}`;
          return { session:{sessionId:args.requestId,title,cwd:args.cwd,currentModelId:source.currentModelId,
            parentSessionId:args.sessionId,continuation:{parentSessionId:args.sessionId,parentTitle:source.title,promptIndex:index,promptId:args.sourcePromptId,
              inheritedTurnCount:index+Number(!args.beforePrompt),beforePrompt:args.beforePrompt,temporaryTitle:title,createdAt:new Date().toISOString()}},warnings:[]};
        }
        case "rewind_points": return [{promptIndex: 0, promptPreview: "评审投影仪性能与内存泄漏"}];
        case "rewind_preview": return { revision: "a".repeat(64), cleanFiles: [], conflicts: [] };
        case "rewind_execute": return { targetPromptIndex: args.targetPromptIndex };
        case "rewind_undo": return null;

        case "agent_resolve_plan_approval": planReviewOutcomes.push(args); return true;
        case "read_text_file": return executionReviewFinalMarkdown;
        case "path_stat": return { path: args.path, absolute: args.path, exists: true, kind: "file" };
        case "list_dir":
        case "list_dir_for_index": {
          const entries = [];
          const audit = query.has("workspaceAudit");
          if (audit && args.path?.endsWith("/nested")) {
            if ((window as any).workspaceAuditUnreadableChild) throw new Error("读取目录失败：权限不足");
            entries.push({name: "补充.md", path: `${args.path}/补充.md`, kind: "file", size: 10});
          }
          if (audit && args.path?.endsWith("desktop-client")) {
            if ((window as any).workspaceAuditUnreadable) throw new Error("读取目录失败：权限不足（目录 401）");
            entries.push(...["说明.md", "接口.md", "工作区网页.html"].map(name => ({name, path: `${args.path}/${name}`, kind: "file", size: 10})));
            entries.push({name: "nested", path: `${args.path}/nested`, kind: "directory", size: 0});
          }
          return command === "list_dir" ? entries : { entries, truncated: false, unreadable: false };
        }
        case "workspace_git_status": {
          if ((window as any).workspaceAuditHoldGit) {
            return new Promise((_, reject) => pendingWorkspaceGit.set(args.requestId, reject));
          }
          return query.has("workspaceAudit") ? [{path:"说明.md",index:"M",worktree:"M"}] : null;
        }
        case "cancel_workspace_git_query": {
          pendingWorkspaceGit.get(args.requestId)?.(new Error("已取消 Git 查询"));
          pendingWorkspaceGit.delete(args.requestId);
          return null;
        }
        case "workspace_git_diff": return "-原文\n+新内容";
        case "workspace_terminal": {
          if (args.action.kind === "close") {
            if ((window as any).workspaceAuditRejectTerminalClose) {
              (window as any).workspaceAuditRejectTerminalClose = false;
              throw new Error("终端尚未退出，请重试");
            }
            (window as any).workspaceTerminal = null;
            (window as any).workspaceTerminalText = "";
            return null;
          }
          if (args.action.kind === "start") {
            const prompt = "review@local desktop-client $ ";
            (window as any).workspaceTerminalText = prompt;
            (window as any).workspaceTerminalSize = { cols: args.action.cols, rows: args.action.rows };
            (window as any).workspaceTerminal = {cwd:"/Users/review/项目/EchoAgent/一个很长的任务工作目录/desktop-client",screen:{lines:[prompt],cursor:{row:1,col:prompt.length + 1}},exitCode:null};
          }
          if (args.action.kind === "resize") (window as any).workspaceTerminalSize = { cols: args.action.cols, rows: args.action.rows };
          if (args.action.kind === "input" && (window as any).workspaceTerminal) {
            (window as any).workspaceTerminalText += args.action.text === "\r" ? "\nreview@local desktop-client $ " : args.action.text;
          }
          if ((window as any).workspaceTerminal) {
            const size = (window as any).workspaceTerminalSize ?? { cols: 80, rows: 24 };
            const lines: string[] = [];
            for (const text of String((window as any).workspaceTerminalText ?? "").split("\n")) {
              for (let offset = 0; offset < text.length; offset += size.cols) lines.push(text.slice(offset, offset + size.cols));
              if (!text.length || text.length % size.cols === 0) lines.push("");
            }
            (window as any).workspaceTerminal.screen = { lines: lines.slice(-size.rows), cursor: { row: Math.min(lines.length, size.rows), col: (lines.at(-1)?.length ?? 0) + 1 }, size };
            (window as any).workspaceTerminal.scrollback = lines.slice(0, -size.rows);
          }
          return (window as any).workspaceTerminal ?? null;
        }
        case "agent_new_session":
          if (!query.has("workspaceAudit")) return null;
          saveReviewTaskMode("review-workspace-side-chat", desktopPermissionMode);
          return "review-workspace-side-chat";
        case "agent_set_knowledge_sources": return {
          personalSelected: args.personal, organizationSelected: args.organization,
          personalAttached: args.personal, organizationAttached: args.organization,
        };
        case "agent_send": {
          if (query.has("workspaceAudit") && args.sessionId === "review-workspace-side-chat") {
            const chat = useSessionStore.getState();
            chat.applyUpdate({__sessionId:args.sessionId,sessionUpdate:"user_message_chunk",content:{type:"text",text:args.displayText}, _meta:{promptId:args.promptId}} as Parameters<typeof chat.applyUpdate>[0]);
            chat.applyUpdate({__sessionId:args.sessionId,sessionUpdate:"agent_message_chunk",content:{type:"text",text:"侧边聊天回复"}, _meta:{promptId:args.promptId}} as Parameters<typeof chat.applyUpdate>[0]);
            if (!(window as any).workspaceAuditHoldSideTurn) {
              chat.markComplete({sessionId:args.sessionId,promptId:args.promptId,stopReason:"end_turn"});
              useSessionsStore.getState().upsert({sessionId:args.sessionId,status:"completed"});
            } else {
              await new Promise<void>(resolve => { (window as any).workspaceAuditReleaseSideTurn = resolve; });
              (window as any).workspaceAuditReleaseSideTurn = undefined;
            }
          }
          return null;
        }
        case "agent_cancel": {
          if (query.has("workspaceAudit") && args.sessionId === "review-workspace-side-chat") {
            useSessionStore.getState().markComplete({sessionId:args.sessionId,promptId:args.promptId,stopReason:"cancelled"});
            (window as any).workspaceAuditReleaseSideTurn?.();
          }
          return null;
        }
        case "agent_delete_session": {
          if (query.has("workspaceAudit") && args.sessionId === "review-workspace-side-chat") {
            (window as any).workspaceAuditReleaseSideTurn?.();
          }
          return { memorySummariesDeleted: 0 };
        }
        case "agent_list_pending_interactions": {
          const state = query.get("state") ?? "long";
          if (query.get("surface") === "execution" || query.get("surface") === "workbench" && state === "question") return {
            permissions: [], questions: useQuestionStore.getState().queues[args.sessionId] ?? [], planApprovals: [], folderTrustRequests: [],
          };
          if (query.get("surface") !== "trust" || trustResolved) return { permissions: [], questions: [], planApprovals: [], folderTrustRequests: [] };
          if (state === "loading") return new Promise(() => {});
          if (state === "error") throw new Error(trustReviewError);
          return trustReviewPending(state as "short" | "long");
        }
        case "folder_trust_respond": trustResolved = true; return true;
        case "providers_list": if (query.has("modelTesting")) return {
          providers: [
            { id: "test-org", label: "研发团队", providerKind: "custom", source: "organization", managed: true, baseUrl: "https://review.invalid/v1", credentialConfigured: true },
            { id: "test-personal", label: "我的网关", providerKind: "custom", source: "personal", baseUrl: "https://review.invalid/v1", credentialConfigured: true },
          ],
          models: [
            { modelId: "test-org/a", remoteModelId: "team-a", name: "团队模型", providerId: "test-org", managed: true },
            { modelId: "test-personal/a", remoteModelId: "personal-a", name: "个人模型", providerId: "test-personal" },
            { modelId: "test-personal/b", remoteModelId: "personal-b", name: "备用模型", providerId: "test-personal" },
          ],
        }; if (query.has("settingsDesign")) return {
          providers: [
            { id: "review-org", label: "组织提供", providerKind: "custom", source: "organization", managed: true, baseUrl: "https://api.example.test/v1", credentialConfigured: true, syncedAt: "2026-10-18T10:00:00Z" },
            { id: "review-personal", label: "我的模型连接", providerKind: "custom", source: "personal", baseUrl: "https://api.example.test/v1", credentialConfigured: true },
          ],
          models: [
            { modelId: "review-org/model", remoteModelId: "组织模型", name: "组织模型", providerId: "review-org" },
            { modelId: "review-personal/model", remoteModelId: "个人模型", name: "个人模型", providerId: "review-personal" },
          ],
        }; return { providers: query.has("modelState") ? [{
          id: "review-model-provider", providerKind: "custom", label: "隔离模型连接",
          source: "personal", baseUrl: "https://review.invalid/v1", apiBackend: "chat_completions",
          authScheme: "bearer", credentialConfigured: true,
        }] : [], models: [] };
        case "providers_fetch_models_for_provider": {
          modelImportAttempts += 1;
          if (query.get("modelState") === "loading") return new Promise(() => {});
          if (query.get("modelState") === "load-error" && modelImportAttempts === 1) throw new Error("隔离验证：模型目录暂不可用");
          if (query.get("modelState") === "empty") return [];
          return Array.from({ length: 36 }, (_, index) => ({ id: `review-model-${index + 1}`, ownedBy: "隔离供应商 · 无真实模型请求" }));
        }
        case "providers_save_connection": throw new Error("隔离验证：保存失败，未写入原生配置");
        case "providers_test_model_connection":
        case "providers_test_saved_model_connection": {
          if (!query.has("modelTesting")) throw new Error("隔离验证不调用真实模型");
          const saved = command === "providers_test_saved_model_connection";
          const calls = saved ? modelTestCalls : draftModelTestCalls;
          const retryModelId = saved ? "test-personal/b" : "personal-b";
          calls.push(args.modelId);
          await new Promise(resolve => setTimeout(resolve, 1200));
          if (args.modelId === retryModelId && calls.filter(id => id === retryModelId).length === 1) {
            throw new Error("模型接口返回 429：请求过于频繁，请稍后重试。隔离验证不会请求真实服务。");
          }
          return;
        }
        case "agents_defaults_get": return { defaultModel: "", defaultPermission: "ask", rememberToolApprovals: true };
        case "agent_auth_status": return { ready: false, providers: [], runtimeReady: false, synchronized: true, runtimeModels: [], reason: "尚未配置可用模型" };
        case "assistant_preferences": return reviewPreferences;
        case "assistant_save_preferences":
          reviewPreferences = args.preferences;
          emitReviewEvent("assistant://preferences", reviewPreferences);
          return reviewPreferences;
        case "desktop_preferences_get": return { closeToTray, showNotificationTaskTitle: notificationTitlePreview };
        case "echo_agent_data_dir": return "/Users/review/.echo-agent";
        case "open_echo_agent_data_dir": return;
        case "backup_last_error": return null;
        case "work_backup_catalog": return query.get("backupReview") === "organization" ? {
          projects: [{ id: "site", name: "官网改版", discussion: false, sessions: [
            { id: "copy", title: "首页文案调整" }, { id: "team", title: "首页文案调整", organization: true },
          ] }],
          sessions: [],
        } : {
          excludedOrganizationTasks: 1,
          projects: [
            { id: "site", name: "官网改版", discussion: true, excludedOrganizationTasks: 1, sessions: [
              { id: "copy", title: "首页文案调整" }, { id: "users", title: "整理用户访谈" },
            ] },
            { id: "launch", name: "产品发布会", discussion: true, sessions: [{ id: "agenda", title: "发布会流程" }] },
          ],
          sessions: [{ id: "week", title: "本周工作总结" }, { id: "bills", title: "整理报销单" },
            { id: "quarter", title: "季度复盘", archived: true }],
        };
        case "work_backup_export":
          if (query.get("backupReview") === "organization") {
            if (args.selection.sessionIds.join() !== "copy,team" || args.password !== "review-only") {
              throw new Error("Expected both sessions and the backup password");
            }
            return "/review/Echo-工作记录.zip";
          }
          if (args.selection.projectIds.join() !== "site" || args.selection.discussionIds.join() !== "site"
            || args.selection.sessionIds.join() !== "users,week" || args.artifactPaths.length !== 1 || "password" in args) {
            throw new Error("Unexpected work backup selection");
          }
          return "/review/Echo-工作记录.zip";
        case "work_backup_inspect": return query.get("backupReview") === "organization" ? {
          token: "review-work", fileName: "Echo-工作记录.zip", projects: 1, conversations: 1,
          files: 0, added: 0, skipped: 1, missingFolders: [], organizationLocked: true, organizationCount: 1,
        } : { token: "review-work", fileName: "Echo-工作记录.zip",
          projects: 2, conversations: 8, files: 0, added: 7, skipped: 1, missingFolders: ["官网改版"] };
        case "work_backup_unlock":
          if (args.token !== "review-work" || args.password !== "review-only") throw new Error("备份密码不正确");
          return { token: args.token, fileName: "Echo-工作记录.zip", projects: 1, conversations: 2,
            files: 0, added: 1, skipped: 1, missingFolders: [], organizationLocked: false, organizationCount: 1 };
        case "work_backup_import":
          if (args.token !== "review-work") throw new Error("Unexpected work backup token");
          if (query.get("backupReview") === "organization") return { added: 1, skipped: 1, sessionId: "team", pendingFolders: [] };
          return { added: 7, skipped: 1, sessionId: "copy", pendingFolders: [{ id: "site", name: "官网改版" }] };
        case "work_backup_discard": return;
        case "work_backup_link_folder":
          if (args.projectId !== "site" || args.cwd !== "/review/site") throw new Error("Incorrect project or folder");
          return;
        case "projects_load":
        case "projects_load_if_present": return [];
        case "backup_has_deferred_ui":
        case "backup_has_legacy_ui": return false;
        case "filesystem_pick_files":
          if (query.get("backupReview") === "many") return Array.from({ length: 64 }, (_, index) => `/review/EchoAgent/成果-${index + 1}.md`);
          if (query.has("backupReview")) return ["/review/EchoAgent/项目交付说明.md"];
          if (query.has("workspaceAudit")) return ["/review/EchoAgent/侧边附件.txt"];
          return [];
        case "filesystem_attachment_stats": return { files: args.paths.map((path: string) => ({inputPath:path, path, sizeBytes:1024})), rejected:[] };
        case "backup_export":
          if (query.get("backupReview") === "many" && args.artifactPaths?.length === 63
            && !args.artifactPaths.includes("/review/EchoAgent/成果-64.md")) return "/review/EchoAgent.zip";
          if (query.has("backupReview") && args.artifactPaths?.[0] === "/review/EchoAgent/项目交付说明.md") return "/review/EchoAgent.zip";
          throw new Error("Fixture expected the selected artifact");
        case "desktop_preferences_save": closeToTray = args.closeToTray; return { closeToTray, showNotificationTaskTitle: notificationTitlePreview };
        case "desktop_notification_preview_save": notificationTitlePreview = args.showTaskTitle; return { closeToTray, showNotificationTaskTitle: notificationTitlePreview };
        case "notification_list": return notificationEntries;
        case "notification_mark_read": notificationEntries = notificationEntries.map(entry => entry.id === args.id ? { ...entry, read: true } : entry); return;
        case "notification_mark_all_read": notificationEntries = notificationEntries.map(entry => ({ ...entry, read: true })); return;
        case "notification_clear": notificationEntries = []; return;
        case "automations_snapshot": return { automations: collectionAudit ? ["每日行业简报", "每周交付报告", "资料归档与检查"].map((name, index) => ({ ...automationFlowTask, id: `collection-task-${index}`, name, prompt: "整理重要动态与项目进展，保留来源并汇总关键结论。", status: index === 1 ? "PAUSED" : "ACTIVE", nextRunAt: new Date(Date.now() + 3600000).toISOString() })) : query.get("surface") === "management-schedules" ? [{ ...automationFlowTask, name: "每日 AI 新闻推送", prompt: "关注当天 AI 领域的重要动态，筛选值得关注的信息，整理来源与关键结论。", status: "ACTIVE", nextRunAt: new Date(Date.now() + 3600000).toISOString() }] : query.get("surface") === "automation-flow" && !automationFlowRemoved ? [automationFlowTask] : [], records: [] };
        case "automations_save": {
          if (query.get("surface") !== "automation-flow") throw new Error("This fixture does not save automations");
          if (args.automation.id && automationFlowRemoved) throw new Error("原自动化任务已被移除");
          automationFlowTask = args.automation.id
            ? { ...automationFlowTask, ...args.automation.changes, editRevision:(automationFlowTask.editRevision ?? 0)+1 }
            : { ...args.automation, id:"review-new-automation", editRevision:1, createdAt:"2026-10-17T00:00:00Z" };
          automationFlowRemoved = false;
          return automationFlowTask;
        }
        case "memory_records_get": return { enabled: memory.enabled, autoProcessingEnabled: memory.autoFlushEnabled, pendingCount: 1, quarantinedCount: 2,
          extraction: { attemptedAt: 1792320000, succeededAt: 1792320000, outcome: "saved", detail: "", recordsWritten: 2 },
          retrieval: { at: 1792320300, mode: "Hybrid", count: 1, sources: ["全局偏好 · 回答方式"], durationMs: 80 },
          records: [
            { id: "review-user", scope: "global", kind: "user", key: "回答方式", content: "先给结论，再说明依据。报告使用中文，提供清晰的下一步。", status: "active", pinned: true, origin: "manual", confidence: 1, sources: [], evidence: "用户明确要求", createdAt: 1792320000, updatedAt: 1792320000, validUntil: null, revision: 1 },
            { id: "review-task", scope: "workspace", kind: "task", key: "客户汇报初稿", content: "本周完成客户汇报初稿，重点说明实施进展与待协调事项。", status: "active", pinned: false, origin: "automatic", confidence: .85, sources: ["review-source"], evidence: "这周先把客户汇报初稿整理出来", createdAt: 1792320000, updatedAt: 1792320000, validUntil: 1893455999, revision: 1 },
          ] };
        case "memory_record_save": return { ...args.input, id: args.input.id || "review-new", status: "active", sources: [], origin: "manual", createdAt: 1792320000, updatedAt: 1792320000, revision: 1 };
        case "memory_record_retire": return null;
        case "memory_config_get": return memory;
        case "memory_list": return [
          { scope: "session", path: "2026-09-06-interval-01a074eb.md", content: "<think>The user is asking me to write a memory summary. Looking at this session, I was tasked with researching today's AI news focused on AI coding and embodied intelligence.", size: 180, revision: "r1", modifiedAt: "2026-09-06T10:00:00Z", readOnly: true },
          { scope: "session", path: "2026-09-06-interval-01a074e6.md", content: "<think>The user is asking me to write a memory summary as described in the system prompt. Let me re-read the system prompt instructions.", size: 146, revision: "r2", modifiedAt: "2026-09-06T11:00:00Z", readOnly: true },
        ];
        case "agent_resolve_permission":
          if (query.get("permissionFailure") === "1") throw new Error("连接暂不可用，请重试");
          if (args.requestId === "workbench-permission") {
            useSessionsStore.getState().upsert({ sessionId: "review-conversation", status: "working" });
          }
          return true;
        case "agent_resolve_question":
          if (query.get("questionFailure") === "1") throw new Error("连接暂不可用，请重试，已填写的回答仍会保留");
          return true;
        case "permission_mode_set":
        case "desktop_permission_mode_set":
          if (args.mode === "always-approve" && !args.confirmedFullAccess) throw new Error("请确认开启完全访问权限");
          desktopPermissionMode = args.mode;
          if (query.has("workspaceAudit")) sessionStorage.setItem(workspacePermissionKey, desktopPermissionMode);
          if (!args.sessionId) return reviewPermissionStatus();
          saveReviewTaskMode(args.sessionId, args.mode);
          return { ...reviewPermissionStatus(args.sessionId), defaultStatus: reviewPermissionStatus(),
            agentRunning: true, runtimeSynced: true, remainingPending: 1 };
        case "permission_mode_get": return reviewPermissionStatus(args.sessionId);
        case "memory_config_save": memory = { ...memory, ...args.memory }; return memory;
        case "permission_list": return rules;
        case "permission_save": rules = args.rules; return;
        case "automation_capabilities": return { operationsEnabled: false, unconfirmedPauses: {}, browser: { available: true, browserName: "Chrome" }, computer: { available: true, platform: "macos", screenCapture: true, inputControl: true } };
        case "browser_panel": {
          if (args.action.kind === "dispose" && !args.owner) browserPanels.delete(args.sessionId);
          if (query.has("workspaceAudit")) {
            const previous = browserPanels.get(args.sessionId) ?? emptyBrowserPanel;
            if (args.action.kind === "open" || args.action.kind === "artifact") {
              const id = Math.max(0, ...previous.tabs.map(tab => tab.id)) + 1;
              const tab = args.action.kind === "artifact"
                ? { id, url: "echo-preview://page/index.html", title: "交付网页", artifactPath: args.action.path }
                : { id, url: args.action.url, title: id === 1 && args.action.url.includes("example.org") ? "网页验收样例" : new URL(args.action.url).hostname };
              const tabs = args.action.newTab || args.action.kind === "artifact" ? [...previous.tabs, tab]
                : [...previous.tabs.filter(item => item.id !== previous.activeId), tab];
              browserPanels.set(args.sessionId, { ...previous, tabs, activeId: id });
            } else if (args.action.kind === "select" && previous.tabs.some(tab => tab.id === args.action.id)) {
              browserPanels.set(args.sessionId, { ...previous, activeId: args.action.id });
            } else if (args.action.kind === "close") {
              const tabs = previous.tabs.filter(tab => tab.id !== args.action.id);
              browserPanels.set(args.sessionId, { ...previous, tabs, activeId: tabs.some(tab => tab.id === previous.activeId) ? previous.activeId : tabs[0]?.id ?? null });
            }
            return browserPanels.get(args.sessionId) ?? emptyBrowserPanel;
          }
          if (args.action.kind === "close") browserPanels.delete(args.sessionId);
          if (args.action.kind === "open") {
            browserPanels.set(args.sessionId, {
              ...emptyBrowserPanel,
              tabs: [{ id: 1, url: args.action.url, title: "网页验收样例" }],
              activeId: 1,
            });
          }
          if (args.action.kind === "artifact") {
            browserPanels.set(args.sessionId, {
              ...emptyBrowserPanel,
              tabs: [{ id: 1, url: "echo-preview://page/index.html", title: "交付网页", artifactPath: args.action.path }],
              activeId: 1,
            });
          }
          return browserPanels.get(args.sessionId) ?? emptyBrowserPanel;
        }
        case "automation_status": return {
          sessionId: args.sessionId,
          mode: query.get("automationMode") || (query.get("state") === "browser-paused" ? "browser_use" : query.get("state") === "computer-paused" ? "computer_use" : "default"),
          paused: ["browser-paused", "computer-paused"].includes(query.get("state") || ""),
          // Plain chat scenarios have no separate native desktop task.
          task: query.get("noNativeTask") === "1" || (query.get("surface") === "execution" && !query.has("automationMode")) ? undefined
            : { phase: query.get("surface") === "execution"
              ? query.get("state") === "running" ? "running" : query.get("state") === "error" ? "failed" : "completed" : "paused",
              reason: null, scope: "隔离界面验收", authorized: true, generation: 1,
              ...(query.get("surface") === "execution" ? { promptId: "review-isolated-prompt" } : {}) },
          allowPrivateNetwork: false, browserRunning: false, browserHasData: true,
          browser: { available: true, browserName: "Chrome" },
          computer: { available: true, platform: "macos", screenCapture: true, inputControl: true },
          ...browserTaskOverrides.get(args.sessionId),
        };
        case "automation_pending_approvals": return networkApproval && networkApproval.sessionId === args.sessionId ? [networkApprovalRequest()] : query.get("automationApproval") === "1" && !automationApprovalResolved ? [{
          requestId:"review-browser-approval",sessionId:args.sessionId,tool:"browser_click",title:"是否允许发送这条消息？",description:"请核对收件人及消息内容。",details:{url:"https://example.com/send?token=hidden-token",application:"示例应用",name:"发送"},
        }] : [];
        case "automation_resolve_approval": {
          if (args.requestId === "review-network-approval" && networkApproval) {
            const pending = networkApproval; networkApproval = null;
            emitReviewEvent("automation://approval-closed", {requestId:args.requestId,sessionId:pending.sessionId});
            if (args.approved) pending.resolve(); else pending.reject(new Error("未获批准，访问范围未改变"));
          } else automationApprovalResolved = true;
          return true;
        }
        case "automation_set_private_network":
        case "automation_clear_browser_data": {
          if (command === "automation_set_private_network" && args.allowed && query.get("networkApproval") === "1") {
            await new Promise<void>((resolve,reject) => {
              networkApproval = {sessionId:args.sessionId,resolve,reject};
              emitReviewEvent("automation://approval", networkApprovalRequest());
            });
          }
          const previous = browserTaskOverrides.get(args.sessionId) ?? {};
          const next = { ...previous, ...(command === "automation_set_private_network" ? { allowPrivateNetwork: args.allowed }
            : { browserHasData:false, browserRunning:false, paused:true }) };
          browserTaskOverrides.set(args.sessionId, next);
          return { sessionId:args.sessionId,mode:"browser_use",paused:false,allowPrivateNetwork:false,browserHasData:true,browserRunning:false,
            browser:{available:true},computer:{available:true,platform:"macos",screenCapture:true,inputControl:true},...next };
        }
        case "notify_desktop_status":
          if (query.get("notificationState") === "desktop-error" && !notificationDesktopReadFailed) { notificationDesktopReadFailed = true; throw new Error("隔离验证：桌面提醒状态暂时不可读"); }
          return { enabled: channels.filter(c => c.kind === "desktop").length === 0 || channels.some(c => c.kind === "desktop" && c.enabled), source: channels.some(c => c.kind === "desktop") ? "configured" : "default", permission: "unknown" };
        case "notify_desktop_set_enabled": channels = [...channels.filter(c => c.kind !== "desktop"), { id: "desktop-review", label: "桌面提醒", kind: "desktop", enabled: args.enabled }]; return;
        case "notify_channels_list":
          if (query.get("notificationState") === "channel-error" && !notificationChannelReadFailed) { notificationChannelReadFailed = true; throw new Error("隔离验证：外部渠道暂时不可读"); }
          return channels.map(channel => ({ ...channel, endpoint: channel.endpoint ? `${new URL(channel.endpoint).origin}/…` : undefined }));
        case "notify_channel_upsert": {
          const previous = channels.find(channel => channel.id === args.channel.id);
          channels = [...channels.filter(channel => channel.id !== args.channel.id), { ...args.channel, endpoint: args.channel.endpoint ?? previous?.endpoint }]; return;
        }
        case "notify_channel_set_enabled": channels = channels.map(channel => channel.id === args.id ? { ...channel, enabled: args.enabled } : channel); return;
        case "notify_channel_remove": channels = channels.filter(channel => channel.id !== args.id); return;
        case "notify_channel_test": return { ok: true };
        case "weixin_status": return reviewWeixin;
        case "weixin_disconnect":
          reviewWeixin = unboundWeixin;
          emitReviewEvent("assistant://binding-changed", null);
          return;
        case "weixin_set_workspaces":
          reviewWeixin = { ...reviewWeixin, allowedWorkspaces: args.workspaces, defaultWorkspace: args.defaultWorkspace };
          emitReviewEvent("assistant://binding-changed", null);
          return reviewWeixin;
        case "weixin_revoke_session":
          reviewWeixin = { ...reviewWeixin, sharedSessions: reviewWeixin.sharedSessions.filter(item => item.sessionId !== args.sessionId) };
          emitReviewEvent("assistant://binding-changed", null);
          return reviewWeixin;
        case "weixin_task_workspaces": return ["/review/EchoAgent", "/review/设计系统"];
        case "agent_list_workspaces": return [{ cwd: "/review/EchoAgent", sessionCount: 3 }, { cwd: "/review/设计系统", sessionCount: 2 }];
        case "weixin_qr_start": return { qrUrl: "https://weixin.qq.com/x/review-qr" };
        case "weixin_qr_poll": return { status: "expired", connected: false };
        case "agents_list": return query.get("orgExperts") === "1" ? [orgLocalExpertFixture] : agents;
        case "skills_list": return extensionSkills;
        case "skills_toggle": extensionSkills = extensionSkills.map(skill => skill.name === args.name ? { ...skill, enabled: args.enabled } : skill); return;
        case "mcp_list": return extensionConnectors;
        case "mcp_toggle": extensionConnectors = extensionConnectors.map(server => server.name === args.name ? { ...server, enabled: args.enabled } : server); return { warnings: [] };
        case "mcp_delete": extensionConnectors = extensionConnectors.filter(server => server.name !== args.name); return { warnings: [] };
        case "mcp_toggle_tool": extensionConnectors = extensionConnectors.map(server => server.name === args.serverName ? { ...server, tools: server.tools.map(tool => tool.name === args.toolName ? { ...tool, enabled: args.enabled } : tool) } : server); return;
        case "mcp_config_path": return "/review/mcp.json";
        case "mcp_config_read": return { filePath: "/review/mcp.json", content: extensionConfig };
        case "mcp_config_save": {
          extensionConfig = args.content;
          return { appliedLive: Boolean(args.sessionId), serverCount: Object.keys(JSON.parse(extensionConfig).mcpServers ?? {}).length, warnings: [] };
        }
        case "agents_template": return JSON.stringify(args);
        case "agents_save": {
          const entry = { ...JSON.parse(args.raw), name: args.name, path: `/review/${args.name}.md`, scope: "user", raw: args.raw };
          agents = [...agents, entry]; return entry;
        }
        case "plugins_list": return { plugins: extensionPlugins };
        case "plugins_open_source": {
          if (!extensionPlugins.some(plugin => plugin.id === args.pluginId)) throw new Error("未知插件");
          Object.assign(window, { reviewOpenedPlugin: args.pluginId });
          return;
        }
        case "plugins_action": {
          if (["uninstall", "remove"].includes(args.action.type)) {
            if (query.get("pluginRemoveFailure") === "1" && !extensionAttempts.removePlugin) { extensionAttempts.removePlugin = 1; return {status:"internal_error",message:"隔离验收：插件目录暂时不可写，安装记录保留"}; }
            extensionPlugins = extensionPlugins.filter(plugin => args.action.type === "uninstall" ? plugin.id !== args.action.pluginId : plugin.root !== args.action.path);
          } else if (["enable", "disable"].includes(args.action.type)) extensionPlugins = extensionPlugins.map(plugin => plugin.id === args.action.pluginId ? {...plugin,enabled:args.action.type==="enable"}:plugin);
          return {status:"success"};
        }
        case "tasks_list":
          if (assistantReview) return [];
          if (query.has("persistentBackgroundTask")) {
            return [{ id: "preview-service", source: "task", description: "本地预览服务", status: "running", sessionId: args.sessionId }];
          }
          if (query.has("tasksInitialFailure")) {
            if (!workspaceTaskListAttempted) {
              workspaceTaskListAttempted = true;
              throw new Error("后台任务暂不可读");
            }
            return [{ id: "review-recovered-task", source: "task", description: "恢复的后台任务", status: "running", sessionId: args.sessionId }];
          }
          if (query.get("surface") === "workbench" && !["running", "permission", "collaboration", "paused", "browser-paused", "computer-paused"].includes(query.get("state") || "complete")) return [];
          if (query.get("state") === "collaboration") return [{ id: "review-child", source: "subagent", description: "核对交付文档", status: "running", sessionId: args.sessionId }];
          return [{ id: "review-task", source: "task", description: "执行代码验证和生成报告", status: "running", sessionId: args.sessionId }];
        case "org_library_query": {
          orgLibraryCalls.push({...args});
          if(args.resource === "summary")return {
            documents:orgDocumentSamples.length,documentReady:orgDocumentSamples.filter(item=>item.status==="ready").length,documentProcessing:0,
            documentKeywordOnly:orgDocumentSamples.filter((item:any)=>item.vectorStatus==="degraded"&&item.vectorChunkCount===0).length,
            documentSemanticPartial:orgDocumentSamples.filter((item:any)=>item.vectorStatus==="degraded"&&item.vectorChunkCount>0).length,
            skills:orgSkillSamples.length,skillInstalled:orgSkillSamples.filter(item=>item.enabled).length,skillMandatory:orgSkillSamples.filter(item=>item.mandatory).length,
            documentPending:orgDocumentSubmissionSamples.filter(item=>item.state==="pending").length,skillPending:orgSkillSubmissionSamples.filter(item=>item.state==="pending").length,
          };
          if (args.resource === "documents" && query.get("orgFolders") === "1") {
            const folder={id:"folder-project",name:"项目资料",scopeId:"team",scopeName:"产品研发团队",parentId:null};
            const nested={id:"folder-design",name:"设计",scopeId:"team",scopeName:"产品研发团队",parentId:folder.id};
            const searching=!!args.query;
            const atRoot=!args.folderId||args.folderId==="root";
            const atProject=args.folderId===folder.id;
            const folders=searching?[]:atRoot?[folder]:atProject?[nested]:[];
            const docs=searching||!atRoot&&!atProject?[{...orgDocuments[0],title:"需求说明.docx",folderId:nested.id,folderPath:"项目资料/设计"}]:atRoot?[{...orgDocuments[1],title:"已有文档.xlsx",folderId:null,folderPath:""}]:[];
            return {supportsFolders:true,folders,items:docs,total:folders.length+docs.length,documentTotal:docs.length,folderTotal:folders.length,page:1,size:20,breadcrumbs:atRoot?[]:atProject?[folder]:[folder,nested]};
          }
          const source: any[] = args.resource === "documents" ? orgDocumentSamples : args.resource === "skills" ? orgSkillSamples : args.resource === "document-submissions" ? orgDocumentSubmissionSamples : orgSkillSubmissionSamples;
          const items=source.filter(item=>(!args.scopeId || item.scopeId===args.scopeId) && (!args.query || JSON.stringify(item).includes(args.query)) && (!args.filter ||
            (args.resource==="skills"?args.filter==="installed"?item.enabled:args.filter==="mandatory"?item.mandatory:!item.enabled:args.resource==="documents"?args.filter==="keywordOnly"?item.vectorStatus==="degraded"&&item.vectorChunkCount===0:args.filter==="semanticPartial"?item.vectorStatus==="degraded"&&item.vectorChunkCount>0:item.status===args.filter:item.state===args.filter)));
          return {items:items.slice(((args.page??1)-1)*(args.size??20),(args.page??1)*(args.size??20)),total:items.length,page:args.page??1,size:args.size??20};
        }
        case "org_experts": {
          orgExpertCalls.push({ command, ...args });
          const source = args.mine ? (orgExpertUploaded ? [uploadedOrgExpert()] : [])
            : [currentOrgExpert(), ...(orgExpertUploaded && !orgExpertWithdrawn ? [uploadedOrgExpert()] : [])];
          const items = source.filter(expert => (!args.scopeId || args.scopeId === expert.scopeId)
            && (!args.query || expert.name.includes(args.query) || expert.description.includes(args.query)))
            .map(({ prompt, skills, capabilities, ...expert }) => expert);
          return { items, total: items.length, page: args.page, size: 20 };
        }
        case "org_expert_detail":
          orgExpertCalls.push({ command, ...args });
          return args.id === "uploaded-expert" ? uploadedOrgExpert() : currentOrgExpert();
        case "org_preview_expert_publish":
          orgExpertCalls.push({ command, ...args });
          return { name: orgLocalExpertFixture.name, description: orgLocalExpertFixture.description,
            prompt: "整理验收记录。", skills: [], capabilities: orgExpertCapabilities, fingerprint: "reviewed-local-expert" };
        case "org_publish_expert":
          orgExpertCalls.push({ command, ...args });
          if (args.expectedFingerprint !== "reviewed-local-expert") throw new Error("本机专家已修改，请重新预览后发布。");
          orgExpertUploaded = true;
          orgExpertWithdrawn = false;
          return { id: "uploaded-expert", revision: 1 };
        case "org_download_expert":
          orgExpertCalls.push({ command, ...args });
          if (args.expectedRevision !== orgExpertRevision) throw new Error("专家版本已变化，请刷新详情后重试。");
          orgExpertLocalVersion = args.expectedRevision;
          return { ...orgLocalExpertFixture, name: orgExpertFixture.name, path: "/review/agents/shared-expert.md" };
        case "org_withdraw_expert":
          orgExpertCalls.push({ command, ...args });
          if (args.id !== "uploaded-expert" || args.expectedRevision !== 1) throw new Error("专家版本已变化");
          orgExpertWithdrawn = true;
          return { id: "uploaded-expert", revision: 2, state: "withdrawn" };
        case "org_logout": orgLoggedIn=false;return;
        case "org_set_skill_preference": {
          const failed = orgSkillInstallFailure && args.enabled;
          orgSkillSamples = orgSkillSamples.map(item => item.skillId === args.skillId ? {
            ...item, enabled: args.enabled,
            deviceInstallation: failed ? { state: "failed", version: "1.0.0" }
              : args.enabled ? { state: "installed", version: item.version } : { state: "notInstalled", version: null },
          } : item);
          if (failed) throw new Error("隔离验证：Skill 包哈希校验失败");
          return { skillId: args.skillId, enabled: args.enabled };
        }
        case "org_sync_skills": {
          orgSkillSamples = orgSkillSamples.map(item => item.deviceInstallation.state === "failed" ? {
            ...item, deviceInstallation: { state: "installed", version: item.version },
          } : item);
          return { installed: orgSkillSamples.filter(item => item.deviceInstallation.state === "installed"), removed: [], cursor: "review", leaseUntil: 1 };
        }
        case "org_publish_skill": return {state:"approved"};
        case "org_session":
          await organizationConnectionReady;
          return { loggedIn: orgLoggedIn && query.get("surface") !== "organization-login", accountGeneration: organizationExpertGeneration, organizationMemoryEnabled: !orgCapability, serverUrl: "https://10.132.19.82:8787", user: orgUser, bootstrap: { apiVersion: 1, user: orgUser, scopes: orgScopes, organizationExperts: query.get("orgExperts") === "1" ? { version: 2 } : undefined, policy: { allowPersonalCloud: true, allowSkillSubmission: true }, serverTime: 1 } };
        case "org_list_scopes":
          if (query.get("orgError") === "1" && organizationScopeAttempts++ === 0) throw new Error("refresh organization session: error sending request for url (https://review.invalid/api/v1/auth/refresh)");
          return orgScopes;
        case "org_list_documents": {
          const items = orgDocuments.filter((document) => !args.scopeId || document.scopeId === args.scopeId);
          return { items, total: items.length, page: 1, size: 20 };
        }
        case "org_list_skills": case "org_skill_submissions_mine": return [];
        case "org_document_submissions_mine_page": return { items: [], total: 0, page: 1, size: 20 };
        case "org_fetch_document": return { docId: args.docId, text: "Sheet: 模型设计\n列(2): 指标 | 口径\n第1行: 指标=活跃用户, 口径=当日登录人数", chunks: [{ seq: 0, text: "Sheet: 模型设计\n列(2): 指标 | 口径\n第1行: 指标=活跃用户, 口径=当日登录人数" }] };
        case "plugin:event|listen": {
          const id = ++reviewListenerId; reviewListeners.set(id,{event:args.event,handler:args.handler}); return id;
        }
        case "plugin:event|unlisten": reviewListeners.delete(args.eventId); return;
        case "meeting_list": return [];
        case "meeting_capture_status": return null;
        case "meeting_capture_support": return { systemAudio: true, detail: "首次使用需允许系统音频录制" };
        default: return [];
      }
    },
  },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
});

function ReviewWindowChrome() {
  return query.get("windowChrome") === "1" && query.get("platform") === "other"
    ? <TitleBar windows onPlaceholder={() => {}} />
    : null;
}

function ConversationLayoutFixture() {
  const { toasts, enqueueToast, dismissToast, pauseToast } = useToastQueue();
  const onToast = useCallback((message: string, durationMs?: number) => {
    workbenchCalls.push({ command: "review_toast", args: { message } });
    enqueueToast(message, [], durationMs);
  }, [enqueueToast]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [conversationNavigation, setConversationNavigation] = useState<import("../../src/lib/types").ConversationNavigationRequest | null>(null);
  const navigationSequence = useRef(0);
  const sessionId = useSessionStore((state) => state.sessionId);
  const entry = useSessionsStore(state => state.independent.find(item => item.sessionId === sessionId));
  const layout = useAppSidebarLayout();
  const inlineEdit = query.get("inlineEdit") === "1";
  const defaultWorkspace = "/Users/review/Documents/EchoAgent";
  const workspace = query.get("workspace") === "automatic"
    ? `${defaultWorkspace}/Tasks/c2856c21-0e33-43a3-8541-bc06cebcdc89`
    : "/Users/review/项目/EchoAgent/一个很长的任务工作目录/desktop-client";
  return <div className={"app" + (query.get("platform") === "mac" ? " app--macos" : "")}>
    <ReviewWindowChrome />
    <SidebarLayoutContext.Provider value={layout.context}>
    <div ref={layout.bodyRef} style={layout.style} className={"app__body" + (layout.collapsed ? " app__body--collapsed" : "")}>
      <Sidebar activeNav="新建任务" onNewSession={() => { (window as any).workbenchNewTask = true; }} onNavigate={() => {}} onOpenSettings={() => {}} onOpenSearch={() => setSearchOpen(true)}
        onSelect={(id) => { useSessionStore.getState().setSession(id); useSessionsStore.setState({ currentSessionId: id }); }} />
      <SidebarResizeHandle layout={layout} />
      <main className="app__main">
        <ChatView onSend={(text, attachments, _queueItemId, promptTextOverride, continuationOf, _expectedGoalId, replyQuotes) => {
          (window as any).workbenchCalls.push({command:"review_send",args:{sessionId,text,attachments,promptTextOverride,continuationOf,
            ...replyQuotePayload(replyQuotes)}});
          if (sessionId) {
            const transcript = useSessionStore.getState();
            transcript.resumeSession(sessionId);
            if (continuationOf || replyQuotes?.length || query.get("followSend") === "1") {
              const prompt = text || (replyQuotes?.length ? "请参考引用内容。" : "");
              transcript.pushUser(text, attachments, sessionId, promptTextOverride ?? prompt, continuationOf, replyQuotes);
            }
            if (query.get("followSend") === "1") transcript.startStreaming(sessionId, "review-follow-send");
          }
          return true;
        }} onSendNow={async (text, attachments, queueItemId) => {
          (window as any).workbenchCalls.push({command:"review_send_now",args:{sessionId,text,attachments,queueItemId}});
          return query.get("rejectSend") !== "1";
        }} onCancel={action => {
          if (!sessionId) return false;
          const store = useSessionStore.getState();
          const transcript = store.transcripts[sessionId];
          const promptId = transcript?.messages.find(message => message.id === transcript.streamingMessageId)?.promptId;
          (window as any).workbenchCalls.push({command:"review_cancel",args:{sessionId,action,promptId}});
          store.requestControl(sessionId, action ?? "stop", promptId);
          store.confirmControl(sessionId, action ?? "stop");
          useMessageQueueStore.getState().pauseQueued(sessionId);
          return true;
        }}
          navigation={{ sidebarCollapsed: layout.collapsed, onToggleSidebar: () => layout.setCollapsed(!layout.collapsed), onNewTask: () => { (window as any).workbenchNewTask = true; } }}
          onNewTask={() => { (window as any).workbenchNewTask = true; }}
          onReloadWorkspace={async () => { (window as any).workspaceReloaded = true; }}
          onToast={onToast}
          onPrepareRetry={inlineEdit ? async () => true : undefined}
          onRetrySend={inlineEdit ? async request => {
            if (request.kind !== "edit" || !request.editTarget) return false;
            (window as any).workbenchCalls.push({command:"review_replace",args:request});
            const { targetPromptIndex, sourcePromptId } = request.editTarget;
            const promptId = "review-edited-prompt";
            const queue = useMessageQueueStore.getState();
            if (!queue.claimById(request.sessionId, request.recoveryQueueItemId, promptId, "paused")) return false;
            const transcript = useSessionStore.getState();
            transcript.startStreaming(request.sessionId, promptId);
            if (!transcript.applyUpdate({
              __sessionId: request.sessionId,
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: request.promptText,
                _meta: { displayText: request.displayText, [ATTACHMENTS_META_KEY]: request.attachments } },
              _meta: { promptId, promptIndex: targetPromptIndex, desktopEditedFrom: { sourcePromptIndex: targetPromptIndex, sourcePromptId } },
            })) return false;
            queue.acknowledgePrompt(request.sessionId, promptId);
            return true;
          } : undefined}
          onRewound={query.get("continuation") === "1" ? async id => {
            (window as any).workbenchCalls.push({command:"review_reload",args:{sessionId:id}});
            if (query.get("delayRefresh") === "1") await new Promise<void>(resolve => { (window as any).releaseRefresh = resolve; });
          } : undefined}
          modelId={query.has("workspaceAudit") ? "review/main" : query.has("composerModel") ? "review/MiniMax-M3.1-Flash" : undefined}
          models={query.has("workspaceAudit") ? [{id:"review/main",label:"主会话评审模型"},{id:"review/side",label:"侧边评审模型"}]
            : query.has("composerModel") ? [{id:"review/MiniMax-M3.1-Flash",label:"MiniMax-M3.1-Flash"}] : undefined}
          onModelChange={query.has("composerModel") || query.has("workspaceAudit") ? () => {} : undefined}
          cwd={query.get("surface") === "workbench" ? workspace : undefined}
          defaultWorkspaceCwd={defaultWorkspace}
          title={entry?.title ?? "聊天布局回归"}
          onRename={async title => { if (sessionId) useSessionsStore.getState().upsert({ sessionId, title }); }}
          onForked={(id, sourceId, _cwd, summary) => {
            if (!summary) return;
            const source = useSessionStore.getState().transcripts[sourceId]?.messages ?? useSessionStore.getState().messages;
            let inherited = true;
            const lastInherited = (summary.continuation?.promptIndex ?? 2) - Number(Boolean(summary.continuation?.beforePrompt));
            const copied = source.filter(message => {if (message.role === "user") inherited = (message.promptIndex ?? 0) <= lastInherited; return inherited;});
            useSessionsStore.getState().upsert(summary);
            useSessionsStore.getState().setCurrent(id);
            useSessionStore.getState().setSession(id);
            useSessionStore.getState().setMessages(copied);
            setConversationNavigation({sessionId:id,sequence:++navigationSequence.current,focusComposer:true});
          }}
          onOpenContinuationSession={(id,target) => {
            useSessionStore.getState().setSession(id);
            useSessionsStore.getState().setCurrent(id);
            setConversationNavigation({sessionId:id,target,sequence:++navigationSequence.current});
          }}
          conversationNavigation={conversationNavigation}
        />
      </main>
    </div></SidebarLayoutContext.Provider>
    <div className="toast-stack" aria-label="操作提示">
      {toasts.map(toast => <Toast key={toast.id} message={toast.message} stacked onDismiss={() => dismissToast(toast.id)}
        onPause={paused => pauseToast(toast.id, paused)} />)}
    </div>
    <SearchOverlay open={searchOpen} onClose={() => setSearchOpen(false)} onSelect={() => setSearchOpen(false)} />
    <GlobalTooltip />
  </div>;
}

function HomeReviewFixture() {
  const [searchOpen, setSearchOpen] = useState(false);
  const [projectPage, setProjectPage] = useState(false);
  const [projectView, setProjectView] = useState<import("../../src/lib/project-view").ProjectViewSelection | null>(null);
  const [pendingTask, setPendingTask] = useState<{ text: string; attachments: string[] }>();
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const layout = useAppSidebarLayout();
  // Match App defaults: new tasks use an automatic workspace unless a folder
  // is explicitly selected for this draft.
  const [cwd, setCwd] = useState(query.has("selectedWorkspace") ? "/review/EchoAgent" : "");
  const state = query.get("state");
  const noModel = state === "no-model";
  const sendError = state === "error"
    ? `无法创建会话。工作目录：/review/${"归档交付资料".repeat(30)}/project-report-with-a-long-file-name.md`
    : submissionError;
  const send = (text: string, attachments: string[] = []) => {
    if (state !== "deferred-send") return;
    setSubmissionError(null);
    setPendingTask({ text, attachments });
    return new Promise<boolean>((resolve) => {
      Object.assign(window, { failHomeReviewSend: (error = "工作目录暂不可用") => {
        setSubmissionError(error);
        setPendingTask(undefined);
        resolve(false);
      } });
    });
  };
  return <div className={"app" + (query.get("platform") === "mac" ? " app--macos" : "")}><SidebarLayoutContext.Provider value={layout.context}>
    <ReviewWindowChrome />
    <div ref={layout.bodyRef} style={layout.style} className={"app__body" + (layout.collapsed ? " app__body--collapsed" : "") + (layout.resizing ? " app__body--sidebar-resizing" : "")}>
      <Sidebar activeNav={projectPage ? "项目" : "新建任务"} onNewSession={() => { (window as any).workbenchNewTask = true; }} onSelect={() => {}} onNavigate={() => {}} onOpenSettings={() => {}} onOpenSearch={() => setSearchOpen(true)}
        projectView={projectView} onOpenProject={id => {
          useProjectsStore.getState().setActiveProjectId(id);
          setProjectPage(true);
        }}
        onProjectAction={query.has("projectActions") ? request => {
          useProjectsStore.getState().setPanelRequest(request);
          setProjectPage(true);
        } : undefined}
      />
      <SidebarResizeHandle layout={layout} />
      <main className="app__main">
        <header className="main-page-controls" data-tauri-drag-region>
          <SessionNavigation sidebarCollapsed={layout.collapsed} onToggleSidebar={layout.context.toggleSidebar}
            onNewTask={() => { (window as any).workbenchNewTask = true; }} />
        </header>
        {projectPage ? <ProjectsPanel cwd={cwd} onViewChange={setProjectView} /> : <HomePage onSend={send} streaming={false} apiReady={state !== "unconfigured" && !noModel} creatingSession={state === "loading" || Boolean(pendingTask)} pendingTask={pendingTask} sendError={sendError} onOpenSettings={() => {}} onPlaceholder={() => {}} models={noModel ? [] : [{ id: "review/model", label: "评审模型", providerId: "review", providerKind: "custom" }]} modelId="review/model" onModelChange={() => {}} cwd={cwd} automaticWorkspace={!cwd} defaultWorkspaceCwd="/review/EchoAgent" onSelectWorkspace={setCwd} />}
      </main>
    </div>
    <SearchOverlay open={searchOpen} onClose={() => setSearchOpen(false)} onSelect={() => setSearchOpen(false)} />
    <GlobalTooltip />
  </SidebarLayoutContext.Provider></div>;
}

function ManagementReviewFixture({ surface, children }: { surface: string; children?: React.ReactNode }) {
  const layout = useAppSidebarLayout();
  const [backgroundSettingsOpen, setBackgroundSettingsOpen] = useState(false);
  useEffect(() => { layout.setCollapsed(surface === "collapsed-project" || query.get("collapsed") === "1"); }, [surface, layout.setCollapsed]);
  const label = (surface === "projects" || surface === "collapsed-project") ? "项目" : surface === "organization-shell" ? "组织" : surface === "management-experts" ? "专家·技能·连接器" : surface === "management-knowledge" ? "知识库" : surface === "management-meetings" ? "录音转写" : "自动化";
  return <div className={`app${query.get("platform") === "mac" ? " app--macos" : ""}`}><SidebarLayoutContext.Provider value={layout.context}>
    <ReviewWindowChrome />
    <div ref={layout.bodyRef} style={layout.style} className={"app__body" + (layout.collapsed ? " app__body--collapsed" : "") + (layout.resizing ? " app__body--sidebar-resizing" : "")}>
      <Sidebar activeNav={label} onNewSession={() => {}} onSelect={() => {}} onNavigate={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} onToggleCollapse={() => layout.setCollapsed(true)} />
      <SidebarResizeHandle layout={layout} />
      <main className="app__main">
        <PageChromeProvider macOS={query.get("platform") === "mac"} sidebarCollapsed={layout.collapsed} onToggleSidebar={() => layout.setCollapsed(false)} onNewTask={() => {}}>
          {children ?? <PlaceholderPage label={label} cwd="/review/EchoAgent" onOpenAutomationSettings={(section) => { if (section === "general") setBackgroundSettingsOpen(true); }} onStartOrganizationExpert={agent => orgExpertCalls.push({ command: "summon", name: agent.name })} />}
        </PageChromeProvider>
      </main>
    </div>
  </SidebarLayoutContext.Provider>
  {backgroundSettingsOpen && <SettingsPanel open initialSection="general" initialTarget="background" onClose={() => setBackgroundSettingsOpen(false)} />}
  </div>;
}

function AssistantReviewFixture() {
  const [name, setName] = useState("Echo");
  const actions = useAssistantActions("assistant-fixture", name, saved => setName(saved.name || "Echo"), () => {});
  return <div className="app">
    <main className="app__main">
      <ChatView assistantChat title={name} assistantActions={actions.header} introduction={actions.introduction}
        onSend={() => true} onCancel={() => {}} />
    </main>
    {actions.dialogs}
  </div>;
}

function Fixture() {
  const surface = query.get("surface") ?? "memory";
  const aliases: Record<string, string> = { "技能管理": "技能", "连接器管理": "连接器", "插件管理": "插件" };
  const [label, setLabel] = useState(aliases[query.get("label") ?? ""] ?? query.get("label") ?? "专家·技能·连接器");
  const [expertPageOpen, setExpertPageOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [recoverySent, setRecoverySent] = useState("");
  const [automationNotificationSequence, setAutomationNotificationSequence] = useState(0);
  const [automationDraft, setAutomationDraft] = useState(() => buildDraft(
    query.get("state") === "custom" ? undefined : createAutomationTemplates()[0],
    "/Users/review/Documents/EchoAgent",
  ));
  if (surface === "browser-toolbar") return <div className="tool-side-panel" style={{width:"min(100%, 520px)",height:"100%"}}><BrowserPreview sessionId="review-browser-toolbar" active /></div>;
  if (surface === "about") return <AboutDialog open onClose={() => {}} />;
  if (surface === "queue-admission") return <QueueAdmissionReview />;
  if (surface === "feedback") return <FeedbackDialog open sessionId="review" messageId="review" rating="up" onClose={() => {}} />;
  if (surface === "update") return <UpdateDialog open onClose={() => {}} />;
  if (surface === "controls") return <DesignSystemReview />;
  if (surface === "color-system") return <ColorSystemReview />;
  if (surface === "search") return <SearchOverlay open onClose={() => {}} onSelect={() => {}} />;
  if (surface === "automation-flow") return <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
    <div style={{ padding: 8 }}><button type="button" onClick={() => setAutomationNotificationSequence(sequence => sequence + 1)}>模拟任务通知</button></div>
    <AutomationPanel cwd="/review/EchoAgent" navigation={automationNotificationSequence
      ? { kind: "task", automationId: "review-notified-task", sequence: automationNotificationSequence } : undefined} />
  </div>;
  if (surface === "collapsed-project") {
    const project = {
      id: "review-project", name: "SKILL安装", createdAt: new Date().toISOString(),
      connectors: [], experts: [], skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [],
    };
    return <ManagementReviewFixture surface={surface}>
      <ProjectDetailView project={project} onBack={() => {}} picker={{ options: { connectors: [], experts: [], skills: [] }, loading: false, error: null }} />
    </ManagementReviewFixture>;
  }
  if (surface === "collapsed-capabilities") {
    return <div className={`app${query.get("platform") === "mac" ? " app--macos" : ""}`}>
      <div className="app__body app__body--collapsed">
        <main className="app__main">
          <PageChromeProvider macOS={query.get("platform") === "mac"} sidebarCollapsed onToggleSidebar={() => {}} onNewTask={() => {}}>
            <PlaceholderPage label="专家·技能·连接器" />
          </PageChromeProvider>
        </main>
      </div>
    </div>;
  }
  if (surface === "automation-edit") return <div className="automation-panel echo-agent-automation"><AutomationEditPage
    mode="create" draft={automationDraft} setDraft={setAutomationDraft}
    saving={false} workspaces={[{ cwd: "/Users/review/Documents/EchoAgent", sessionCount: 9 }]}
    models={query.get("modelChoices") === "1" ? [
      { id: "personal/brook", label: "Echo Brook", source: "personal" },
      { id: "personal/cedar", label: "Echo Cedar", source: "personal" },
      { id: "personal/reed", label: "Echo Reed", source: "personal" },
    ] : []}
    autoModelId={query.get("modelChoices") === "1" ? "personal/reed" : undefined}
    skills={[]} experts={[]} connectors={[]} records={[]}
    onSave={() => {}} onClose={() => {}} onArchiveRecord={() => {}}
    onRetryRecord={() => {}} onDeleteRecord={() => {}}
  /></div>;
  if (surface === "workspace-picker") return <div style={{ height: "100%", padding: "130px 120px", background: "var(--echo-bg-secondary)" }}>
    <WorkspacePicker
      cwd={String.raw`\\?\A:\E\Taurus\Documents\EchoAgent`}
      onSelectWorkspace={() => {}}
    />
    <GlobalTooltip />
  </div>;
  if (surface === "sidebar-scroll") return <div className={"app" + (query.get("platform") === "mac" ? " app--macos" : "")}>
    {/* Reserve the same 32px custom title bar as the Windows/Linux shell. */}
    {query.get("platform") === "other" && <div className="titlebar" aria-hidden="true" />}
    <div className="app__body">
    <Sidebar
      activeNav={query.get("sessionTimes") === "1" ? "" : "新建任务"} onNewSession={() => {}} onSelect={useSessionsStore.getState().setCurrent} onNavigate={() => {}}
      onOpenSettings={() => {}} onOpenSearch={() => {}} onToggleCollapse={() => {}}
      onPlaceholder={() => {}}
    />
    <main style={{ flex: 1, background: "var(--echo-bg-secondary)" }} />
    </div>
    <GlobalTooltip />
  </div>;
  if (surface === "conversation-layout" || surface === "workbench") return <ConversationLayoutFixture />;
  if (surface === "modal-select") return <ModalReview variant="select" />;
  if (surface.startsWith("modal-")) return <ModalReview variant={surface === "modal-short" ? "short" : surface === "modal-error" ? "error" : "long"} />;
  if (surface === "results") return <ResultReviewFixture />;
  if (surface === "details") return <DetailReview />;
  if (surface === "trust") return <TrustReview variant={(query.get("state") ?? "long") as "short" | "long" | "loading" | "error"} />;
  if (surface === "execution" || surface === "runtime") return <ExecutionReviewFixture />;
  if (surface === "home") return <HomeReviewFixture />;
  if (surface === "toast") return <ToastReview />;
  if (surface === "content-menus") return <ContentMenusReview />;
  if (surface === "page") return <PlaceholderPage label={label} onNavigate={setLabel} cwd="/review/EchoAgent" />;
  if (surface === "capabilities") {
    const content = <PlaceholderPage label={label} onNavigate={setLabel} sessionId={extensionCount ? "review-extension-session" : undefined} />;
    if (query.get("extensionShell") !== "1") return content;
    return <div className="app"><div className="app__body">
      <Sidebar activeNav={label} onNewSession={() => {}} onNavigate={setLabel} onOpenSettings={() => {}} onOpenSearch={() => {}} onSelect={() => {}} />
      <main className="app__main">{content}</main>
    </div></div>;
  }
  if (surface === "expert-entry") return <div className="app"><div className="app__body">
    <Sidebar activeNav={expertPageOpen ? label : "新建任务"} onNewSession={() => { setExpertPageOpen(false); (window as any).workbenchNewTask = true; }} onSelect={() => {}}
      onNavigate={next => { setLabel(next); setExpertPageOpen(true); }} onOpenSettings={() => {}} onOpenSearch={() => {}} />
    <main className="app__main">{expertPageOpen ? (
      <div style={{ height: "100%" }}>
        <button type="button" onClick={() => setExpertPageOpen(false)}>返回对话</button>
        <PlaceholderPage label={label} onNavigate={setLabel} />
      </div>
    ) : <div style={{ padding: 48, fontSize: 32, fontWeight: 700 }}>今天想完成什么？</div>}</main>
  </div></div>;
  if (surface === "conversation" || surface === "queue") return <div className="app" style={{ display: "flex", flexDirection: "row", height: "100%" }}>
    <aside style={{ width: "min(250px, 22vw)", flex: "none", borderRight: "1px solid var(--echo-border-default)", background: "var(--echo-bg-secondary)", padding: "24px 16px", boxSizing: "border-box" }}>EchoPilot</aside>
    <main className="app__main"><ChatView onSend={text => {
      setRecoverySent(text);
      if (query.has("recovery")) useSessionStore.getState().startStreaming("review-conversation", "recovery-followup");
      return true;
    }} onCancel={() => {}} title={query.has("scheduledReplay") ? "定时任务执行报告" : "评审投影仪性能与内存泄漏"} /></main>
    {recoverySent && query.has("recovery") && <p role="note" style={{position:"absolute",top:0,left:0,maxWidth:"100%",background:"var(--echo-bg-secondary)",fontSize:12,padding:8}}>{recoverySent}</p>}
  </div>;
  if (["projects", "organization-shell", "automation-templates", "management-experts", "management-knowledge", "management-schedules", "management-meetings"].includes(surface)) return <ManagementReviewFixture surface={surface} />;
  if (surface === "organization" || surface === "organization-login") return <div style={{ height: "100%", overflow: "auto" }}><OrganizationMemoryPanel /></div>;
  if (surface === "meeting") return <MeetingMinutesPanel />;
  if (surface === "permission-picker") return <div style={{ position: "relative", height: "100%", background: "var(--echo-bg-secondary)" }}>
    <div style={{ position: "absolute", left: "46%", top: "63%" }}><PermissionPicker /></div>
  </div>;
  if (surface === "weixin-unconnected") return <AssistantWeixinDialog mode="bind" onClose={() => {}} onConnected={() => {}} />;
  if (surface === "weixin-connected" && query.has("settingsDesign")) {
    return <div className="assistant-chat"><AssistantWelcome name="Echo" status="微信已连接" /></div>;
  }
  if (assistantReview) return <AssistantReviewFixture />;
  return <>
    <SettingsPanel open onOpenOrganization={modelSettingsReview ? () => { modelSettingsReview.calls.logins++; } : undefined}
      initialModelId={query.get("initialModelId") ?? undefined}
      initialSection={surface as SettingsSectionId}
      cwd={surface === "personal-memory" ? "/Users/fuyuxiang/Documents/EchoAgent" : undefined}
      onOpenSession={query.get("notificationState") === "records" ? () => {} : undefined}
      onCheckForUpdates={() => {
        setUpdateOpen(true);
        void useUpdateStore.getState().check(true);
      }}
      onClose={() => {}} />
    {updateOpen && <UpdateDialog open onClose={() => setUpdateOpen(false)} />}
  </>;
}
function BackupFixture() {
  const request = useWorkBackup(state => state.request);
  const close = () => useWorkBackup.setState({ request: null });
  return request && <WorkBackupDialog request={request} onClose={close} onView={close} onConfigureModel={close} />;
}
createRoot(document.getElementById("root")!).render(<ThemeProvider><Fixture />{query.has("backupReview") && <BackupFixture />}</ThemeProvider>);
