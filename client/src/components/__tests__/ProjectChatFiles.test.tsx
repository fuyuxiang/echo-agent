import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProjectConversation, type ProjectConversationProps } from "../ProjectConversation";
import { useOrgSessionStore } from "@/stores/org-session-store";

const png = new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], "截图.png", { type: "image/png" });
function view(extra: Partial<ProjectConversationProps> = {}) {
  return <ProjectConversation scopeKey="session-1" sharedProjectId="project" chatFilesEnabled
    messages={[]} members={[]} canSend draft="" onDraftChange={vi.fn()} onSend={vi.fn()} {...extra} />;
}
function paste(file: File) {
  return fireEvent.paste(screen.getByRole("textbox", { name: "项目消息" }),
    { clipboardData: { items: [{ kind: "file", type: file.type, getAsFile: () => file }] } });
}
beforeEach(() => useOrgSessionStore.setState(s => ({ boundaryRevision: s.boundaryRevision + 1 })));

it("粘贴仅加入当前项目草稿，预览和删除不会发送，普通文字仍由输入框处理", async () => {
  const onSend = vi.fn();
  const v = render(view({ onSend }));
  expect(fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { items: [] } })).toBe(true);
  expect(paste(png)).toBe(false);
  const preview = await screen.findByRole("button", { name: "预览截图.png" });
  fireEvent.click(preview);
  expect(screen.getByRole("dialog", { name: "截图.png" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "关闭图片预览" }));
  v.rerender(view({ scopeKey: "other", onSend }));
  expect(screen.queryByText("截图.png")).toBeNull();
  v.rerender(view({ onSend }));
  fireEvent.click(screen.getByRole("button", { name: "移除截图.png" }));
  expect(screen.getByRole("button", { name: "发送项目消息" })).toBeDisabled();
  expect(onSend).not.toHaveBeenCalled();
});

it("支持纯图片，失败后可重试，服务端回执后清空", async () => {
  const onSend = vi.fn().mockRejectedValueOnce(new Error("网络中断")).mockResolvedValue(undefined);
  render(view({ onSend }));
  paste(png);
  await screen.findByText("截图.png");
  const send = screen.getByRole("button", { name: "发送项目消息" });
  fireEvent.click(send);
  await screen.findByText("网络中断");
  expect(screen.getByText("截图.png")).toBeVisible();
  fireEvent.click(send);
  await waitFor(() => expect(screen.queryByText("截图.png")).toBeNull());
  expect(onSend.mock.calls[0][0]).toEqual({ text: "", mentionIds: [], pendingFileIds: [expect.any(String)] });
  expect(onSend.mock.calls[1][0]).toEqual(onSend.mock.calls[0][0]);
});

it("拦截超限、未知类型和旧服务图片，阻止静默丢失", async () => {
  const v = render(view());
  paste(new File(["a"], "unknown.exe"));
  await screen.findByText(/不支持/);
  paste(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "截图.png"));
  await screen.findByText(/5 MB/);
  v.rerender(view({chatFilesEnabled:false}));
  paste(png);
  await screen.findByText(/升级/);
  expect(screen.getByRole("button", { name: "发送项目消息" })).toBeDisabled();
});

it("群附件随账号切换清除，已打开的预览同步关闭", async () => {
  render(view());
  const thread = screen.getByRole("region", { name: "项目消息记录" });
  fireEvent.drop(thread, { dataTransfer: { files: [png] } });
  fireEvent.click(await screen.findByRole("button", { name: "预览截图.png" }));
  expect(screen.getByRole("dialog")).toBeVisible();
  act(() => useOrgSessionStore.setState(s => ({ boundaryRevision: s.boundaryRevision + 1 })));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("截图.png")).toBeNull();
});

it("已引用的项目资料与群附件合计不能超过十个", async () => {
  render(view({ selectedAttachments: Array.from({length: 10}, (_, i) => ({id: String(i), title: "文件" + i})) }));
  paste(png);
  await screen.findByText(/最多添加 10 个附件/);
  expect(screen.queryByText("截图.png")).toBeNull();
});

it("提及 Echo 时说明临时截图不作为 AI 输入", async () => {
  render(view({draft:"@Echo 看下截图", members:[{id:"echo",name:"Echo",kind:"echo"}]}));
  paste(png);
  await screen.findByText(/无法读取群附件/);
});
