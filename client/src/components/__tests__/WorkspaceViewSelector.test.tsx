import { useState } from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { ViewSelector } from "../workspace-panel/ViewSelector";
import type { WorkspaceView } from "@/lib/use-unified-tabs";

it("shows plan and execution navigation only within the task view", () => {
  function Fixture() {
    const [view, setView] = useState<WorkspaceView>("plan");
    return <><ViewSelector view={view} onChange={setView} /><button onClick={() => setView("fileTree")}>文件</button></>;
  }
  render(<Fixture />);
  const tabs = screen.getByRole("tablist", { name: "任务视图" });
  const plan = within(tabs).getByRole("tab", { name: "计划" });
  const run = within(tabs).getByRole("tab", { name: "运行" });
  expect(plan).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(plan, { key: "ArrowRight" });
  expect(run).toHaveAttribute("aria-selected", "true");
  expect(run).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "文件" }));
  expect(screen.queryByRole("tablist")).toBeNull();
});
