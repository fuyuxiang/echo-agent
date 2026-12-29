import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { ProjectAutomationsDialog, useProjectAutomations } from "../ProjectAutomationsDialog";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { buildDraft } from "../automation/schedule-utils";
import type { Automation } from "@/lib/types";
const api = vi.hoisted(() => ({ snapshot: vi.fn(), save: vi.fn(), skills: vi.fn() }));
vi.mock("@/lib/agent-client", () => ({ projectsSave: vi.fn().mockResolvedValue(undefined), automationsSnapshot: api.snapshot, automationsSave: api.save, skillsList: api.skills }));
const project: ProjectMeta = { id: "p", name: "项目", cwd: "/work", createdAt: "2026-11-17", tasks: [], conversations: [], assets: [], plans: [], members: [], experts: [], skills: [{ id: "/work/skills/analysis", name: "数据分析" }], connectors: [] };
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); useProjectsStore.setState({ projects: [structuredClone(project)] });
  api.skills.mockResolvedValue([{ name: "analysis", path: "/work/skills/analysis", enabled: true, capability: { ready: true } }]);
  api.save.mockImplementation(async automation => ({ ...automation, id: "auto" }));
});
const view = (automations: Automation[] = []) => render(<ProjectAutomationsDialog project={project} data={{ automations, records: [], loading: false, error: "", refresh: vi.fn().mockResolvedValue(undefined) }} models={[{ id: "m", label: "模型" }]} defaultModelId="m" onClose={vi.fn()} />);
const start = (type: "report" | "custom") => {
  fireEvent.click(screen.getByRole("button", { name: "新建定时工作" }));
  fireEvent.change(screen.getByRole("combobox", { name: "工作类型" }), { target: { value: type } });
  fireEvent.click(screen.getByRole("button", { name: "保存定时工作" }));
};
it("preflights inherited project skills in the actual execution workspace before saving", async () => {
  view(); start("custom");
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
  expect(api.skills).toHaveBeenCalledWith("/work");
  expect(api.save.mock.calls[0][0]).toMatchObject({ projectId: "p", skills: ["/work/skills/analysis"] });
});
it("keeps the draft and explains an unavailable inherited skill without creating an active schedule", async () => {
  api.skills.mockResolvedValue([]); view();
  start("custom");
  expect(await screen.findByRole("alert")).toHaveTextContent("此工作目录不可用");
  expect(screen.getByRole("textbox", { name: "名称" })).toHaveValue("项目周报"); expect(api.save).not.toHaveBeenCalled();
});
it("saves a scoped weekly report without inheriting skills or connectors", async () => {
  view(); start("report");
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
  expect(api.skills).not.toHaveBeenCalled();
  expect(api.save.mock.calls[0][0]).toMatchObject({ projectId: "p", projectWeeklyReport: true, cwds: [], skills: [], connectorIds: [] });
});

it("保留同名旧任务的工作目录、连接器和执行方式", async () => {
  view([{ ...buildDraft(undefined, "/work"), id: "legacy", projectId: "p", createdAt: project.createdAt,
    name: "项目周报", prompt: "汇总本周项目进展、交付成果和待处理事项，生成项目周报。",
    modelId: "m", newSessionEachRun: false, connectorIds: ["legacy-connector"] }]);
  fireEvent.click(screen.getByRole("button", { name: /^编辑$/ }));
  expect(screen.getByRole("combobox", { name: "工作类型" })).toHaveValue("custom");
  fireEvent.click(screen.getByRole("button", { name: "保存定时工作" }));
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
  expect(api.save.mock.calls[0][0]).toMatchObject({ projectWeeklyReport: false, cwds: ["/work"],
    connectorIds: ["legacy-connector"], newSessionEachRun: false });
});

it("编辑工作内容时保留原有的非每周计划", async () => {
  const draft = buildDraft(undefined, "/work");
  const schedule = { ...draft.schedule, freq: "DAILY" as const, byhour: 14, byminute: 30 };
  view([{ ...draft, id: "daily", projectId: "p", createdAt: project.createdAt, name: "日报", prompt: "查阅结果", schedule }]);
  fireEvent.click(screen.getByRole("button", { name: /^编辑$/ }));
  expect(screen.getByText("每天 14:30")).toBeVisible();
  expect(screen.queryByLabelText("时间")).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "执行内容" }), { target: { value: "整理结果" } });
  fireEvent.click(screen.getByRole("button", { name: "保存定时工作" }));
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
  expect(api.save.mock.calls[0][0]).toMatchObject({ prompt: "整理结果", schedule });
});

it.each([
  ["每天汇总待审核的交付", { freq: "DAILY" }],
  ["每周三整理进展", { freq: "WEEKLY", byday: ["WE"] }],
  ["每月15日检查项目资料", { freq: "MONTHLY", bymonthday: [15] }],
])("以讨论中的周期要求生成待确认的本机计划 %s", async (prompt, expected) => {
  render(<ProjectAutomationsDialog project={project} seed={{ name: "跟进", prompt }}
    data={{ automations: [], records: [], loading: false, error: "", refresh: vi.fn().mockResolvedValue(undefined) }}
    models={[{ id: "m", label: "模型" }]} defaultModelId="m" onClose={vi.fn()} />);
  expect(api.save).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "执行内容" })).toHaveValue(prompt);
  fireEvent.click(screen.getByRole("button", { name: "保存定时工作" }));
  await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
  expect(api.save.mock.calls[0][0]).toMatchObject({ projectId: "p", prompt, schedule: expected, projectWeeklyReport: false });
});

it("周报模板切换项目后，历史成果仍只属于当次项目", async () => {
  const rows = ["p", "other", undefined].map((projectId, index) => ({
    automationId: "reused", id: String(index),
    executionConfig: { templateId: "weekly-report", projectId },
  }));
  api.snapshot.mockResolvedValue({
    automations: [{ id: "reused", template: { id: "weekly-report" }, projectId: "other" }],
    records: rows,
  });
  const { result } = renderHook(() => useProjectAutomations(project));
  await waitFor(() => expect(result.current.records).toEqual([rows[0]]));
  expect(result.current.automations).toHaveLength(0);
});
