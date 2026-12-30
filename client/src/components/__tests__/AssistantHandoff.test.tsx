import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useAssistantActions } from "@/components/AssistantActions";

const receive = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name, listener) => {
    receive.set(name, listener);
    return () => receive.delete(name);
  }),
}));
const toast = vi.fn();
function Assistant({ session = "s" }: { session?: string }) {
  return useAssistantActions(session, "Echo", vi.fn(), toast).dialogs;
}
const request = {
  id: "handoff-123", sessionId: "s", title: "新建任务", detail: "团队项目《123》\n整理报告",
  files: ["报告.txt", "私人记录.pdf"],
};
beforeEach(() => {
  vi.clearAllMocks();
  receive.clear();
  vi.mocked(invoke).mockImplementation(async command => command === "assistant_actions" ? [request] : null);
});

it("只将用户在当前助理对话勾选的文件编号提交给宿主", async () => {
  render(<Assistant />);
  await act(async () => receive.get("assistant://handoff")?.({ payload: "s" }));
  const file = await screen.findByRole("checkbox", { name: /报告.txt/ });
  expect(file).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: /私人记录.pdf/ })).not.toBeChecked();
  expect(screen.getByText(/团队项目《123》/)).toBeVisible();
  expect(screen.getByRole("button", { name: /确认交办/ })).toBeDisabled();
  fireEvent.click(file);
  fireEvent.click(screen.getByRole("button", { name: /确认交办/ }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("assistant_resolve_action", {
    sessionId: "s", id: request.id, approve: true, attachmentIndices: [1],
  }));
});

it("其他会话的交办不展示，取消不产生任何附件授权", async () => {
  render(<Assistant />);
  await act(async () => receive.get("assistant://handoff")?.({ payload: "other" }));
  expect(invoke).not.toHaveBeenCalledWith("assistant_actions", expect.anything());
  await act(async () => receive.get("assistant://handoff")?.({ payload: "s" }));
  fireEvent.click(await screen.findByRole("button", { name: "取消交办" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("assistant_resolve_action", {
    sessionId: "s", id: request.id, approve: false, attachmentIndices: [],
  }));
});

it("离开助理时到达的交办只在回到原会话后读取", async () => {
  const view = render(<Assistant session="other" />);
  await act(async () => receive.get("assistant://handoff")?.({ payload: "s" }));
  expect(invoke).not.toHaveBeenCalledWith("assistant_actions", expect.anything());
  view.rerender(<Assistant session="s" />);
  expect(await screen.findByRole("checkbox", { name: /报告.txt/ })).not.toBeChecked();
  view.rerender(<Assistant session="other" />);
  expect(screen.queryByRole("checkbox", { name: /报告.txt/ })).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("assistant_resolve_action", expect.anything());
});

it("展示已核对的产品操作，拒绝时不会用附件或工具权限代替确认", async () => {
  const product = { ...request, product: true, files: [], title: "发布验收成果", detail: "团队项目《周报》\n月报.pptx V3\n全部项目成员可见" };
  vi.mocked(invoke).mockImplementation(async command => command === "assistant_actions" ? [product] : null);
  render(<Assistant />);
  await act(async () => receive.get("assistant://handoff")?.({ payload: "s" }));
  expect(await screen.findByText("发布验收成果")).toBeVisible();
  expect(screen.getByText(/月报.pptx V3/)).toBeVisible();
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "取消操作" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("assistant_resolve_action", {
    sessionId: "s", id: product.id, approve: false,
  }));
});
