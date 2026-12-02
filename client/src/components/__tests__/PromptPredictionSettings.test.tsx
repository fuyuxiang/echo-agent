import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PromptPredictionSettings } from "../PromptPredictionSettings";
import { PROMPT_PREDICTION_KEY, usePromptPredictionStore } from "@/stores/prompt-prediction-store";

beforeEach(() => { localStorage.clear(); usePromptPredictionStore.setState({ enabled: true, model: "" }); });
afterEach(cleanup);

it.each(["", "custom/small"])("persists the switch with the existing model preference %j", model => {
  expect(usePromptPredictionStore.getState().save({ enabled: true, model })).toBe(true);
  render(<PromptPredictionSettings />);

  const toggle = screen.getByRole("switch", { name: "显示输入建议" });
  fireEvent.click(toggle);

  expect(toggle).not.toBeChecked();
  expect(JSON.parse(localStorage.getItem(PROMPT_PREDICTION_KEY)!)).toEqual({
    version: 1,
    data: { enabled: false, model },
  });
});

it("retains the active preference and explains a persistence failure", () => {
  render(<PromptPredictionSettings />);
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  try {
    fireEvent.click(screen.getByRole("switch", { name: "显示输入建议" }));
    expect(screen.getByRole("switch")).toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent("输入建议设置保存失败");
  } finally { storage.mockRestore(); }
});

it("can clear a retired suggestion model while keeping the existing enablement", () => {
  expect(usePromptPredictionStore.getState().save({ enabled: false, model: "retired/model" })).toBe(true);
  render(<PromptPredictionSettings />);
  expect(screen.getByText(/retired\/model/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "恢复自动选择建议模型" }));
  expect(usePromptPredictionStore.getState()).toMatchObject({ enabled: false, model: "" });
  expect(screen.getByRole("switch")).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("已恢复自动选择建议模型");
});

it("applies a preference changed in another desktop window", () => {
  render(<PromptPredictionSettings />);
  localStorage.setItem(PROMPT_PREDICTION_KEY, JSON.stringify({ version: 1, data: { enabled: false, model: "shared-small" } }));
  act(() => window.dispatchEvent(new StorageEvent("storage", { key: PROMPT_PREDICTION_KEY })));
  expect(screen.getByRole("switch")).not.toBeChecked();
  expect(usePromptPredictionStore.getState().model).toBe("shared-small");
});
