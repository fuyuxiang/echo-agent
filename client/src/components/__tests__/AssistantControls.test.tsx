import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantControls } from "../AssistantControls";
import {
  assistantActions, assistantActivity, assistantFiles, assistantResolveAction, assistantRestoreParts, assistantSendFile,
} from "@/lib/assistant-client";

vi.mock("@/lib/assistant-client", () => ({
  assistantActions: vi.fn(), assistantActivity: vi.fn(), assistantFiles: vi.fn(),
  assistantResolveAction: vi.fn(), assistantSendFile: vi.fn(), assistantPickAndSend: vi.fn(),
  assistantRestoreParts: vi.fn(), assistantOpenFile: vi.fn(),
}));

describe("我的助理的操作与交付物", () => {
  beforeEach(() => {
    vi.mocked(assistantActions).mockResolvedValue([]);
    vi.mocked(assistantActivity).mockResolvedValue([]);
    vi.mocked(assistantFiles).mockResolvedValue([]);
    vi.mocked(assistantResolveAction).mockResolvedValue("已安排提交给原任务");
    vi.mocked(assistantSendFile).mockResolvedValue(1);
  });

  function renderControls() {
    return render(<AssistantControls sessionId="assistant-chat" refresh={0}
      localOnly={false} canSwitch onSwitch={vi.fn()} onSettings={vi.fn()} onOpenTask={vi.fn()} />);
  }

  it("使用成果 ID 交付 Word、PPT 和超限录音", async () => {
    vi.mocked(assistantFiles).mockResolvedValue([
      { id: "report-v2", name: "报告.docx", path: "/workspace/报告.docx", size: 2_000 },
      { id: "deck-v1", name: "周报.pptx", path: "/workspace/周报.pptx", size: 4_000 },
      { id: "recording-v1", name: "会议录音.wav", path: "/workspace/会议录音.wav", size: 21 * 1024 * 1024 },
    ]);
    renderControls();
    fireEvent.click(await screen.findByText("文件与交付物（3）"));
    fireEvent.click(within(screen.getByText("报告.docx").parentElement!).getByRole("button", { name: "发送到微信" }));
    await waitFor(() => expect(assistantSendFile).toHaveBeenCalledWith("assistant-chat", "report-v2", false));
    fireEvent.click(within(screen.getByText("周报.pptx").parentElement!).getByRole("button", { name: "发送到微信" }));
    await waitFor(() => expect(assistantSendFile).toHaveBeenCalledWith("assistant-chat", "deck-v1", false));
    vi.mocked(assistantSendFile).mockResolvedValueOnce(2);
    fireEvent.click(screen.getByRole("button", { name: "分段发到微信" }));
    await waitFor(() => expect(assistantSendFile).toHaveBeenCalledWith("assistant-chat", "recording-v1", false));
    expect(await screen.findByText("录音已拆成 2 段并加入微信发送队列")).toHaveAttribute("role", "status");
  });

  it("确认指定原任务的操作", async () => {
    vi.mocked(assistantActions).mockResolvedValue([{ id: "ABCD0123", title: "继续任务《Windows 验证》", detail: "补跑回归" }]);
    renderControls();
    const request = await screen.findByRole("region", { name: "待确认的助理操作" });
    fireEvent.click(within(request).getByRole("button", { name: "确认" }));
    await waitFor(() => expect(assistantResolveAction).toHaveBeenCalledWith("assistant-chat", "ABCD0123", true));
  });

  it("取消分卷选择后安静返回交付物面板", async () => {
    vi.mocked(assistantRestoreParts).mockResolvedValue("已取消分卷选择");
    renderControls();
    fireEvent.click(screen.getByRole("button", { name: "文件与交付物" }));
    const restore = screen.getByRole("button", { name: "重组微信文件分卷" });
    fireEvent.click(restore);
    await waitFor(() => expect(restore).toBeEnabled());
    expect(assistantRestoreParts).toHaveBeenCalledWith("assistant-chat");
    expect(screen.queryByText("已取消分卷选择")).toBeNull();
  });

  it("结果待核验时打开原任务，用户可关闭记录", async () => {
    const onOpenTask = vi.fn();
    vi.mocked(assistantActions).mockResolvedValue([
      { id: "CHECK001", title: "派发任务", detail: "检查月报", status: "unknown", target: "original-task" },
    ]);
    render(<AssistantControls sessionId="assistant-chat" refresh={0} localOnly={false} historyOnly
      canSwitch={false} onSwitch={vi.fn()} onSettings={vi.fn()} onOpenTask={onOpenTask} />);
    expect(screen.getByText("历史记录")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开仅桌面对话" })).toBeInTheDocument();
    const request = await screen.findByRole("region", { name: "待确认的助理操作" });
    expect(within(request).queryByRole("button", { name: "确认" })).toBeNull();
    fireEvent.click(within(request).getByRole("button", { name: "打开任务" }));
    expect(onOpenTask).toHaveBeenCalledWith("original-task");
    fireEvent.click(within(request).getByRole("button", { name: "核对后关闭" }));
    await waitFor(() => expect(assistantResolveAction).toHaveBeenCalledWith("assistant-chat", "CHECK001", false));
  });
});
