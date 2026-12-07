import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantSettings } from "../AssistantSettings";
import { assistantPreferences, assistantSavePreferences, defaultAssistantPreferences } from "@/lib/assistant-client";

vi.mock("@/lib/assistant-client", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/assistant-client")>();
  return { ...original, assistantPreferences: vi.fn(), assistantSavePreferences: vi.fn() };
});

describe("我的助理设置", () => {
  beforeEach(() => {
    vi.mocked(assistantPreferences).mockResolvedValue(defaultAssistantPreferences);
    vi.mocked(assistantSavePreferences).mockImplementation(async prefs => ({ ...prefs, configured: true }));
  });

  it("首用可以直接保存默认偏好", async () => {
    const onSaved = vi.fn();
    render(<AssistantSettings firstUse onSaved={onSaved} />);
    fireEvent.click(await screen.findByRole("button", { name: "使用默认设置" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ ...defaultAssistantPreferences, configured: true }));
  });

  it("保存自定义称呼、风格和指令，不显示推荐选项", async () => {
    render(<AssistantSettings />);
    fireEvent.change(await screen.findByLabelText("助理怎么称呼你"), { target: { value: "小鱼" } });
    fireEvent.change(screen.getByLabelText("回复风格"), { target: { value: "concise" } });
    fireEvent.change(screen.getByLabelText("长期指令"), { target: { value: "先给结论" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(assistantSavePreferences).toHaveBeenCalledWith(expect.objectContaining({
      nickname: "小鱼", style: "concise", instructions: "先给结论",
    })));
    expect(screen.queryByText(/任务推荐|后续推荐/)).toBeNull();
  });
});
