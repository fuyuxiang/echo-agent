import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { installFocusVisibility } from "@/lib/focus-visibility";
import { MessageItem } from "../MessageItem";
import { ThemeProvider } from "../ThemeProvider";
import type { ChatMessage } from "@/stores/session-store";
import { useMessageDay } from "@/lib/message-time";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

const completedMessage: ChatMessage = {
  id: "assistant-actions",
  role: "assistant",
  complete: true,
  parts: [
    { kind: "text", text: "**第一段**" },
    { kind: "text", text: "第二段" },
  ],
};

function renderMessage(
  message: ChatMessage = completedMessage,
  props: Partial<React.ComponentProps<typeof MessageItem>> = {},
) {
  return render(
    <ThemeProvider>
      <MessageItem message={message} streaming={false} {...props} />
    </ThemeProvider>,
  );
}

function openReplyExportMenu() {
  fireEvent.click(screen.getByRole("button", { name: "更多" }));
  return screen.getByRole("menu", { name: "导出当前回复" });
}

it("仅引用的消息编辑后保持空正文，不添加分析附件的提示", async () => {
  const onSend = vi.fn();
  const onClose = vi.fn();
  renderMessage({
    id: "quoted", role: "user", complete: true, parts: [], replyQuotes: [{ source: "sideChat", text: "侧边回复" }],
  }, { edit: { active: true, sendDisabled: false, onOpen: vi.fn(), onClose, onSend } });
  expect(screen.getByRole("button", { name: "1 条引用" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onSend).toHaveBeenCalledWith("", []);
});

it("操作栏时间使用本地自然日，跨午夜时当前会话无需重载", () => {
  const sentAt = new Date(2026, 10, 9, 23, 58, 10).getTime();
  const endedAt = new Date(2026, 10, 9, 23, 59, 59).getTime();
  const user: ChatMessage = { id: "timed-user", role: "user", complete: true, sentAt, parts: [{ kind: "text", text: "核对资料" }] };
  function Conversation() {
    const messageDay = useMessageDay();
    return <ThemeProvider>
      <MessageItem message={user} messageDay={messageDay} streaming={false} />
      <MessageItem message={{ ...completedMessage, endedAt }} messageDay={messageDay} streaming={false} latest />
    </ThemeProvider>;
  }
  vi.useFakeTimers();
  vi.setSystemTime(endedAt);
  try {
    const view = render(<Conversation />);
    const [sent, ended] = [...view.container.querySelectorAll("time")];
    expect(sent).toHaveTextContent("23:58");
    expect(sent?.nextElementSibling).toContainElement(screen.getByRole("button", { name: "复制" }));
    expect(ended).toHaveTextContent("23:59");
    expect(ended?.previousElementSibling).toHaveClass("msg__actions--latest");
    expect(ended).toHaveAttribute("title", "本轮结束于 2026年11月9日 23:59:59");
    expect(ended).toHaveAttribute("datetime", new Date(endedAt).toISOString());
    act(() => vi.advanceTimersByTime(1_000));
    expect(sent).toHaveTextContent("昨天 23:58");
    expect(ended).toHaveTextContent("昨天 23:59");
  } finally {
    vi.useRealTimers();
  }
});

it("旧记录和生成中的回复没有结束时间，停止后的部分回复有独立提示", () => {
  const endedAt = new Date(2026, 0, 1, 0, 1).getTime();
  const messageDay = new Date(2026, 0, 1).getTime();
  const old = renderMessage({ ...completedMessage, completedAt: endedAt }, { messageDay });
  expect(old.container.querySelector("time")).toBeNull();
  old.unmount();
  const running = renderMessage({ ...completedMessage, endedAt, complete: false }, { streaming: true, messageDay });
  expect(running.container.querySelector("time")).toBeNull();
  running.unmount();
  const stopped = renderMessage({ ...completedMessage, endedAt, stopReason: "cancelled" }, { messageDay });
  expect(stopped.container.querySelector("time")).toHaveAttribute("title", "执行停止于 2026年1月1日 00:01:00");
});

it.each([
  { scenario: "模型额度用尽", stopReason: "error", agentResult: "quota exhausted", parts: [], label: "本轮结束于" },
  { scenario: "需要系统权限", stopReason: "error", agentResult: "需要授予 EchoAgent 屏幕录制权限。", parts: [], label: "本轮结束于" },
  { scenario: "停止且无正文", stopReason: "cancelled", parts: [], label: "执行停止于" },
  { scenario: "历史工具轮次", stopReason: "end_turn", parts: [{ kind: "tool_call", toolCall: {
    toolCallId: "report", title: "写入报告", kind: "write", status: "completed", content: [],
  } }], label: "本轮结束于" },
] satisfies Array<Pick<ChatMessage, "stopReason" | "agentResult" | "parts"> & { scenario: string; label: string }>)
  ("$scenario 有持久结束时间时可以单独展示时间", ({ stopReason, agentResult, parts, label }) => {
    const endedAt = new Date(2026, 0, 1, 8, 23, 45).getTime();
    const { container } = renderMessage({ ...completedMessage, endedAt, stopReason, agentResult, parts }, {
      messageDay: new Date(2026, 0, 1).getTime(),
    });
    const time = container.querySelector("time");
    expect(time).toHaveTextContent("08:23");
    expect(time).toHaveAttribute("aria-label", `${label} 2026年1月1日 08:23:45`);
    expect(screen.queryByRole("group", { name: "回复操作" })).toBeNull();
  });

describe("assistant message actions", () => {
  it.each([
    { scenario: "实时回复", streaming: true },
    { scenario: "历史回复", streaming: false },
  ])("$scenario的执行详情只显示可见的操作记录", ({ streaming }) => {
    const memorySources = ["memory-entry-id", "workspace/REMEMBERED.md · 1–9"];
    renderMessage({
      ...completedMessage,
      complete: !streaming,
      replayed: !streaming,
      stopReason: streaming ? undefined : "end_turn",
      memorySources,
      parts: [
        { kind: "text", phase: "commentary", text: "先检查工作目录。" },
        ...completedMessage.parts,
      ],
    }, { streaming });
    expect(screen.getByText("第二段")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /展开过程|查看过程/ }));
    expect(screen.getByText("先检查工作目录。")).toBeVisible();
    expect(screen.queryByText(/本轮参考了.*记忆来源/)).toBeNull();
    for (const source of memorySources) expect(screen.queryByText(source)).toBeNull();
  });

  it("只有记忆来源时不单独生成过程入口", () => {
    renderMessage({ ...completedMessage, memorySources: ["workspace/REMEMBERED.md · 1–9"] });
    expect(screen.getByText("第二段")).toBeVisible();
    expect(screen.queryByRole("button", { name: /查看过程/ })).toBeNull();
  });

  it("回复操作栏可以从当前轮次从这条回复继续，并说明禁用原因", () => {
    const onContinue = vi.fn();
    const view = renderMessage(completedMessage, {onContinueInNewConversation:onContinue});
    fireEvent.click(screen.getByRole("button", { name: "从这条回复继续" }));
    expect(onContinue).toHaveBeenCalledOnce();
    view.unmount();
    renderMessage(completedMessage, {onContinueInNewConversation:onContinue,continuationDisabled:true,continuationDisabledReason:"等待执行结束"});
    const item = screen.getByRole("button", { name: "从这条回复继续" });
    expect(item).toBeDisabled();
    expect(item).toHaveAttribute("title","等待执行结束");
  });
  it("只有未闭合推理标签时不提供复制或导出内部文本的入口", () => {
    renderMessage({ id: "reasoning-only", role: "assistant", complete: true, parts: [{ kind: "text", text: "<analysis>内部内容" }] });
    expect(screen.queryByRole("button", { name: "复制纯文本" })).toBeNull();
    expect(screen.queryByRole("group", { name: "回复操作" })).toBeNull();
  });
  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("把完成后的操作栏放在回复正文之后", () => {
    const { container } = renderMessage(completedMessage, { latest: true });
    const header = container.querySelector(".msg__header");
    const body = container.querySelector(".msg__body");
    const actions = screen.getByRole("group", { name: "回复操作" });

    expect(header).toBeNull();
    expect(screen.getByText("EchoPilot", { exact: true })).toHaveClass("sr-only");
    expect(body).not.toBeNull();
    expect(body!.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actions).toHaveClass("msg__actions--footer", "msg__actions--latest");
  });

  it.each(["提炼技能", "导出回复"])("仅在点击%s时恢复工作区，恢复失败后可以重试", async action => {
    const documents = await import("@/lib/document-export");
    const exportSpy = vi.spyOn(documents, "exportDocument").mockResolvedValue(null);
    const onExtractSkill = vi.fn(), onToast = vi.fn();
    let restored!: () => void;
    const ensureWorkspace = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("工作目录暂时不可用"))
      .mockImplementationOnce(() => new Promise<void>(resolve => { restored = resolve; }));
    const trigger = () => fireEvent.click(action === "提炼技能"
      ? screen.getByRole("button", { name: "从任务提炼技能" })
      : within(openReplyExportMenu()).getByRole("menuitem", { name: "导出为Word" }));
    try {
      renderMessage(completedMessage, { sessionId: "history", ensureWorkspace, onExtractSkill, onToast });
      expect(ensureWorkspace).not.toHaveBeenCalled();
      trigger();
      await waitFor(() => expect(onToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("工作目录暂时不可用")));
      trigger();
      expect(ensureWorkspace).toHaveBeenCalledTimes(2);
      expect(onExtractSkill).not.toHaveBeenCalled();
      expect(exportSpy).not.toHaveBeenCalled();
      await act(async () => { restored(); });
      if (action === "提炼技能") expect(onExtractSkill).toHaveBeenCalledOnce();
      else expect(exportSpy).toHaveBeenCalledExactlyOnceWith("**第一段**", "**第一段**\n\n第二段", "docx", "history");
    } finally {
      exportSpy.mockRestore();
    }
  });

  it("Markdown 保存正式回复源码并排除中间过程，取消后可以重试", async () => {
    const documents = await import("@/lib/document-export");
    const exportSpy = vi.spyOn(documents, "exportDocument").mockResolvedValue(null);
    const markdown = "# 中文报告\n\n| 项目 | 编号 |\n| --- | --- |\n| 库存 | 001 |\n\n```text\n甲 < 乙\n```";
    const onToast = vi.fn();
    try {
      renderMessage({ ...completedMessage, parts: [
        { kind: "text", phase: "commentary", text: "中间过程" },
        { kind: "text", text: markdown },
      ] }, { onToast });

      const trigger = screen.getByRole("button", { name: "更多" });
      expect(trigger).toHaveAttribute("data-tip", "更多");
      const markdownItem = within(openReplyExportMenu()).getByRole("menuitem", { name: "导出为Markdown" });
      fireEvent.click(markdownItem);
      expect(exportSpy).toHaveBeenCalledWith("中文报告", markdown, "md", undefined);
      expect(screen.queryByRole("menu", { name: "导出当前回复" })).toBeNull();
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
      expect(onToast).not.toHaveBeenCalled();
      expect(trigger).toHaveFocus();
      expect(within(openReplyExportMenu()).getByRole("menuitem", { name: "导出为Markdown" })).toBeEnabled();
    } finally {
      exportSpy.mockRestore();
    }
  });

  it("默认复制只带正式答案，不泄露折叠的中间过程", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderMessage({
      id: "assistant-process-copy",
      role: "assistant",
      complete: true,
      parts: [
        {
          kind: "text",
          text: "<think>I should inspect the project first.</think>\n\n这是用户需要的正式答案。",
          streamId: "generation-1",
        },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "复制纯文本" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("这是用户需要的正式答案。"));
    expect(writeText).not.toHaveBeenCalledWith(expect.stringContaining("I should inspect"));
  });

  it("Escape 关闭导出菜单并把焦点还给触发器", async () => {
    renderMessage();
    const trigger = screen.getByRole("button", { name: "更多" });
    openReplyExportMenu();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "导出当前回复" })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("导出格式菜单支持键盘导航与 Escape 返回", async () => {
    renderMessage();
    const trigger = screen.getByRole("button", { name: "更多" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = within(screen.getByRole("menu", { name: "导出当前回复" }));
    const markdown = menu.getByRole("menuitem", { name: "导出为Markdown" });
    const word = menu.getByRole("menuitem", { name: "导出为Word" });
    await waitFor(() => expect(markdown).toHaveFocus());
    fireEvent.keyDown(markdown, { key: "ArrowDown" });
    await waitFor(() => expect(word).toHaveFocus());
    fireEvent.keyDown(word, { key: "ArrowDown" });
    await waitFor(() => expect(menu.getByRole("menuitem", { name: "导出为PDF" })).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "导出当前回复" })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("导出菜单只包含五种可选格式", async ({ onTestFinished }) => {
    onTestFinished(installFocusVisibility());
    const user = userEvent.setup();
    renderMessage();
    await user.click(screen.getByRole("button", { name: "更多" }));
    const menu = await screen.findByRole("menu", { name: "导出当前回复" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["导出为Markdown", "导出为Word", "导出为PDF", "导出为PPT", "导出为Excel"]);
    expect(Array.from(menu.children)).toEqual(items);
    for (const item of items) {
      expect(item).toBeEnabled();
      expect(item).not.toHaveAttribute("aria-disabled", "true");
    }
    await waitFor(() => expect(items[0]).toHaveFocus());
  });

  it("支持导出菜单首尾导航及离开时的焦点行为", async () => {
    renderMessage();
    const trigger = screen.getByRole("button", { name: "更多" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = within(screen.getByRole("menu", { name: "导出当前回复" }));
    const markdown = menu.getByRole("menuitem", { name: "导出为Markdown" });
    const excel = menu.getByRole("menuitem", { name: "导出为Excel" });
    await waitFor(() => expect(markdown).toHaveFocus());
    fireEvent.keyDown(markdown, { key: "End" });
    await waitFor(() => expect(excel).toHaveFocus());
    fireEvent.keyDown(excel, { key: "ArrowDown" });
    await waitFor(() => expect(markdown).toHaveFocus());
    fireEvent.keyDown(markdown, { key: "ArrowUp" });
    await waitFor(() => expect(excel).toHaveFocus());
    fireEvent.keyDown(excel, { key: "Home" });
    await waitFor(() => expect(markdown).toHaveFocus());

    const nextAction = screen.getByRole("button", { name: "复制纯文本" });
    act(() => nextAction.focus());
    await waitFor(() => expect(screen.queryByRole("menu", { name: "导出当前回复" })).toBeNull());
    expect(nextAction).toHaveFocus();
  });

  it("根据终态区分重新生成和重新执行", () => {
    const onRetry = vi.fn();
    const { rerender } = renderMessage(completedMessage, { onRetry, sessionId: "retry-actions" });
    const actions = screen.getByRole("group", { name: "回复操作" });
    expect(within(actions).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual([
      "复制纯文本", "朗读回复", "重新生成", "更多",
    ]);
    expect(screen.getByRole("button", { name: "重新生成" })).toBeEnabled();
    openReplyExportMenu();
    expect(screen.queryByRole("menuitem", { name: "重新生成" })).toBeNull();

    rerender(
      <ThemeProvider>
        <MessageItem
          message={{
            id: "failed-actions",
            role: "assistant",
            complete: true,
            parts: [],
            stopReason: "error",
          }}
          streaming={false}
          onRetry={onRetry}
          retrying
        />
      </ThemeProvider>,
    );
    const retry = screen.getByRole("button", { name: "正在重试…" });
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("button", { name: "复制纯文本" })).toBeNull();
    expect(screen.queryByRole("button", { name: "更多" })).toBeNull();
  });

  it("工具轮次将技能提炼入口放在重新执行前面", () => {
    const onRetry = vi.fn();
    const onExtractSkill = vi.fn();
    renderMessage({
      id: "assistant-tool-actions",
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
        { kind: "text", text: "命令已完成。" },
      ],
    }, { onRetry, onExtractSkill, onContinueInNewConversation: vi.fn() });

    const extract = screen.getByRole("button", { name: "从任务提炼技能" });
    const button = screen.getByRole("button", { name: "重新执行" });
    expect(extract.nextElementSibling).toBe(button);
    const actions = within(screen.getByRole("group", { name: "回复操作" }));
    expect(actions.getAllByRole("button").slice(0, 5).map(action =>
      action.getAttribute("data-tip") ?? action.getAttribute("title"),
    )).toEqual(["复制", "朗读", "从此处开始新会话", "将任务提炼为技能", "重新执行"]);
    fireEvent.click(extract);
    expect(onExtractSkill).toHaveBeenCalledOnce();
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledWith("reexecute");
    openReplyExportMenu();
    expect(screen.queryByRole("menuitem", { name: "从任务提炼技能" })).toBeNull();
  });

  it("流式回复完成前不显示读后操作", () => {
    renderMessage({ ...completedMessage, complete: false }, { streaming: true });
    expect(screen.queryByRole("group", { name: "回复操作" })).toBeNull();
  });
});

describe("progressive reply actions preserve business scope", () => {
  it("同一个回复操作栏按钮可以开始和停止朗读", async () => {
    const { registerTtsProvider, resetVoiceRegistry } = await import("@/lib/voice-contract");
    const stop = vi.fn(), speak = vi.fn(() => stop);
    registerTtsProvider({id:"test-reply-tts",isAvailable:()=>true,speak});
    renderMessage();
    const speakButton = screen.getByRole("button", { name: "朗读回复" });
    fireEvent.click(speakButton);
    expect(speak).toHaveBeenCalledWith("第一段 第二段", "zh-CN", expect.anything());
    expect(screen.getByRole("button", { name: "停止朗读" })).toBe(speakButton);
    expect(speakButton).toHaveAttribute("data-tip", "停止朗读");
    fireEvent.click(speakButton);
    expect(stop).toHaveBeenCalledOnce();
    expect(speakButton).toHaveAccessibleName("朗读回复");
    resetVoiceRegistry();
  });
  it("办公导出只导出当前回复并登记到当前会话，忙碌状态直接可见", async () => {
    const documents = await import("@/lib/document-export");
    const catalog = await import("@/lib/artifact-catalog");
    let finish!: (value: never) => void;
    const exportSpy = vi.spyOn(documents,"exportDocument").mockImplementation(() => new Promise(resolve=>{finish=resolve;}));
    const artifact = {id:"exported-reply",path:"/reply-workspace/reply.docx",kind:"document_export",status:"completed",title:"Reply",toolCallId:"receipt"};
    const registerSpy = vi.spyOn(catalog,"registerDocumentArtifact").mockImplementation(()=>(artifact as never));
    const onOpenArtifact = vi.fn();
    renderMessage(completedMessage,{sessionId:"reply-scope",cwd:"/reply-workspace",onOpenArtifact});
    fireEvent.click(within(openReplyExportMenu()).getByRole("menuitem", { name: "导出为Word" }));
    expect(exportSpy).toHaveBeenCalledWith("**第一段**", "**第一段**\n\n第二段", "docx", "reply-scope");
    expect(screen.getByRole("status")).toHaveTextContent("正在导出 DOCX");
    await act(async()=>finish({path:"/reply-workspace/reply.docx",format:"docx"} as never));
    expect(registerSpy).toHaveBeenCalledWith(expect.objectContaining({path:"/reply-workspace/reply.docx"}),"reply-scope","**第一段**","/reply-workspace");
    expect(screen.queryByTitle(artifact.path)).toBeNull();
    expect(screen.getByText("reply.docx")).toHaveAttribute("data-tip-overflow", "reply.docx");
    fireEvent.click(screen.getByRole("button",{name:/reply.docx.*查看成果/}));
    expect(onOpenArtifact).toHaveBeenCalledWith(artifact);
    exportSpy.mockRestore(); registerSpy.mockRestore();
  });
});
