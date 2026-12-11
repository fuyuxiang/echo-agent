import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceTerminal } from "../workspace-panel/WorkspaceTerminal";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

const runningSnapshot = { cwd: "/workspace", screen: { lines: ["$ "], cursor: { row: 1, col: 3 } }, exitCode: null };

it("opens an absent terminal automatically and places input at the host's one-based cursor", async () => {
  const call = vi.mocked(invoke).mockImplementation(async (_command, args) => {
    return (args as { action: { kind: string } }).action.kind === "view" ? null : runningSnapshot;
  });
  const view = render(<WorkspaceTerminal sessionId="auto-terminal" active />);
  try {
    const input = await screen.findByRole("textbox", { name: "终端输入" });
    expect(call.mock.calls.filter(([, args]) => (args as { action: { kind: string } }).action.kind === "start")).toHaveLength(1);
    expect(input).toHaveStyle({ left: "16px", top: "0px" });
    expect(screen.queryByRole("button", { name: "启动终端" })).not.toBeInTheDocument();
  } finally { view.unmount(); }
});

it("does not retry a failed start automatically", async () => {
  const call = vi.mocked(invoke).mockImplementation(async (_command, args) => {
    if ((args as { action: { kind: string } }).action.kind === "start") throw new Error("启动结果未知");
    return null;
  });
  const view = render(<WorkspaceTerminal sessionId="failed-terminal" active />);
  try {
    expect(await screen.findByRole("alert")).toHaveTextContent("启动结果未知");
    view.rerender(<WorkspaceTerminal sessionId="failed-terminal" active />);
    expect(call.mock.calls.filter(([, args]) => (args as { action: { kind: string } }).action.kind === "start")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "重新连接" })).toBeVisible();
  } finally { view.unmount(); }
});

it("keeps exited output until the user explicitly starts a new terminal", async () => {
  const call = vi.mocked(invoke).mockImplementation(async (_command, args) => {
    return (args as { action: { kind: string } }).action.kind === "start"
      ? runningSnapshot : { ...runningSnapshot, exitCode: 0 };
  });
  const view = render(<WorkspaceTerminal sessionId="exited-terminal" active />);
  try {
    await screen.findByRole("button", { name: "启动新终端" });
    expect(call.mock.calls.some(([, args]) => (args as { action: { kind: string } }).action.kind === "start")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "启动新终端" }));
    await screen.findByRole("textbox", { name: "终端输入" });
  } finally { view.unmount(); }
});

it("ignores a late session response without starting a terminal for the previous owner", async () => {
  let finishPrevious!: (value: null) => void;
  const pending = new Promise<null>(resolve => { finishPrevious = resolve; });
  const call = vi.mocked(invoke).mockImplementation(async (_command, args) => {
    return (args as { sessionId: string }).sessionId === "previous-terminal" ? pending : runningSnapshot;
  });
  const view = render(<WorkspaceTerminal sessionId="previous-terminal" active />);
  try {
    await waitFor(() => expect(call).toHaveBeenCalled());
    view.rerender(<WorkspaceTerminal sessionId="current-terminal" active />);
    await screen.findByRole("textbox", { name: "终端输入" });
    await act(async () => { finishPrevious(null); await pending; });
    expect(call.mock.calls.some(([, args]) => {
      const value = args as { sessionId: string; action: { kind: string } };
      return value.sessionId === "previous-terminal" && value.action.kind === "start";
    })).toBe(false);
    expect(screen.getByRole("textbox", { name: "终端输入" })).toBeVisible();
  } finally { view.unmount(); }
});

it("sends composed text once and reserves Enter for deliberate terminal input", async () => {
  const call = vi.mocked(invoke);
  call.mockResolvedValue({
    cwd: "/workspace",
    screen: { lines: [], cursor: { row: 0, col: 0 } },
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const view = render(<WorkspaceTerminal sessionId="ime-session" active />);
  try {
    const input = await screen.findByRole("textbox", { name: "终端输入" });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "中文 空格" } });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: false });
    await waitFor(() => expect(input).toHaveValue(""));
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });

    await waitFor(() => {
      const inputs = call.mock.calls
        .map(([, args]) => (args && "action" in args ? args.action : undefined) as
          { kind: string; text?: string } | undefined)
        .filter(action => action?.kind === "input")
        .map(action => action?.text);
      expect(inputs).toEqual(["中文 空格", "\r"]);
    });
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});
