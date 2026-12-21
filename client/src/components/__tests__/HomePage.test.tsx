import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HomePage } from "../HomePage";
import { usePendingExpertStore } from "@/stores/pending-expert-store";
import { HOME_DRAFT_KEY, useSessionsStore } from "@/stores/sessions-store";
import { draftAttachments, saveDraftAttachments } from "@/lib/draft-attachments";
import * as agentClient from "@/lib/agent-client";

const base = {
  onSend: vi.fn(),
  streaming: false,
  apiReady: true,
  onOpenSettings: vi.fn(),
  onPlaceholder: vi.fn(),
};

describe("HomePage", () => {
  beforeEach(() => {
    // 测试间重置 store,避免跨用例污染。
    vi.clearAllMocks();
    useSessionsStore.getState().clearDraft(HOME_DRAFT_KEY);
    usePendingExpertStore.setState({ expert: null });
  });
  afterEach(() => vi.restoreAllMocks());

  it("以单一任务问题和输入框作为首页主入口", () => {
    render(<HomePage {...base} />);
    expect(screen.getByRole("heading", { name: "今天想完成什么？" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "输入问题或任务" }))
      .toHaveAttribute("placeholder", "描述你的任务，/ 查找命令，@ 引用文件");
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(document.querySelector(".echo-composer--home")).not.toBeNull();
    expect(document.querySelector(".home__description")).toBeNull();
    expect(screen.queryByText(/本地 Agent 工作台/)).toBeNull();
    expect(screen.queryByText(/结合当前工作区、模型和工具/)).toBeNull();
    expect(document.querySelector(".home__brand-mark")).toBeNull();
  });

  it("首页就绪后自动聚焦输入框，不抢占已有焦点或模态弹窗", async () => {
    const outside = document.createElement("button");
    outside.textContent = "其他控件";
    document.body.appendChild(outside);
    try {
      const view = render(<HomePage {...base} apiReady={false} />);
      const input = screen.getByRole("textbox");
      expect(input).toBeDisabled();
      outside.focus();
      view.rerender(<HomePage {...base} apiReady />);
      await new Promise(resolve => requestAnimationFrame(resolve));
      expect(input).not.toHaveFocus();
      expect(outside).toHaveFocus();
      view.unmount();

      const modal = document.createElement("div");
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      modal.tabIndex = -1;
      document.body.appendChild(modal);
      modal.focus();
      render(<HomePage {...base} />);
      await new Promise(resolve => requestAnimationFrame(resolve));
      expect(screen.getByRole("textbox")).not.toHaveFocus();
      modal.remove();
    } finally {
      outside.remove();
    }
  });

  it("进入或新建任务时聚焦输入框，显式新建即使在聚焦其他控件后也回到输入框", async () => {
    const onHandled = vi.fn();
    const view = render(<HomePage {...base} newTaskRequest={0} onNewTaskRequestHandled={onHandled} />);
    const input = screen.getByRole("textbox");
    await waitFor(() => expect(input).toHaveFocus());
    const add = screen.getByRole("button", { name: "添加" });
    add.focus();
    expect(add).toHaveFocus();
    view.rerender(<HomePage {...base} newTaskRequest={1} onNewTaskRequestHandled={onHandled} />);
    await waitFor(() => expect(input).toHaveFocus());
    await waitFor(() => expect(onHandled).toHaveBeenCalledExactlyOnceWith(1));

    // 已回执清空的请求不会重放，后续唯一请求仍然生效。
    view.rerender(<HomePage {...base} newTaskRequest={0} onNewTaskRequestHandled={onHandled} />);
    add.focus();
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(add).toHaveFocus();
    view.rerender(<HomePage {...base} newTaskRequest={2} onNewTaskRequestHandled={onHandled} />);
    await waitFor(() => expect(input).toHaveFocus());
    expect(onHandled).toHaveBeenLastCalledWith(2);
  });

  it("从其他页面挂载首页时，显式新建请求不会被当成已处理", async () => {
    const outside = document.createElement("button");
    outside.textContent = "新建任务";
    document.body.appendChild(outside);
    try {
      outside.focus();
      const onHandled = vi.fn();
      render(<HomePage {...base} newTaskRequest={3} onNewTaskRequestHandled={onHandled} />);
      const input = screen.getByRole("textbox");
      await waitFor(() => expect(input).toHaveFocus());
      expect(onHandled).toHaveBeenCalledExactlyOnceWith(3);
      expect(outside).not.toHaveFocus();
    } finally {
      outside.remove();
    }
  });

  it("创建中展示待发送内容和准备状态", () => {
    render(<HomePage {...base} creatingSession pendingTask={{ text: "整理资料", attachments: [] }} />);
    expect(screen.getByText("整理资料")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在准备对话");
    expect(screen.queryByRole("button", { name: "取消创建" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("添加和移除文件时更新引导，保留用户文字，移除最后一份文件后回到输入框", async () => {
    vi.spyOn(agentClient, "filesystemPickFiles")
      .mockResolvedValueOnce(["/work/brief.txt"])
      .mockResolvedValueOnce(["/work/brief.txt", "/work/notes.md"]);
    vi.spyOn(agentClient, "filesystemAttachmentStats").mockImplementation(async paths => ({
      files: paths.map(path => ({ inputPath: path, path, sizeBytes: 32 })),
      rejected: [],
    }));
    render(<HomePage {...base} />);
    const input = screen.getByRole("textbox", { name: "输入问题或任务" });
    fireEvent.change(input, { target: { value: "保留我自己的需求" } });

    const addFile = async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "添加文件" }));
    };
    await addFile();
    await waitFor(() => expect(input).toHaveAttribute("placeholder", "如何处理此文件？"));
    await addFile();
    await waitFor(() => expect(input).toHaveAttribute("placeholder", "这些文件用来做什么？"));
    expect(screen.getAllByRole("button", { name: "移除附件" })).toHaveLength(2);
    expect(input).toHaveValue("保留我自己的需求");
    expect(useSessionsStore.getState().drafts[HOME_DRAFT_KEY]).toBe("保留我自己的需求");

    fireEvent.click(screen.getAllByRole("button", { name: "移除附件" })[1]);
    expect(input).toHaveAttribute("placeholder", "如何处理此文件？");
    fireEvent.click(screen.getByRole("button", { name: "移除附件" }));
    expect(input).toHaveAttribute("placeholder", "描述你的任务，/ 查找命令，@ 引用文件");
    expect(input).toHaveFocus();
    expect(input).toHaveValue("保留我自己的需求");
    expect(base.onSend).not.toHaveBeenCalled();
  });

  it("把选中的专家示例显式添加到已有草稿，并保留附件", async () => {
    useSessionsStore.getState().setDraft(HOME_DRAFT_KEY, "原有需求");
    saveDraftAttachments(HOME_DRAFT_KEY, ["/work/brief.txt"]);
    usePendingExpertStore.getState().set({
      expertId: "presentation",
      name: "演示表达专家",
      description: "准备演示",
      prompt: "先明确受众",
      source: "local",
      quickPrompt: "把附件整理为汇报提纲。",
    });
    const first = render(<HomePage {...base} />);
    const input = screen.getByRole("textbox");
    expect(input).toHaveValue("原有需求");
    expect(screen.getByText("把附件整理为汇报提纲。")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "添加示例到草稿" }));
    await waitFor(() => expect(input).toHaveValue("原有需求\n\n把附件整理为汇报提纲。"));
    expect(draftAttachments(HOME_DRAFT_KEY)).toEqual(["/work/brief.txt"]);
    expect(base.onSend).not.toHaveBeenCalled();
    first.unmount();
    render(<HomePage {...base} />);
    expect(screen.queryByRole("button", { name: "添加示例到草稿" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("原有需求\n\n把附件整理为汇报提纲。");
  });

  it("重返首页时恢复附件和引导，发送被拒绝后保留，成功后恢复空白入口", async () => {
    saveDraftAttachments(HOME_DRAFT_KEY, ["/work/brief.txt", "/work/notes.md"]);
    const onSend = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const first = render(<HomePage {...base} onSend={onSend} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "这些文件用来做什么？");
    first.unmount();
    render(<HomePage {...base} onSend={onSend} />);
    const input = screen.getByRole("textbox");
    expect(input).toHaveAttribute("placeholder", "这些文件用来做什么？");
    expect(screen.getAllByRole("button", { name: "移除附件" })).toHaveLength(2);

    // 文件也可以作为任务起点，占位提示不能混入发送正文。
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(onSend).toHaveBeenCalledExactlyOnceWith("请分析附件。", ["/work/brief.txt", "/work/notes.md"]);
    expect(input).toHaveAttribute("placeholder", "这些文件用来做什么？");
    expect(draftAttachments(HOME_DRAFT_KEY)).toHaveLength(2);

    fireEvent.change(input, { target: { value: "整理成项目要点" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(onSend).toHaveBeenLastCalledWith("整理成项目要点", ["/work/brief.txt", "/work/notes.md"]);
    expect(input).toHaveAttribute("placeholder", "描述你的任务，/ 查找命令，@ 引用文件");
    expect(draftAttachments(HOME_DRAFT_KEY)).toEqual([]);
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("模型同步期间保持首页稳定，不显示首次设置页或引导打开设置", () => {
    const onOpenSettings = vi.fn();
    const { rerender } = render(
      <HomePage {...base} apiReady={false} modelLoading onOpenSettings={onOpenSettings} />,
    );

    expect(screen.getByRole("heading", { name: "今天想完成什么？" })).toBeInTheDocument();
    expect(screen.queryByText("先把 EchoAgent 接到你的工作区")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("正在同步可用模型…");
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "");
    fireEvent.click(screen.getByText("正在同步可用模型…"));
    expect(onOpenSettings).not.toHaveBeenCalled();

    rerender(<HomePage {...base} apiReady onOpenSettings={onOpenSettings} />);
    expect(screen.getByRole("heading", { name: "今天想完成什么？" })).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeEnabled();
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "描述你的任务，/ 查找命令，@ 引用文件");
    expect(screen.queryByText("正在同步可用模型…")).toBeNull();
  });

  it("模型确实不可用时在首页提供可操作的连接提示", () => {
    const onOpenSettings = vi.fn();
    render(<HomePage {...base} apiReady={false} models={[]} onModelChange={vi.fn()} onOpenSettings={onOpenSettings} />);

    expect(screen.getByRole("heading", { name: "今天想完成什么？" })).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("暂无可用模型");
    expect(screen.queryByText(/^(未配置模型|配置模型)$/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开模型设置" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it("不渲染内置场景、能力和 prompt 模板", () => {
    render(<HomePage {...base} />);
    expect(screen.queryByRole("tablist", { name: "场景" })).toBeNull();
    expect(screen.queryByText("日常办公")).toBeNull();
    expect(screen.queryByText("文档处理")).toBeNull();
    expect(screen.queryByText("财报分析全流程")).toBeNull();
  });

  it("首页可以直接发送电脑操作请求", async () => {
    const onSend = vi.fn();
    render(<HomePage {...base} onSend={onSend} />);

    const request = "请打开电脑上的文本编辑器，新建一份空白文稿";
    fireEvent.change(screen.getByRole("textbox"), { target: { value: request } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith(request, []));
  });

  it("点击移除按钮清空 pending 专家,且不破坏输入框中的预填文字", async () => {
    usePendingExpertStore.getState().set({
      name: "小坦克",
      prompt: "...",
      description: "...",
      expertId: "tank",
      source: "local",
      quickPrompt: "请帮我开始",
    });

    render(<HomePage {...base} />);
    // 召唤触发 quickPrompt 预填。
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(input.value).toBe("请帮我开始");
    // 两处 chip 都有 ×。
    const removeButtons = screen.getAllByRole("button", { name: "移除已选专家" });
    expect(removeButtons.length).toBeGreaterThanOrEqual(2);

    // 点击第一个移除按钮(顶部 chip)。
    act(() => { fireEvent.click(removeButtons[0]); });

    // store 清空 → 两处 chip 消失。
    expect(usePendingExpertStore.getState().expert).toBeNull();
    expect(screen.queryByRole("button", { name: "移除已选专家" })).toBeNull();
    // 输入框已预填的文字保留(只撤销专家身份,不破坏用户文本)。
    expect(input.value).toBe("请帮我开始");
  });

  it("dismiss 后再次召唤同一专家时保留用户已有草稿", () => {
    usePendingExpertStore.getState().set({
      name: "小坦克",
      prompt: "...",
      description: "...",
      expertId: "tank",
      source: "local",
      quickPrompt: "请帮我开始",
    });

    render(<HomePage {...base} />);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(input.value).toBe("请帮我开始");

    // 第一次 dismiss。
    act(() => {
      fireEvent.click(screen.getAllByRole("button", { name: "移除已选专家" })[0]);
    });
    expect(usePendingExpertStore.getState().expert).toBeNull();

    // 用户编辑一下文本,模拟「dismiss 后自己加了一些字」。
    act(() => { fireEvent.change(input, { target: { value: "用户接着改的字" } }); });
    expect(input.value).toBe("用户接着改的字");

    // 重新召唤同一专家。
    act(() => {
      usePendingExpertStore.getState().set({
        name: "小坦克",
        prompt: "...",
        description: "...",
        expertId: "tank",
        source: "local",
        quickPrompt: "请帮我开始",
      });
    });

    // 已有草稿比专家 quickPrompt 优先，避免用户输入丢失。
    expect(input.value).toBe("用户接着改的字");
  });
});
