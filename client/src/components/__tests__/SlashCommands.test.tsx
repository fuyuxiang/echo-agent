import { createRef } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/agent-client", () => ({
  commandsList: vi.fn(),
}));

import { commandsList } from "@/lib/agent-client";
import { SlashCommands, type SlashCommandsHandle } from "../SlashCommands";

const commandsListMock = vi.mocked(commandsList);

describe("SlashCommands", () => {
  beforeEach(() => {
    commandsListMock.mockReset();
    commandsListMock.mockResolvedValue([
      { name: "commit", description: "提交变更", argumentHint: "message", source: "skill:project" },
      { name: "acme:review", description: "审查代码", source: "plugin:acme" },
    ]);
  });

  it("使用当前会话和工作目录加载命令并渲染完整元数据", async () => {
    render(
      <SlashCommands
        text="/com"
        cursor={4}
        sessionId="session-1"
        cwd="/repo"
        onPick={vi.fn()}
      />,
    );

    expect(await screen.findByText("/commit")).toBeInTheDocument();
    expect(commandsListMock).toHaveBeenCalledWith("session-1", "/repo");
    expect(screen.getByText("message")).toBeInTheDocument();
    expect(screen.getByText("技能 · project")).toBeInTheDocument();
  });

  it("历史草稿使用全局命令并保留会话操作，目录恢复后重新查询原会话", async () => {
    commandsListMock.mockResolvedValueOnce([{ name: "shared", source: "skill:user" }]);
    const props = { sessionId: "session-1", cwd: "/deleted", onPick: vi.fn() };
    const { rerender } = render(<SlashCommands {...props} workspaceUnavailable text="/" cursor={1} />);
    await screen.findByText("/help");
    expect(commandsListMock).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
    rerender(<SlashCommands {...props} workspaceUnavailable text="/shared" cursor={7} />);
    expect(await screen.findByText("/shared")).toBeInTheDocument();
    rerender(<SlashCommands {...props} workspaceUnavailable text="/rename" cursor={7} />);
    expect(screen.getByText("/rename")).toBeInTheDocument();

    rerender(<SlashCommands {...props} text="/com" cursor={4} />);
    expect(await screen.findByText("/commit")).toBeInTheDocument();
    expect(commandsListMock).toHaveBeenCalledTimes(2);
    expect(commandsListMock).toHaveBeenLastCalledWith("session-1", "/deleted");
    expect(screen.queryByText(/运行时命令加载失败/)).toBeNull();
  });

  it("支持选择带命名空间的插件命令", async () => {
    const onPick = vi.fn();
    render(<SlashCommands text="/acme:" cursor={6} onPick={onPick} />);

    fireEvent.click(await screen.findByText("/acme:review"));
    expect(onPick).toHaveBeenCalledWith("/acme:review");
  });

  it("按中文显示名查找技能并插入 Runtime 命令", async () => {
    const onPick = vi.fn();
    commandsListMock.mockResolvedValue([
      { name: "echo-meeting-minutes", displayName: "会议纪要", description: "整理决议、负责人和待办", source: "skill:bundled" },
    ]);
    render(<SlashCommands text="/会议纪要" cursor={5} onPick={onPick} />);

    fireEvent.click(await screen.findByText("会议纪要"));
    expect(onPick).toHaveBeenCalledWith("/echo-meeting-minutes", "会议纪要");
  });

  it("键盘选择严格限制在已渲染的 12 条内", async () => {
    commandsListMock.mockResolvedValue(
      Array.from({ length: 15 }, (_, i) => ({ name: `cmd${i}`, description: `command ${i}` })),
    );
    const ref = createRef<SlashCommandsHandle>();
    const onPick = vi.fn();
    render(<SlashCommands ref={ref} text="/cmd" cursor={4} onPick={onPick} />);

    await screen.findByText("/cmd0");
    expect(screen.queryByText("/cmd12")).not.toBeInTheDocument();

    const preventDefault = vi.fn();
    act(() => {
      expect(ref.current?.handleKeyDown({ key: "ArrowUp", preventDefault })).toBe(true);
    });
    act(() => {
      expect(ref.current?.handleKeyDown({ key: "Enter", preventDefault })).toBe(true);
    });

    expect(onPick).toHaveBeenCalledWith("/cmd11");
  });

  it("运行时目录更新后重新拉取", async () => {
    const { rerender } = render(
      <SlashCommands text="/com" cursor={4} refreshKey={0} onPick={vi.fn()} />,
    );
    await screen.findByText("/commit");

    rerender(<SlashCommands text="/com" cursor={4} refreshKey={1} onPick={vi.fn()} />);
    await waitFor(() => expect(commandsListMock).toHaveBeenCalledTimes(2));
  });

  it("加载失败时保留桌面命令并支持重试", async () => {
    commandsListMock.mockRejectedValueOnce(new Error("offline"));
    const { rerender } = render(<SlashCommands text="/" cursor={1} onPick={vi.fn()} />);

    expect(await screen.findByText("/help")).toBeInTheDocument();
    expect(screen.getByText(/offline/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(commandsListMock).toHaveBeenCalledTimes(2));
    rerender(<SlashCommands text="/com" cursor={4} onPick={vi.fn()} />);
    expect(await screen.findByText("/commit")).toBeInTheDocument();
  });

  it("Escape 关闭菜单而不发送命令", async () => {
    const ref = createRef<SlashCommandsHandle>();
    render(<SlashCommands ref={ref} text="/com" cursor={4} onPick={vi.fn()} />);
    await screen.findByText("/commit");

    const preventDefault = vi.fn();
    act(() => {
      expect(ref.current?.handleKeyDown({ key: "Escape", preventDefault })).toBe(true);
    });

    expect(preventDefault).toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});

it("快速切换目录时忽略旧目录迟到的命令目录", async () => {
  let resolveA!: (commands: import("@/lib/types").SlashCommand[]) => void;
  commandsListMock.mockImplementationOnce(() => new Promise(resolve => { resolveA = resolve; }));
  commandsListMock.mockResolvedValueOnce([{name:"skill-c",description:"C 的技能"}]);
  const {rerender} = render(<SlashCommands text="/skill-" cursor={7} cwd="/CWD/A" sessionId="A" onPick={vi.fn()} />);
  rerender(<SlashCommands text="/skill-" cursor={7} cwd="/CWD/C" sessionId="C" onPick={vi.fn()} />);
  expect(await screen.findByText("/skill-c")).toBeInTheDocument();
  await act(async () => resolveA([{name:"skill-a",description:"A 的技能"}]));
  expect(screen.queryByText("/skill-a")).toBeNull();
  expect(screen.getByText("/skill-c")).toBeInTheDocument();
});
