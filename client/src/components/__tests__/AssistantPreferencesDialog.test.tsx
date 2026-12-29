import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { assistantPreferences, defaultAssistantPreferences, saveAssistantPreferences, type AssistantPreferences } from "@/lib/assistant-client";
import { AssistantPreferencesDialog } from "../AssistantPreferencesDialog";

vi.mock("@/lib/assistant-client", async original => ({
  ...await original<object>(), assistantPreferences: vi.fn(), saveAssistantPreferences: vi.fn(),
}));

const original: AssistantPreferences = {
  name: "小回", nickname: "小林", style: "concise", instructions: "先说结论。", proactive: "off",
};
const button = (name: string) => screen.getByRole("button", { name });
function open() {
  const props = { onSaved: vi.fn(), onClose: vi.fn() };
  const { unmount } = render(<AssistantPreferencesDialog {...props} />);
  return { ...props, unmount };
}

beforeEach(() => {
  vi.mocked(assistantPreferences).mockReset().mockResolvedValue(original);
  vi.mocked(saveAssistantPreferences).mockReset().mockImplementation(async preferences => preferences);
});

it("读取失败后可重试，读取成功前不允许覆盖偏好", async () => {
  vi.mocked(assistantPreferences).mockRejectedValueOnce(new Error("读取失败"));
  open();
  expect(screen.getByRole("dialog", { name: "编辑助手" })).toBeVisible();
  expect(await screen.findByRole("alert")).toHaveTextContent("读取失败");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  fireEvent.click(button("重试"));
  expect(await screen.findByLabelText("助手名称")).toHaveValue(original.name);
  expect(screen.getByLabelText("如何称呼我")).toHaveValue(original.nickname);
  expect(screen.getByRole("radio", { name: "简洁" })).toBeChecked();
  expect(screen.getByLabelText("长期指令")).toHaveValue(original.instructions);
  expect(screen.getByRole("combobox", { name: "主动沟通" })).toHaveValue("off");
});

it("保存带上打开时的偏好，冲突时保留草稿并允许重试", async () => {
  vi.mocked(saveAssistantPreferences).mockRejectedValueOnce(new Error("偏好已在微信中修改"));
  const { onSaved, onClose } = open();
  fireEvent.change(await screen.findByLabelText("助手名称"), { target: { value: "回声" } });
  fireEvent.change(screen.getByLabelText("如何称呼我"), { target: { value: "小舟" } });
  fireEvent.click(screen.getByRole("radio", { name: "详细" }));
  fireEvent.change(screen.getByLabelText("长期指令"), { target: { value: "使用中文" } });
  fireEvent.change(screen.getByRole("combobox", { name: "主动沟通" }), { target: { value: "followed" } });
  const draft = { name: "回声", nickname: "小舟", style: "detailed", instructions: "使用中文", proactive: "followed" };
  fireEvent.click(button("保存"));
  expect(await screen.findByRole("alert")).toHaveTextContent("偏好已在微信中修改");
  expect(saveAssistantPreferences).toHaveBeenCalledWith(draft, original);
  expect(screen.getByLabelText("长期指令")).toHaveValue(draft.instructions);
  expect(onSaved).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(button("保存"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(draft));
});

it("恢复默认仅更改草稿，确认保存前可以继续编辑或放弃", async () => {
  const { onClose } = open();
  fireEvent.click(await screen.findByRole("button", { name: "恢复默认" }));
  expect(screen.getByLabelText("助手名称")).toHaveValue("");
  expect(screen.getByLabelText("长期指令")).toHaveValue("");
  expect(screen.getByText("0 / 4000")).toBeVisible();
  expect(screen.getByRole("radio", { name: "默认" })).toBeChecked();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(await screen.findByText("舍弃未保存的修改？")).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
  expect(saveAssistantPreferences).not.toHaveBeenCalled();
  fireEvent.click(button("继续编辑"));
  await waitFor(() => expect(screen.queryByText("舍弃未保存的修改？")).toBeNull());
  fireEvent.click(button("保存"));
  expect(saveAssistantPreferences).toHaveBeenCalledWith(defaultAssistantPreferences, original);
});

it("保存期间不能重复提交或关闭，使用服务端返回的名称", async () => {
  let finish!: (preferences: AssistantPreferences) => void;
  vi.mocked(saveAssistantPreferences).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const { onClose, onSaved } = open();
  fireEvent.change(await screen.findByLabelText("助手名称"), { target: { value: "  小江  " } });
  fireEvent.click(button("保存"));
  expect(button("保存")).toBeDisabled();
  expect(button("取消")).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();
  const saved = { ...original, name: "小江" };
  await act(async () => finish(saved));
  expect(onSaved).toHaveBeenCalledWith(saved);
});

it("按字符计数，长期指令或名称超限时保留输入并提示修改", async () => {
  open();
  const name = await screen.findByLabelText("助手名称");
  const instructions = screen.getByLabelText("长期指令");
  fireEvent.change(name, { target: { value: "回".repeat(41) } });
  expect(screen.getByRole("alert")).toHaveTextContent("40");
  expect(button("保存")).toBeDisabled();
  fireEvent.change(name, { target: { value: "回声" } });
  const full = "文".repeat(3999) + "🌲";
  fireEvent.change(instructions, { target: { value: full + "字" } });
  expect(instructions).toHaveValue(full + "字");
  expect(button("保存")).toBeDisabled();
  fireEvent.change(instructions, { target: { value: full } });
  expect(screen.getByText("4000 / 4000")).toBeVisible();
  expect(button("保存")).toBeEnabled();
});

it("切走对话后不再用旧保存回执关闭新弹窗", async () => {
  const { onSaved, unmount } = open();
  fireEvent.change(await screen.findByLabelText("助手名称"), { target: { value: "小江" } });
  fireEvent.click(button("保存"));
  unmount();
  await act(async () => {});
  expect(onSaved).not.toHaveBeenCalled();
});
