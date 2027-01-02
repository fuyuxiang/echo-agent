import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { MessageItem } from "../MessageItem";
import { ThemeProvider } from "../ThemeProvider";
import type { ChatMessage } from "@/stores/session-store";
import type { Receipt } from "./protocol";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(),
}));
const receipt: Receipt = {
  schemaVersion: 1,
  title: "交互视图",
  mode: "declarative",
  widgetId: "018dd56c-13a8-7ffd-9f51-c997bfac12d6",
  revision: 1,
  toolCallId: "c",
  promptId: "p",
  fallbackText: "文字摘要",
};
const message: ChatMessage = {
  role: "assistant",
  id: "a",
  complete: true,
  parts: [
    { kind: "text", text: "回答正文" },
    {
      kind: "tool_call",
      toolCall: {
        title: "render_ui",
        toolCallId: "c",
        status: "completed",
        kind: "other",
        content: [],
        widgetReceipt: receipt,
      },
    },
  ],
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it.each([true, false])(
  "renders and quotes an inline widget in MessageItem, assistantChat=%s",
  async (assistantChat) => {
    const id = assistantChat ? "echo" : "new-task";
    const quote = vi.fn();
    const open = vi.fn();
    vi.mocked(invoke).mockResolvedValue({
      receipt,
      state: { n: 2 },
      stateVersion: 0,
      spec: {
        mode: "declarative",
        content: {
          type: "column",
          children: [
            { type: "number", label: "数量", key: "n" },
            { type: "metric", value: ["mul", "$n", 5] },
          ],
        },
      },
    });
    render(
      <ThemeProvider>
        <MessageItem
          message={message}
          sessionId={id}
          assistantChat={assistantChat}
          streaming={false}
          onWidgetQuote={quote}
          onOpenTool={open}
        />
      </ThemeProvider>,
    );
    expect(await screen.findByText("10")).toBeVisible();
    expect(screen.getByText("回答正文")).toBeVisible();
    expect(screen.queryByText("render_ui")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "在工作区打开" }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ widgetReceipt: receipt }));
    expect(invoke).toHaveBeenCalledWith("session_genui", { sessionId: id, receipt });
    fireEvent.change(screen.getByLabelText("数量"), { target: { value: "8" } });
    expect(screen.getByText("40")).toBeVisible();
    expect(quote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("引用当前参数"));
    expect(quote).toHaveBeenCalledWith(expect.stringContaining('"n":8'));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("session_genui", { sessionId: id, receipt, update: [0, { n: 8 }] }),
    );
  },
);
it("keeps the fallback visible when access is lost", async () => {
  vi.mocked(invoke).mockRejectedValue("无访问权限");
  render(
    <ThemeProvider>
      <MessageItem message={message} sessionId="revoked" streaming={false} />
    </ThemeProvider>,
  );
  expect(await screen.findByText("文字摘要")).toBeVisible();
  expect(screen.queryByText("引用当前参数")).toBeNull();
});
