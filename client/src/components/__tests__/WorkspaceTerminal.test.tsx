import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { WorkspaceTerminal } from "../workspace-panel/WorkspaceTerminal";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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
