/** Chat pause and continuation share the trusted send/cancel path.
 * All modes share turn feedback and the ordinary Composer; natural pause
 * still cancels desktop execution between model turns.
 */
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { useContinuationStore } from "@/stores/continuation-store";
import { useQuestionStore } from "@/stores/question-store";
import { usePermissionStore } from "@/stores/permission-store";
import type { SessionControl } from "@/lib/session-control";
import type { Plan } from "@/lib/types";
import { documentEditPrompt } from "@/lib/document-workspace";
import { artifactFileKey } from "@/lib/artifact-file-key";
import { getWorkspacePresentation, saveWorkspacePresentation, workspacePresentationKey } from "@/lib/workspace-presentation";

const automationState = vi.hoisted(() => ({ status: null as import("@/lib/automation-client").AutomationStatus | null,
  approvals: [] as import("@/lib/automation-client").AutomationApproval[], error: null as string | null }));
vi.mock("@/lib/use-session-automation", () => ({ useSessionAutomation: (id: string | null) => ({
  status: automationState.status?.sessionId === id ? automationState.status : null,
  approvals: automationState.approvals.filter(item => item.sessionId === id), error: automationState.error,
  isActive: () => true, refresh: vi.fn(async () => {}), reconnect: vi.fn(), setStatus: vi.fn(), removeApproval: vi.fn(),
}) }));
beforeEach(() => { automationState.status = null; automationState.approvals = []; automationState.error = null; });
beforeEach(() => useContinuationStore.setState({pending:{}}));
beforeEach(() => localStorage.removeItem("echoagent.workspace-presentation.v1"));
const artifactMocks = vi.hoisted(() => ({
  load: vi.fn(async () => [] as import("@/lib/session-artifacts").SessionArtifact[]),
  changes: vi.fn(async () => [] as import("@/lib/session-artifacts").SessionArtifact[]),
}));
const workspaceMock = vi.hoisted(() => ({ missing: false }));
vi.mock("@/lib/use-session-workspace", async original => {
  const actual = await original<typeof import("@/lib/use-session-workspace")>();
  return {useSessionWorkspace: (...args: Parameters<typeof actual.useSessionWorkspace>) => {
    const workspace = actual.useSessionWorkspace(...args);
    return workspaceMock.missing ? {...workspace,available:false,cwd:"/missing",value:{cwd:"/missing",status:"missing" as const}} : workspace;
  }};
});
vi.mock("@/lib/artifact-catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/artifact-catalog")>(),
  loadSessionDocumentArtifacts: artifactMocks.load,
  loadObservedOutputs: artifactMocks.changes,
}));

// session-store mock:可控的 streaming / sessionId / messages。
let storeState: {
  messages: unknown[];
  streaming: boolean;
  sendNowPending?: boolean;
  streamingMessageId: string | null;
  error: string | null;
  runtimeErrorContext?: {sessionId: string; promptId: string} | null;
  plan: Plan | null;
  planRevisionDirty?: boolean;
  planApproval?: {requestId: string; sessionId: string; toolCallId: string; planContent?: string};
  transcripts: Record<string, { planRevisionDirty: boolean; goal?: { id: string; promptId?: string; objective: string; status: string } }>;
  sessionId: string | null;
  agentMode: "default" | "browser_use" | "computer_use";
  control?: SessionControl;
  resumeSession: (sessionId: string) => void;
  setAgentMode: (mode: "default" | "browser_use" | "computer_use") => void;
  discardMessagesFrom: ReturnType<typeof vi.fn>;
} = {
  messages: [],
  streaming: false,
  streamingMessageId: null,
  error: null,
  plan: null,
  transcripts: {},
  sessionId: "s1",
  agentMode: "default",
  control: undefined,
  resumeSession: () => {
    storeState = { ...storeState, control: undefined };
  },
  setAgentMode: (agentMode) => {
    storeState = { ...storeState, agentMode };
  },
  discardMessagesFrom: vi.fn(),
};
vi.mock("@/stores/session-store", () => {
  const useSessionStore = Object.assign(
    (sel: (s: typeof storeState) => unknown) => sel(storeState),
    { getState: () => storeState },
  );
  return { useSessionStore };
});
vi.mock("@/stores/sessions-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/sessions-store")>();
  const value = {
    drafts: {} as Record<string, string>,
    draftReplyQuotes: {} as Record<string, { id: string; text: string }[]>,
    sideChats: {},
    setDraft: () => {},
    independent: [] as unknown[],
    upsert: vi.fn(),
  };
  const useSessionsStore = Object.assign(
    (sel: (s: typeof value) => unknown) => sel(value),
    { getState: () => value },
  );
  return { ...actual, useSessionsStore };
});
vi.mock("@/lib/agent-client", async () => {
  // 用空实现铺满所有被引用的导出,避免「No export defined」。
  const mod: Record<string, unknown> = {};
  const handler = () => undefined;
  const asyncEmpty = async () => undefined;
  const asyncArr = async () => [];
  for (const name of [
    "rewindExecute", "rewindPoints", "agentInit", "agentNewSession", "agentSend",
    "agentCancel", "agentLoadSession", "agentListWorkspaces",
    "agentRenameSession", "agentSetModel", "agentSetSessionExpert", "agentAuthStatus",
    "providersList", "flattenModels", "notificationAppend", "subscribeAgentEvents",
    "commandsList", "promptHistory", "tasksList", "taskKill", "permissionList",
    "permissionSave", "permissionModeGet", "permissionModeSet", "memoryList",
    "memoryGet", "memorySave", "memoryAppend", "memoryDelete", "memoryClearSessionSummaries", "memoryRewrite", "memoryFlush", "memoryDream",
    "memoryConfigGet", "memoryConfigSave",
    "sessionSearch", "sessionFork", "agentsList", "agentsGet", "agentsSave",
    "agentsDelete", "agentsTemplate", "mcpList", "mcpUpsert", "mcpDelete",
    "mcpToggle", "mcpConfigPath", "mcpConfigRead", "mcpConfigSave", "mcpAuthTrigger",
    "mcpAuthStatus", "setPlanMode", "setAgentMode", "internalReload", "automationsSnapshot",
    "automationsSave", "automationsDelete", "automationsSetStatus", "automationsRun",
    "automationRecordsArchive", "automationRecordsDelete",
    "agentsDefaultsGet", "agentsDefaultsSave",
    "pluginsList", "pluginsAction", "notificationList", "notificationMarkRead", "notificationMarkAllRead",
    "notificationClear", "exportTextFile", "openUrl", "folderTrustRespond",
    "agentDeleteSession", "agentSetSessionPinned", "agentSetSessionArchived",
    "agentSessionInfo", "agentSessionUsage", "agentResolvePermission",
    "agentResolveQuestion", "agentClearSessionExpert", "expertAvatar",
    "skillsList", "skillsAdd", "skillsRemove", "skillsToggle",
  ]) {
    mod[name] = name.startsWith("on") ? handler : asyncArr;
  }
  // 个别需要特定返回。
  mod.sessionFork = vi.fn(async () => "new-fork");
  mod.sessionContinue = vi.fn(async () => ({session:{sessionId:"new-fork", title:"新方向", cwd:"/bound/workspace"},warnings:[]}));
  mod.rewindExecute = vi.fn(asyncEmpty);
  mod.rewindPoints = vi.fn(asyncArr);
  mod.rewindPreview = vi.fn(async () => ({ revision: "revision", cleanFiles: ["report.txt"], conflicts: [] }));
  mod.rewindUndoPreview = vi.fn(async () => null);
  mod.setAgentMode = vi.fn(asyncEmpty);
  mod.providersList = async () => ({ providers: [], models: [] });
  mod.flattenModels = () => [];
  mod.agentAuthStatus = async () => ({ ready: true, providers: [] });
  mod.subscribeAgentEvents = async () => () => {};
  mod.permissionModeGet = async () => "ask";
  mod.notificationList = asyncArr;
  mod.agentsList = asyncArr;
  mod.mcpList = asyncArr;
  mod.tasksList = asyncArr;
  mod.commandsList = vi.fn(asyncArr);
  mod.promptHistory = asyncArr;
  mod.agentSuggestPrompt = async (_session: string, generation: number) => ({ generation, suggestion: null });
  mod.onQuestionClosedEvent = async () => () => {};
  mod.agentListPendingInteractions = async (sessionId: string) => ({
    questions: useQuestionStore.getState().queues[sessionId] ?? [],
    permissions: [],
  });
  return mod;
});

vi.mock("@/lib/skill-extraction", () => ({
  extractSkill: vi.fn(async () => ({ title: "库存核验", description: "每周核验库存", instructions: "对比并记录差异。" })),
  saveExtractedSkill: vi.fn(async () => null),
}));
import { extractSkill, saveExtractedSkill } from "@/lib/skill-extraction";
import { LEGACY_ATTACHMENT_HEADING } from "@/lib/user-message";

vi.mock("@/lib/automation-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/automation-client")>(),
  automationResume: vi.fn(async () => undefined),
  automationPause: vi.fn(async () => undefined),
}));
import { automationResume, automationPause } from "@/lib/automation-client";
import { ChatView } from "../ChatView";
import { AssistantWelcome } from "../AssistantWelcome";
import { ThemeProvider } from "../ThemeProvider";
import { rewindExecute, rewindPoints, sessionFork, sessionContinue, setAgentMode, commandsList } from "@/lib/agent-client";
import { useSubagentStore } from "@/stores/subagent-store";
import { ARTIFACT_CATALOG_EVENT } from "@/lib/artifact-catalog";

function workspaceItem(name: string) {
  if (name === "执行计划" || name === "运行与协作") {
    if (!screen.queryByRole("region", { name: "任务进度" })) {
      fireEvent.click(screen.getByRole("button", { name: "成果与进度" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "任务进度" }));
    }
    fireEvent.click(screen.getByRole("tab", { name: name === "执行计划" ? "计划" : "运行" }));
    return;
  }
  const expand = screen.queryByRole("button", { name: "展开工作区" });
  if (expand) fireEvent.click(expand);
  const labels: Record<string, string> = {"文件变更":"变更", "文件.*工作目录":"任务文件"};
  const target = labels[name] ?? name;
  const panel = within(screen.getByRole("complementary", { name: "工作区面板" }));
  fireEvent.click(panel.getByRole("button", { name: "新标签页" }));
  if (name === "网页预览") {
    const search = panel.getByRole("searchbox", { name: "查找工作区文件或输入网址" });
    fireEvent.change(search, { target: { value: "https://example.com" } });
    fireEvent.submit(search.closest("form")!);
    return;
  }
  if (target === "变更" && !panel.queryByRole("button", { name: target })) fireEvent.click(panel.getByText("更多工具"));
  fireEvent.click(panel.getByRole("button", { name: target }));
}
async function openConversationArtifacts() {
  const menu = screen.queryByRole("menu", { name: "成果与进度" });
  if (!menu) fireEvent.click(await screen.findByRole("button", { name: "成果与进度" }));
  const content = within(await screen.findByRole("menu", { name: "成果与进度" }));
  await waitFor(() => expect(content.getAllByRole("menuitem").some(item =>
    item.getAttribute("aria-disabled") !== "true" && item.textContent !== "任务进度")).toBe(true));
  return content;
}
function sessionItem(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "任务操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name }));
}
function replyItem(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 用 ThemeProvider 包裹(ChatView 内的 MessageItem/Markdown 需要 useTheme)。 */
function renderChat() {
  return render(
    <ThemeProvider>
      <ChatView {...baseProps} />
    </ThemeProvider>,
  );
}

const baseProps = {
  onSend: vi.fn(),
  onForked: vi.fn(),
  onPrepareRetry: vi.fn(async () => true),
  onRetrySend: vi.fn((_request: import("@/lib/message-retry").MessageRetrySendRequest): boolean | Promise<boolean> => true),
  onCancel: vi.fn(),
  modelId: "m1",
  onToast: vi.fn(),
};

const scrollIntoViewMock = vi.fn();

function setStore(patch: Partial<typeof storeState>) {
  storeState = { ...storeState, ...patch };
}

describe("ChatView pause/yield/resume 闭环", () => {
  beforeEach(() => {
    workspaceMock.missing = false;
    artifactMocks.load.mockReset().mockResolvedValue([]);
    useSubagentStore.setState({ bySession: {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoViewMock,
    });
    setStore({
      messages: [{ id: "u1", role: "user", complete: true, parts: [{ kind: "text", text: "hi" }] }],
      streaming: false,
      sendNowPending: false,
      streamingMessageId: null,
      error: null,
      runtimeErrorContext: null,
      plan: null,
      planApproval: undefined,
      planRevisionDirty: false,
      transcripts: {},
      sessionId: "s1",
      agentMode: "default",
      control: undefined,
    });
    vi.mocked(automationResume).mockReset().mockResolvedValue(undefined as never);
    vi.mocked(automationPause).mockReset().mockResolvedValue(undefined as never);
    baseProps.onSend.mockClear();
    baseProps.onPrepareRetry.mockClear().mockResolvedValue(true);
    baseProps.onRetrySend.mockClear().mockReturnValue(true);
    baseProps.onCancel.mockReset();
    baseProps.onToast.mockClear();
    baseProps.onForked.mockClear();
    vi.mocked(sessionContinue).mockClear();
    storeState.discardMessagesFrom.mockClear();
    scrollIntoViewMock.mockClear();
    vi.mocked(rewindExecute).mockReset().mockResolvedValue({ targetPromptIndex: 0 });
    vi.mocked(rewindPoints).mockReset().mockResolvedValue([]);
    vi.mocked(setAgentMode).mockClear();
  });

  it("追问后仍可提炼上一轮，并移除原始用户文本的附件传输尾注", async () => {
    setStore({ messages: [
      { id: "user", role: "user", promptId: "workflow-prompt", complete: true,
        parts: [{ kind: "text", text: `以后请核验库存\n\n${LEGACY_ATTACHMENT_HEADING}\n- @/workspace/库存.csv` }] },
      { id: "assistant", role: "assistant", promptId: "workflow-prompt", complete: true,
        parts: [{ kind: "text", text: "每周对比并记录差异。" }] },
      { id: "followup", role: "user", promptId: "later-prompt", complete: true, parts: [{ kind: "text", text: "谢谢" }] },
      { id: "later", role: "assistant", promptId: "later-prompt", complete: true, parts: [{ kind: "text", text: "不客气。" }] },
    ] });
    const { container } = render(<ThemeProvider><ChatView {...baseProps} cwd="/workspace" /></ThemeProvider>);
    const original = container.querySelector<HTMLElement>('[data-msg-id="assistant"]')!;
    fireEvent.click(within(original).getByRole("button", { name: "从任务提炼技能" }));
    await waitFor(() => expect(extractSkill).toHaveBeenCalledWith({
      sessionId: "s1", promptId: "workflow-prompt",
      request: "以后请核验库存", result: "每周对比并记录差异。",
    }, expect.anything()));
    const editor = await screen.findByRole("dialog", { name: "从任务提炼技能" });
    const instructions = await within(editor).findByRole("textbox", { name: "技能指令" });
    fireEvent.change(instructions, { target: { value: "对比结果并标记异常。" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存到我的技能" }));
    await waitFor(() => expect(saveExtractedSkill).toHaveBeenCalledWith({
      title: "库存核验", description: "每周核验库存", instructions: "对比结果并标记异常。",
    }));
    await waitFor(() => expect(editor).not.toBeInTheDocument());
  });

  it("问候回复不显示提炼入口", () => {
    setStore({ messages: [
      { id: "hi-user", role: "user", promptId: "hi", complete: true, parts: [{ kind: "text", text: "你好" }] },
      { id: "hi-assistant", role: "assistant", promptId: "hi", complete: true, parts: [{ kind: "text", text: "你好，有什么可以帮你？" }] },
    ] });
    render(<ThemeProvider><ChatView {...baseProps} cwd="/workspace" /></ThemeProvider>);
    expect(screen.queryByRole("button", { name: "从任务提炼技能" })).toBeNull();
  });

  it.each([0, 1])("在当前对话替换第 %s 轮，保留底部草稿", async (promptIndex) => {
    const queue = useMessageQueueStore.getState();
    queue.clear("s1");
    setStore({ messages: [
      { id: "original", role: "user", complete: true, promptIndex, promptId: "original-prompt", parts: [{ kind: "text", text: "原始问题" }] },
      { id: "reply", role: "assistant", complete: true, promptId: "original-prompt", parts: [{ kind: "text", text: "原有回复" }] },
      { id: "later", role: "user", complete: true, promptIndex: promptIndex + 1, promptId: "later-prompt", parts: [{ kind: "text", text: "后续追问" }] },
    ] });
    render(<ThemeProvider><ChatView {...baseProps} onForked={undefined} cwd="/workspace" /></ThemeProvider>);
    const composer = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(composer, { target: { value: "底部独立草稿" } });
    fireEvent.click(within(document.querySelector('[data-msg-id="original"]') as HTMLElement).getByRole("button", { name: "编辑消息" }));
    const editor = screen.getByRole("form", { name: "编辑消息" });
    const field = within(editor).getByRole("textbox");
    fireEvent.change(field, { target: { value: "修改后的问题" } });
    const submit = within(editor).getByRole("button", { name: "发送" });
    expect(submit).not.toHaveAccessibleDescription();
    if (promptIndex === 0) fireEvent.click(submit);
    else fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(editor).not.toBeInTheDocument());
    expect(sessionContinue).not.toHaveBeenCalled();
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith({ sessionId: "s1", displayText: "修改后的问题", promptText: "修改后的问题",
      attachments: [], kind: "edit", recoveryQueueItemId: expect.any(String),
      editTarget: { targetPromptIndex: promptIndex, sourcePromptId: "original-prompt" } });
    expect(composer).toHaveValue("底部独立草稿");
    queue.clear("s1");
  });

  it("未能发送时在当前对话保留编辑稿和附件", async () => {
    const queue = useMessageQueueStore.getState();
    baseProps.onRetrySend.mockRejectedValueOnce(new Error("发送失败"));
    queue.clear("s1");
    setStore({ messages: [{ id: "original", role: "user", complete: true, promptIndex: 0, promptId: "p0",
      attachments: ["/workspace/天气.csv"], parts: [{ kind: "text", text: "原始问题" }] }] });
    render(<ThemeProvider><ChatView {...baseProps} cwd="/workspace" /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
    const editor = screen.getByRole("form", { name: "编辑消息" });
    fireEvent.change(within(editor).getByRole("textbox"), { target: { value: "编辑稿" } });
    fireEvent.click(within(editor).getByRole("button", { name: "发送" }));
    expect(await within(editor).findByRole("alert")).toHaveTextContent("发送失败");
    expect(within(editor).getByRole("textbox")).toHaveValue("编辑稿");
    expect(queue.getQueue("s1")).toEqual([expect.objectContaining({ text: "编辑稿", attachments: ["/workspace/天气.csv"], status: "paused" })]);
    expect(queue.claimNext("s1", "automatic")).toBeNull();
    queue.clear("s1");
  });

  it("原轮次失效时保留编辑框，重试复用同一份编辑稿和历史定位", async () => {
    const queue = useMessageQueueStore.getState();
    queue.clear("s1");
    baseProps.onRetrySend.mockRejectedValueOnce(new Error("该历史轮次已被替换")).mockRejectedValueOnce(new Error("请刷新"));
    setStore({ messages: [{ id: "original", role: "user", complete: true, promptIndex: 0, promptId: "p0",
      parts: [{ kind: "text", text: "原始问题" }] }] });
    render(<ThemeProvider><ChatView {...baseProps} cwd="/workspace" /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
    const editor = screen.getByRole("form", { name: "编辑消息" });
    const field = within(editor).getByRole("textbox");
    fireEvent.change(field, { target: { value: "还在修改的问题" } });
    const submit = within(editor).getByRole("button", { name: "发送" });
    fireEvent.click(submit);
    expect(await within(editor).findByRole("alert")).toHaveTextContent("该历史轮次已被替换");
    expect(field).toHaveValue("还在修改的问题");
    expect(queue.getQueue("s1")).toEqual([expect.objectContaining({ status: "paused", text: "还在修改的问题" })]);
    fireEvent.click(submit);
    expect(await within(editor).findByRole("alert")).toHaveTextContent("请刷新");
    expect(baseProps.onRetrySend.mock.calls[0][0]).toEqual(baseProps.onRetrySend.mock.calls[1][0]);
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(sessionContinue).not.toHaveBeenCalled();
    expect(queue.getQueue("s1")).toHaveLength(1);
    queue.clear("s1");
  });

  it("恢复旧版队列中的历史编辑稿时保留已指定的接续对话", async () => {
    const queue = useMessageQueueStore.getState();
    const child = { sessionId: "resume-edit", cwd: "/workspace", title: "编辑后续任务" };
    queue.clear("s1");
    queue.clear(child.sessionId);
    const destination = { requestId: child.sessionId, targetPromptIndex: 0, sourcePromptId: "p0" };
    const id = queue.enqueue("s1", "离开前保存的编辑稿", [], undefined, "paused", destination);
    vi.mocked(sessionContinue).mockResolvedValueOnce({ session: child, warnings: [] });
    setStore({ messages: [{ id: "original", role: "user", complete: true, promptIndex: 0, promptId: "p0",
      parts: [{ kind: "text", text: "原始问题" }] }] });
    render(<ThemeProvider><ChatView {...baseProps} cwd="/workspace" /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: /待发送 1 条/ }));
    const outbox = screen.getByRole("list", { name: "待发送队列" });
    expect(within(outbox).queryByRole("button", { name: "恢复" })).toBeNull();
    fireEvent.click(within(outbox).getByRole("button", { name: "发送" }));
    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: child.sessionId, displayText: "离开前保存的编辑稿", recoveryQueueItemId: id,
    })));
    expect(sessionContinue).toHaveBeenCalledExactlyOnceWith("s1", "/workspace", { ...destination, beforePrompt: true });
    expect(baseProps.onSend).not.toHaveBeenCalled();
    expect(screen.getByText("原始问题")).toBeVisible();
    expect(queue.getQueue("s1")).toEqual([]);
    queue.clear(child.sessionId);
  });

  it("恢复当前对话中的历史编辑稿时保留原先选择的轮次", async () => {
    const queue = useMessageQueueStore.getState();
    queue.clear("s1");
    const editTarget = { targetPromptIndex: 0, sourcePromptId: "p0" };
    const id = queue.enqueue("s1", "离开前保存的编辑稿", [], undefined, "paused", undefined, editTarget);
    setStore({ messages: [{ id: "original", role: "user", complete: true, promptIndex: 0, promptId: "p0",
      parts: [{ kind: "text", text: "原始问题" }] }] });
    render(<ThemeProvider><ChatView {...baseProps} onForked={undefined} cwd="/workspace" /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: /待发送 1 条/ }));
    const outbox = screen.getByRole("list", { name: "待发送队列" });
    expect(within(outbox).queryByRole("button", { name: "恢复" })).toBeNull();
    fireEvent.click(within(outbox).getByRole("button", { name: "发送" }));
    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: "s1", displayText: "离开前保存的编辑稿", recoveryQueueItemId: id, editTarget,
    })));
    expect(sessionContinue).not.toHaveBeenCalled();
    expect(baseProps.onSend).not.toHaveBeenCalled();
    queue.clear("s1");
  });

  it("缺少历史轮次定位的旧消息不会被当作可替换消息发送", () => {
    renderChat();
    expect(screen.queryByRole("button", { name: "编辑消息" })).toBeNull();
  });

  it("编辑文档提问时在原任务保留文档和选区", async () => {
    const queue = useMessageQueueStore.getState();
    queue.clear("s1");
    const document = { sessionId: "s1", title: "工作计划", path: "/workspace/plan.docx", revision: 2, selectedText: "本周目标" };
    setStore({ messages: [{ id: "original", role: "user", complete: true, promptIndex: 0, promptId: "p0",
      agentText: documentEditPrompt(document, "精简目标"), parts: [{ kind: "text", text: "精简目标" }] }] });
    render(<ThemeProvider><ChatView {...baseProps} cwd="/workspace" /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
    const editor = screen.getByRole("form", { name: "编辑消息" });
    fireEvent.change(within(editor).getByRole("textbox"), { target: { value: "补全本周目标" } });
    const submit = within(editor).getByRole("button", { name: "发送" });
    expect(submit).toHaveAccessibleDescription(/继续修改「工作计划」的选中内容/);
    fireEvent.click(submit);
    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: "s1", displayText: "补全本周目标",
    })));
    expect(queue.getQueue("s1")).toEqual([expect.objectContaining({ documentEdit: document, text: "补全本周目标" })]);
    expect(sessionContinue).not.toHaveBeenCalled();
    expect(rewindExecute).not.toHaveBeenCalled();
    queue.clear("s1");
  });

  it("后台接续失败保留主回复的分支入口，不暴露重跑原问题的操作", () => {
    setStore({ messages: [
      { id: "human", role: "user", complete: true, promptId: "human", promptIndex: 0, parts: [{ kind: "text", text: "排查字体" }] },
      { id: "main", role: "assistant", complete: true, promptId: "human", promptIndex: 0, stopReason: "end_turn", parts: [{ kind: "text", text: "原有结论" }] },
      { id: "wake", role: "assistant", complete: true, promptId: "task-completed-bg", promptIndex: 1, execution: { origin: "background_task", sourceId: "bg" }, stopReason: "error", parts: [{ kind: "thought", text: "核对时模型不可用" }] },
    ] });
    const { container } = renderChat();
    expect(screen.getByLabelText("本次处理说明")).toHaveTextContent("后台结果核对");
    expect(screen.queryByRole("button", { name: /^(重试|重新生成|重新执行)$/ })).toBeNull();
    const original = container.querySelector('[data-msg-id="main"]') as HTMLElement;
    expect(within(original).getByRole("group", { name: "回复操作" })).toHaveClass("msg__actions--latest");
    expect(within(original).getByRole("button", { name: "从这条回复继续" })).toBeEnabled();
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
  });

  it("暂停的空后台轮次继续时发送继续指令，不回溯重发原始请求", async () => {
    setStore({ messages: [
      { id: "human", role: "user", complete: true, promptId: "human", promptIndex: 0, parts: [{ kind: "text", text: "原始请求" }] },
      { id: "wake", role: "assistant", complete: true, promptId: "task-completed-bg", promptIndex: 1, stopReason: "cancelled", parts: [] },
    ], control: { action: "pause", phase: "paused", requestedAt: 1 } });
    renderChat();
    fireEvent.click(screen.getByRole("button", { name: "继续任务" }));
    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("续做原任务", [], undefined, expect.any(String), "task-completed-bg"));
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
  });

  it("恢复后再次续做暂停回合，保留原始请求和本次续做目标", async () => {
    setStore({ messages: [
      { id: "human", role: "user", complete: true, promptId: "original", parts: [{ kind: "text", text: "准备交付" }] },
      { id: "first", role: "assistant", complete: true, promptId: "original", stopReason: "cancelled", parts: [{ kind: "text", text: "已完成第一步" }] },
      { id: "continue", role: "user", complete: true, promptId: "continuation", continuationOf: "original", parts: [{ kind: "text", text: "续做原任务" }] },
      { id: "paused", role: "assistant", complete: true, promptId: "continuation", stopReason: "cancelled", parts: [{ kind: "text", text: "已完成第二步" }] },
      { id: "wake", role: "assistant", complete: true, promptId: "task-completed-other", stopReason: "end_turn", parts: [{ kind: "text", text: "其他任务结果" }] },
    ], control: { action: "pause", phase: "paused", requestedAt: 1, promptId: "continuation" } });
    renderChat();
    fireEvent.click(screen.getByRole("button", { name: "继续任务" }));
    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("续做原任务", [], undefined, expect.stringContaining("本次续做对应的原请求：准备交付"), "continuation"));
    expect(rewindExecute).not.toHaveBeenCalled();
  });

  it("托盘打开待确认任务后展开计划，再次打开仍保留计划面板", async () => {
    setStore({ planApproval: { requestId: "tray-plan", sessionId: "s1", toolCallId: "plan", planContent: "核对资料后生成报告" } });
    const { rerender } = render(<ThemeProvider><ChatView {...baseProps} attentionRequest={1} /></ThemeProvider>);
    await waitFor(() => expect(screen.getByRole("tab", { name: "计划" })).toHaveAttribute("aria-selected", "true"));
    rerender(<ThemeProvider><ChatView {...baseProps} attentionRequest={2} /></ThemeProvider>);
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
    expect(screen.getByRole("tab", { name: "计划" })).toHaveAttribute("aria-selected", "true");
  });

  it("待回复与计划同时出现时只展开一项，切换后保留未提交的回答", () => {
    setStore({ planApproval: { requestId: "pending-plan", sessionId: "s1", toolCallId: "plan" } });
    useQuestionStore.getState().request({
      requestId: "pending-question", sessionId: "s1", toolCallId: "question", mode: "default",
      title: "交付格式", questions: [{ id: "format", question: "要用哪种格式？", options: [], multiSelect: false }],
    });
    try {
      renderChat();
      const selector = screen.getByRole("group", { name: "待处理事项" });
      const question = within(selector).getByRole("button", { name: "待回复" });
      const plan = within(selector).getByRole("button", { name: "待确认计划" });
      expect(question).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByRole("button", { name: "审阅计划" })).toBeNull();
      fireEvent.change(screen.getByRole("textbox", { name: "自定义回答" }), { target: { value: "保留这段草稿" } });
      fireEvent.click(plan);
      expect(plan).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "审阅计划" })).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "自定义回答" })).toBeNull();
      fireEvent.click(question);
      expect(screen.getByRole("textbox", { name: "自定义回答" })).toHaveValue("保留这段草稿");
    } finally {
      act(() => useQuestionStore.getState().clearAll());
    }
  });

  it.each([false, true])("审批通知定位准确并保留答复草稿（通知先到 %s）", async notifyFirst => {
    useQuestionStore.getState().request({
      requestId: "pending-question", sessionId: "s1", toolCallId: "question", mode: "default",
      title: "交付格式", questions: [{ id: "format", question: "要用哪种格式？", options: [], multiSelect: false }],
    });
    const request = (requestId: string) => usePermissionStore.getState().request({
      requestId, sessionId: "s1", toolCallId: requestId, toolKind: "edit", title: "写入报告",
      rawInput: { path: "/project/report.md" }, options: [{ optionId: "allow", kind: "allow", title: "允许一次" }],
    });
    try {
      request("first-permission");
      if (!notifyFirst) request("promoted-permission");
      renderChat();
      const question = screen.getByRole("button", { name: "待回复" });
      fireEvent.click(question);
      fireEvent.change(screen.getByRole("textbox", { name: "自定义回答" }), { target: { value: "未提交的答复" } });
      act(() => { usePermissionStore.getState().promote("promoted-permission", "s1"); });
      if (notifyFirst) {
        expect(question).toHaveAttribute("aria-pressed", "true");
        act(() => request("promoted-permission"));
      }
      const approval = screen.getByRole("region", { name: "操作授权" });
      expect(approval.id).toBe("permission-promoted-permission");
      await waitFor(() => expect(approval).toHaveFocus());
      expect(usePermissionStore.getState().priorityRequestBySession.s1).toBeUndefined();
      expect(screen.getByRole("button", { name: "待审批" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(question);
      expect(screen.getByRole("textbox", { name: "自定义回答" })).toHaveValue("未提交的答复");
    } finally {
      act(() => {
        useQuestionStore.getState().clearAll();
        usePermissionStore.getState().clearAll();
      });
    }
  });

  it("Echo 保留公开进展和回复，隐藏工具记录并保留审批及失败提示", () => {
    setStore({ messages: [{
      id: "answer", role: "assistant", complete: true, startedAt: Date.now(),
      parts: [{ kind: "text", text: "我先查看报告。", phase: "commentary" },
        { kind: "thought", text: "内部过程" },
        { kind: "tool_call", toolCall: { toolCallId: "read-report", kind: "read", title: "读取报告", status: "completed", content: [] } },
        { kind: "text", text: "这是 Echo 的回复" }],
    }, {
      id: "failed", role: "assistant", complete: true, stopReason: "error", agentResult: "网络超时",
      parts: [],
    }] });
    usePermissionStore.getState().request({
      requestId: "echo-permission", sessionId: "s1", toolCallId: "edit-report", toolKind: "edit", title: "写入报告",
      rawInput: { path: "/project/report.md" }, options: [{ optionId: "allow", kind: "allow", title: "允许一次" }],
    });
    try {
      render(<ThemeProvider><ChatView {...baseProps} assistantChat /></ThemeProvider>);
      expect(screen.getByText("这是 Echo 的回复").closest(".assistant-chat__bubble")).toBeVisible();
      expect(screen.getByText("我先查看报告。").closest(".assistant-chat__bubble")).toBeVisible();
      expect(screen.getByText("今天")).toBeVisible();
      expect(screen.queryByRole("group", { name: "回复操作" })).toBeNull();
      expect(screen.queryByText(/用时|执行记录|内部过程/)).toBeNull();
      expect(screen.getByText("连接中断，本轮未能继续")).toBeVisible();
      expect(screen.queryByRole("group", { name: "任务执行设置" })).toBeNull();
      expect(screen.getByRole("button", { name: "语音输入" })).toBeVisible();
      expect(screen.getByRole("region", { name: "操作授权" })).toBeVisible();
    } finally {
      act(() => usePermissionStore.getState().clearAll());
    }
  });

  it("Echo 开场在重新载入的对话最前面，并显示绑定状态", () => {
    const updates = [{ id: "notice", body: "这是一条主动消息", at: "2026-12-20T02:00:00Z", delivery: "desktop" as const }];
    const earlier = [{ id: "earlier", role: "assistant" as const, text: "微信里的旧回复",
      at: Date.parse("2026-12-20T01:00:00Z"), attachments: [] }];
    const view = (connected: boolean) => <ThemeProvider>
      <ChatView {...baseProps} assistantChat assistantUpdates={updates}
        assistantHistory={earlier}
        introduction={<AssistantWelcome name="玉祥" status={connected ? "微信已连接" : undefined} onConnect={() => {}} />} />
    </ThemeProvider>;
    const empty = render(view(false));
    expect(screen.getByRole("button", { name: "连接微信，离开电脑也能接着聊" })).toBeVisible();
    empty.unmount();
    setStore({ messages: [{ id: "saved", role: "user", complete: true, sentAt: Date.parse("2026-12-20T03:00:00Z"),
      parts: [{ kind: "text", text: "重启前发出的内容" }] }] });
    render(view(true));
    const greeting = screen.getByRole("region", { name: "Echo 欢迎消息" });
    const historical = screen.getByText("微信里的旧回复");
    const proactive = screen.getByText("这是一条主动消息");
    const saved = screen.getByText("重启前发出的内容");
    expect(greeting).toHaveTextContent("嗨，我是玉祥。今天想做什么？");
    expect(greeting).toHaveTextContent("微信已连接");
    expect(greeting.compareDocumentPosition(historical) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(historical.compareDocumentPosition(proactive) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(proactive.compareDocumentPosition(saved) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("Echo 只保留一层页头，绑定更新时不显示切换会话的入口", () => {
    const view = (connected: boolean) => <ThemeProvider>
      <ChatView {...baseProps} assistantChat title="玉祥"
        introduction={<AssistantWelcome name="玉祥" status={connected ? "微信已连接" : undefined} onConnect={() => {}} />} />
    </ThemeProvider>;
    const { container, rerender } = render(view(false));
    const header = container.querySelector(".chatview__main > header");
    expect(header).toHaveTextContent("玉祥");
    rerender(view(true));
    expect([...container.querySelectorAll(".chatview__main > header")]).toEqual([header]);
    expect(screen.queryByRole("button", { name: /微信同步对话|桌面对话/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "历史会话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新对话" })).toBeNull();
  });

  it("目录不可用时保留原回复，并禁用全部消息级重试", () => {
    workspaceMock.missing = true;
    setStore({messages:[
      {id:"u1",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"生成报告"}]},
      {id:"a1",role:"assistant",complete:true,stopReason:"end_turn",parts:[{kind:"text",text:"原有报告"}]},
    ]});
    renderChat();
    const retry = screen.getByRole("button", {name:"重新生成"});
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute("title", expect.stringContaining("恢复本任务的工作目录"));
    fireEvent.click(retry);
    expect(baseProps.onPrepareRetry).not.toHaveBeenCalled();
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(storeState.discardMessagesFrom).not.toHaveBeenCalled();
    expect(screen.getByText("原有报告")).toBeVisible();
  });

  it("目录不可用时不能通过暂停状态栏绕过发送限制，恢复后可继续", async () => {
    workspaceMock.missing = true;
    setStore({control:{action:"pause",phase:"paused",requestedAt:1}});
    const view = renderChat();
    const resume = screen.getByRole("button", {name:"继续任务"});
    expect(resume).toBeDisabled();
    fireEvent.click(resume);
    expect(baseProps.onSend).not.toHaveBeenCalled();
    workspaceMock.missing = false;
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("续做原任务", [], undefined, expect.any(String), undefined));
  });

  it("等待可恢复位置时目录失效，不再回退历史", async () => {
    let finish!: (points: import("@/lib/types").RewindPoint[]) => void;
    vi.mocked(rewindPoints).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    setStore({messages:[
      {id:"u1",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"生成报告"}]},
      {id:"a1",role:"assistant",complete:true,parts:[{kind:"text",text:"原有报告"}]},
    ]});
    const view = renderChat();
    fireEvent.click(screen.getByRole("button", {name:"重新生成"}));
    await waitFor(() => expect(rewindPoints).toHaveBeenCalledOnce());
    workspaceMock.missing = true;
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    await act(async () => finish([{promptIndex:0,promptPreview:"生成报告"}]));
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(screen.getByText("原有报告")).toBeVisible();
  });

  it("工作目录失效会撤销已打开的重新执行确认", async () => {
    setStore({messages:[
      {id:"u1",role:"user",complete:true,parts:[{kind:"text",text:"生成报告"}]},
      {id:"a1",role:"assistant",complete:true,parts:[{kind:"tool_call",toolCall:{toolCallId:"tool",title:"生成报告",kind:"execute",status:"completed",content:[]}}]},
    ]});
    const view = renderChat();
    fireEvent.click(screen.getByRole("button", {name:"重新执行"}));
    expect(screen.getByRole("alertdialog", {name:"重新执行本轮任务？"})).toBeVisible();
    workspaceMock.missing = true;
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    await waitFor(() => expect(screen.queryByRole("alertdialog", {name:"重新执行本轮任务？"})).toBeNull());
    expect(rewindExecute).not.toHaveBeenCalled();
  });

  it("有草稿时通过输入区停止，保留输入并阻止重复操作", async () => {
    let finish!: (accepted: boolean) => void;
    baseProps.onCancel.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    setStore({streaming:true,streamingMessageId:"a1"});
    renderChat();
    fireEvent.change(screen.getByRole("textbox"), {target:{value:"保留补充要求"}});
    expect(screen.queryByRole("button", {name:"发送选项"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name:"停止任务"}));
    expect(baseProps.onCancel).toHaveBeenCalledExactlyOnceWith("stop");
    expect(screen.getByRole("button", {name:"加入队列"})).toBeDisabled();
    expect(screen.getByRole("button", {name:"正在停止"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name:"正在停止"}));
    expect(baseProps.onCancel).toHaveBeenCalledOnce();
    await act(async () => finish(false));
    expect(screen.getByRole("button", {name:"加入队列"})).toBeEnabled();
    expect(screen.getByRole("textbox")).toHaveValue("保留补充要求");
    expect(baseProps.onSend).not.toHaveBeenCalled();
  });

  it("有草稿时停止和入队都在输入区，顶部菜单不重复提供停止", async () => {
    setStore({ streaming: true, streamingMessageId: "a1", messages: [
      ...storeState.messages,
      { id: "a1", role: "assistant", complete: false, startedAt: Date.now(), parts: [] },
    ] });
    const { container } = renderChat();
    expect(within(container.querySelector<HTMLElement>(".session-header")!).queryByRole("status")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(/正在请求模型|正在等待模型响应/);
    expect(screen.queryByText("正在执行，可继续补充要求")).toBeNull();
    expect(screen.queryByRole("group", { name: "当前轮次执行控制" })).toBeNull();
    expect(screen.queryByRole("button", { name: "暂停" })).toBeNull();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "停止任务" })).toHaveLength(1);
    const input = container.querySelector(".echo-composer__input")!;
    fireEvent.change(input, { target: { value: "请补充出处" } });
    expect(screen.getAllByRole("button", { name: "停止任务" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "加入队列" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "任务操作" }));
    expect(screen.queryByRole("menuitem", { name: /停止/ })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    await waitFor(() => expect(baseProps.onCancel).toHaveBeenCalledExactlyOnceWith("stop"));
    expect(baseProps.onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("请补充出处");
  });

  it("生成回复期间页头保持简洁，计划确认与错误提醒仍能随状态切换显示", async () => {
    const message = { id: "a1", role: "assistant", complete: false, parts: [{ kind: "text", text: "正在整理资料" }] };
    setStore({ streaming: true, streamingMessageId: message.id, messages: [...storeState.messages, message] });
    const { container, rerender } = renderChat();
    const header = () => within(container.querySelector<HTMLElement>(".session-header")!);
    expect(header().queryByRole("status")).toBeNull();
    expect(screen.getByText("正在整理资料")).toBeVisible();
    expect(screen.getByRole("button", { name: "停止任务" })).toBeEnabled();

    setStore({ planApproval: { requestId: "plan-confirm", sessionId: "s1", toolCallId: "plan" } });
    await act(async () => { rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>); });
    expect(header().queryByRole("status")).toBeNull();
    expect(screen.getByText("待确认计划")).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "审阅计划" })); });
    expect(screen.getByRole("tab", { name: "计划" })).toHaveAttribute("aria-selected", "true");

    setStore({ planApproval: undefined });
    await act(async () => { rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>); });
    expect(header().queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "停止任务" })).toBeEnabled();

    setStore({ streaming: false, streamingMessageId: null, error: "模型连接中断" });
    await act(async () => { rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>); });
    expect(header().queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("模型连接中断");
  });

  it("同一轮的结束事件和错误事件只在回复附近提示一次，展开不新增警报", () => {
    setStore({ messages: [...storeState.messages, { id: "failed-inline", promptId: "failed-prompt", role: "assistant", complete: true,
      stopReason: "error", agentResult: "upstream connection lost", parts: [{ kind: "text", text: "保留的阶段结果" }] }],
      error: "upstream connection lost", runtimeErrorContext: {sessionId:"s1",promptId:"failed-prompt"} });
    const { container } = renderChat();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("连接中断");
    expect(container.querySelector(".chatview__error-banner")).toBeNull();
    expect(container.querySelector(".session-header [role=status]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
    expect(screen.getByText("upstream connection lost")).toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it.each(["加载历史失败", "停止任务失败"])("旧轮次失败后新发生的%s保持独立可见", detail => {
    setStore({messages:[{id:"previous",role:"assistant",promptId:"old",complete:true,stopReason:"rate_limit",agentResult:"rate limit exceeded",parts:[{kind:"text",text:"保留的结果"}]}],
      streaming:false, error:detail,runtimeErrorContext:null});
    const {container} = renderChat();
    expect(container.querySelector(".chatview__error-banner")).toHaveTextContent(detail);
    fireEvent.click(screen.getByRole("button",{name:"查看详情"}));
    expect(screen.getByText("rate limit exceeded")).toBeVisible();
  });

  it("旧记录中与终止结果完全一致的错误也只在对应回复提示", () => {
    setStore({ messages: [{ id: "legacy-error", role: "assistant", complete: true, stopReason: "error",
      agentResult: "连接已中断", parts: [] }], streaming: false, error: "连接已中断", runtimeErrorContext: null });
    const { container } = renderChat();
    expect(container.querySelector(".chatview__error-banner")).toBeNull();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByText("连接中断，本轮未能继续")).toHaveLength(1);
  });

  it("不将其他会话或旧轮次的运行时错误并入当前回复", () => {
    setStore({messages:[{id:"current",role:"assistant",promptId:"new",complete:true,stopReason:"error",agentResult:"new failure",parts:[]}],
      error:"old failure",runtimeErrorContext:{sessionId:"s1",promptId:"old"}});
    const {container}=renderChat();
    expect(container.querySelector(".chatview__error-banner")).toHaveTextContent("old failure");
  });

  it("发送回执不明保留当前草稿与原记录，不提供自动重放入口", () => {
    setStore({ messages: [...storeState.messages, { id: "delivery-followup", role: "assistant", complete: true,
      stopReason: "end_turn", parts: [{ kind: "tool_call", toolCall: { toolCallId: "send-result-unknown",
        kind: "send_message", title: "发送结果", status: "in_progress", content: [] } }, { kind: "text", text: "阶段结果" }] }] });
    renderChat();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "尚未发送的补充要求" } });
    expect(screen.queryByRole("button", { name: /检查并继续|重新执行|重试/ })).toBeNull();
    expect(baseProps.onSend).not.toHaveBeenCalled();
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("尚未发送的补充要求");
    expect(screen.getByText("阶段结果")).toBeVisible();
  });

  it.each(["completed", "stopped", "switched"])("点击入队前状态变为 %s 时不会留下无人续发的队列消息", async state => {
    setStore({streaming:true,streamingMessageId:"a1"});
    useMessageQueueStore.getState().clear("s1");
    renderChat();
    fireEvent.change(screen.getByRole("textbox"),{target:{value:"最新补充"}});
    if (state === "completed") baseProps.onSend.mockImplementationOnce((_text, _attachments, queueItemId) => {
      const queue = useMessageQueueStore.getState();
      expect(queue.claimById("s1", queueItemId, "follow-up")?.text).toBe("最新补充");
      queue.settleSending("s1", "consume", "follow-up");
      return true;
    });
    setStore({streaming:false,streamingMessageId:null,
      ...(state === "stopped" ? {control:{action:"stop",phase:"stopped",requestedAt:1}} : {}),
      ...(state === "switched" ? {sessionId:"s2"} : {}),
    });
    fireEvent.click(screen.getByRole("button",{name:"加入队列"}));
    await act(async () => {});
    expect(useMessageQueueStore.getState().getQueue("s1")).toHaveLength(0);
    if (state === "completed") {
      expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("最新补充",[],expect.any(String));
      expect(screen.getByRole("textbox")).toHaveValue("");
    } else if (state === "stopped") {
      expect(baseProps.onSend).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toHaveValue("最新补充");
    } else {
      expect(baseProps.onSend).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toHaveValue("");
    }
  });

  it("已打开计划清空后仍保留真实编辑器和新增草稿，收起后可重开", () => {
    setStore({ plan: { entries: [{ content: "最后一步", priority: "medium", status: "pending" }] }, transcripts: { s1: { planRevisionDirty: false } } });
    const { rerender } = renderChat();
    workspaceItem("执行计划");
    fireEvent.change(screen.getByRole("textbox", { name: "新增步骤" }), { target: { value: "保留待确认的新增草稿" } });
    setStore({ plan: { entries: [] }, planRevisionDirty: true, transcripts: { s1: { planRevisionDirty: true } } });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    expect(screen.getByRole("textbox", { name: "新增步骤" })).toHaveValue("保留待确认的新增草稿");
    fireEvent.click(screen.getByRole("button", { name: "收起任务进度" }));
    expect(screen.queryByRole("textbox", { name: "新增步骤" })).not.toBeInTheDocument();
    workspaceItem("执行计划");
    expect(screen.getByRole("textbox", { name: "新增步骤" })).toHaveValue("保留待确认的新增草稿");
    workspaceItem("网页预览");
    workspaceItem("执行计划");
    expect(screen.getByRole("textbox", { name: "新增步骤" })).toHaveValue("保留待确认的新增草稿");
  });

  it("普通计划不会在会话页头或输入框旁重复展示，工作区仍可编辑计划", () => {
    setStore({plan:{entries:[{content:"已完成步骤",priority:"medium",status:"completed"},{content:"下一步",priority:"medium",status:"pending"}]}});
    renderChat();
    expect(screen.queryByRole("button", { name: /查看(执行)?计划/ })).toBeNull();
    expect(screen.queryByText("计划 1/2")).toBeNull();
    workspaceItem("执行计划");
    expect(screen.getByRole("tab",{name:"计划"})).toHaveAttribute("aria-selected","true");
    fireEvent.click(screen.getByRole("button", { name: "收起任务进度" }));
    expect(screen.queryByRole("tab",{name:"计划"})).toBeNull();
  });

  it("CORE19 真实 ACP flat plan 经生产 store 后显示可打开的计划入口", async () => {
    const actual = await vi.importActual<typeof import("@/stores/session-store")>("@/stores/session-store");
    actual.useSessionStore.setState({ sessionId: null, transcripts: {}, plan: null });
    const productionStore = actual.useSessionStore.getState();
    productionStore.setSession("s1");
    productionStore.applyUpdate({
      sessionUpdate: "plan",
      entries: [
        { content: "批准后保存实际成果", priority: "medium", status: "pending" },
        { content: "核对成果内容", priority: "high", status: "pending" },
      ],
      __sessionId: "s1",
    } as never);
    setStore({ plan: actual.useSessionStore.getState().plan });
    renderChat();
    workspaceItem("执行计划");
    expect(screen.getByText("批准后保存实际成果")).toBeInTheDocument();
    expect(screen.getByText("核对成果内容")).toBeInTheDocument();
  });

  afterEach(() => {
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("普通对话只呈现统一头部，工作视图与会话操作通过分组入口访问", () => {
    const { container } = renderChat();
    expect(container.querySelectorAll(".session-header")).toHaveLength(1);
    expect(container.querySelector(".chatview__utility-actions")).toBeNull();
    sessionItem("查找当前会话");
    expect(screen.getByRole("textbox", {name:"查找"})).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "子代理" })).toBeNull();
    workspaceItem("文件变更");
    expect(container.querySelector(".file-changes")).toBeInTheDocument();
    expect(container.querySelector(".rewind-bar")).toBeNull();
  });

  it("没有变更块的文件改写在汇总和文件行上标为约数", () => {
    setStore({ messages: [{ id: "a1", role: "assistant", complete: true, parts: [{
      kind: "tool_call",
      toolCall: {
        toolCallId: "edit", kind: "edit", title: "改写", status: "completed",
        content: [{ type: "diff", diff: { path: "report.md", old: "保留\n修改前", new: "保留\n修改后" } }],
      },
    }] }] });
    renderChat();
    workspaceItem("文件变更");
    const changes = screen.getByRole("region", { name: "文件变更" });
    expect(changes.querySelector(".file-changes__summary")).toHaveTextContent(/1 个文件 · 约 \+2 -2/);
    expect(changes.querySelector(".file-changes__stats")).toHaveTextContent(/约 \+2-2/);
  });

  it.each(["变更", "运行"])("跨会话关闭%s面板不会恢复旧会话的位置或停止跟随", (label) => {
    if (label === "运行") {
      for (const sessionId of ["s1", "s2"]) {
        useSubagentStore.getState().applyEvent({ sessionId, phase: "spawned", subagentId: `child-${sessionId}`,
          description: "检查工作进度", status: "running" });
      }
    }
    const { container, rerender } = renderChat();
    const viewport = container.querySelector<HTMLElement>(".chatview__scroll")!;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    // User reads an older message in session A before opening the panel.
    viewport.scrollTop = 600;
    fireEvent.wheel(viewport, { deltaY: -1 });
    fireEvent.scroll(viewport);
    workspaceItem(label === "运行" ? "运行与协作" : "文件变更");
    setStore({ sessionId: "s2", messages: [...storeState.messages] });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    expect(viewport.scrollTop).toBe(1600);
    expect(screen.queryByRole("region", { name: "任务进度" })).toBeNull();
    workspaceItem(label === "运行" ? "运行与协作" : "文件变更");
    fireEvent.click(screen.getByRole("button", { name: label === "运行" ? "收起任务进度" : "收起工作区" }));
    fireEvent.scroll(viewport);
    expect(viewport.scrollTop).toBe(1600);
    expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull();
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 2200 });
    setStore({ messages: [...storeState.messages], streaming: true });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    expect(viewport.scrollTop).toBe(1800);
  });

  it("上滚离底部超过 120px 才显示回到最新消息，滚回阈值内即隐藏", () => {
    const { container, rerender } = renderChat();
    const viewport = container.querySelector<HTMLElement>(".chatview__scroll")!;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    const jump = () => screen.queryByRole("button", { name: "回到最新消息" });
    viewport.scrollTop = 600;
    fireEvent.wheel(viewport, { deltaY: -12 });
    expect(jump()).toBeNull();
    viewport.scrollTop = 480;
    fireEvent.scroll(viewport);
    expect(jump()).toBeNull();
    viewport.scrollTop = 479;
    fireEvent.scroll(viewport);
    expect(jump()).toBeVisible();
    viewport.scrollTop = 490;
    fireEvent.scroll(viewport);
    expect(jump()).toBeNull();

    // 新内容增长时保留阅读位置，距离超过阈值后重新显示。
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1100 });
    setStore({ messages: [...storeState.messages], streaming: true });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    expect(viewport.scrollTop).toBe(490);
    fireEvent.click(jump()!);
    expect(viewport.scrollTop).toBe(700);
    expect(jump()).toBeNull();
  });

  it("在同一会话关闭面板会恢复历史阅读位置", () => {
    const { container } = renderChat();
    const viewport = container.querySelector<HTMLElement>(".chatview__scroll")!;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    viewport.scrollTop = 600;
    fireEvent.wheel(viewport, { deltaY: -1 });
    fireEvent.scroll(viewport);
    workspaceItem("文件变更");
    expect(viewport.scrollTop).toBe(600);
    fireEvent.click(screen.getByRole("button", {name: "收起工作区"}));
    expect(viewport.scrollTop).toBe(600);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeInTheDocument();
  });

  it("从子代理返回后恢复展开条目和原阅读位置", async () => {
    useSubagentStore.getState().applyEvent({ sessionId: "s1", phase: "finished", subagentId: "child",
      childSessionId: "child", description: "核验任务", status: "completed" });
    let rowTop = 150;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("session-task-progress__body")) return { top: 50 } as DOMRect;
      if (this.classList.contains("subagent-panel__row")) return { top: rowTop } as DOMRect;
      return originalRect.call(this);
    });
    try {
      const openChild = vi.fn();
      const props = { ...baseProps, cwd: "/workspace", onOpenSubagentSession: openChild };
      const { container, rerender } = render(<ThemeProvider><ChatView {...props} /></ThemeProvider>);
      const viewport = container.querySelector<HTMLElement>(".chatview__scroll")!;
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
      workspaceItem("运行与协作");
      fireEvent.click(screen.getByRole("button", { name: /核验任务/ }));
      const detailsViewport = container.querySelector<HTMLElement>(".session-task-progress__body")!;
      detailsViewport.scrollTop = 350;
      fireEvent.click(screen.getByRole("button", { name: "打开完整工作记录" }));
      expect(openChild).toHaveBeenCalledWith("child", "/workspace", {
        parentSessionId: "s1", parentCwd: "/workspace", subagentKey: "child", scrollTop: 350, rowOffset: 100,
      });

      setStore({ sessionId: "child" });
      rerender(<ThemeProvider><ChatView {...props} /></ThemeProvider>);
      rowTop = 250;
      setStore({ sessionId: "s1" });
      const restorePoint = { parentSessionId: "s1", parentCwd: "/workspace", childSessionId: "child",
        subagentKey: "child", scrollTop: 350, rowOffset: 100, sequence: 1 };
      rerender(<ThemeProvider><ChatView {...props} subagentScrollRestore={restorePoint} /></ThemeProvider>);
      await waitFor(() => expect(screen.getByRole("button", { name: /核验任务/ })).toHaveAttribute("aria-expanded", "true"));
      await waitFor(() => expect(container.querySelector<HTMLElement>(".session-task-progress__body")!.scrollTop).toBe(450));
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("已有任务通过普通发送入口提交网页操作请求", async () => {
    renderChat();

    const request = "请打开 https://example.com 并查看网页标题";
    fireEvent.change(screen.getByRole("textbox"), { target: { value: request } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith(request, []));
    expect(setAgentMode).not.toHaveBeenCalled();
  });

  it("查询变化后首个真实命中立即定位，后续导航平滑滚动", async () => {
    setStore({
      messages: [{
        id: "a-find",
        role: "assistant",
        complete: true,
        parts: [{ kind: "text", text: "第一只鸟，第二只鸟" }],
      }],
    });
    renderChat();
    sessionItem("查找当前会话");
    fireEvent.change(screen.getByRole("textbox", { name: "查找" }), {
      target: { value: "鸟" },
    });

    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        behavior: "auto",
        block: "center",
      });
    });
    scrollIntoViewMock.mockClear();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "查找" }), { key: "Enter" });
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "center",
      });
    });
  });

  it("从会话轮次导航跳转时暂停自动跟随，并可回到最新消息", async () => {
    setStore({
      messages: [
        { id: "u1", role: "user", complete: true, parts: [{ kind: "text", text: "最初的问题" }] },
        { id: "a1", role: "assistant", complete: true, parts: [{ kind: "text", text: "已回答" }] },
        { id: "u2", role: "user", complete: true, parts: [{ kind: "text", text: "后来的问题" }] },
        { id: "a2", role: "assistant", complete: false, parts: [{ kind: "text", text: "正在回答" }] },
      ],
      streaming: true,
      streamingMessageId: "a2",
    });
    renderChat();

    const navigation = within(screen.getByRole("navigation", { name: "当前会话轮次导航" }));
    fireEvent.click(navigation.getByRole("button", { name: /最初的问题/ }));
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(screen.getByText("最初的问题").closest("[data-msg-id]")).toHaveClass("msg-wrap--jump-target");
    const jumpButton = screen.getByRole("button", { name: "回到最新消息" });
    fireEvent.click(jumpButton);
    await waitFor(() => expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull());
  });

  it.each([true, false])("浏览历史时主动发送，受理结果为 %s", async (accepted) => {
    let resolveSend!: (value: boolean) => void;
    baseProps.onSend.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveSend = resolve; }));
    setStore({ messages: [
      { id: "u1", role: "user", complete: true, parts: [{ kind: "text", text: "hi" }] },
      { id: "a1", role: "assistant", complete: true, parts: [{ kind: "text", text: "hello" }] },
      { id: "u2", role: "user", complete: true, parts: [{ kind: "text", text: "接着聊" }] },
    ] });
    renderChat();
    fireEvent.click(within(screen.getByRole("navigation", { name: "当前会话轮次导航" })).getByRole("button", { name: /hi/ }));
    const jumpButton = screen.getByRole("button", { name: "回到最新消息" });
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(input, { target: { value: "继续查询" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(baseProps.onSend).toHaveBeenCalledWith("继续查询", []);
    expect(jumpButton).toBeVisible();
    await act(async () => resolveSend(accepted));
    expect(input).toHaveValue(accepted ? "" : "继续查询");
    expect(jumpButton.isConnected).toBe(!accepted);
  });

  it("切换会话后不会恢复已删除的历史提问入口", async () => {
    const { rerender } = renderChat();
    fireEvent.click(screen.getByRole("button", { name: "任务操作" }));
    expect(screen.queryByRole("menuitem", { name: "历史提问" })).toBeNull();

    setStore({
      sessionId: "s2",
      messages: [{ id: "u-next", role: "user", complete: true, parts: [{ kind: "text", text: "新会话的问题" }] }],
    });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "任务操作" }));
    expect(screen.queryByRole("menuitem", { name: "历史提问" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "历史提问" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "查找当前会话" })).toBeVisible());
  });

  it("只有运行时目标事件能显示目标栏，暂停目标不会变成普通续做", async () => {
    const goal = { id: "g1", promptId:"gp", status: "active", objective: "整理资料" };
    setStore({ streaming: true, streamingMessageId: "a1",
      messages: [{ id: "a1", role: "assistant", promptId: "gp", complete: false, parts: [] }],
      transcripts: { s1: { goal, planRevisionDirty: false } } });
    const view = renderChat();
    fireEvent.click(screen.getByRole("button", {name:"暂停目标"}));
    await waitFor(() => expect(baseProps.onCancel).toHaveBeenCalledExactlyOnceWith("pause", "gp"));
    setStore({streaming:false, streamingMessageId:null, control:{action:"pause",phase:"paused",promptId:"gp",requestedAt:1},
      transcripts:{s1:{planRevisionDirty:false, goal:{...goal,status:"user_paused"}}}});
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    expect(screen.queryByRole("button", { name: "继续任务" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "恢复目标" }));
    expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("/goal resume", [], undefined, undefined, undefined, "g1");
  });

  it("已有暂停目标不隐藏无关任务的继续入口", () => {
    setStore({streaming:false, streamingMessageId:null, control:{action:"pause",phase:"paused",promptId:"p",requestedAt:1},
      messages:[{id:"a1",role:"assistant",promptId:"p",complete:true,parts:[]}],
      transcripts:{s1:{planRevisionDirty:false, goal:{id:"g1",promptId:"gp",objective:"整理资料",status:"user_paused"}}}});
    renderChat();
    expect(screen.getByRole("button",{name:"继续任务"})).toBeInTheDocument();
    expect(screen.getByRole("button",{name:"恢复目标"})).toBeDisabled();
  });

  it("普通回合正在执行时，目标按钮不会取消该回合", () => {
    setStore({ streaming: true, streamingMessageId: "a1",
      messages: [{ id: "a1", role: "assistant", promptId: "ordinary", complete: false, parts: [] }],
      transcripts: { s1: { planRevisionDirty: false, goal: { id: "g1", promptId: "gp", status: "active", objective: "整理资料" } } } });
    renderChat();
    expect(screen.getByRole("button", { name: "暂停目标" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "停止任务" })).toBeEnabled();
    expect(baseProps.onCancel).not.toHaveBeenCalled();
  });

  it("只读工具中断后从原任务安全续做", async () => {
    setStore({ messages: [
      { id: "u1", role: "user", promptId: "p-read", complete: true, parts: [{kind:"text", text:"逐行核对表格"}] },
      { id: "a1", role: "assistant", promptId: "p-read", complete: true, stopReason: "error", parts: [
        { kind: "tool_call", toolCall: {toolCallId: "read", title: "读取表格", kind: "read_file", status: "completed", content: []} },
      ] },
    ] });
    renderChat();
    fireEvent.click(screen.getByRole("button", { name: "从已保存进度继续" }));
    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith(
      "续做原任务", [], undefined, expect.stringContaining("避免重复执行"), "p-read",
    ));
  });

  it("运行中输入暂停指令走可信取消路径，不发送模型消息", async () => {
    setStore({ streaming: true, streamingMessageId: "a1" });
    renderChat();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, {target:{value:"/pause"}});
    fireEvent.keyDown(input, {key:"Enter"});
    await waitFor(() => expect(baseProps.onCancel).toHaveBeenCalledExactlyOnceWith("pause"));
    expect(baseProps.onSend).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().getQueue("s1")).toHaveLength(0);
  });

  it("流式时复制历史消息会暂停自动跟随，可手动回到最新", async () => {
    setStore({ streaming: true, streamingMessageId: "a1" });
    renderChat();

    fireEvent.pointerDown(screen.getByRole("button", { name: "复制" }));

    const jumpButton = await screen.findByRole("button", {
      name: "回到最新消息",
    });
    fireEvent.click(jumpButton);
    await waitFor(() => {
      expect(screen.queryByRole("button", {
        name: "回到最新消息",
      })).toBeNull();
    });
  });

  it("暂停后保留输入框，通过自然语言继续，无双重恢复入口", async () => {
    setStore({ streaming: true, streamingMessageId: "a1" });
    const { rerender } = renderChat();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, {target:{value:"/pause"}});
    fireEvent.keyDown(input, {key:"Enter"});
    await waitFor(() => expect(baseProps.onCancel).toHaveBeenCalledWith("pause"));
    setStore({
      streaming: false,
      streamingMessageId: null,
      control: { action: "pause", phase: "paused", requestedAt: 1 },
    });
    rerender(
      <ThemeProvider>
        <ChatView {...baseProps} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText("任务已暂停，可继续执行")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "恢复" })).toBeNull();
    expect(screen.getByRole("textbox")).toBeEnabled();
    expect(screen.queryByRole("button", { name: "恢复并继续" })).toBeNull();
  });

  it("普通暂停的继续通过可信发送且不消耗未发送草稿，等待时不能双发", async () => {
    let accepted!: (value: boolean) => void;
    baseProps.onSend.mockImplementationOnce(() => new Promise<boolean>(resolve => { accepted = resolve; }));
    setStore({control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    const input = screen.getByRole("textbox");
    fireEvent.change(input,{target:{value:"尚未发送的补充要求"}});
    const resume = screen.getByRole("button", {name:"继续任务"});
    fireEvent.click(resume); fireEvent.click(resume);
    expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("续做原任务", [], undefined, expect.any(String), undefined);
    expect(input).toHaveValue("尚未发送的补充要求");
    await act(async()=>accepted(false));
    expect(screen.getByRole("button",{name:"继续任务"})).toBeEnabled();
    expect(input).toHaveValue("尚未发送的补充要求");
    expect(baseProps.onToast).toHaveBeenCalledWith("暂时无法继续，请检查当前任务状态后重试");
    expect(automationResume).not.toHaveBeenCalled();
  });

  it("输出前暂停后继续会恢复原始请求和附件，不向空历史只发送继续", async () => {
    setStore({
      messages: [
        {id:"u-empty",role:"user",complete:true,promptIndex:0,
          agentText:"<project-context>original</project-context>\n只回复 ORIGINAL_GOAL",
          attachments:["/workspace/selected-input.txt"],
          parts:[{kind:"text",text:"只回复 ORIGINAL_GOAL"}]},
        {id:"a-empty",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
      ],
      control:{action:"pause",phase:"paused",requestedAt:1},
    });
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith({
      sessionId:"s1", displayText:"只回复 ORIGINAL_GOAL",
      promptText:"<project-context>original</project-context>\n只回复 ORIGINAL_GOAL",
      attachments:["/workspace/selected-input.txt"], kind:"retry",
    }));
    expect(baseProps.onPrepareRetry).toHaveBeenCalledExactlyOnceWith("s1");
    expect(baseProps.onSend).not.toHaveBeenCalled();
  });

  it.each([
    {parts:[{kind:"text",text:"已经完成部分内容"}]},
    {parts:[{kind:"thought",text:"已经取得本轮上下文"}]},
    {parts:[{kind:"tool_call",toolCall:{toolCallId:"write-once",title:"Write file",kind:"edit",status:"completed",content:[]}}]},
  ])("有文本、思考或工具进展的暂停只继续，不重放已经执行的请求 %j", async ({parts}) => {
    setStore({messages:[
      {id:"u-progress",role:"user",complete:true,parts:[{kind:"text",text:"只执行一次写入"}]},
      {id:"a-progress",role:"assistant",complete:true,stopReason:"cancelled",parts},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("续做原任务", [], undefined, expect.any(String), undefined));
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
    expect(rewindExecute).not.toHaveBeenCalled();
  });

  it.each([undefined, 1])("已有历史但本轮未持久化时，只重发本轮原题并保留旧历史：%s", async (promptIndex) => {
    vi.mocked(rewindPoints).mockResolvedValue([{promptIndex:0,promptPreview:"旧请求",toolNames:["write_file"]}]);
    vi.mocked(rewindExecute).mockResolvedValue({targetPromptIndex:0,promptText:"旧请求"});
    setStore({messages:[
      {id:"old-user",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"旧请求"}]},
      {id:"old-answer",role:"assistant",complete:true,parts:[{kind:"text",text:"旧回复必须保留"}]},
      {id:"new-user",role:"user",complete:true,promptIndex,agentText:"<context>本轮上下文</context>\n新请求",attachments:["/workspace/本轮.txt"],parts:[{kind:"text",text:"新请求"}]},
      {id:"new-answer",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith({
      sessionId:"s1",displayText:"新请求",promptText:"<context>本轮上下文</context>\n新请求",attachments:["/workspace/本轮.txt"],kind:"retry",
    }));
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(storeState.discardMessagesFrom).toHaveBeenCalledExactlyOnceWith("s1", "new-user");
    expect(screen.getByText("旧回复必须保留")).toBeInTheDocument();
  });

  it("已持久化的空取消轮次只回溯本轮，保留原始模型提示", async () => {
    vi.mocked(rewindPoints).mockResolvedValue([{promptIndex:0}, {promptIndex:1}]);
    vi.mocked(rewindExecute).mockResolvedValue({targetPromptIndex:1,promptText:"本轮原始模型提示"});
    setStore({messages:[
      {id:"old-user",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"旧请求"}]},
      {id:"new-user",role:"user",complete:true,promptIndex:1,parts:[{kind:"text",text:"新请求"}]},
      {id:"new-answer",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(rewindExecute).toHaveBeenCalledExactlyOnceWith("s1", 1, "conversation_only", true));
    expect(baseProps.onRetrySend).toHaveBeenCalledWith({sessionId:"s1",displayText:"新请求",promptText:"本轮原始模型提示",attachments:[],kind:"retry"});
    expect(storeState.discardMessagesFrom).not.toHaveBeenCalled();
  });

  it("隐藏的中间轮次不阻塞尚未持久化的新请求恢复", async () => {
    vi.mocked(rewindPoints).mockResolvedValue([0,1,2,3].map(promptIndex => ({promptIndex})));
    setStore({messages:[
      {id:"previous-user",role:"user",complete:true,promptIndex:3,parts:[{kind:"text",text:"最近的已入模请求"}]},
      {id:"new-user",role:"user",complete:true,parts:[{kind:"text",text:"未入模的新请求"}]},
      {id:"new-answer",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledWith(expect.objectContaining({promptText:"未入模的新请求"})));
    expect(rewindExecute).not.toHaveBeenCalled();
  });

  it("准备恢复期间保留可编辑草稿，同时阻止新发送和队列发送竞争历史", async () => {
    let finish!: (points: import("@/lib/types").RewindPoint[]) => void;
    vi.mocked(rewindPoints).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    setStore({messages:[
      {id:"u-paused",role:"user",complete:true,parts:[{kind:"text",text:"恢复本轮"}]},
      {id:"a-paused",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    useMessageQueueStore.getState().enqueue("s1","待发送",[]);
    try {
      renderChat();
      const input = screen.getByRole("textbox");
      fireEvent.change(input,{target:{value:"未发送的新草稿"}});
      fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
      await waitFor(() => expect(rewindPoints).toHaveBeenCalledOnce());
      expect(input).toBeEnabled();
      expect(input).toHaveValue("未发送的新草稿");
      fireEvent.click(screen.getByRole("button", { name: /^待发送 \d+ 条/ }));
      expect(within(screen.getByRole("list",{name:"待发送队列"})).getByRole("button",{name:"立即发送"})).toBeDisabled();
      fireEvent.keyDown(input,{key:"Enter",code:"Enter"});
      expect(baseProps.onSend).not.toHaveBeenCalled();
      await act(async () => finish([]));
      expect(baseProps.onRetrySend).toHaveBeenCalledExactlyOnceWith({sessionId:"s1",displayText:"恢复本轮",promptText:"恢复本轮",attachments:[],kind:"retry"});
      expect(input).toHaveValue("未发送的新草稿");
    } finally { act(() => useMessageQueueStore.getState().clear("s1")); }
  });

  it("尚未绑定会话的新任务仍能发送首条消息", async () => {
    setStore({sessionId:null,messages:[],control:undefined});
    renderChat();
    const input = screen.getByRole("textbox");
    fireEvent.change(input,{target:{value:"新任务请求"}});
    expect(screen.getByRole("button",{name:"发送"})).toBeEnabled();
    fireEvent.keyDown(input,{key:"Enter",code:"Enter"});
    await waitFor(() => expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("新任务请求", []));
  });

  it.each(["rewind", "send"])("在 %s 期间切换任务后，重试结果提醒原任务继续且不抢回当前任务", async phase => {
    let finish: (() => void) | undefined;
    vi.mocked(rewindPoints).mockResolvedValue([{ promptIndex: 0 }]);
    if (phase === "rewind") {
      vi.mocked(rewindExecute).mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ targetPromptIndex: 0 });
      }));
    } else {
      baseProps.onRetrySend.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(true);
      }));
    }
    setStore({ messages: [
      { id: "user", role: "user", complete: true, promptIndex: 0, parts: [{ kind: "text", text: "原任务" }] },
      { id: "answer", role: "assistant", complete: true, stopReason: "error", parts: [] },
    ] });
    const view = renderChat();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(finish).toBeDefined());
    setStore({ sessionId: "s2", messages: [] });
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    await act(async () => finish!());
    expect(baseProps.onToast).toHaveBeenCalledWith("已在原任务中继续执行");
    expect(baseProps.onRetrySend).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }));
    expect(storeState.sessionId).toBe("s2");
  });

  it("跨任务重试分别保留发送屏障，另一任务完成不会解锁原任务", async () => {
    const pending = new Map<string, (points: import("@/lib/types").RewindPoint[]) => void>();
    vi.mocked(rewindPoints).mockImplementation(sid => new Promise(resolve => { pending.set(sid, resolve); }));
    const failed = (sid: string) => [
      {id:`${sid}-user`,role:"user",complete:true,parts:[{kind:"text",text:`${sid} 的请求`}]},
      {id:`${sid}-answer`,role:"assistant",complete:true,stopReason:"error",parts:[]},
    ];
    const aMessages = failed("s1");
    setStore({messages:aMessages});
    const view = renderChat();
    fireEvent.click(screen.getByRole("button",{name:"重试"}));
    await waitFor(() => expect(pending.has("s1")).toBe(true));
    setStore({sessionId:"s2",messages:failed("s2")});
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button",{name:"重试"}));
    await waitFor(() => expect(pending.has("s2")).toBe(true));
    await act(async () => pending.get("s2")!([]));
    setStore({sessionId:"s1",messages:aMessages});
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    const input = screen.getByRole("textbox");
    fireEvent.change(input,{target:{value:"新草稿"}});
    expect(screen.getByRole("button",{name:"发送"})).toBeDisabled();
    expect(screen.getByRole("button",{name:"正在重试…"})).toBeDisabled();
    await act(async () => pending.get("s1")!([]));
    expect(screen.getByRole("button",{name:"发送"})).toBeEnabled();
    expect(baseProps.onRetrySend.mock.calls.map(([request]) => request.sessionId)).toEqual(["s2","s1"]);
  });

  it("缺少本轮身份且存在未归属的后台记录时，保留现场并提示同步记录", async () => {
    vi.mocked(rewindPoints).mockResolvedValue([{promptIndex:0,promptPreview:"同名请求"}, {promptIndex:1,promptPreview:"同名请求"}]);
    setStore({messages:[
      {id:"old-user",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"同名请求"}]},
      {id:"new-user",role:"user",complete:true,parts:[{kind:"text",text:"同名请求"}]},
      {id:"new-answer",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(baseProps.onToast).toHaveBeenCalledWith(expect.stringContaining("重新打开任务")));
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
    expect(storeState.discardMessagesFrom).not.toHaveBeenCalled();
  });

  it("等待回溯点期间新请求已进入会话时，不再替换旧请求", async () => {
    let finish!: (points: import("@/lib/types").RewindPoint[]) => void;
    vi.mocked(rewindPoints).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    setStore({messages:[
      {id:"first-user",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"旧请求"}]},
      {id:"first-answer",role:"assistant",complete:true,stopReason:"cancelled",parts:[]},
    ],control:{action:"pause",phase:"paused",requestedAt:1}});
    renderChat();
    fireEvent.click(screen.getByRole("button", {name:"继续任务"}));
    await waitFor(() => expect(rewindPoints).toHaveBeenCalledOnce());
    setStore({messages:[...storeState.messages, {id:"newer-user",role:"user",complete:true,parts:[{kind:"text",text:"更新的请求"}]}]});
    await act(async () => finish([{promptIndex:0}]));
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
  });

  it("暂停且计划待确认时，继续与队列发送也必须等待当前决策", () => {
    setStore({control:{action:"pause",phase:"paused",requestedAt:1},planApproval:{requestId:"blocked-plan",sessionId:"s1",toolCallId:"plan",planContent:"待确认方案"}});
    useMessageQueueStore.getState().enqueue("s1","待发送",[]);
    try {
      renderChat();
      expect(screen.getByRole("button",{name:"继续任务"})).toBeDisabled();
      expect(screen.getByRole("textbox")).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: /^待发送 \d+ 条/ }));
      expect(within(screen.getByRole("list",{name:"待发送队列"})).getByRole("button",{name:"立即发送"})).toBeDisabled();
      expect(screen.getByRole("button",{name:"审阅计划"})).toBeInTheDocument();
      expect(baseProps.onSend).not.toHaveBeenCalled();
    } finally { useMessageQueueStore.getState().clear("s1"); setStore({planApproval:undefined}); }
  });

  it("过渡态禁止重复输入，已停止后允许用新消息继续", () => {
    setStore({
      streaming: false,
      streamingMessageId: null,
      control: { action: "stop", phase: "stopping", requestedAt: 1 },
    });
    const { rerender } = renderChat();
    expect(screen.getByText("正在停止任务…")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeDisabled();

    setStore({
      control: { action: "stop", phase: "stopped", requestedAt: 1 },
    });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    expect(screen.getByText("已停止（发送新消息可继续此任务）")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续此任务" })).toBeNull();
    expect(screen.getByRole("textbox")).toBeEnabled();
  });

  it("取消失败且没有 control 时不会伪装成已暂停", async () => {
    setStore({ streaming: true, streamingMessageId: "a1" });
    baseProps.onCancel.mockResolvedValueOnce(false);
    const { rerender } = renderChat();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, {target:{value:"/pause"}});
    fireEvent.keyDown(input, {key:"Enter"});
    await waitFor(() => expect(baseProps.onCancel).toHaveBeenCalledWith("pause"));
    setStore({ streaming: true, streamingMessageId: "a1", control: undefined });
    rerender(
      <ThemeProvider>
        <ChatView {...baseProps} />
      </ThemeProvider>,
    );
    expect(screen.queryByText("任务已暂停，可继续执行")).toBeNull();
    expect(input).toHaveValue("/pause");
  });

  it("请求未进入 Runtime 时，原位清理失败轮次后重试", async () => {
    setStore({
      messages: [
        { id: "u1", role: "user", complete: true, parts: [{ kind: "text", text: "生成每日报告" }] },
        { id: "a1", role: "assistant", complete: true, parts: [] },
      ],
      error: "未选择模型，请选择模型",
    });
    renderChat();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(baseProps.onRetrySend).toHaveBeenCalledWith({
      sessionId: "s1",
      displayText: "生成每日报告",
      promptText: "生成每日报告",
      attachments: [],
      kind: "retry",
    }));
    expect(storeState.discardMessagesFrom).toHaveBeenCalledWith("s1", "u1");
    expect(baseProps.onSend).not.toHaveBeenCalled();
  });

  it("无法安全替换纯文本回复时保留原回复，不追加重复消息", async () => {
    setStore({
      messages: [
        { id: "u1", role: "user", complete: true, parts: [{ kind: "text", text: "执行任务" }] },
        { id: "a1", role: "assistant", complete: true, parts: [{ kind: "text", text: "已执行一部分" }] },
      ],
    });
    renderChat();

    replyItem("重新生成");

    await waitFor(() => expect(rewindPoints).toHaveBeenCalledWith("s1"));
    expect(baseProps.onRetrySend).not.toHaveBeenCalled();
    expect(storeState.discardMessagesFrom).not.toHaveBeenCalled();
    expect(baseProps.onToast).toHaveBeenCalledWith(
      "重新生成失败：暂时无法替换这条回复，原回复已保留。请稍后重试。",
    );
  });

  it("重新生成使用被替换轮次的原始模型提示", async () => {
    setStore({
      messages: [
        {
          id: "u1",
          role: "user",
          complete: true,
          promptIndex: 4,
          agentText: "<hidden>project contract</hidden>\n\n执行任务",
          attachments: ["/tmp/方案.docx"],
          parts: [{ kind: "text", text: "执行任务" }],
        },
        { id: "a1", role: "assistant", complete: true, parts: [{ kind: "text", text: "旧回答" }] },
      ],
    });
    vi.mocked(rewindPoints).mockResolvedValue([
      { promptIndex: 2 },
      { promptIndex: 4 },
      { promptIndex: 3 },
    ]);
    vi.mocked(rewindExecute).mockResolvedValue({
      targetPromptIndex: 4,
      promptText: "<hidden>project contract</hidden>\n\n执行任务"
        + "\n\n附件（图片已作为多模态内容附加；其他文件请使用 read_file 读取）：\n- @/tmp/方案.docx",
    });
    renderChat();

    replyItem("重新生成");

    await waitFor(() => expect(rewindExecute).toHaveBeenCalledWith("s1", 4, "conversation_only", true));
    expect(baseProps.onRetrySend).toHaveBeenCalledWith({
      sessionId: "s1",
      displayText: "执行任务",
      promptText: "<hidden>project contract</hidden>\n\n执行任务",
      attachments: ["/tmp/方案.docx"],
      kind: "regenerate",
    });
  });

  it("工具轮次必须确认后才会重新执行，且只回溯对话", async () => {
    setStore({
      messages: [
        { id: "u1", role: "user", complete: true, promptIndex: 0, parts: [{ kind: "text", text: "帮我查查 ls" }] },
        {
          id: "a1",
          role: "assistant",
          complete: true,
          parts: [
            {
              kind: "tool_call",
              toolCall: {
                toolCallId: "tool-1",
                title: "运行终端命令",
                kind: "terminal",
                status: "completed",
                content: [],
              },
            },
            { kind: "text", text: "目录已列出。" },
          ],
        },
      ],
    });
    vi.mocked(rewindPoints).mockResolvedValue([{ promptIndex: 0 }]);
    renderChat();

    replyItem("重新执行");
    const dialog = screen.getByRole("alertdialog", { name: "重新执行本轮任务？" });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/1 次工具/)).toBeInTheDocument();
    expect(dialog).toHaveTextContent("将从当前工作区状态开始，已有修改不会撤销。");
    expect(dialog).not.toHaveTextContent("回溯");
    expect(rewindPoints).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "重新执行" }));
    await waitFor(() => expect(rewindExecute).toHaveBeenCalledWith("s1", 0, "conversation_only", true));
    expect(baseProps.onRetrySend).toHaveBeenCalledWith({
      sessionId: "s1",
      displayText: "帮我查查 ls",
      promptText: "帮我查查 ls",
      attachments: [],
      kind: "reexecute",
    });
  });
});

it("同会话追改后直接显示终稿，首轮文件仍在原回复下，无需离开会话", async () => {
  const pair = (promptId: string) => [
    { id: "u-" + promptId, role: "user", promptId, complete: true, parts: [{ kind: "text", text: "请另存" }] },
    { id: "a-" + promptId, role: "assistant", promptId, complete: true, parts: [{ kind: "text", text: "已生成" }] },
  ];
  const file = (promptId: string, name: string, producedAt: number) => ({
    id: name, path: "/bound/" + name, title: name, kind: "observed_output", status: "completed" as const,
    toolCallId: "output:" + promptId, promptId, verifiedOutput: true as const, producedAt, size: 3421,
  });
  const first = file("first", "交接修订.docx", 100);
  const final = file("edit", "交接终稿.docx", 200);
  storeState = { ...storeState, sessionId: "two-versions", messages: pair("first"), streaming: false, error: null, plan: null };
  artifactMocks.load.mockReset().mockResolvedValue([]);
  artifactMocks.changes.mockResolvedValueOnce([first]);
  const { rerender } = renderChat();
  await screen.findByRole("button", { name: "预览 交接修订.docx" });
  artifactMocks.changes.mockResolvedValueOnce([first, final]);
  storeState = { ...storeState, messages: [...pair("first"), ...pair("edit")] };
  rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
  const open = await screen.findByRole("button", { name: "预览 交接终稿.docx" });
  expect(screen.getAllByRole("group", { name: "本次交付的文件" })).toHaveLength(2);
  fireEvent.click(open);
  expect(screen.getAllByText("交接终稿.docx").length).toBeGreaterThan(1);
});

it("本轮观察到的脚本产物作为正常交付物展示", async () => {
  storeState = { ...storeState, sessionId: "review", messages: [
    { id: "user", role: "user", promptId: "p", complete: true, parts: [{ kind: "text", text: "生成统计" }] },
    { id: "reply", role: "assistant", promptId: "p", complete: true, parts: [{ kind: "text", text: "处理结束" }] },
  ], streaming: false, error: null, plan: null };
  artifactMocks.load.mockReset().mockResolvedValue([]);
  artifactMocks.changes.mockResolvedValueOnce([{ id: "report", path: "/bound/report.csv", title: "report.csv",
    kind: "observed_output", toolCallId: "output:p", promptId: "p", status: "completed", verifiedOutput: true, size: 2048 }]);
  renderChat();
  await screen.findByRole("button", { name: "预览 report.csv" });
  expect(screen.getByRole("group", { name: "本次交付的文件" })).toBeDefined();
  expect(screen.queryByText(/待核实|未取得工具写入回执/)).toBeNull();
});

it("恢复 Windows 网页任务时清理临时测试标签，只展示可用工作文件，单独核验外部交付件", async () => {
  const sessionId = "weather-preview";
  const cwd = "C:\\Work\\weather";
  const temp = "C:\\Users\\Taurus\\AppData\\Local\\Temp\\haotian-browser-test\\";
  const scripts = ["smoke", "logic", "visual", "axe", "printcheck"].map(name => temp + name + ".mjs");
  const external = "\\\\?\\C:\\Users\\Taurus\\Desktop\\report.txt";
  const blocked = "D:\\other\\helper.js";
  const data = cwd + "\\data.js";
  const digest = "a".repeat(64);
  setStore({ sessionId, streaming: false, error: null, plan: null, messages: [
    { id: "u", role: "user", promptId: "p", complete: true, parts: [{ kind: "text", text: "制作天气网页" }] },
    { id: "a", role: "assistant", promptId: "p", complete: true, replayed: true, parts: [
      { kind: "tool_call", toolCall: { toolCallId: "create", kind: "edit", title: "Write", status: "completed",
        content: [...scripts, blocked, data, "src/logic.mjs"].map(path => ({ type: "diff", diff: { path, old: "", new: "内容" } })) } },
      { kind: "text", text: "完成 [数据](data.js)" },
    ] },
  ] });
  artifactMocks.load.mockReset().mockResolvedValue([{ id: "export", path: external, title: "report", kind: "document_export",
    toolCallId: "document-export:" + digest, status: "completed", verifiedOutput: true, producedAt: 100 }]);
  artifactMocks.changes.mockReset().mockResolvedValue([]);
  const owner = workspacePresentationKey(sessionId, cwd);
  saveWorkspacePresentation(owner, "open", true);
  saveWorkspacePresentation(owner, "view", "artifacts");
  saveWorkspacePresentation(owner, "selection", { artifact: scripts[1], list: false, scroll: 0 });
  saveWorkspacePresentation(owner, "tabs", scripts.map((path, index) => {
    const artifactId = index % 2 ? path : artifactFileKey(path);
    return { id: "artifact:" + artifactId, kind: "artifact", artifactId, label: path.slice(temp.length),
      subtitle: path, viewWhenActive: "artifacts", ownerKey: owner };
  }));
  const reads: string[] = [];
  const ipc = vi.fn(async (command: string, args?: { path?: string }) => {
    const path = args?.path ?? "";
    if (command === "path_stat") {
      if (path === blocked || path.startsWith(temp) || path === external) throw "拒绝访问未授权的路径：" + path;
      return { exists: true, kind: "file", absolute: path };
    }
    if (command === "session_export_authorize") reads.push("authorize:" + path);
    if (command === "read_text_file") {
      reads.push(path);
      return path === data ? "weatherData" : "报告正文";
    }
    return undefined;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    render(<ThemeProvider><ChatView {...baseProps} cwd={cwd} /></ThemeProvider>);
    const menu = await openConversationArtifacts();
    const work = within(await menu.findByRole("group", { name: "工作文件" }));
    expect(work.getAllByRole("menuitem")).toHaveLength(1);
    const logic = work.getByRole("menuitem", { name: "logic.mjs" });
    expect(logic).not.toHaveAttribute("title");
    expect(logic).not.toHaveAttribute("data-tip");
    expect(work.getByText("logic.mjs")).toHaveAttribute("data-tip-overflow", "logic.mjs");
    expect(menu.queryByRole("menuitem", { name: /helper\.js/ })).toBeNull();
    await waitFor(() => {
      expect(getWorkspacePresentation(owner, "tabs")).toEqual([]);
      expect(getWorkspacePresentation<{artifact?: string}>(owner, "selection")?.artifact).toBeUndefined();
    });
    expect(reads).toEqual([]);
    expect(ipc.mock.calls.some(([cmd, args]) => cmd === "path_stat" && args?.path?.startsWith(temp))).toBe(false);
    const final = within(menu.getByRole("group", { name: "最终成果" }));
    fireEvent.click(final.getByRole("menuitem", { name: "data.js" }));
    expect(await screen.findByText("weatherData")).toBeVisible();
    fireEvent.click((await openConversationArtifacts()).getByRole("menuitem", { name: "report.txt" }));
    expect(await screen.findByText("报告正文")).toBeVisible();
    expect(reads).toEqual([data, "authorize:" + external, external]);
    expect(ipc).toHaveBeenCalledWith("session_export_authorize", { sessionId, path: external, sha256: digest }, undefined);
    expect(ipc.mock.calls.some(([cmd]) => cmd === "filesystem_pick_files")).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("没有原生回执的外部网页交付件保留单文件授权入口，授权后可预览并更新菜单", async () => {
  const cwd = "C:\\Work";
  const path = "C:\\Users\\Taurus\\Desktop\\release.html";
  setStore({ sessionId: "external-html", streaming: false, error: null, plan: null, messages: [
    { id: "external", role: "assistant", complete: true, parts: [
      { kind: "tool_call", toolCall: { toolCallId: "write", kind: "edit", title: "Write", status: "completed",
        rawInput: { path }, content: [] } },
      { kind: "text", text: "[交付网页](file:///C:/Users/Taurus/Desktop/release.html)" },
    ] },
  ] });
  artifactMocks.load.mockReset().mockResolvedValue([]);
  artifactMocks.changes.mockReset().mockResolvedValue([]);
  let authorized = false;
  const ipc = vi.fn(async (command: string, args?: { path?: string }) => {
    if (command === "filesystem_pick_files") {
      authorized = true;
      return [path];
    }
    if ((command === "path_stat" || command === "read_text_file") && args?.path === path) {
      if (!authorized) throw new Error("拒绝访问未授权的路径：" + path);
      return command === "path_stat" ? { exists: true, kind: "file", absolute: path } : "externalContent";
    }
    return undefined;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    render(<ThemeProvider><ChatView {...baseProps} cwd={cwd} /></ThemeProvider>);
    const menu = await openConversationArtifacts();
    const item = await menu.findByRole("menuitem", { name: "release.html" });
    expect(item).toHaveAccessibleDescription("需授权");
    expect(menu.queryByRole("group", { name: "工作文件" })).toBeNull();
    fireEvent.click(item);
    const authorize = await screen.findByRole("button", { name: "选择该文件并授权预览" });
    expect(ipc.mock.calls.some(([cmd]) => cmd === "filesystem_pick_files" || cmd === "session_export_authorize")).toBe(false);
    fireEvent.click(authorize);
    expect(await screen.findByText("externalContent")).toBeVisible();
    const refreshed = await openConversationArtifacts();
    await waitFor(() => expect(refreshed.getByRole("menuitem", { name: "release.html" })).not.toHaveAccessibleDescription("需授权"));
    expect(ipc).toHaveBeenCalledWith("filesystem_pick_files", expect.objectContaining({ multiple: false, maxFiles: 1 }), undefined);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("replays a Word delivery without listing or reopening its deleted temporary file", async () => {
  const sessionId = "word-delivery";
  const cwd = "/bound";
  const draft = cwd + "/draft_autumn.txt";
  const notes = cwd + "/notes.txt";
  const word = cwd + "/秋天的作文.docx";
  const write = (path: string) => ({
    kind: "tool_call",
    toolCall: { toolCallId: path, kind: "edit", title: `Write \`${path}\``, status: "completed",
      content: [{ type: "diff", diff: { path, newText: "正文" } }] },
  });
  storeState = { ...storeState, sessionId, streaming: false, error: null, plan: null, messages: [
    { id: "user", role: "user", promptId: "p", complete: true, parts: [{ kind: "text", text: "请生成 Word" }] },
    { id: "reply", role: "assistant", promptId: "p", complete: true, replayed: true, parts: [
      write(draft), write(notes),
      { kind: "tool_call", toolCall: { toolCallId: "cleanup", kind: "execute", title: "Run cleanup",
        status: "completed", rawInput: { command: "rm draft_autumn.txt && ls -la" }, content: [] } },
      { kind: "text", text: "已生成文件。" },
    ] },
  ] };
  artifactMocks.load.mockResolvedValue([]);
  artifactMocks.changes.mockResolvedValueOnce([{ id: word, path: word, title: "秋天的作文.docx", kind: "observed_output",
    toolCallId: "output:p", promptId: "p", status: "completed", verifiedOutput: true, size: 9421 }]);
  const owner = workspacePresentationKey(sessionId, cwd);
  saveWorkspacePresentation(owner, "open", true);
  saveWorkspacePresentation(owner, "view", "artifacts");
  saveWorkspacePresentation(owner, "selection", { artifact: draft, list: false, scroll: 0 });
  saveWorkspacePresentation(owner, "tabs", [{ id: "artifact:" + draft, kind: "artifact", artifactId: draft,
    label: "draft_autumn.txt", subtitle: draft, viewWhenActive: "artifacts", ownerKey: owner }]);
  const ipc = vi.fn(async (command: string, args?: { path?: string }) => {
    if (command === "path_stat") return args?.path === draft ? { exists: false, kind: "missing" } : { exists: true, kind: "file" };
    return undefined;
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    render(<ThemeProvider><ChatView {...baseProps} cwd={cwd} /></ThemeProvider>);
    await screen.findByRole("button", { name: "预览 秋天的作文.docx" });
    await screen.findByRole("button", { name: "预览 notes.txt" });
    expect(screen.queryByRole("button", { name: "预览 draft_autumn.txt" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: "draft_autumn.txt" })).not.toBeInTheDocument();
      expect(getWorkspacePresentation(owner, "tabs")).not.toContainEqual(expect.objectContaining({ artifactId: draft }));
      expect(getWorkspacePresentation<{ artifact?: string }>(owner, "selection")?.artifact).toBeUndefined();
    });
    expect(ipc).not.toHaveBeenCalledWith("read_text_file", expect.objectContaining({ path: draft }), undefined);
    const menu = await openConversationArtifacts();
    expect(menu.queryByRole("menuitem", { name: /^draft_autumn\.txt/ })).not.toBeInTheDocument();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("在任务进度中读取和导出会话计划，同名工作区交付件仍能预览和定位", async () => {
  const sessionId = "01a2ab52-9992-75f2-a560-2c53e64beb59";
  const cwd = String.raw`C:\Work`;
  const internal = [String.raw`\\?\C:\Users\Taurus\.echo-agent\sessions\%5C%5C%3F%5CC%3A%5CWork`, sessionId, "plan.md"].join("\\");
  const output = String.raw`C:\Work\delivery\plan.md`;
  const exported = String.raw`C:\Work\执行计划.md`;
  const content = "# 已保存的执行计划\n\n- 核对交付结果";
  const receipt = { path: exported, byteSize: 60, sha256: "a".repeat(64), format: "md" };
  setStore({ sessionId, plan: null, planApproval: undefined, streaming: false, error: null, messages: [
    { id: "request", role: "user", complete: true, promptId: "plan-turn", parts: [{ kind: "text", text: "请交付计划" }] },
    { id: "reply", role: "assistant", complete: true, promptId: "plan-turn", parts: [
      ...[internal, output].map((path, index) => ({ kind: "tool_call", toolCall: {
        toolCallId: `write-plan-${index}`, title: "Write plan", kind: "edit", status: "completed",
        content: [{ type: "diff", diff: { path, old: "", new: content } }],
      } })),
      { kind: "text", text: "计划已生成" },
    ] },
  ] });
  artifactMocks.load.mockReset().mockResolvedValue([]);
  artifactMocks.changes.mockReset().mockResolvedValue([]);
  const ipc = vi.fn(async (command: string) => {
    if (command === "session_plan_document") return content;
    if (command === "path_stat") return { exists: true, kind: "file" };
    if (command === "read_text_file") return "这是交付版本";
    if (command === "document_export") {
      artifactMocks.load.mockResolvedValue([{ id: exported, path: exported, title: "执行计划",
        kind: "document_export", toolCallId: `document-export:${receipt.sha256}`, status: "completed", verifiedOutput: true }]);
      return receipt;
    }
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    render(<ThemeProvider><ChatView {...baseProps} cwd={cwd} /></ThemeProvider>);
    const cards = within(await screen.findByRole("group", { name: "本次交付的文件" }));
    fireEvent.click(cards.getByRole("button", { name: "预览 plan.md" }));
    expect(await screen.findByText("这是交付版本")).toBeVisible();
    fireEvent.click(cards.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "打开文件夹" }));
    expect(ipc).toHaveBeenCalledWith("reveal_in_folder", { path: output, cwd }, undefined);
    expect(ipc).toHaveBeenCalledWith("read_text_file", expect.objectContaining({ path: output }), undefined);

    const menu = await openConversationArtifacts();
    fireEvent.click(menu.getByRole("menuitem", { name: "任务进度" }));
    expect(await screen.findByRole("heading", { name: "已保存的执行计划" })).toBeVisible();
    expect(ipc).toHaveBeenCalledWith("session_plan_document", { sessionId }, undefined);
    expect(ipc).not.toHaveBeenCalledWith("read_text_file", expect.objectContaining({ path: internal }), undefined);
    fireEvent.click(screen.getByRole("button", { name: "导出计划" }));
    expect(ipc).toHaveBeenCalledWith("document_export", {
      sessionId, request: { title: "执行计划", markdown: content, format: "md" },
    }, undefined);
    fireEvent.click(screen.getByRole("button", { name: "返回成果与进度" }));
    expect((await openConversationArtifacts()).getByRole("menuitem", { name: /^执行计划\.md/ })).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem("echoagent.task-artifacts.v1");
  }
});

it("restored native export receipts become reachable after history loading binds the session", async () => {
  storeState = { ...storeState, sessionId: "export-history", messages: [], streaming: false, error: null, plan: null };
  artifactMocks.load.mockReset().mockResolvedValue([{ id: "manual", path: "/synthetic/report.docx", kind: "document_export",
    title: "报告 · DOCX", toolCallId: "document-export:receipt", status: "completed", verifiedOutput: true }]);
  localStorage.clear();
  const { rerender } = render(<ThemeProvider><ChatView {...baseProps} modelLoading /></ThemeProvider>);
  expect(artifactMocks.load).not.toHaveBeenCalled();
  rerender(<ThemeProvider><ChatView {...baseProps} modelLoading={false} /></ThemeProvider>);
  const button = screen.getByRole("button", { name: "展开工作区" });
  expect(artifactMocks.load).toHaveBeenCalledWith("export-history");
  fireEvent.click(button);
  await openConversationArtifacts();
  expect((await screen.findAllByText("report.docx")).length).toBeGreaterThan(0);
});

it("does not report a stale session export failure after a newer read succeeds", async () => {
  storeState = { ...storeState, sessionId: "export-history", messages: [], streaming: false, error: null, plan: null };
  let rejectOld!: (error: Error) => void;
  artifactMocks.load.mockReset()
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
    .mockResolvedValueOnce([{ id: "manual", path: "/synthetic/report.docx", kind: "document_export",
      title: "报告 · DOCX", toolCallId: "document-export:receipt", status: "completed", verifiedOutput: true }]);
  const onToast = vi.fn();
  render(<ThemeProvider><ChatView {...baseProps} onToast={onToast} /></ThemeProvider>);
  await act(async () => {
    window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT, { detail: { source: "document-export", sessionId: "export-history" } }));
  });
  fireEvent.click(screen.getByRole("button", { name: "展开工作区" }));
  const menu = await openConversationArtifacts();
  expect(await menu.findByRole("menuitem", { name: /^report\.docx/ })).toBeVisible();
  await act(async () => { rejectOld(new Error("旧读取失败")); });
  expect(onToast).not.toHaveBeenCalledWith(expect.stringContaining("旧读取失败"));
});

it("opens the restored copy when the original workspace is unavailable", async () => {
  storeState = { ...storeState, sessionId: "restored-offline", messages: [], streaming: false, error: null, plan: null };
  artifactMocks.load.mockResolvedValue([]);
  workspaceMock.missing = true;
  const path = "/data/restored-artifacts/copy/file-report.md";
  const ipc = vi.fn(async (command: string) => command === "read_text_file" ? "已恢复的报告正文" : undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  localStorage.setItem("echoagent.task-artifacts.v1", JSON.stringify([{
    id: "restored", path, kind: "edit",
    title: "报告", toolCallId: "write-report", status: "completed", verifiedOutput: true,
    restoredCopy: true, sessionId: "restored-offline", sessionTitle: "任务", cwd: "/missing", updatedAt: 1,
  }]));
  try {
    render(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "展开工作区" }));
    const menu = await openConversationArtifacts();
    fireEvent.click(await menu.findByRole("menuitem", { name: /^file-report\.md/ }));
    expect(await screen.findByText("已恢复的报告正文")).toBeVisible();
    expect(ipc).toHaveBeenCalledWith("read_text_file", expect.objectContaining({ path }), undefined);
  } finally {
    vi.unstubAllGlobals();
    workspaceMock.missing = false;
    localStorage.removeItem("echoagent.task-artifacts.v1");
  }
});


it("历史任务使用自己的目录发现命令，新建动作不会重绑旧任务", async () => {
  storeState = { ...storeState, sessionId: "session-a", messages: [], streaming: false, error: null, plan: null };
  vi.mocked(commandsList).mockClear();
  vi.mocked(commandsList).mockResolvedValue([{name:"project-a-skill", description:"A 的技能"}]);
  const onNewTask = vi.fn();
  const onSend = vi.fn();
  const {rerender} = render(<ThemeProvider><ChatView {...baseProps} onSend={onSend} cwd="/workspace/A" navigation={{ sidebarCollapsed: true, onNewTask }} onNewTask={onNewTask} /></ThemeProvider>);
  expect(screen.queryByRole("button", {name:"打开工作目录"})).toBeNull();
  const input = screen.getByRole("textbox");
  fireEvent.change(input, {target:{value:"/project-a"}});
  await waitFor(() => expect(commandsList).toHaveBeenLastCalledWith("session-a", "/workspace/A"));
  fireEvent.click(screen.getByRole("button", {name:"新建任务"}));
  expect(onNewTask).toHaveBeenCalledOnce();
  // A future task may choose C, while this mounted historical task stays A.
  rerender(<ThemeProvider><ChatView {...baseProps} onSend={onSend} cwd="/workspace/A" navigation={{ sidebarCollapsed: true, onNewTask }} onNewTask={onNewTask} commandRefreshKey={1} /></ThemeProvider>);
  await waitFor(() => expect(commandsList).toHaveBeenLastCalledWith("session-a", "/workspace/A"));
  expect(screen.queryByRole("button", {name:"打开工作目录"})).toBeNull();
  expect(await screen.findByText("/project-a-skill")).toBeInTheDocument();
});


describe("自动化任务恢复", () => {
  beforeEach(() => {
    setStore({sessionId:"s1",messages:[],streaming:false,streamingMessageId:null,error:null,plan:null,agentMode:"computer_use",control:undefined});
    baseProps.onSend.mockReset();
    baseProps.onToast.mockClear();
    baseProps.onForked.mockClear();
    vi.mocked(sessionContinue).mockClear();
    vi.mocked(automationResume).mockReset().mockResolvedValue(undefined as never);
    vi.mocked(automationPause).mockReset().mockResolvedValue(undefined as never);
    artifactMocks.load.mockReset().mockResolvedValue([]);
  });
it("电脑任务可直接输入继续保存，恢复只由同一次可信发送处理", async () => {
  setStore({agentMode:"computer_use", streaming:false, control:{action:"pause",phase:"paused",requestedAt:1}});
  baseProps.onSend.mockResolvedValueOnce(true);
  renderChat();
  const input=screen.getByRole("textbox");
  expect(input).toBeEnabled();
  expect(screen.queryByRole("button",{name:"恢复"})).toBeNull();
  expect(screen.queryByRole("button",{name:"恢复并继续"})).toBeNull();
  expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();
  expect(screen.queryByRole("region",{name:"电脑任务控制"})).toBeNull();
  fireEvent.change(input,{target:{value:"继续保存"}});
  fireEvent.keyDown(input,{key:"Enter",code:"Enter"});
  await waitFor(()=>expect(baseProps.onSend).toHaveBeenCalledWith("继续保存",[]));
  expect(automationResume).not.toHaveBeenCalled();
});
it("原生任务在模型文字结束后仍使用现有停止按钮，过程只挂到对应轮次", async () => {
  setStore({agentMode:"computer_use",streaming:false,streamingMessageId:null,control:undefined,
    messages:[{id:"a",promptId:"p",role:"assistant",complete:true,parts:[{kind:"text",text:"正在处理文稿"}]}]});
  automationState.status={sessionId:"s1",mode:"computer_use",paused:false,
    task:{phase:"running",reason:null,scope:"整理文稿",authorized:true,generation:1,promptId:"p"},
    allowPrivateNetwork:false,browser:{available:true},browserRunning:false,browserHasData:false,
    computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
  renderChat();
  expect(screen.queryByRole("button",{name:"暂停并接管"})).toBeNull();
  expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:/停止任务|停止任务|停止执行/}));
  await waitFor(()=>expect(baseProps.onCancel).toHaveBeenCalledWith("stop"));
});
it("两轮模型调用之间仍能通过 /pause 撤销电脑执行", async () => {
  setStore({agentMode:"computer_use",streaming:false,control:undefined});
  automationState.status={sessionId:"s1",mode:"computer_use",paused:false,
    task:{phase:"running",reason:null,scope:"整理文稿",authorized:true,generation:1,promptId:"p"},
    allowPrivateNetwork:false,browser:{available:true},browserRunning:false,browserHasData:false,
    computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
  renderChat();
  const input=screen.getByRole("textbox");
  fireEvent.change(input,{target:{value:"/pause"}});
  fireEvent.keyDown(input,{key:"Enter",code:"Enter"});
  await waitFor(()=>expect(baseProps.onCancel).toHaveBeenCalledWith("pause"));
  expect(baseProps.onSend).not.toHaveBeenCalled();
});
});


describe("session workbench entry paths", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    artifactMocks.load.mockReset().mockResolvedValue([]);
    useSubagentStore.setState({bySession:{}});
    setStore({planApproval:undefined,planRevisionDirty:false,agentMode:"default",sessionId:"workbench",messages:[{id:"u-entry",role:"user",complete:true,parts:[{kind:"text",text:"完成交付"}]}],streaming:false,sendNowPending:false,streamingMessageId:null,error:null,plan:null,control:undefined});
    vi.mocked(rewindExecute).mockClear();
    vi.mocked(sessionFork).mockClear();
  });
  afterEach(() => { delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView; });
  it("回溯确认与工作区面板具有独立身份，关闭确认不移除工作区", async () => {
    const errors = vi.spyOn(console, "error");
    try {
      renderChat();
      workspaceItem("文件.*工作目录");
      const workspace = screen.getByRole("complementary", { name: "工作区面板" });
      sessionItem("回溯…");
      await screen.findByRole("dialog", { name: "回溯时间线" });
      expect(workspace).toBeVisible();
      expect(errors.mock.calls.filter(args => args.some(value => String(value).includes("same key")))).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "关闭回溯时间线" }));
      expect(workspace).toBeVisible();
      expect(screen.queryByRole("dialog", { name: "回溯时间线" })).toBeNull();
    } finally {
      errors.mockRestore();
    }
  });
  it("空任务保留成果入口、文件和网页浏览，并提示暂无成果和进度", () => {
    setStore({messages:[]});
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" /></ThemeProvider>);
    expect(screen.queryByRole("button",{name:"查找当前会话"})).toBeNull();
    const results = screen.getByRole("button", {name:"成果与进度"});
    fireEvent.click(results);
    expect(screen.getByRole("menuitem", {name:"暂无成果和任务进度"})).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(document, {key:"Escape"});
    expect(results).toHaveFocus();
    expect(screen.getByRole("button",{name:"展开工作区"})).toBeVisible();
    expect(screen.queryByRole("button", {name:"打开工作目录"})).toBeNull();
    expect(screen.getByRole("textbox")).toBeVisible();
    workspaceItem("文件.*工作目录");
    expect(screen.getByRole("complementary",{name:"工作区面板"})).toBeVisible();
    workspaceItem("网页预览");
    expect(screen.getByRole("textbox",{name:"预览网址"})).toBeVisible();
    expect(screen.queryByRole("button",{name:"任务操作"})).toBeNull();
    expect(screen.queryByRole("menuitem",{name:"导出整个会话…"})).toBeNull();
    expect(screen.queryByRole("menuitem",{name:"回溯…"})).toBeNull();
  });
  it("仅附件提问的任务菜单保留导出，但没有历史提问入口", async () => {
    setStore({messages:[{id:"attachment-question",role:"user",complete:true,parts:[],attachments:["/bound/report.docx"]}]});
    renderChat();
    expect(screen.queryByRole("button",{name:"查找当前会话"})).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "任务操作" }));
    expect(screen.queryByRole("menuitem", { name: "历史提问" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "导出整个会话…" })).toBeVisible());
    fireEvent.keyDown(screen.getByRole("menu"),{key:"Escape"});
    expect(screen.queryByRole("dialog",{name:"历史提问"})).toBeNull();
    await waitFor(()=>expect(screen.getByRole("button",{name:"任务操作"})).toHaveFocus());
  });
  it("计划留在主会话，网页和变更共享独立工作区", () => {
    setStore({plan:{entries:[{content:"执行交付核验",status:"pending",priority:"high"}]}});
    renderChat();
    workspaceItem("执行计划");
    expect(screen.getByText("执行交付核验")).toBeVisible();
    workspaceItem("网页预览");
    expect(within(screen.getByRole("region", { name: "任务进度" })).getByText("执行交付核验")).toBeVisible();
    expect(screen.getByRole("complementary",{name:"工作区面板"})).toBeVisible();
    workspaceItem("文件变更");
    expect(screen.getByRole("complementary",{name:"工作区面板"})).toBeVisible();
    expect(screen.getByRole("region",{name:"文件变更"})).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:"收起工作区"}));
    expect(screen.queryByRole("region",{name:"文件变更"})).toBeNull();
  });
  it("只有文本计划的审批也直接提示，并可进入原计划审批组件", () => {
    setStore({plan:null,planApproval:{requestId:"plan-text",sessionId:"workbench",toolCallId:"plan-tool",planContent:"先核对当前任务，再生成交付文档"}});
    renderChat();
    fireEvent.click(screen.getByRole("button",{name:"审阅计划"}));
    expect(screen.getByText("先核对当前任务，再生成交付文档")).toBeVisible();
    expect(screen.getByRole("group",{name:"计划审批"})).toBeVisible();
  });
  it("回合结束后将生成音频加载到会话的统一成果菜单", async () => {
    setStore({ sessionId: "assistant-audio-result", streaming: true });
    const view = render(<ThemeProvider><ChatView {...baseProps} cwd="/bound" /></ThemeProvider>);
    artifactMocks.load.mockClear();
    artifactMocks.load.mockResolvedValue([{
      id: "audio-result", path: "/bound/语音回复.wav", kind: "document_export", title: "语音回复 · WAV",
      toolCallId: `document-export:${"a".repeat(64)}`, status: "completed", verifiedOutput: true,
    }]);
    setStore({ streaming: false });
    view.rerender(<ThemeProvider><ChatView {...baseProps} cwd="/bound" /></ThemeProvider>);
    await waitFor(() => expect(artifactMocks.load).toHaveBeenCalledWith("assistant-audio-result"));
    const menu = await openConversationArtifacts();
    expect(menu.getByRole("menuitem", { name: "语音回复.wav" })).toBeVisible();
  });
  it("会话成果可独立打开，预览后关闭再打开不影响文件列表", async () => {
    setStore({ sessionId: "standalone-result-review" });
    artifactMocks.load.mockResolvedValue(["report.md","second.txt","third.txt","fourth.txt"].map(name=>({id:name,path:`/bound/${name}`,kind:"file",title:name,toolCallId:"",status:"completed" as const})));
    const view=render(<ThemeProvider><ChatView {...baseProps} cwd="/bound" /></ThemeProvider>);
    const openReport = async () => {
      const menu = await openConversationArtifacts();
      await act(async () => { fireEvent.click(menu.getByRole("menuitem", { name: "report.md" })); });
    };
    const expectFileMenu = async () => {
      await waitFor(() => expect(screen.getByRole("button", { name: "更多文件操作" })).toBeInTheDocument(), { timeout: 5000 });
    };
    await openConversationArtifacts();
    expect(screen.queryByRole("complementary", { name: "工作区面板" })).toBeNull();
    await openReport();
    await expectFileMenu();
    expect(view.container.querySelector(".artifacts-list")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name:"关闭标签 report.md"}));
    await openReport();
    await expectFileMenu();
    workspaceItem("文件.*工作目录");
    await waitFor(()=>expect(view.container.querySelector(".task-details__list")).toBeInTheDocument());
    expect(view.container.querySelector(".artifact-file-preview")).toBeNull();
    await openReport();
    await expectFileMenu();
  }, 20_000);
  it("从浏览器标签切回产物时，选择回调不会覆盖同一批次选定的视图", async () => {
    artifactMocks.load.mockResolvedValue([{ id: "workbench-report", path: "/bound/report.md", kind: "file", title: "report.md", toolCallId: "", status: "completed" }]);
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound" /></ThemeProvider>);
    const resultMenu = await openConversationArtifacts();
    fireEvent.click(resultMenu.getByRole("menuitem", { name: "report.md" }));
    expect(await screen.findByRole("button", { name: "关闭标签 report.md" })).toBeInTheDocument();
    workspaceItem("网页预览");
    fireEvent.change(screen.getByRole("textbox",{name:"预览网址"}), {target:{value:"https://example.com"}});
    fireEvent.click(screen.getByRole("tab", { name: /report\.md/ }));
    expect(screen.getByRole("tab", { name: "report.md" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "关闭标签 report.md" })).toBeVisible();
    expect(screen.getByRole("button", { name: "更多文件操作" })).toBeInTheDocument();
  });
  it("从更多进入回溯，仅在确认范围后调用当前会话并刷新", async () => {
    vi.mocked(rewindPoints).mockResolvedValue([{promptIndex:3,promptPreview:"交付核验"}]);
    vi.mocked(rewindExecute).mockResolvedValueOnce({ targetPromptIndex: 3, revertedFiles: ["report.txt"] });
    const onRewound=vi.fn();
    render(<ThemeProvider><ChatView {...baseProps} onRewound={onRewound} /></ThemeProvider>);
    sessionItem("回溯…");
    fireEvent.click(screen.getByRole("button",{name:"仅文件"}));
    fireEvent.click(await screen.findByRole("button",{name:/回到此步执行前|恢复从此步起修改的文件/}));
    expect(rewindExecute).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog", { name: "确认回溯（仅文件）？" });
    expect(dialog).toHaveTextContent("第 4 步执行前：交付核验");
    expect(dialog).toHaveTextContent("仅恢复下方可恢复的文件，对话保留");
    fireEvent.click(screen.getByRole("button",{name:"确认回溯"}));
    await waitFor(() => expect(onRewound).toHaveBeenCalledExactlyOnceWith("workbench"));
    expect(rewindExecute).toHaveBeenCalledExactlyOnceWith("workbench", 3, "files_only", true, "revision");
  });
  it("接续直接创建并沿用原目录，不需要重复确认", async () => {
    const onForked=vi.fn();
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" onForked={onForked} /></ThemeProvider>);
    sessionItem("从这里新建对话");
    expect(screen.queryByRole("dialog",{name:"分叉此会话？"})).toBeNull();
    await waitFor(()=>expect(onForked).toHaveBeenCalledWith("new-fork","workbench","/bound/workspace", expect.objectContaining({sessionId:"new-fork"})));
    expect(sessionContinue).toHaveBeenCalledWith("workbench","/bound/workspace", expect.objectContaining({requestId:expect.any(String)}));
  });

  it("从任务操作接续保留最新失败请求", async () => {
    setStore({ messages: [
      { id: "u0", role: "user", complete: true, promptId: "p0", promptIndex: 0, parts: [{ kind: "text", text: "最初要求" }] },
      { id: "a0", role: "assistant", complete: true, promptId: "p0", promptIndex: 0, stopReason: "end_turn", parts: [{ kind: "text", text: "最初结论" }] },
      { id: "u1", role: "user", complete: true, promptId: "p1", promptIndex: 1, parts: [{ kind: "text", text: "最新约束" }] },
      { id: "a1", role: "assistant", complete: true, promptId: "p1", promptIndex: 1, stopReason: "error", parts: [] },
    ] });
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" /></ThemeProvider>);
    sessionItem("从这里新建对话");
    await waitFor(() => expect(sessionContinue).toHaveBeenCalledWith("workbench", "/bound/workspace",
      expect.objectContaining({ targetPromptIndex: 1, sourcePromptId: "p1" })));
  });

  it("接续创建失败后重试复用请求标识，避免重复会话", async () => {
    vi.mocked(sessionContinue).mockRejectedValueOnce(new Error("暂时不可用"));
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" /></ThemeProvider>);
    sessionItem("从这里新建对话");
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时不可用");
    const first = vi.mocked(sessionContinue).mock.calls[vi.mocked(sessionContinue).mock.calls.length - 1]?.[2];
    fireEvent.click(screen.getByRole("button", {name:"重试创建"}));
    await waitFor(()=>expect(baseProps.onForked).toHaveBeenCalled());
    expect(vi.mocked(sessionContinue).mock.calls[vi.mocked(sessionContinue).mock.calls.length - 1]?.[2]).toEqual(first);
  });

  it("接续位置失效后可刷新原对话，保留草稿并重新选择接续位置", async () => {
    vi.mocked(sessionContinue).mockRejectedValueOnce(new Error("该历史轮次已被回溯或替换"));
    let finish!: () => void;
    const onRewound = vi.fn(() => new Promise<void>(resolve => {finish = resolve;}));
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" onRewound={onRewound} /></ThemeProvider>);
    sessionItem("从这里新建对话");
    await screen.findByRole("button", {name:"刷新原对话"});
    const requests = vi.mocked(sessionContinue).mock.calls;
    const firstRequest = requests[requests.length - 1]?.[2];
    const input = screen.getByRole("textbox");
    fireEvent.change(input,{target:{value:"保留的草稿"}});
    fireEvent.click(screen.getByRole("button", {name:"刷新原对话"}));
    expect(onRewound).toHaveBeenCalledWith("workbench");
    expect(screen.getByText("正在刷新原对话…")).toBeVisible();
    expect(useContinuationStore.getState().pending.workbench).toBe(true);
    expect(input).toBeEnabled();
    fireEvent.keyDown(input,{key:"Enter",code:"Enter"});
    expect(baseProps.onSend).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(useContinuationStore.getState().pending.workbench).toBeUndefined();
    expect(input).toHaveValue("保留的草稿");
    expect(screen.queryByRole("alert")).toBeNull();
    sessionItem("从这里新建对话");
    await waitFor(()=>expect(baseProps.onForked).toHaveBeenCalled());
    expect(requests[requests.length - 1]?.[2].requestId).not.toBe(firstRequest?.requestId);
  });

  it("刷新接续来源失败后释放操作锁，并允许再次刷新", async () => {
    vi.mocked(sessionContinue).mockRejectedValueOnce(new Error("接续位置失效"));
    const onRewound = vi.fn().mockRejectedValueOnce(new Error("读取历史失败")).mockResolvedValueOnce(undefined);
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" onRewound={onRewound} /></ThemeProvider>);
    sessionItem("从这里新建对话");
    fireEvent.click(await screen.findByRole("button",{name:"刷新原对话"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("刷新原对话失败：读取历史失败");
    expect(useContinuationStore.getState().pending.workbench).toBeUndefined();
    fireEvent.click(screen.getByRole("button",{name:"刷新原对话"}));
    await waitFor(()=>expect(screen.queryByRole("alert")).toBeNull());
    expect(onRewound).toHaveBeenCalledTimes(2);
    expect(useContinuationStore.getState().pending.workbench).toBeUndefined();
  });

  it("接续快照期间禁止重新生成，跨入口同步状态在 React 提交前也有效", async () => {
    baseProps.onPrepareRetry.mockClear();
    setStore({messages:[
      {id:"u-entry",role:"user",complete:true,promptIndex:0,parts:[{kind:"text",text:"完成交付"}]},
      {id:"a-entry",role:"assistant",complete:true,parts:[{kind:"text",text:"交付完成"}]},
    ]});
    render(<ThemeProvider><ChatView {...baseProps} cwd="/bound/workspace" /></ThemeProvider>);
    const retry = screen.getByRole("button",{name:"重新生成"});
    act(() => {
      useContinuationStore.getState().setPending("workbench",true);
      fireEvent.click(retry);
    });
    await waitFor(()=>expect(retry).toBeDisabled());
    expect(retry).toHaveAttribute("title","正在创建新对话，请稍候");
    expect(rewindExecute).not.toHaveBeenCalled();
    expect(baseProps.onPrepareRetry).not.toHaveBeenCalled();
  });

  const busyStates = [
    ["开始运行", { streaming: true }, false],
    ["立即发送切换中", { sendNowPending: true }, false],
    ["正在暂停", { control: { action: "pause", phase: "pausing", requestedAt: 1 } }, false],
    ["正在停止", { control: { action: "stop", phase: "stopping", requestedAt: 1 } }, false],
    ["加载会话或模型", {}, true],
  ] as const;
  describe.each(["rewind"] as const)("%s 确认的状态失效", action => {
    it.each(busyStates)("%s 时立即关闭，任务稳定后也不复活旧确认", async (_label, patch, loading) => {
      vi.mocked(rewindPoints).mockResolvedValue([{ promptIndex: 0, promptPreview: "待回溯步骤" }]);
      const view = renderChat();
      sessionItem(action === "rewind" ? "回溯…" : "从这里新建对话");
      if (action === "rewind") fireEvent.click(await screen.findByRole("button", { name: /回到此步执行前|恢复从此步起修改的文件/ }));
      expect(await screen.findByRole("button", { name: action === "rewind" ? "确认回溯" : "创建分叉" })).toBeEnabled();
      setStore(patch);
      view.rerender(<ThemeProvider><ChatView {...baseProps} modelLoading={loading} /></ThemeProvider>);
      expect(screen.queryByRole("button", { name: "确认回溯" })).toBeNull();
      expect(screen.queryByRole("button", { name: "创建分叉" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "任务操作" }));
      expect(screen.getByRole("menuitem", { name: "回溯…" })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("menuitem", { name: "从这里新建对话" })).toHaveAttribute("aria-disabled", "true");
      setStore({ streaming: false, sendNowPending: false, control: undefined });
      view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "确认回溯" })).toBeNull();
      expect(screen.queryByRole("button", { name: "创建分叉" })).toBeNull();
      expect(rewindExecute).not.toHaveBeenCalled();
      expect(sessionFork).not.toHaveBeenCalled();
    });
  });

  it("React 提交更新前也会检查最新运行状态，不发送强制回溯", async () => {
    vi.mocked(rewindPoints).mockResolvedValue([{ promptIndex: 0 }]);
    renderChat();
    sessionItem("回溯…");
    fireEvent.click(await screen.findByRole("button", { name: /回到此步执行前|恢复从此步起修改的文件/ }));
    const confirm = await screen.findByRole("button", { name: "确认回溯" });
    setStore({ streaming: true });
    fireEvent.click(confirm);
    await act(async () => {});
    expect(rewindExecute).not.toHaveBeenCalled();
  });

  it.each([true, false])("消息工具入口离开工作视图后消费旧快照，并重新记录后续阅读位置（跟随=%s）", following => {
    setStore({ messages: [
      { id: "u-tool", role: "user", complete: true, parts: [{ kind: "text", text: "更新文档" }] },
      { id: "a-tool", role: "assistant", complete: true, parts: [{ kind: "tool_call", toolCall: {
        toolCallId: "write-report", kind: "edit", title: "更新交付文档", status: "completed", content: [],
      } }, { kind: "text", text: "已完成文档" }] },
    ] });
    const view = renderChat();
    const viewport = view.container.querySelector<HTMLElement>(".chatview__scroll")!;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    setStore({ messages: [...storeState.messages] });
    view.rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    if (!following) {
      viewport.scrollTop = 600;
      fireEvent.wheel(viewport, { deltaY: -1 });
      fireEvent.scroll(viewport);
    }
    workspaceItem("文件变更");
    expect(viewport.scrollTop).toBe(following ? 1600 : 600);
    const process = view.container.querySelector<HTMLButtonElement>(".execution-process__header")!;
    if (process.getAttribute("aria-expanded") !== "true") fireEvent.click(process);
    fireEvent.click(screen.getByRole("button", { name: /edit 更新交付文档$/ }));
    fireEvent.click(screen.getByRole("button", { name: "在工作区查看详情" }));
    expect(viewport.scrollTop).toBe(following ? 1600 : 600);
    expect(screen.queryByRole("region", { name: "任务进度" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起工作区" }));
    viewport.scrollTop = 900;
    fireEvent.wheel(viewport, { deltaY: -1 });
    fireEvent.scroll(viewport);
    workspaceItem("文件变更");
    fireEvent.click(screen.getByRole("button", { name: "收起工作区" }));
    expect(viewport.scrollTop).toBe(900);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeInTheDocument();
  });
});


describe("所有工具模式统一使用会话交互", () => {
  beforeEach(() => {
    setStore({ sessionId:"unified",messages:[{id:"u",role:"user",complete:true,parts:[{kind:"text",text:"整理报告"}]},
      {id:"a",role:"assistant",complete:false,parts:[]}],streaming:true,streamingMessageId:"a",sendNowPending:false,error:null,plan:null,planApproval:undefined,control:undefined });
    baseProps.onSend.mockReset();baseProps.onCancel.mockReset();baseProps.onToast.mockClear();
  });
  it.each(["browser_use", "computer_use"] as const)("Runtime 默认模式不覆盖原生 %s 状态，空闲回合也能暂停", async mode => {
    setStore({agentMode:"default",streaming:false,streamingMessageId:null});
    automationState.status={sessionId:"unified",mode,paused:false,allowPrivateNetwork:false,
      task:{phase:"running",reason:null,scope:"整理资料",authorized:true,generation:1,promptId:"p"},
      browser:{available:true},browserRunning:true,browserHasData:true,computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    baseProps.onCancel.mockResolvedValue(true);
    renderChat();fireEvent.change(screen.getByRole("textbox", {name:"输入问题或任务"}),{target:{value:"/pause"}});
    fireEvent.click(screen.getByRole("button",{name:"暂停任务"}));
    await waitFor(()=>expect(baseProps.onCancel).toHaveBeenCalledWith("pause"));
    expect(baseProps.onSend).not.toHaveBeenCalled();
  });
  it("原生默认模式优先于旧工具模式，普通空闲会话不发出暂停", async () => {
    setStore({agentMode:"browser_use",streaming:false,streamingMessageId:null});
    automationState.status={sessionId:"unified",mode:"default",paused:false,allowPrivateNetwork:false,
      browser:{available:true},browserRunning:false,browserHasData:false,computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    renderChat();fireEvent.change(screen.getByRole("textbox", {name:"输入问题或任务"}),{target:{value:"停一下"}});
    fireEvent.click(screen.getByRole("button",{name:"发送"}));
    await waitFor(()=>expect(baseProps.onSend).toHaveBeenCalled());
    expect(baseProps.onSend.mock.calls[0][0]).toBe("停一下");
    expect(baseProps.onCancel).not.toHaveBeenCalled();
  });
  it("原生浏览器中断后保留普通对话，不显示继续按钮", () => {
    setStore({agentMode:"default",streaming:false,streamingMessageId:null,messages:[{id:"a",role:"assistant",complete:true,parts:[{kind:"text",text:"网页结果"}]}]});
    automationState.status={sessionId:"unified",mode:"browser_use",paused:true,task:{phase:"paused",reason:"user_paused",scope:"整理网页报告",authorized:false,generation:1},allowPrivateNetwork:false,
      browser:{available:true},browserRunning:true,browserHasData:true,computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    renderChat();expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();expect(screen.getByRole("textbox")).toBeEnabled();
    expect(screen.getByText("操作已中断，可直接发送消息继续或调整要求")).toBeInTheDocument();
  });
  it.each(["browser_use", "computer_use"] as const)("仅选择 %s 偏好且没有任务时不显示虚假的中断提示", mode => {
    setStore({agentMode:"default",streaming:false,streamingMessageId:null,messages:[{id:"a",role:"assistant",complete:true,parts:[{kind:"text",text:"之前的任务已完成"}]}]});
    automationState.status={sessionId:"unified",mode,paused:true,allowPrivateNetwork:false,
      browser:{available:true},browserRunning:false,browserHasData:false,computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    renderChat();
    expect(screen.queryByText("操作已中断，可直接发送消息继续或调整要求")).toBeNull();
    expect(screen.getByText("之前的任务已完成")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeEnabled();
  });
  it.each(["default","browser_use","computer_use"] as const)("%s 运行时只显示普通停止按钮，没有专属状态栏", mode => {
    setStore({agentMode:mode});const {container}=renderChat();
    expect(screen.getByRole("button",{name:"停止任务"})).toBeEnabled();
    expect(screen.queryByRole("button",{name:"暂停当前任务"})).toBeNull();
    expect(container.querySelector(".task-execution-status")).toBeNull();
    expect(container.querySelector(".chatview__footer .session-turn-feedback")).toBeNull();
    expect(screen.queryByText(/正在处理任务，可随时说|可继续补充任务要求|浏览器数据与访问范围/)).toBeNull();
  });
  it.each(["default","browser_use","computer_use"] as const)("%s 暂停反馈位于对应回复，继续只可信发送一次且保留草稿", async mode => {
    setStore({agentMode:mode,streaming:false,streamingMessageId:null,control:{action:"pause",phase:"paused",requestedAt:1},
      messages:[{id:"a",role:"assistant",complete:true,stopReason:"cancelled",parts:[{kind:"text",text:"已整理的内容"}]}]});
    let finish!:(value:boolean)=>void;baseProps.onSend.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const {container}=renderChat();const input=screen.getByRole("textbox");fireEvent.change(input,{target:{value:"保留的草稿"}});
    if (mode !== "default") {
      expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();
      expect(input).toHaveValue("保留的草稿");
      fireEvent.change(input,{target:{value:"继续，保留刚才修改的内容"}});
      fireEvent.keyDown(input,{key:"Enter",code:"Enter"});
      expect(baseProps.onSend).toHaveBeenCalledExactlyOnceWith("继续，保留刚才修改的内容",[]);
      await act(async()=>finish(true));
    } else {
      const resume=screen.getByRole("button",{name:"继续任务"});expect(resume.closest('[data-msg-id="a"]')).not.toBeNull();expect(resume.closest(".chatview__footer")).toBeNull();
      fireEvent.click(resume);fireEvent.click(resume);expect(baseProps.onSend).toHaveBeenCalledTimes(1);expect(baseProps.onSend).toHaveBeenCalledWith("续做原任务", [], undefined, expect.any(String), undefined);
      await act(async()=>finish(false));expect(input).toHaveValue("保留的草稿");expect(screen.getByRole("button",{name:"继续任务"})).toBeEnabled();
    }
    expect(container.querySelectorAll(".session-turn-feedback")).toHaveLength(1);expect(automationResume).not.toHaveBeenCalled();
    expect(screen.queryByRole("button",{name:/^重试$|^重新执行$/})).toBeNull();
  });
  it("重启后的电脑任务通过普通轮次入口恢复，切换会话不泄露旧暂停状态", async () => {
    setStore({agentMode:"computer_use",streaming:false,streamingMessageId:null,messages:[{id:"a",role:"assistant",complete:true,parts:[{kind:"text",text:"已有内容"}]}]});
    automationState.status={sessionId:"unified",mode:"computer_use",paused:true,task:{phase:"paused",reason:"application_restarted",scope:"编辑报告",authorized:false,generation:2},
      allowPrivateNetwork:false,browser:{available:true},browserRunning:false,browserHasData:false,computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    baseProps.onSend.mockResolvedValue(true);const view=renderChat();
    expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();
    fireEvent.change(screen.getByRole("textbox"),{target:{value:"接着完成刚才的任务"}});
    fireEvent.keyDown(screen.getByRole("textbox"),{key:"Enter",code:"Enter"});
    await waitFor(()=>expect(baseProps.onSend).toHaveBeenCalledWith("接着完成刚才的任务",[]));
    setStore({sessionId:"other",messages:[],control:undefined});view.rerender(<ThemeProvider><ChatView {...baseProps}/></ThemeProvider>);
    expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();
  });
  it("具体自动化授权沿用普通卡片，等待期间不能提前发送队列消息", () => {
    setStore({agentMode:"browser_use"});automationState.approvals=[{requestId:"r",sessionId:"unified",tool:"browser_click",title:"是否允许发送？",description:"核对收件人",details:{}}];
    renderChat();expect(screen.getAllByRole("region",{name:"操作授权"})).toHaveLength(1);expect(screen.queryByText("正在等待模型响应")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"),{target:{value:"待发送的消息"}});
    expect(screen.getByRole("button",{name:"加入队列"})).toBeDisabled();
  });
  it("关闭操作权限后提示核对原任务，并可直达权限设置", () => {
    setStore({agentMode:"browser_use",streaming:false,streamingMessageId:null,
      messages:[{id:"a",role:"assistant",complete:true,parts:[{kind:"text",text:"已查看报告"}]}]});
    automationState.status={sessionId:"unified",mode:"browser_use",paused:true,
      task:{phase:"paused",reason:"automation_disabled",scope:"查看网页报告",authorized:false,generation:2},
      allowPrivateNetwork:false,browser:{available:true},browserRunning:false,browserHasData:false,
      computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    const onOpenSecuritySettings = vi.fn();
    render(<ThemeProvider><ChatView {...baseProps} onOpenSecuritySettings={onOpenSecuritySettings}/></ThemeProvider>);
    expect(screen.getByText(/先核对执行结果/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看操作权限" }));
    expect(onOpenSecuritySettings).toHaveBeenCalledOnce();
    expect(baseProps.onSend).not.toHaveBeenCalled();
  });
  it("没有可恢复的电脑任务上下文时引导补充要求，不提供无效的继续按钮", () => {
    setStore({agentMode:"computer_use",streaming:false,streamingMessageId:null,control:{action:"pause",phase:"paused",requestedAt:1}});
    automationState.status={sessionId:"unified",mode:"computer_use",paused:true,allowPrivateNetwork:false,browser:{available:true},browserRunning:false,browserHasData:false,computer:{available:true,platform:"macOS",screenCapture:true,inputControl:true}};
    renderChat();expect(screen.getByText("任务已暂停，可发送新消息说明接下来要做什么")).toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"继续任务"})).toBeNull();expect(screen.getByRole("textbox")).toBeEnabled();
  });

});

it("已消费的聊天链接在切回会话时不再打开第二次", async () => {
  const ipc = vi.fn(async (command: string, _args: { action?: { kind: string } }) =>
    command === "browser_panel" ? { tabs: [], activeId: null,
      developmentEndpoints: [], canGoBack: false, canGoForward: false } : undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    setStore({ sessionId: "browser-link-a", messages: [{
      id: "browser-link-message", role: "assistant", complete: true,
      parts: [{ kind: "text", text: "[打开评审网页](https://example.com/review-link)" }],
    }] });
    const { rerender } = renderChat();
    const link = await screen.findByRole("link", { name: "打开评审网页" });
    fireEvent.click(link);
    await waitFor(() => expect(ipc.mock.calls.some(([name, args]) =>
      name === "open_url" && (args as { url?: string }).url === "https://example.com/review-link")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "在侧栏预览网页" }));
    const opens = () => ipc.mock.calls.filter(([command, args]) => command === "browser_panel"
      && args?.action?.kind === "open");
    await waitFor(() => expect(opens()).toHaveLength(1));
    setStore({ sessionId: "browser-link-b", messages: [] });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    setStore({ sessionId: "browser-link-a", messages: [] });
    rerender(<ThemeProvider><ChatView {...baseProps} /></ThemeProvider>);
    await act(async () => {});
    expect(opens()).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("本地服务链接进入侧栏，并且打开前确认准确端口", async () => {
  const url = "http://127.0.0.1:4317/preview";
  const ipc = vi.fn(async (_name: string, _args: object) => undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    setStore({ sessionId: "local-preview", messages: [{
      id: "local-preview-message", role: "assistant", complete: true,
      parts: [{ kind: "text", text: `[查看预览](${url})` }],
    }] });
    renderChat();
    fireEvent.click(await screen.findByRole("link", { name: "查看预览" }));
    expect(await screen.findByRole("group", { name: "本地端口授权" })).toHaveTextContent("127.0.0.1:4317");
    expect(ipc.mock.calls.some(([command]) => command === "open_url")).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("真正启动网页任务时打开侧栏的任务浏览器入口", async () => {
  const sessionId = "active-browser-task";
  setStore({ sessionId, messages: [] });
  automationState.status = {
    sessionId, mode: "browser_use", paused: false,
    task: { phase: "running", reason: null, scope: "查看网页", authorized: true, generation: 2, runId: "web-task" },
    allowPrivateNetwork: false, browser: { available: true }, browserRunning: true, browserHasData: true,
    browserUrl: "https://example.com/task", browserTitle: "任务页面",
    computer: { available: false, platform: "local", screenCapture: false, inputControl: false },
  };
  renderChat();
  expect(await screen.findByRole("button", { name: "暂停并打开任务浏览器" })).toBeInTheDocument();
  expect(screen.getByText("任务页面")).toBeInTheDocument();
});

it.each([
  ["连接了已有浏览器", true, true],
  ["没有可用的独立浏览器", false, false],
] as const)("%s时，聊天链接直接使用系统浏览器", async (_label, extensionConnected, available) => {
  const sessionId = "browser-link-external";
  const url = "https://example.com/external";
  const ipc = vi.fn(async () => undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  try {
    automationState.status = {
      sessionId, mode: "default", paused: false, extensionConnected, allowPrivateNetwork: false,
      browser: { available }, browserRunning: false, browserHasData: false,
      computer: { available: false, platform: "local", screenCapture: false, inputControl: false },
    };
    setStore({ sessionId, messages: [{
      id: "external-link-message", role: "assistant", complete: true,
      parts: [{ kind: "text", text: `[打开外部网页](${url})` }],
    }] });
    renderChat();
    fireEvent.click(await screen.findByRole("link", { name: "打开外部网页" }));
    await waitFor(() => expect(ipc).toHaveBeenCalledWith("open_url", { url }, undefined));
    expect(screen.queryByRole("textbox", { name: "预览网址" })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
