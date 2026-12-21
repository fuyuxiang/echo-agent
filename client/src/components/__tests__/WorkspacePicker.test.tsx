import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkspacePicker } from "../WorkspacePicker";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { GlobalTooltip } from "../GlobalTooltip";

vi.mock("@/lib/agent-client", () => ({ filesystemPickDirectory: vi.fn() }));
beforeEach(() => vi.mocked(filesystemPickDirectory).mockReset().mockResolvedValue(null));

describe("WorkspacePicker", () => {
  it.each([
    { cwd: "/work/current", defaultWorkspaceCwd: "/default", expected: "/work/current" },
    { automaticWorkspace: true, defaultWorkspaceCwd: "/default", expected: "/default" },
    { projectDefault: { cwd: "/project" }, expected: "/project" },
    { expected: undefined },
  ])("点击直接打开系统选择器并从当前有效目录开始：$expected", async ({ expected, ...props }) => {
    const select = vi.fn();
    render(<WorkspacePicker {...props} onSelectWorkspace={select} />);
    const trigger = screen.getByRole("button", { name: /^(?:工作目录|自动工作区)(?:：|$)/ });
    fireEvent.click(trigger);
    expect(filesystemPickDirectory).toHaveBeenCalledExactlyOnceWith(expected);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).not.toHaveAttribute("aria-haspopup");
    expect(document.querySelector(".workspace-picker__arrow")).toBeNull();
    await waitFor(() => expect(trigger).toBeEnabled());
    expect(select).not.toHaveBeenCalled();
  });

  it("默认无选中背景与清除按钮，选中后只显示末级名称并可取消", async () => {
    const select = vi.fn();
    const props = { defaultWorkspaceCwd: "/default", onSelectWorkspace: select };
    const view = render(<WorkspacePicker {...props} automaticWorkspace />);
    const initial = screen.getByRole("button", { name: "自动工作区：点击为本次任务选择固定目录" });
    expect(initial).toHaveTextContent("自动工作区");
    expect(initial).toHaveAttribute("data-tip", "每个任务自动分配独立文件夹；点击为本次任务选择固定目录");
    expect(initial.parentElement).not.toHaveClass("workspace-picker--selected");
    expect(screen.queryByRole("button", { name: "取消选择工作目录" })).toBeNull();
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/work/交付资料");
    fireEvent.click(initial);
    await waitFor(() => expect(select).toHaveBeenCalledWith("/work/交付资料", initial));
    view.rerender(<WorkspacePicker {...props} cwd="/work/交付资料" />);
    const trigger = screen.getByRole("button", { name: /工作目录：\/work\/交付资料/ });
    expect(trigger).toHaveTextContent("交付资料");
    expect(trigger).not.toHaveTextContent("work/");
    expect(trigger).toHaveAttribute("data-tip", "/work/交付资料（点击更换）");
    expect(trigger.parentElement).toHaveClass("workspace-picker--selected");
    fireEvent.click(screen.getByRole("button", { name: "取消选择工作目录" }));
    expect(select).toHaveBeenLastCalledWith("", trigger);
    expect(filesystemPickDirectory).toHaveBeenCalledTimes(1);
    view.rerender(<WorkspacePicker {...props} automaticWorkspace />);
    await waitFor(() => expect(screen.getByRole("button", { name: "自动工作区：点击为本次任务选择固定目录" })).toHaveFocus());
  });

  it("项目草稿可回到项目目录，项目默认和必填目录不可直接清空", async () => {
    const select = vi.fn();
    const props = { projectDefault: { cwd: "/project" }, onSelectWorkspace: select };
    const view = render(<WorkspacePicker {...props} cwd="/outside/new" />);
    const trigger = screen.getByRole("button", { name: /工作目录：\/outside\/new/ });
    fireEvent.click(screen.getByRole("button", { name: "使用项目工作目录" }));
    expect(select).toHaveBeenCalledWith("", trigger);
    view.rerender(<WorkspacePicker {...props} cwd="/project" />);
    expect(screen.queryByRole("button", { name: "使用项目工作目录" })).toBeNull();
    view.rerender(<WorkspacePicker cwd="/required" onSelectWorkspace={select} />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("系统窗口期间阻止重入和取消选择，返回后恢复焦点", async () => {
    let resolve!: (cwd: string | null) => void;
    vi.mocked(filesystemPickDirectory).mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    const busy = vi.fn(), select = vi.fn();
    render(<WorkspacePicker cwd="/repo" defaultWorkspaceCwd="/default" onSelectWorkspace={select} onBusyChange={busy} />);
    const trigger = screen.getByRole("button", { name: /工作目录：/ });
    fireEvent.click(trigger); fireEvent.click(trigger);
    expect(filesystemPickDirectory).toHaveBeenCalledTimes(1);
    expect(busy).toHaveBeenLastCalledWith(true);
    expect(trigger).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消选择工作目录" })).toBeDisabled();
    await act(async () => resolve(null));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(busy).toHaveBeenLastCalledWith(false);
    expect(select).not.toHaveBeenCalled();
  });

  it("选择器失败保留当前目录，提供可重试错误；Windows 原始路径不被改写", async () => {
    const select = vi.fn();
    const original = String.raw`\\?\C:\work\old`;
    const chosen = String.raw`\\?\C:\work\new`;
    vi.mocked(filesystemPickDirectory).mockRejectedValueOnce(new Error("权限不足")).mockResolvedValueOnce(chosen);
    render(<WorkspacePicker cwd={original} onSelectWorkspace={select} />);
    const trigger = screen.getByRole("button", { name: /工作目录：C:/ });
    fireEvent.click(trigger);
    expect(await screen.findByRole("alert")).toHaveTextContent("权限不足");
    expect(trigger).toHaveTextContent("old");
    expect(trigger).toHaveAttribute("aria-invalid", "true");
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    await waitFor(() => expect(select).toHaveBeenCalledWith(chosen, trigger));
    expect(filesystemPickDirectory).toHaveBeenLastCalledWith(original);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("切换草稿后不应用旧窗口结果，即使切走后又返回同一草稿", async () => {
    let resolve!: (cwd: string | null) => void;
    vi.mocked(filesystemPickDirectory).mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    const select = vi.fn();
    const view = render(<WorkspacePicker cwd="/same" selectionKey="a" onSelectWorkspace={select} />);
    fireEvent.click(screen.getByRole("button"));
    view.rerender(<WorkspacePicker cwd="/same" selectionKey="b" onSelectWorkspace={select} />);
    view.rerender(<WorkspacePicker cwd="/same" selectionKey="a" onSelectWorkspace={select} />);
    await act(async () => resolve("/late"));
    expect(select).not.toHaveBeenCalled();
  });

  it("禁用、卸载后不应用晚返回的选择", async () => {
    for (const unmount of [false, true]) {
      let resolve!: (cwd: string | null) => void;
      vi.mocked(filesystemPickDirectory).mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
      const select = vi.fn();
      const view = render(<WorkspacePicker onSelectWorkspace={select} />);
      fireEvent.click(screen.getByRole("button"));
      if (unmount) view.unmount();
      else view.rerender(<WorkspacePicker onSelectWorkspace={select} disabled />);
      await act(async () => resolve("/late"));
      expect(select).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("键盘 Enter 与 Space 直接选择，路径提示可见，输入控件不会提交表单", async () => {
    const user = userEvent.setup();
    const submit = vi.fn(event => event.preventDefault());
    render(<><form onSubmit={submit}><WorkspacePicker cwd="/work/one" onSelectWorkspace={vi.fn()} /></form><GlobalTooltip /></>);
    const trigger = screen.getByRole("button", { name: /工作目录：/ });
    await user.tab();
    expect(trigger).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("/work/one");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.keyboard(" ");
    await waitFor(() => expect(filesystemPickDirectory).toHaveBeenCalledTimes(2));
    expect(submit).not.toHaveBeenCalled();
  });
});
