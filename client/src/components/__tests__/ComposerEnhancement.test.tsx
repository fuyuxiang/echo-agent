import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveDraftAttachments } from "@/lib/draft-attachments";
import { touchDraft } from "@/lib/draft-lifecycle";
import { Composer } from "../Composer";

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

function mockEnhancement() {
  const requests: {
    requestId: string;
    draft: string;
    modelId: string | null;
    onReady: Channel<null>;
    resolve: (text: string | null) => void;
    reject: (error: string) => void;
  }[] = [];
  const cancel = vi.fn();
  mockIPC((command, args) => {
    if (command === "enhance_prompt") return new Promise<string | null>((resolve, reject) => {
      requests.push({ ...args as Pick<(typeof requests)[number], "requestId" | "draft" | "modelId" | "onReady">, resolve, reject });
    });
    if (command === "cancel_prompt_enhancement") cancel(args);
    return null;
  }, { shouldMockEvents: true });
  return { requests, cancel };
}

const input = () => screen.getByRole("textbox");
const button = (name: string) => screen.getByRole("button", { name });
const clickEnhance = () => fireEvent.click(button("增强提示词"));
const base = { streaming: false, modelId: "test-model", onCancel: vi.fn() };

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); clearMocks(); });

it("rewrites and restores the draft, preserving attachments until an explicit send", async () => {
  const { requests } = mockEnhancement();
  const onSend = vi.fn(() => true);
  const onDraftChange = vi.fn();
  saveDraftAttachments("enhancement", ["/workspace/notes.txt"]);
  render(<Composer {...base} onSend={onSend} onDraftChange={onDraftChange} draftKey="enhancement" />);
  expect(screen.queryByRole("button", { name: "增强提示词" })).toBeNull();
  fireEvent.change(input(), { target: { value: "  整理周报\n" } });
  clickEnhance();
  expect(requests[0]).toMatchObject({ draft: "  整理周报\n", modelId: "test-model" });
  expect(button("取消增强提示词")).toBeEnabled();
  await act(async () => requests[0].resolve("按进展、风险和下周计划整理周报。"));
  expect(input()).toHaveValue("按进展、风险和下周计划整理周报。");
  expect(onDraftChange).toHaveBeenLastCalledWith("按进展、风险和下周计划整理周报。");
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(button("恢复原文"));
  expect(input()).toHaveValue("  整理周报\n");
  expect(onDraftChange).toHaveBeenLastCalledWith("  整理周报\n");
  clickEnhance();
  await act(async () => requests[1].resolve("分点整理周报。"));
  fireEvent.click(button("发送"));
  expect(onSend).toHaveBeenCalledExactlyOnceWith("分点整理周报。", ["/workspace/notes.txt"]);
  expect(screen.queryByRole("button", { name: "恢复原文" })).toBeNull();
});

it("cancels a request even before native registration and ignores its late response", async () => {
  const { requests, cancel } = mockEnhancement();
  const onSend = vi.fn();
  render(<Composer {...base} onSend={onSend} />);
  fireEvent.change(input(), { target: { value: "整理周报" } });
  clickEnhance();
  fireEvent.click(button("取消增强提示词"));
  expect(input()).toHaveValue("整理周报");
  expect(cancel).not.toHaveBeenCalled();
  requests[0].onReady.onmessage(null);
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ requestId: requests[0].requestId });
  clickEnhance();
  await act(async () => requests[0].resolve("已取消的结果"));
  expect(input()).toHaveValue("整理周报");
  expect(button("取消增强提示词")).toBeEnabled();
  await act(async () => requests[1].resolve("最新结果"));
  expect(input()).toHaveValue("最新结果");
  expect(onSend).not.toHaveBeenCalled();
});

it("cancels on draft edits and task switches without overwriting either draft", async () => {
  const { requests, cancel } = mockEnhancement();
  const onSend = vi.fn();
  const view = render(<Composer {...base} draftKey="old" draft="整理周报" onSend={onSend} />);
  clickEnhance();
  requests[0].onReady.onmessage(null);
  fireEvent.change(input(), { target: { value: "我自己改过的内容" } });
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ requestId: requests[0].requestId });
  await act(async () => requests[0].resolve("已失效的结果"));
  expect(input()).toHaveValue("我自己改过的内容");
  clickEnhance();
  requests[1].onReady.onmessage(null);
  view.rerender(<Composer {...base} draftKey="new" draft="另一个任务的草稿" onSend={onSend} />);
  expect(cancel).toHaveBeenLastCalledWith({ requestId: requests[1].requestId });
  await act(async () => requests[1].resolve("旧会话的结果"));
  expect(input()).toHaveValue("另一个任务的草稿");
  expect(onSend).not.toHaveBeenCalled();
});

it("preserves the draft if the model fails or changes its file references", async () => {
  const { requests } = mockEnhancement();
  const onToast = vi.fn(), onSend = vi.fn();
  render(<Composer {...base} onSend={onSend} onToast={onToast} />);
  fireEvent.change(input(), { target: { value: '读一下 @"Project Notes.md" 并总结' } });
  clickEnhance();
  await act(async () => requests[0].reject("模型暂不可用"));
  expect(onToast).toHaveBeenLastCalledWith("增强提示词失败：模型暂不可用");
  clickEnhance();
  await act(async () => requests[1].resolve("请总结 @other.md 的要点"));
  expect(onToast).toHaveBeenLastCalledWith("增强结果改动了命令或引用，已保留原草稿");
  expect(input()).toHaveValue('读一下 @"Project Notes.md" 并总结');
  expect(onSend).not.toHaveBeenCalled();
});

it("ignores a response after the persisted draft revision changes", async () => {
  const { requests } = mockEnhancement();
  render(<Composer {...base} draftKey="enhance-revision" draft="旧草稿" onSend={vi.fn()} />);
  clickEnhance();
  await act(async () => {
    touchDraft("enhance-revision");
    requests[0].resolve("旧版本的增强结果");
  });
  expect(input()).toHaveValue("旧草稿");
  expect(button("增强提示词")).toBeEnabled();
});

it("cancels when IME composition starts before a text change arrives", async () => {
  const { requests, cancel } = mockEnhancement();
  render(<Composer {...base} onSend={vi.fn()} />);
  fireEvent.change(input(), { target: { value: "原始草稿" } });
  clickEnhance();
  requests[0].onReady.onmessage(null);
  fireEvent.compositionStart(input());
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ requestId: requests[0].requestId });
  await act(async () => requests[0].resolve("迟到的增强结果"));
  expect(input()).toHaveValue("原始草稿");
});
