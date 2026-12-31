import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueuePanel } from "../QueuePanel";
import { bindQueueRecipients } from "@/lib/queue-recipient";
import { pauseChangedQueueRecipients, useMessageQueueStore } from "@/stores/message-queue-store";

const resetStore = () => useMessageQueueStore.setState({ queues: {} });

describe("QueuePanel", () => {
  beforeEach(resetStore);

  it("空队列时不渲染", () => {
    const { container } = render(<QueuePanel sessionId="s1" />);
    expect(container.firstChild).toBeNull();
  });

  it("渲染队列条目并显示序号与文本", () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "第一条");
    s.enqueue("s1", "第二条");
    render(<QueuePanel sessionId="s1" />);
    expect(screen.getByText("待发送队列(2)")).toBeInTheDocument();
    expect(screen.getByText("第一条")).toBeInTheDocument();
    expect(screen.getByText("第二条")).toBeInTheDocument();
  });

  it("收起队列时操作不可聚焦，展开后仍能修改或删除原条目", () => {
    useMessageQueueStore.getState().enqueue("s1", "第一条");
    render(<QueuePanel sessionId="s1" collapsible />);
    const toggle = screen.getByRole("button", { name: "待发送 1 条" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("list", { name: "待发送队列" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.queryByRole("button", { name: "待发送 1 条" })).toBeNull();
  });

  it("删除按钮从队列移除条目", () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "第一条");
    render(<QueuePanel sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(useMessageQueueStore.getState().getQueue("s1")).toHaveLength(0);
  });

  it("点击文本进入编辑,Enter 提交修改", () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "原文");
    render(<QueuePanel sessionId="s1" />);
    fireEvent.click(screen.getByText("原文"));
    const edit = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(edit, { target: { value: "改后" } });
    fireEvent.keyDown(edit, { key: "Enter", shiftKey: false });
    expect(useMessageQueueStore.getState().getQueue("s1")[0].text).toBe("改后");
  });

  it("同一条消息中只有同名附件提示路径", () => {
    const paths = ["/tmp/说明.md", "/a/方案.docx", "C:\\b\\方案.docx"];
    useMessageQueueStore.getState().enqueue("s1", "请比较", paths);
    render(<QueuePanel sessionId="s1" />);
    expect(screen.getByText(/说明.md/).closest("[title], [data-tip]")).toBeNull();
    expect(screen.getAllByText(/方案.docx/).map(item => item.dataset.tip)).toEqual(paths.slice(1));
  });

  it("清空说明仍保留附件，只有附件的消息也可以通过键盘编辑", () => {
    useMessageQueueStore.getState().enqueue("s1", "原说明", ["/tmp/方案.docx"]);
    render(<QueuePanel sessionId="s1" />);
    fireEvent.click(screen.getByText("原说明"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "   " } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(useMessageQueueStore.getState().getQueue("s1")).toMatchObject([{ text: "", attachments: ["/tmp/方案.docx"] }]);
    const edit = screen.getByRole("button", { name: "编辑消息：仅附件消息" });
    edit.focus();
    expect(edit).toHaveFocus();
    fireEvent.click(edit);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "补充说明" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(useMessageQueueStore.getState().getQueue("s1")[0].text).toBe("补充说明");
  });

  it("队列编辑保存失败时保留输入并显示错误，存储恢复后可以重试", () => {
    useMessageQueueStore.getState().enqueue("s1", "原文");
    render(<QueuePanel sessionId="s1" onSendNow={vi.fn()} />);
    fireEvent.click(screen.getByText("原文"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "不能丢的修改" } });
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disk full"); });
    try {
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      expect(screen.getByRole("alert")).toHaveTextContent("未能保存");
      expect(screen.getByRole("textbox")).toHaveValue("不能丢的修改");
      expect(screen.getByRole("button", { name: "立即发送" })).toBeDisabled();
      expect(useMessageQueueStore.getState().getQueue("s1")[0].text).toBe("原文");
    } finally { write.mockRestore(); }
    const queue = useMessageQueueStore.getState();
    const id = queue.getQueue("s1")[0].id;
    act(() => {
      expect(queue.claimNext("s1", "automatic")).toBeNull();
      expect(queue.claimById("s1", id, "manual")).toBeNull();
    });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(useMessageQueueStore.getState().getQueue("s1")[0].text).toBe("不能丢的修改");
  });

  it("暂停/恢复切换状态", () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "条目");
    render(<QueuePanel sessionId="s1" />);
    const toggle = screen.getByRole("button", { name: "暂停" });
    fireEvent.click(toggle);
    expect(useMessageQueueStore.getState().getQueue("s1")[0].status).toBe("paused");
    // 切换后按钮文案变为「恢复」。
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect(useMessageQueueStore.getState().getQueue("s1")[0].status).toBe("queued");
  });

  it("同一批暂停消息只提示一次接收方，删除附件行后只提示核对模型", () => {
    const model = { id: "organization/route-1", label: "通用模型", source: "organization" } as const;
    let authority = "initial";
    const unbind = bindQueueRecipients(() => ({ modelId: model.id, authority, boundary: 1 }));
    try {
      const queue = useMessageQueueStore.getState();
      queue.enqueue("s1", "核对附件", ["/tmp/报告.xlsx"]);
      queue.enqueue("s1", "整理摘要");
      authority = "updated";
      pauseChangedQueueRecipients();
      render(<QueuePanel sessionId="s1" modelId={model.id} models={[model]} />);
      expect(screen.getByRole("status")).toHaveTextContent("请核对「通用模型 · 组织」和附件后恢复");
      expect(screen.queryByText(/organization\/route-1|已暂停自动续发/)).toBeNull();
      fireEvent.click(screen.getAllByRole("button", { name: "删除" })[0]);
      expect(screen.getByRole("status")).toHaveTextContent("请核对「通用模型 · 组织」后恢复");
      expect(screen.queryByText(/附件/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "恢复" }));
      expect(screen.queryByRole("status")).toBeNull();
      expect(queue.getQueue("s1")[0].recipient?.authority).toBe("updated");
    } finally { unbind(); }
  });

  it("手动暂停时不重复提示，模型不可用时不显示旧连接且不允许恢复", () => {
    const model = { id: "organization/route-2", label: "通用模型" };
    let available = true;
    const unbind = bindQueueRecipients(() => available ? { modelId: model.id, authority: "a", boundary: 1 } : undefined);
    try {
      const queue = useMessageQueueStore.getState();
      queue.enqueue("s1", "普通消息");
      queue.enqueue("s1", "后续消息");
      render(<QueuePanel sessionId="s1" modelId={model.id} models={[model]} />);
      fireEvent.click(screen.getAllByRole("button", { name: "暂停" })[0]);
      expect(screen.queryByText(/核对|通用模型|organization\//)).toBeNull();
      available = false;
      act(() => pauseChangedQueueRecipients());
      expect(screen.getByRole("status")).toHaveTextContent("暂时无法确认接收方");
      expect(screen.queryByText(/通用模型|organization\//)).toBeNull();
      fireEvent.click(screen.getAllByRole("button", { name: "恢复" })[1]);
      expect(screen.getAllByText(/暂时无法确认接收方/)).toHaveLength(1);
      expect(queue.getQueue("s1").every(item => item.status === "paused")).toBe(true);
    } finally { unbind(); }
  });

  it("上移/下移调整顺序", () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "a");
    s.enqueue("s1", "b");
    render(<QueuePanel sessionId="s1" />);
    // 第二条上移。
    const ups = screen.getAllByRole("button", { name: "上移" });
    fireEvent.click(ups[1]);
    expect(
      useMessageQueueStore.getState().getQueue("s1").map((i) => i.text),
    ).toEqual(["b", "a"]);
  });

  it("立即发送:本地提交仍显示发送中，原生确认后隐藏，完成后释放内部记录", async () => {
    const s = useMessageQueueStore.getState();
    const id = s.enqueue("s1", "马上发");
    const onSendNow = vi.fn((_text: string, _attachments?: string[], queueItemId?: string) => {
      useMessageQueueStore.getState().claimById("s1", queueItemId!, "prompt-1");
      return true;
    });
    render(<QueuePanel sessionId="s1" onSendNow={onSendNow} />);
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    expect(onSendNow).toHaveBeenCalledWith("马上发", [], id);
    await waitFor(() => {
      expect(useMessageQueueStore.getState().getQueue("s1")[0]).toMatchObject({
        id,
        status: "sending",
        promptId: "prompt-1",
      });
    });
    expect(screen.getByText("待发送队列(1)")).toBeInTheDocument();
    act(() => useMessageQueueStore.getState().acknowledgePrompt("s1", "prompt-1"));
    expect(screen.queryByRole("list", { name: "待发送队列" })).toBeNull();
    expect(useMessageQueueStore.getState().getQueue("s1")[0]).toMatchObject({ id, status: "accepted" });
    act(() => {
      useMessageQueueStore.getState().settleSending("s1", "consume", "prompt-1");
    });
    expect(useMessageQueueStore.getState().getQueue("s1")).toHaveLength(0);
  });

  it("隐藏的已接收记录不占待发送计数，重排和删除仍精确作用于可见消息", () => {
    const queue = useMessageQueueStore.getState();
    const first = queue.enqueue("s1", "已接收一");
    queue.enqueue("s1", "a");
    const middle = queue.enqueue("s1", "已接收二");
    queue.enqueue("s1", "b");
    for (const id of [first, middle]) {
      queue.claimById("s1", id, id);
      queue.acknowledgePrompt("s1", id);
    }
    render(<QueuePanel sessionId="s1" streaming onSendNow={vi.fn()} />);
    expect(screen.getByText("待发送队列(2)")).toBeInTheDocument();
    expect(screen.queryByText("已接收一")).toBeNull();
    expect(screen.getAllByRole("button", { name: "上移" })[0]).toBeDisabled();
    fireEvent.click(screen.getAllByRole("button", { name: "上移" })[1]);
    expect(queue.getQueue("s1").filter(item => item.status === "queued").map(item => item.text)).toEqual(["b", "a"]);
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("1b");
    fireEvent.click(screen.getAllByRole("button", { name: "下移" })[0]);
    expect(queue.getQueue("s1").filter(item => item.status === "queued").map(item => item.text)).toEqual(["a", "b"]);
    fireEvent.click(screen.getAllByRole("button", { name: "删除" })[0]);
    expect(screen.getByText("待发送队列(1)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.queryByRole("list", { name: "待发送队列" })).toBeNull();
    expect(queue.getQueue("s1").map(item => item.id)).toEqual([first, middle]);
  });

  it("接收后执行失败会保留内容，取消确认不会重发，确认后才恢复", () => {
    const queue = useMessageQueueStore.getState();
    const id = queue.enqueue("s1", "可能已经改过文件");
    queue.claimById("s1", id, "failed-prompt");
    queue.acknowledgePrompt("s1", "failed-prompt");
    queue.settleSending("s1", "retry", "failed-prompt");
    const send = vi.fn();
    render(<QueuePanel sessionId="s1" onSendNow={send} />);
    expect(screen.getByText("执行失败，等待确认")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect(screen.getByRole("dialog", { name: "重新发送这条消息？" })).toHaveTextContent("部分操作可能已完成。请先检查任务记录，避免重复执行");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(queue.getQueue("s1")[0].status).toBe("paused");
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    fireEvent.click(screen.getByRole("button", { name: "重新发送" }));
    expect(queue.getQueue("s1")[0]).toMatchObject({ id, status: "queued", promptId: undefined, recovery: undefined });
    expect(send).not.toHaveBeenCalled();
  });

  it("运行时拒绝或发送失败时保留队列项", async () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "不能丢");
    render(<QueuePanel sessionId="s1" onSendNow={() => Promise.resolve(false)} />);
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    await waitFor(() => {
      expect(useMessageQueueStore.getState().getQueue("s1")).toHaveLength(1);
    });
  });

  it("发送结果待确认的历史编辑稿不会重新发送为普通消息", () => {
    useMessageQueueStore.setState({ queues: { s1: [{
      id: "edit",
      text: "核对后重试的编辑稿",
      createdAt: 1,
      editTarget: { targetPromptIndex: 0, sourcePromptId: "original-prompt" },
      status: "paused",
      recovery: "uncertain",
      promptId: "edit-prompt",
    }] } });
    const send = vi.fn();
    const edit = vi.fn();
    render(<QueuePanel sessionId="s1" onSendNow={send} onSendConversationEdit={edit} />);
    const button = screen.getByRole("button", { name: "发送" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: "恢复" })).toBeNull();
    expect(screen.getByText("发送结果待确认")).toBeVisible();
    expect(send).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("流式回复时立即发送精确认领用户选择的条目", async () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "a");
    const secondId = s.enqueue("s1", "b");
    const onSendNow = vi.fn((_text: string, _attachments?: string[], queueItemId?: string) => {
      useMessageQueueStore.getState().claimById("s1", queueItemId!, "prompt-b");
      return true;
    });
    render(<QueuePanel sessionId="s1" streaming onSendNow={onSendNow} />);
    const actions = screen.getAllByRole("button", { name: "中断当前回复并立即发送这条" });
    fireEvent.click(actions[1]);
    expect(onSendNow).toHaveBeenCalledWith("b", [], secondId);
    await waitFor(() => {
      expect(useMessageQueueStore.getState().getQueue("s1")).toMatchObject([
        { text: "a", status: "queued" },
        { text: "b", status: "sending", promptId: "prompt-b" },
      ]);
    });
  });

  it("sendNow 交接中禁用重复立即发送", () => {
    useMessageQueueStore.getState().enqueue("s1", "a");
    render(
      <QueuePanel
        sessionId="s1"
        streaming
        sendNowPending
        onSendNow={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "中断当前回复并立即发送这条" }),
    ).toBeDisabled();
  });

  it("存在结构化提问时禁用队列发送", () => {
    useMessageQueueStore.getState().enqueue("s1", "稍后发送");
    render(<QueuePanel sessionId="s1" awaitingQuestion onSendNow={vi.fn()} />);
    expect(screen.getByRole("button", { name: "立即发送" })).toBeDisabled();
  });

  it("paused 条目的立即发送按钮禁用", () => {
    const s = useMessageQueueStore.getState();
    const id = s.enqueue("s1", "暂停的");
    s.setStatus("s1", id, "paused");
    render(<QueuePanel sessionId="s1" onSendNow={vi.fn()} />);
    expect(screen.getByRole("button", { name: "立即发送" })).toBeDisabled();
  });

  it("已被后台取出的条目显示发送中且不可编辑或删除", () => {
    const s = useMessageQueueStore.getState();
    s.enqueue("s1", "正在发送");
    s.claimNext("s1");
    render(<QueuePanel sessionId="s1" streaming />);

    expect(screen.getByText("正在发送")).toHaveAttribute("title", "发送中");
    expect(screen.getByRole("button", { name: "删除" })).toBeDisabled();
    fireEvent.click(screen.getByText("正在发送"));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("展示队列附件并在发送时保留", async () => {
    const id = useMessageQueueStore.getState().enqueue("s1", "请优化", ["/tmp/方案.docx"]);
    const onSendNow = vi.fn((_text: string, _attachments?: string[], queueItemId?: string) => {
      useMessageQueueStore.getState().claimById("s1", queueItemId!, "prompt-attachment");
      return true;
    });
    render(<QueuePanel sessionId="s1" onSendNow={onSendNow} />);
    expect(screen.getByText("📎 方案.docx")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    expect(onSendNow).toHaveBeenCalledWith("请优化", ["/tmp/方案.docx"], id);
    await waitFor(() => expect(useMessageQueueStore.getState().getQueue("s1")[0])
      .toMatchObject({ id, attachments: ["/tmp/方案.docx"], status: "sending" }));
  });

  it("中文组合输入的回车和 Escape 保留队列编辑", () => {
    useMessageQueueStore.getState().enqueue("s1", "原文");
    render(<QueuePanel sessionId="s1" />);
    fireEvent.click(screen.getByText("原文"));
    const edit = screen.getByRole("textbox");
    fireEvent.change(edit, { target: { value: "中文修改" } });
    fireEvent.keyDown(edit, { key: "Enter", isComposing: true });
    fireEvent.keyDown(edit, { key: "Escape", isComposing: true });
    expect(screen.getByRole("textbox")).toHaveValue("中文修改");
    expect(useMessageQueueStore.getState().getQueue("s1")[0].text).toBe("原文");
    fireEvent.keyDown(edit, { key: "Enter" });
    expect(useMessageQueueStore.getState().getQueue("s1")[0].text).toBe("中文修改");
  });

  it("取消编辑释放当前条目，其他会话的认领不受影响", () => {
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", "当前原文");
    queue.enqueue("s1", "当前后项");
    queue.enqueue("s2", "其他会话");
    render(<QueuePanel sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "编辑消息：当前原文" }));
    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "取消这次编辑" } });
    act(() => {
      expect(queue.claimNext("s1", "blocked")).toBeNull();
      expect(queue.claimNext("s2", "another-session")?.text).toBe("其他会话");
    });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    act(() => expect(queue.claimNext("s1", "released")?.text).toBe("当前原文"));
  });

  it("离开未保存的编辑时保留原文并暂停该会话的队列", () => {
    const queue = useMessageQueueStore.getState();
    const first = queue.enqueue("s1", "已保存的原文");
    queue.enqueue("s1", "后续已保存内容");
    const { unmount } = render(<QueuePanel sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "编辑消息：已保存的原文" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "尚未保存的文字" } });
    unmount();
    expect(queue.getQueue("s1")).toMatchObject([
      { text: "已保存的原文", status: "paused" },
      { text: "后续已保存内容", status: "paused" },
    ]);
    expect(queue.setStatus("s1", first, "queued")).toBe(true);
    expect(queue.claimNext("s1", "manually-resumed")?.text).toBe("已保存的原文");
  });

  it("不同会话的发送等待互不阻塞，也不会被旧会话完成事件提前解除", async () => {
    useMessageQueueStore.getState().enqueue("s1", "第一会话");
    useMessageQueueStore.getState().enqueue("s2", "第二会话");
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const onSendNow = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishSecond = resolve; }));
    const { rerender } = render(<QueuePanel sessionId="s1" onSendNow={onSendNow} />);
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    rerender(<QueuePanel sessionId="s2" onSendNow={onSendNow} />);
    expect(screen.getByRole("button", { name: "立即发送" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    await act(async () => finishFirst());
    expect(screen.getByRole("button", { name: "立即发送" })).toBeDisabled();
    await act(async () => finishSecond());
    expect(screen.getByRole("button", { name: "立即发送" })).toBeEnabled();
  });
});
