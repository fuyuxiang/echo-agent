import { draftFromAutomation, buildDraft } from "../automation/schedule-utils";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AutomationPanel } from "../AutomationPanel";
import { useProjectsStore } from "@/stores/projects-store";
import { automationEditorDirty, useAutomationEditorStore } from "@/stores/automation-editor-store";
import { AutomationPermissionConfirmDialog } from "../automation/AutomationPermissionConfirmDialog";
import type { AutomationSnapshot, NotificationEntry } from "@/lib/types";
import { ModelManagementContext } from "@/lib/model-management";

// ---- mock Tauri IPC 层 ----
const emptySnapshot: AutomationSnapshot = { automations: [], records: [] };
let snapshot: AutomationSnapshot = emptySnapshot;

vi.mock("@/lib/agent-client", () => ({
  automationsSnapshot: vi.fn(async () => snapshot),
  automationsResetSession: vi.fn(async () => ({ ...snapshot.automations[0], dedicatedSessionId: undefined })),
  automationRunStop: vi.fn(async () => {}),
  automationRunRetryCleanup: vi.fn(async () => {}),
  automationPublicationDecide: vi.fn(async () => {}),
  desktopPreferencesGet: vi.fn(async () => ({ closeToTray: true, showNotificationTaskTitle: true })),
  automationRunResult: vi.fn(async () => ({ text: "本次结果", truncated: false })),
  automationsSave: vi.fn(async (a: unknown) => a),
  automationsDelete: vi.fn(async () => {}),
  automationsSetStatus: vi.fn(async () => {}),
  automationsRun: vi.fn(async () => "record-id"),
  automationRecordsArchive: vi.fn(async () => {}),
  automationRecordsDelete: vi.fn(async () => {}),
  agentListWorkspaces: vi.fn(async () => []),
  filesystemPickDirectory: vi.fn(async () => null),
  agentAuthStatus: vi.fn(async () => ({
    ready: true,
    providers: [],
    runtimeReady: true,
    synchronized: true,
    runtimeModels: [],
  })),
  providersList: vi.fn(async () => ({ providers: [], models: [] })),
  skillsList: vi.fn(async () => []),
  agentsList: vi.fn(async () => []),
  mcpList: vi.fn(async () => []),
  notificationList: vi.fn(async () => []),
  notificationMarkRead: vi.fn(async () => {}),
  flattenModels: vi.fn((catalog: { models?: unknown[] }) => catalog.models ?? []),
  filterModelsByRuntimeCatalog: vi.fn((options: unknown[]) => options),
}));

import {
  agentListWorkspaces,
  filesystemPickDirectory,
  agentAuthStatus,
  agentsList,
  automationRecordsDelete,
  automationsDelete,
  automationsRun,
  automationsSetStatus,
  automationsResetSession,
  automationRunStop,
  automationRunRetryCleanup,
  automationPublicationDecide,
  automationRunResult,
  automationsSave,
  automationsSnapshot,
  desktopPreferencesGet,
  filterModelsByRuntimeCatalog,
  mcpList,
  notificationList,
  notificationMarkRead,
  providersList,
  skillsList,
} from "@/lib/agent-client";

beforeEach(() => {
  localStorage.removeItem("echo.resource-view.automations");
  useAutomationEditorStore.getState().close();
  snapshot = emptySnapshot;
  vi.mocked(automationsResetSession).mockClear();
  vi.mocked(automationRunStop).mockReset().mockResolvedValue(undefined);
  vi.mocked(automationRunRetryCleanup).mockReset().mockResolvedValue(undefined);
  vi.mocked(automationPublicationDecide).mockReset().mockResolvedValue(undefined);
  vi.mocked(automationRunResult).mockReset().mockResolvedValue({ text: "本次结果", truncated: false });
  vi.mocked(automationsSnapshot).mockReset().mockImplementation(async () => snapshot);
  vi.mocked(agentListWorkspaces).mockReset().mockResolvedValue([]);
  vi.mocked(filesystemPickDirectory).mockReset().mockResolvedValue(null);
  vi.mocked(agentAuthStatus).mockReset().mockResolvedValue({
    ready: true,
    providers: [],
    runtimeReady: true,
    synchronized: true,
    runtimeModels: [],
  });
  vi.mocked(automationsSave).mockReset().mockImplementation(async (automation) => { snapshot = { ...snapshot, automations: [automation] }; return automation; });
  vi.mocked(automationsDelete).mockReset().mockResolvedValue(undefined);
  vi.mocked(automationsRun).mockReset().mockResolvedValue("record-id");
  vi.mocked(automationsSetStatus).mockReset().mockResolvedValue(undefined);
  vi.mocked(providersList).mockReset().mockResolvedValue({ providers: [], models: [] });
  vi.mocked(skillsList).mockReset().mockResolvedValue([]);
  vi.mocked(agentsList).mockReset().mockResolvedValue([]);
  vi.mocked(mcpList).mockReset().mockResolvedValue([]);
  vi.mocked(notificationList).mockReset().mockResolvedValue([]);
  vi.mocked(notificationMarkRead).mockReset().mockResolvedValue(undefined);
});

function openAdvanced() {
  const trigger = screen.queryByRole("button", { name: "高级设置" });
  if (trigger?.getAttribute("aria-expanded") === "false") fireEvent.click(trigger);
}
function beginRunnableEditor() {
  const draft = { ...buildDraft(undefined, "/tmp"), id: "job-a", name: "原任务", prompt: "读取报告", modelId: "ready-model" };
  const automation = { ...draft, createdAt: "2026-10-17T00:00:00Z" };
  snapshot = { automations: [automation], records: [] };
  vi.mocked(providersList).mockResolvedValue({ providers: [], models: [{ id: "ready-model", label: "可用模型" }] } as never);
  vi.mocked(agentAuthStatus).mockResolvedValue({ ready: true, providers: [], runtimeReady: true, synchronized: true, runtimeModels: ["ready-model"], defaultModelId: "ready-model" });
  useAutomationEditorStore.getState().begin(draft, automation);
  return automation;
}

describe("自动化编辑流程与通知导航", () => {
  const ready = async () => { await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull()); openAdvanced(); };

  it("旧模型任务显示待选模型并阻止运行，明确选择默认模型后保存仍保持暂停", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot = {automations: [{...task, modelId: "echoagent-ojlab/Echo Reed", status: "PAUSED", nextRunAt: undefined}], records: []};
    render(<AutomationPanel />);
    expect(await screen.findByText("待选模型")).toBeInTheDocument();
    expect(screen.getByRole("switch", {name: "启用定时任务「原任务」"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "立即运行「原任务」"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "编辑定时任务「原任务」"}));
    await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull());
    expect(screen.getByRole("button", {name: "高级设置"})).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("region", {name: "重新选择任务模型"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "保存并立即运行"})).toBeDisabled();
    expect(document.querySelector(".atm-execution-summary")).toHaveTextContent("原模型已移除，请重新选择");
    expect(useAutomationEditorStore.getState().draft?.modelId).toBe("echoagent-ojlab/Echo Reed");
    fireEvent.click(screen.getByRole("button", {name: "自动选择模型"}));
    expect(screen.getByRole("region", {name: "重新选择任务模型"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "保存并立即运行"})).toBeEnabled();
    expect(document.querySelector(".atm-editor-footer")).toHaveTextContent("保存后保持暂停，可在任务详情中启用。");
    fireEvent.click(screen.getByRole("button", {name: "保存修改"}));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({modelId: undefined, status: "PAUSED"}), expect.objectContaining({id:"job-a"})));
    expect(automationsSetStatus).not.toHaveBeenCalled();
    expect(automationsRun).not.toHaveBeenCalled();
  });

  it("旧模型任务详情保留历史入口并说明暂停原因，不提供无效启用或运行", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot = {automations: [{...task, modelId: "echoagent-ojlab/Echo Reed", status: "PAUSED"}], records: []};
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", {name: "原任务"}));
    expect(screen.getByRole("button", {name: "立即运行"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "启用计划"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "重新选择模型"})).toBeEnabled();
    expect(screen.getByText(/原模型已移除，任务已暂停/)).toBeInTheDocument();
  });

  it("超时清理中保留结果、显示进度并阻止重跑与普通停止", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "cleanup-running", automationId: task.id, automationName: task.name,
      status: "failed", cleanup: { status: "running" }, error: "本次运行已超时",
      sessionId: "expired-session", startedAt: new Date().toISOString(), archived: false }];
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    const result = screen.getByRole("region", { name: "本次运行结果" });
    expect(result).toHaveTextContent("已超时 · 正在清理");
    expect(result).toHaveTextContent("本次结果");
    expect(screen.getByRole("button", { name: "等待清理完成" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /停止本次运行|使用当前配置重试|归档记录|重试清理/ })).toBeNull();
  });

  it("重试清理只停止残留工作，防止重复点击，完成后恢复会话入口", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "cleanup-failed", automationId: task.id, automationName: task.name,
      status: "failed", cleanup: { status: "failed", error: "本地自动化清理超时" },
      error: "本次运行已超时", sessionId: "expired-session", startedAt: new Date().toISOString(), archived: false }];
    let finish!: () => void;
    vi.mocked(automationRunRetryCleanup).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => {
        snapshot = { ...snapshot, records: snapshot.records.map(run => ({ ...run, cleanup: { status: "completed" } })) };
        resolve();
      };
    }));
    const openSession = vi.fn();
    render(<AutomationPanel onOpenSession={openSession} />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    expect(screen.getByRole("button", { name: "查看完整会话" })).toBeDisabled();
    const retry = screen.getByRole("button", { name: "重试清理" });
    fireEvent.click(retry); fireEvent.click(retry);
    expect(screen.getByRole("button", { name: "正在清理…" })).toBeDisabled();
    expect(automationRunRetryCleanup).toHaveBeenCalledExactlyOnceWith("cleanup-failed");
    expect(automationsRun).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("后台工作已停止"));
    expect(screen.getByRole("button", { name: "查看完整会话" })).toBeEnabled();
    expect(snapshot.records[0].status).toBe("failed");
    expect(snapshot.automations[0].status).toBe("ACTIVE");
  });

  it("清理失败后保留错误与重试入口，不会重新执行任务", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "cleanup-retry", automationId: task.id, automationName: task.name,
      status: "failed", cleanup: { status: "failed", error: "会话关闭超时" },
      startedAt: new Date().toISOString(), archived: false }];
    vi.mocked(automationRunRetryCleanup).mockRejectedValueOnce(new Error("会话关闭超时"));
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    fireEvent.click(screen.getByRole("button", { name: "重试清理" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("清理尚未完成，可重试")));
    expect(screen.getByRole("button", { name: "重试清理" })).toBeEnabled();
    expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("会话关闭超时");
    expect(automationsRun).not.toHaveBeenCalled();
  });

  it("存在较新的失败记录时，任务入口仍优先定位需要清理的旧运行", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [
      { id: "old-cleanup", automationId: task.id, automationName: task.name, status: "failed",
        cleanup: { status: "failed" }, startedAt: "2026-10-01T00:00:00Z", archived: false },
      { id: "new-rejected", automationId: task.id, automationName: task.name, status: "failed",
        error: "等待上次运行清理", startedAt: "2026-10-02T00:00:00Z", archived: false },
    ];
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    expect(screen.getByRole("button", { name: "重试清理" })).toBeEnabled();
    expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("已超时 · 清理未完成");
  });

  it("后台已停止但保存尚未完成时明确说明自动重试，不开放重跑入口", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "cleanup-saving", automationId: task.id, automationName: task.name,
      status: "failed", cleanup: { status: "completed" }, completionPending: true,
      startedAt: new Date().toISOString(), archived: false }];
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("后台工作已停止 · 状态保存中");
    expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("系统会自动重试");
    expect(screen.getByRole("button", { name: "等待清理完成" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /重试清理|使用当前配置重试|停止本次运行/ })).toBeNull();
  });

  it.each([false, true])("管理模型返回后刷新模型与默认项，保留草稿；原先有模型=%s", async (hasModels) => {
    beginRunnableEditor();
    if (!hasModels) {
      useAutomationEditorStore.getState().setDraft(draft => ({ ...draft!, modelId: undefined }));
      vi.mocked(providersList).mockResolvedValue({ providers: [], models: [] });
      vi.mocked(agentAuthStatus).mockResolvedValue({ ready: false, providers: [], runtimeReady: true, synchronized: true, runtimeModels: [] });
    }
    const manage = vi.fn(() => {
      vi.mocked(providersList).mockResolvedValue({ providers: [], models: [{ id: "new-model", label: "新增可用模型" }] } as never);
      vi.mocked(agentAuthStatus).mockResolvedValue({ ready: true, providers: [], runtimeReady: true, synchronized: true, runtimeModels: ["new-model"], defaultModelId: "new-model" });
      window.dispatchEvent(new Event("echo:model-catalog-changed"));
    });
    render(<ModelManagementContext.Provider value={manage}><AutomationPanel /></ModelManagementContext.Provider>);
    await ready();
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "保留我的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: /选择定时任务模型/ }));
    if (hasModels) fireEvent.click(screen.getByRole("button", { name: "管理模型" }));
    await waitFor(() => expect(providersList).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull());
    openAdvanced();
    if (!hasModels) {
      expect(screen.getByRole("button", { name: "选择定时任务模型：新增可用模型" })).toBeInTheDocument();
      expect(useAutomationEditorStore.getState().draft?.modelId).toBeUndefined();
    }
    fireEvent.click(screen.getByRole("button", { name: /选择定时任务模型/ }));
    expect(screen.getByRole("option", { name: "新增可用模型" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "可用模型" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "新增可用模型" }));
    expect(screen.getByDisplayValue("保留我的草稿")).toBeInTheDocument();
    expect(useAutomationEditorStore.getState().draft?.modelId).toBe("new-model");
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ name: "保留我的草稿", modelId: "new-model" }), expect.objectContaining({id:"job-a"})));
  });

  it.each(["待确认", "已停止"])("%s 筛选仅显示对应未归档轮次", async (label) => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [
      { id: "attention", status: "running", needsAttention: true, automationName: "待处理运行" },
      { id: "stopped", status: "stopped", automationName: "停止运行" },
      { id: "success", status: "success", automationName: "成功运行" },
      { id: "archived-attention", status: "running", needsAttention: true, automationName: "归档待处理", archived: true },
      { id: "archived-stopped", status: "stopped", automationName: "归档停止", archived: true },
    ].map(run => ({ automationId: task.id, startedAt: new Date().toISOString(), archived: false, ...run }));
    // Record titles use the current task name when its definition exists.
    snapshot.automations = [];
    render(<AutomationPanel />);
    fireEvent.click(screen.getByText("运行记录"));
    await screen.findByRole("button", { name: /成功运行/ });
    fireEvent.click(screen.getByRole("button", { name: "筛选运行记录" }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.queryByRole("button", { name: /成功运行/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /归档待处理|归档停止/ })).toBeNull();
    expect(screen.getByRole("button", { name: label === "待确认" ? /待处理运行/ : /停止运行/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label === "待确认" ? /停止运行/ : /待处理运行/ })).toBeNull();
  });

  it("停止超时保留停止意图、恢复重试入口，重试完成后不改变后续计划", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "stop-retry", automationId: task.id, automationName: task.name, status: "running", startedAt: new Date().toISOString(), archived: false }];
    vi.mocked(automationRunStop).mockImplementationOnce(async () => {
      snapshot = { ...snapshot, records: snapshot.records.map(run => ({ ...run, stopRequested: true })) };
      throw new Error("取消确认超时");
    }).mockImplementationOnce(async () => {
      snapshot = { ...snapshot, records: snapshot.records.map(run => ({ ...run, status: "stopped" })) };
    });
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    fireEvent.click(screen.getByRole("button", { name: "停止本次运行" }));
    const retry = await screen.findByRole("button", { name: "再次请求停止" });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("停止尚未确认，可重试"));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("已停止"));
    expect(automationRunStop).toHaveBeenCalledTimes(2);
    expect(snapshot.automations[0].status).toBe("ACTIVE");
  });

  it.each(["保存修改", "保存并立即运行"])("%s 不会重新创建已删除的任务", async (action) => {
    beginRunnableEditor(); snapshot = emptySnapshot;
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />); await ready();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("已被移除"));
    expect(automationsSave).not.toHaveBeenCalled(); expect(automationsRun).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("原任务")).toBeInTheDocument();
  });

  it("删除中阻止重复写操作，跨页返回后仍可看见删除进度", async () => {
    beginRunnableEditor(); let resolveDelete!: () => void;
    vi.mocked(automationsDelete).mockReturnValueOnce(new Promise(resolve => { resolveDelete = resolve; }));
    const first = render(<AutomationPanel />); await ready();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "删除 原任务？" })).getByRole("button", { name: "删除" }));
    expect(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存并立即运行" })).toBeDisabled();
    first.unmount(); render(<AutomationPanel />);
    expect(screen.getByText("正在删除自动化任务…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    await act(async () => resolveDelete());
    expect(useAutomationEditorStore.getState().draft).toBeNull();
    expect(automationsDelete).toHaveBeenCalledTimes(1);
  });

  it("旧页面迟到的删除响应不能清空另一个编辑流程", async () => {
    beginRunnableEditor(); let resolveDelete!: () => void;
    vi.mocked(automationsDelete).mockReturnValueOnce(new Promise(resolve => { resolveDelete = resolve; }));
    const first = render(<AutomationPanel />); await ready();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "删除 原任务？" })).getByRole("button", { name: "删除" }));
    first.unmount();
    useAutomationEditorStore.getState().close();
    useAutomationEditorStore.getState().begin({ ...buildDraft(), name: "新的草稿" });
    render(<AutomationPanel />);
    await act(async () => resolveDelete());
    expect(screen.getByDisplayValue("新的草稿")).toBeInTheDocument();
  });

  it("删除失败保留草稿、恢复按钮，并允许重试", async () => {
    beginRunnableEditor(); vi.mocked(automationsDelete).mockRejectedValueOnce(new Error("磁盘忙"));
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />); await ready();
    fireEvent.change(screen.getByDisplayValue("原任务"), { target: { value: "删除失败仍保留" } });
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "删除 原任务？" })).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("磁盘忙")));
    expect(screen.getByDisplayValue("删除失败仍保留")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除" })).toBeEnabled();
    expect(automationEditorDirty()).toBe(true);
  });

  it.each([false, true])("批量删除正在编辑的任务时，失败=%s 的草稿处理与结果一致", async (fails) => {
    beginRunnableEditor();
    vi.mocked(automationsDelete).mockImplementationOnce(async () => {
      if (fails) throw new Error("磁盘忙");
      snapshot = emptySnapshot;
    });
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />); await ready();
    expect(screen.getByRole("textbox", { name: "任务要求" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "批量操作期间保留" } });
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleDescription("任务将永久删除，后续计划取消，历史结果保留。正在编辑的草稿也将删除。");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    if (fails) await waitFor(() => expect(toast).toHaveBeenCalledWith("已删除 0 个任务，1 个未能删除，请重试"));
    else {
      await waitFor(() => expect(useAutomationEditorStore.getState().draft).toBeNull());
      expect(toast).not.toHaveBeenCalled();
    }
    expect(useAutomationEditorStore.getState().operation).toBeNull();
    if (fails) {
      fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
      expect(screen.getByDisplayValue("批量操作期间保留")).toBeInTheDocument();
    } else expect(useAutomationEditorStore.getState().draft).toBeNull();
  });

  it.each([false, true])("测试保存成功后同步基线，即使运行失败=%s 也不会谎称修改未保存", async (runFails) => {
    beginRunnableEditor();
    if (runFails) vi.mocked(automationsRun).mockRejectedValueOnce(new Error("运行时断线"));
    vi.mocked(automationsSave).mockImplementationOnce(async a => ({ ...a, name: a.name.trim() }));
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />); await ready();
    fireEvent.change(screen.getByDisplayValue("原任务"), { target: { value: " 已保存的新名称 " } });
    fireEvent.click(screen.getByRole("button", { name: "保存并立即运行" }));
    await waitFor(() => expect(useAutomationEditorStore.getState().operation).toBeNull());
    expect(automationsRun).toHaveBeenCalledWith("job-a");
    expect(automationEditorDirty()).toBe(false);
    if (runFails) expect(screen.getByDisplayValue("已保存的新名称")).toBeInTheDocument();
    else expect(screen.getByRole("heading", { name: "原任务" })).toBeInTheDocument();
    if (runFails) expect(toast).toHaveBeenCalledWith(expect.stringContaining("修改已保存，但安排运行失败"));
    if (runFails) fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(useAutomationEditorStore.getState().draft).toBeNull();
  });

  it("测试保存被后端拒绝时保留输入，不能触发运行", async () => {
    beginRunnableEditor(); vi.mocked(automationsSave).mockRejectedValueOnce(new Error("原自动化任务已被移除"));
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />); await ready();
    fireEvent.change(screen.getByDisplayValue("原任务"), { target: { value: "保留新输入" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并立即运行" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("已被移除")));
    expect(automationsRun).not.toHaveBeenCalled(); expect(automationEditorDirty()).toBe(true);
    expect(screen.getByDisplayValue("保留新输入")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ })).toBeEnabled();
  });

  it("重复测试点击只保存一次，旧页面保存响应不会改写新的编辑流程或继续运行", async () => {
    beginRunnableEditor(); let resolveSave!: (a: Awaited<ReturnType<typeof automationsSave>>) => void;
    vi.mocked(automationsSave).mockReturnValueOnce(new Promise(resolve => { resolveSave = resolve; }));
    const first = render(<AutomationPanel />); await ready();
    const test = screen.getByRole("button", { name: "保存并立即运行" });
    act(() => { fireEvent.click(test); fireEvent.click(test); });
    expect(automationsSave).toHaveBeenCalledTimes(1);
    const submitted = vi.mocked(automationsSave).mock.calls[0][0]; first.unmount();
    useAutomationEditorStore.getState().close();
    useAutomationEditorStore.getState().begin({ ...buildDraft(), name: "新的编辑流程" });
    render(<AutomationPanel />);
    await act(async () => resolveSave(submitted));
    expect(screen.getByDisplayValue("新的编辑流程")).toBeInTheDocument();
    expect(automationsRun).not.toHaveBeenCalled();
    expect(useAutomationEditorStore.getState().isCreating).toBe(true);
  });

  it("已删除任务可显式转为新任务草稿，保留全部输入且仅在保存后创建", async () => {
    beginRunnableEditor(); snapshot = emptySnapshot;
    render(<AutomationPanel />); await ready();
    fireEvent.change(screen.getByDisplayValue("原任务"), { target: { value: "恢复的重要内容" } });
    fireEvent.click(await screen.findByRole("button", { name: "转为新任务草稿" }));
    expect(screen.getByDisplayValue("恢复的重要内容")).toBeInTheDocument();
    expect(useAutomationEditorStore.getState().draft?.prompt).toBe("读取报告");
    expect(automationEditorDirty()).toBe(true);
    expect(automationsSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ id: "", name: "恢复的重要内容" })));
  });

  it("保留草稿期间暂停原任务，继续保存不会意外重新启用任务", async () => {
    beginRunnableEditor(); render(<AutomationPanel />); await ready();
    fireEvent.change(screen.getByDisplayValue("原任务"), { target: { value: "保留修改" } });
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    fireEvent.click(screen.getByRole("switch", { name: "启用定时任务「原任务」" }));
    await waitFor(() => expect(useAutomationEditorStore.getState().operation).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(automationEditorDirty()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ status: "PAUSED", name: "保留修改" }), expect.objectContaining({id:"job-a"})));
  });

  it("通知打开目标记录且保留草稿，用户可恢复编辑，重复通知仍可重新导航", async () => {
    beginRunnableEditor(); useAutomationEditorStore.getState().setDraft(d => d && ({ ...d, name: "保留的输入" }));
    const { rerender } = render(<AutomationPanel navigation={{ kind: "task", automationId: "job-b", sequence: 1 }} />);
    expect(await screen.findByRole("heading", { name: "最近运行结果" })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "保留的自动化草稿" })).toHaveTextContent("保留的输入");
    expect(screen.getByText("未找到关联任务或运行记录，可能已被删除或清理。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.getByDisplayValue("保留的输入")).toBeInTheDocument();
    rerender(<AutomationPanel navigation={{ kind: "task", automationId: "job-b", sequence: 2 }} />);
    expect(screen.getByRole("heading", { name: "最近运行结果" })).toBeInTheDocument();
    expect(automationsSave).not.toHaveBeenCalled();
  });

  it("返回列表保留草稿，创建另一任务前明确确认，取消不会丢失输入", async () => {
    beginRunnableEditor(); render(<AutomationPanel />); await ready();
    fireEvent.change(screen.getByDisplayValue("原任务"), { target: { value: "尚未保存" } });
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    expect(screen.getByRole("status", { name: "保留的自动化草稿" })).toHaveTextContent("尚未保存");
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "保留草稿" }));
    expect(useAutomationEditorStore.getState().draft?.name).toBe("尚未保存");
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "舍弃并继续" }));
    await waitFor(() => expect(useAutomationEditorStore.getState().isCreating).toBe(true));
    expect(useAutomationEditorStore.getState().draft?.name).toBe("");
  });
});

describe("AutomationPanel（截图 1/3 空态）", () => {
  it("恢复编辑时原任务已移除则保留草稿并拒绝重新创建旧任务", async () => {
    const draft = { ...buildDraft(), id: "removed-job", name: "保留内容" };
    useAutomationEditorStore.getState().begin(draft, { ...draft, createdAt: "2026-10-17T00:00:00Z" });
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />);
    await waitFor(() => expect(automationsSnapshot).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: /保存修改|创建任务|保存中/ }));
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("已被移除"));
    expect(screen.getByDisplayValue("保留内容")).toBeInTheDocument();
    expect(automationsSave).not.toHaveBeenCalled();
  });

  it("离开页面再返回时保留尚未提交的自动化输入，不创建实际任务", async () => {
    const first = render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();
    fireEvent.change(document.querySelector(".atm-modal-input")!, { target: { value: "跨页保留的草稿" } });
    first.unmount();
    render(<AutomationPanel />);
    expect(await screen.findByDisplayValue("跨页保留的草稿")).toBeInTheDocument();
    expect(automationsSave).not.toHaveBeenCalled();
  });

  it("首次加载被后台快照刷新取代时结束加载，迟到的响应不能覆盖新快照", async () => {
    let resolveInitial!: (value: AutomationSnapshot) => void;
    vi.mocked(automationsSnapshot)
      .mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve; }))
      .mockResolvedValueOnce(emptySnapshot);
    const { rerender } = render(<AutomationPanel refreshSignal={0} />);
    rerender(<AutomationPanel refreshSignal={1} />);
    expect(await screen.findByText("推荐模板")).toBeInTheDocument();
    await act(async () => resolveInitial({ automations: [], records: [] }));
    expect(screen.getByText("推荐模板")).toBeInTheDocument();
  });

  it("首次加载被失败的后台刷新取代时显示可重试错误，不能一直加载", async () => {
    let resolveInitial!: (value: AutomationSnapshot) => void;
    vi.mocked(automationsSnapshot)
      .mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve; }))
      .mockRejectedValueOnce(new Error("后台刷新断线"));
    const { rerender } = render(<AutomationPanel refreshSignal={0} />);
    rerender(<AutomationPanel refreshSignal={1} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("后台刷新断线");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("推荐模板")).toBeInTheDocument();
    await act(async () => resolveInitial(emptySnapshot));
  });

  it("渲染 定时任务/运行记录 页签", async () => {
    render(<AutomationPanel />);
    expect(screen.getByText("定时任务")).toBeInTheDocument();
    expect(screen.getByText("运行记录")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("推荐模板")).toBeInTheDocument());
  });

  it("首页六张推荐卡片，可展开和收起其余六张", async () => {
    render(<AutomationPanel />);
    await waitFor(() => expect(screen.getByText("推荐模板")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "新建定时任务" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "推荐模板" })).toBeInTheDocument();
    expect(document.querySelectorAll(".template-card")).toHaveLength(6);
    expect(screen.queryByText("报销缺件清单")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "更多模板" }));
    expect(document.querySelectorAll(".template-card")).toHaveLength(12);
    expect(screen.getByText("报销缺件清单")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "收起模板" }));
    expect(document.querySelectorAll(".template-card")).toHaveLength(6);
  });

  it("运行记录空态：暂无运行记录", async () => {
    render(<AutomationPanel />);
    fireEvent.click(screen.getByText("运行记录"));
    await waitFor(() => expect(screen.getByText("暂无运行记录")).toBeInTheDocument());
  });

  it("取消自动化编辑前保护未保存的输入，继续编辑保留内容，确认后退出", async () => {
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();
    fireEvent.change(document.querySelector(".atm-modal-input")!, { target: { value: "不能丢失的定时任务" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const dialog = await screen.findByRole("alertdialog", { name: "舍弃未保存的修改？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    expect(screen.getByDisplayValue("不能丢失的定时任务")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "舍弃" }));
    expect(await screen.findByText("推荐模板")).toBeInTheDocument();
  });

  it("自动化工具条下拉支持 Escape 关闭并把焦点还给触发按钮", async () => {
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();
    const trigger = screen.getByRole("button", { name: /^技能/ });
    fireEvent.click(trigger);
    expect(screen.getByText("暂无可用技能")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("暂无可用技能")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("首次加载失败显示持久错误和重试，不伪装成空列表", async () => {
    vi.mocked(automationsSnapshot).mockRejectedValueOnce(new Error("快照损坏"));
    render(<AutomationPanel />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("自动化数据加载失败：快照损坏");
    expect(screen.queryByText("推荐模板")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("推荐模板")).toBeInTheDocument();
  });

  it("点击「新建定时任务」进入表单（截图 2 字段）", async () => {
    render(<AutomationPanel />);
    await waitFor(() => screen.getByRole("button", { name: "新建定时任务" }));
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));
    openAdvanced();
    await waitFor(() => expect(screen.getByRole("heading", { name: "新建定时任务" })).toBeInTheDocument());
    expect(screen.getByText("名称")).toBeInTheDocument();
    expect(screen.getByText("工作目录", { selector: "label" })).toBeInTheDocument();
    expect(screen.getByText("任务要求")).toBeInTheDocument();
    expect(screen.getByText("执行频率")).toBeInTheDocument();
    expect(screen.getByText("周期")).toBeInTheDocument();
    expect(screen.getByText("按间隔")).toBeInTheDocument();
    expect(screen.getByText("单次")).toBeInTheDocument();
    expect(screen.getByText(/生效日期区间/)).toBeInTheDocument();
    expect(screen.getByText("完成后通知我")).toBeInTheDocument();
    expect(screen.getByText("取消")).toBeInTheDocument();
    expect(screen.getByText("创建任务")).toBeInTheDocument();
    // 提示词工具条 chips
    expect(screen.getByRole("button", { name: "自动选择模型" })).toBeInTheDocument();
    expect(screen.getByText(/技能/)).toBeInTheDocument();
    expect(screen.getByText("召唤专家")).toBeInTheDocument();
    expect(screen.getAllByText("默认权限").length).toBeGreaterThan(0);
  });

  it("工作空间可输入路径并通过系统目录选择授权新路径", async () => {
    vi.mocked(agentListWorkspaces).mockResolvedValue([{ cwd: "/recent", sessionCount: 2 }]);
    vi.mocked(filesystemPickDirectory).mockResolvedValue("/new/custom");
    vi.mocked(providersList).mockResolvedValue({ providers: [], models: [{ id: "ready-model", label: "可用模型" }] } as never);
    vi.mocked(agentAuthStatus).mockResolvedValue({
      ready: true, providers: ["ready-model"], runtimeReady: true,
      synchronized: true, runtimeModels: ["ready-model"], defaultModelId: "ready-model",
    });
    render(<AutomationPanel cwd="/recent" />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();

    const input = document.querySelector("#automation-workspace-path") as HTMLInputElement;
    expect(input.value).toBe("/recent");
    fireEvent.focus(input);
    expect(screen.queryByRole("button", { name: /recent/ })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "/new/custom" } });
    expect(input.value).toBe("/new/custom");
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/new/Reports,2026");
    fireEvent.click(screen.getByRole("button", { name: "选择文件夹" }));
    await waitFor(() => expect(filesystemPickDirectory).toHaveBeenCalledWith("/new/custom"));
    await waitFor(() => expect(input.value).toBe("/new/Reports,2026"));
    await waitFor(() => expect(agentsList).toHaveBeenCalledWith("/new/Reports,2026"));

    fireEvent.change(document.querySelector(".atm-modal-input") as HTMLInputElement, { target: { value: "自定义目录任务" } });
    fireEvent.change(document.querySelector(".atm-prompt-textarea") as HTMLTextAreaElement, { target: { value: "运行任务" } });
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledTimes(1));
    expect(vi.mocked(automationsSave).mock.calls[0][0].cwds).toEqual(["/new/Reports,2026"]);
  });

  it("引用目录分项失败时保留成功数据并可重试，不伪装空状态", async () => {
    vi.mocked(providersList).mockRejectedValueOnce(new Error("模型目录离线"));
    vi.mocked(skillsList).mockResolvedValueOnce([
      { name: "review", displayName: "代码审查", enabled: true },
    ]);
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("模型：模型目录离线");
    expect(alert).toHaveTextContent("已保留其他可用数据");
    fireEvent.click(screen.getByRole("button", { name: /^技能/ }));
    expect(screen.getByRole("button", { name: "代码审查" })).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("显式选择的模型会写入保存请求，不会回退到 Auto", async () => {
    vi.mocked(providersList).mockResolvedValueOnce({
      providers: [],
      models: [{ id: "minimax-m3", label: "MiniMax-M3" }],
    } as never);
    vi.mocked(agentAuthStatus).mockResolvedValueOnce({
      ready: true,
      providers: ["minimax-m3"],
      runtimeReady: true,
      synchronized: true,
      runtimeModels: ["minimax-m3"],
      defaultModelId: "minimax-m3",
    });
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();

    fireEvent.click(await screen.findByRole("button", { name: /选择定时任务模型：MiniMax-M3/ }));
    fireEvent.click(screen.getByRole("option", { name: "MiniMax-M3" }));
    expect(screen.getByRole("button", { name: /选择定时任务模型：MiniMax-M3/ })).toBeInTheDocument();

    fireEvent.change(document.querySelector(".atm-modal-input") as HTMLInputElement, { target: { value: "每日报告" } });
    fireEvent.change(document.querySelector(".atm-prompt-textarea") as HTMLTextAreaElement, { target: { value: "生成报告" } });
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));

    await waitFor(() => expect(automationsSave).toHaveBeenCalledTimes(1));
    expect(vi.mocked(automationsSave).mock.calls[0][0]).toMatchObject({
      name: "每日报告",
      prompt: "生成报告",
      modelId: "minimax-m3",
    });
  });

  it("共享模型选择器支持 WebKit 失焦后选择、保存与默认模式", async () => {
    beginRunnableEditor();
    vi.mocked(providersList).mockResolvedValue({ providers: [], models: [{ id: "ready-model", label: "原模型" }, { id: "other-model", label: "另一个模型" }] } as never);
    render(<AutomationPanel />); await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull()); openAdvanced();
    const trigger = screen.getByRole("button", { name: /选择定时任务模型：原模型/ }); fireEvent.click(trigger);
    const option = screen.getByRole("option", { name: "另一个模型" });
    fireEvent.mouseDown(option); act(() => (document.activeElement as HTMLElement).blur()); fireEvent.mouseUp(option); fireEvent.click(option);
    expect(useAutomationEditorStore.getState().draft?.modelId).toBe("other-model"); expect(trigger).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ modelId: "other-model" }), expect.objectContaining({id:"job-a"})));
    act(() => useAutomationEditorStore.getState().begin(draftFromAutomation(snapshot.automations[0]), snapshot.automations[0])); openAdvanced();
    fireEvent.click(screen.getByRole("button", { name: "自动选择模型" }));
    expect(useAutomationEditorStore.getState().draft?.modelId).toBeUndefined();
  });

  it("共享模型菜单 Escape 只关闭菜单，保留编辑与模型选择", async () => {
    beginRunnableEditor(); render(<AutomationPanel />); await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull()); openAdvanced();
    const trigger = screen.getByRole("button", { name: /选择定时任务模型：可用模型/ }); const user = userEvent.setup();
    await user.click(trigger); expect(screen.getByRole("listbox")).toBeInTheDocument();
    await user.keyboard("{Escape}"); expect(trigger).toHaveFocus(); expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("textbox", { name: "名称" })).toHaveValue("原任务"); expect(useAutomationEditorStore.getState().draft?.modelId).toBe("ready-model");
  });

  it.each(["技能", "召唤专家"])("%s 菜单也允许 WebKit 失焦后的内部点击", async (name) => {
    beginRunnableEditor();
    vi.mocked(skillsList).mockResolvedValue([
      { name: "first", displayName: "第一个技能", enabled: true },
      { name: "second", displayName: "第二个技能", enabled: true },
    ]);
    vi.mocked(agentsList).mockResolvedValue([{ name: "新闻专家", path: "/review/agents/news.md", scope: "project", raw: "News" }]);
    render(<AutomationPanel />);
    await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull());
    openAdvanced();
    fireEvent.click(screen.getByRole("button", { name }));
    const option = screen.getByRole("button", { name: name === "技能" ? "第二个技能" : "新闻专家" });
    const copy = option.querySelector("span:last-child")!;
    fireEvent.mouseDown(copy, { button: 0 });
    act(() => (document.activeElement as HTMLElement).blur());
    fireEvent.mouseUp(copy, { button: 0 });
    fireEvent.click(copy);
    const draft = useAutomationEditorStore.getState().draft;
    if (name === "技能") expect(draft?.skills).toEqual(["second"]);
    else expect(draft).toMatchObject({ expertId: "新闻专家", expertPath: "/review/agents/news.md" });
    expect(option).toHaveClass("active");
    expect(document.querySelector(".atm-chip-dropdown__menu")).toBeInTheDocument();
  });

  it("Auto 显示实际默认模型并保持自动选择语义", async () => {
    vi.mocked(providersList).mockResolvedValueOnce({
      providers: [],
      models: [{ id: "minimax-m3", label: "MiniMax-M3" }],
    } as never);
    vi.mocked(agentAuthStatus).mockResolvedValueOnce({
      ready: true,
      providers: ["minimax-m3"],
      runtimeReady: true,
      synchronized: true,
      runtimeModels: ["minimax-m3"],
      defaultModelId: "minimax-m3",
    });
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();

    expect(await screen.findByRole("button", { name: /选择定时任务模型：MiniMax-M3/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "自动选择模型" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(document.querySelector(".atm-modal-input") as HTMLInputElement, { target: { value: "Auto 报告" } });
    fireEvent.change(document.querySelector(".atm-prompt-textarea") as HTMLTextAreaElement, { target: { value: "执行任务" } });
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));

    await waitFor(() => expect(automationsSave).toHaveBeenCalledTimes(1));
    expect(vi.mocked(automationsSave).mock.calls[0][0].modelId).toBeUndefined();
  });

  it("策略目录更新时刷新 Auto 的候选和可执行状态，保留自动选择与草稿", async () => {
    const baseStatus = { ready: true, providers: ["model-a", "model-b"], runtimeReady: true,
      synchronized: true, runtimeModels: ["model-a", "model-b"], defaultModelId: "model-a" };
    vi.mocked(providersList).mockResolvedValue({ providers: [], models: [
      { id: "model-a", label: "模型 A" }, { id: "model-b", label: "模型 B" },
    ] } as never);
    vi.mocked(agentAuthStatus).mockResolvedValue(baseStatus);
    const onToast = vi.fn();
    render(<AutomationPanel onToast={onToast} />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();
    await screen.findByRole("button", { name: /选择定时任务模型：模型 A/ });
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "白名单自动任务" } });
    fireEvent.change(document.querySelector(".atm-prompt-textarea")!, { target: { value: "执行任务" } });

    vi.mocked(filterModelsByRuntimeCatalog).mockImplementationOnce((options, ids, restricted) => {
      expect(restricted).toBe(true);
      return options.filter(option => ids.includes(option.id));
    });
    vi.mocked(agentAuthStatus).mockResolvedValue({ ...baseStatus, modelPolicyRestricted: true,
      providers: ["model-b"], runtimeModels: ["model-b"], defaultModelId: "model-b" });
    fireEvent(window, new Event("echo:model-catalog-changed"));
    await screen.findByRole("button", { name: /选择定时任务模型：模型 B/ });

    const reason = "当前模型白名单没有允许使用的模型，请核对使用策略。";
    vi.mocked(filterModelsByRuntimeCatalog).mockReturnValueOnce([]);
    vi.mocked(agentAuthStatus).mockResolvedValue({ ...baseStatus, ready: false, providers: [],
      runtimeModels: [], defaultModelId: undefined, modelPolicyRestricted: true, reason });
    fireEvent(window, new Event("echo:model-catalog-changed"));
    await waitFor(() => expect(filterModelsByRuntimeCatalog).toHaveBeenLastCalledWith(expect.any(Array), [], true));
    fireEvent.click(screen.getByRole("button", { name: /创建任务|保存修改/ }));
    expect(onToast).toHaveBeenCalledWith(reason);
    expect(automationsSave).not.toHaveBeenCalled();

    vi.mocked(agentAuthStatus).mockResolvedValue(baseStatus);
    fireEvent(window, new Event("echo:model-catalog-changed"));
    await screen.findByRole("button", { name: /选择定时任务模型：模型 A/ });
    expect(screen.getByRole("button", { name: "自动选择模型" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "名称" })).toHaveValue("白名单自动任务");
    expect(useAutomationEditorStore.getState().draft?.modelId).toBeUndefined();
  });

  it("Auto 没有可用默认模型时阻止保存并给出可操作提示", async () => {
    const onToast = vi.fn();
    render(<AutomationPanel onToast={onToast} />);
    fireEvent.click(await screen.findByRole("button", { name: "新建定时任务" }));
    openAdvanced();

    fireEvent.change(document.querySelector(".atm-modal-input") as HTMLInputElement, { target: { value: "Auto 报告" } });
    fireEvent.change(document.querySelector(".atm-prompt-textarea") as HTMLTextAreaElement, { target: { value: "执行任务" } });
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));

    expect(automationsSave).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("当前没有可用的默认模型，请在「设置 → 模型」检查连接。");
  });

  it("例会提纲要求两份独立资料，保存并立即运行使用原生任务 ID", async () => {
    vi.mocked(providersList).mockResolvedValue({ providers: [], models: [{ id: "ready-model", label: "可用模型" }] } as never);
    vi.mocked(agentAuthStatus).mockResolvedValue({ ready: true, providers: [], runtimeReady: true, synchronized: true, runtimeModels: ["ready-model"], defaultModelId: "ready-model" });
    vi.mocked(automationsSave).mockImplementation(async task => ({ ...task, id: "agenda" }));
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "更多模板" }));
    fireEvent.click(screen.getByText("例会提纲"));
    expect(screen.queryByLabelText("成果示例")).not.toBeInTheDocument();
    expect(screen.queryByText("任务要求")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "查看示例" }));
    expect(await screen.findByLabelText("成果示例")).toHaveTextContent("待决策");
    fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
    const run = screen.getByRole("button", { name: "创建并运行" });
    expect(run).toBeDisabled();
    vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/minutes").mockResolvedValueOnce("/minutes").mockResolvedValueOnce("/progress");
    fireEvent.click(screen.getByLabelText("上次会议纪要"));
    await waitFor(() => expect(screen.getByLabelText("上次会议纪要")).toHaveTextContent("/minutes"));
    fireEvent.click(screen.getByLabelText("最新项目进度"));
    await waitFor(() => expect(screen.getByLabelText("最新项目进度")).toHaveTextContent("/minutes"));
    expect(run).toBeDisabled();
    fireEvent.click(screen.getByLabelText("最新项目进度"));
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "查看示例" }));
    fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
    fireEvent.click(screen.getByRole("button", { name: "任务设置" }));
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.getByLabelText("上次会议纪要")).toHaveTextContent("/minutes");
    expect(screen.getByLabelText("最新项目进度")).toHaveTextContent("/progress");
    fireEvent.click(screen.getByRole("button", { name: "创建并运行" }));
    await waitFor(() => expect(automationsRun).toHaveBeenCalledWith("agenda"));
    expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({
      template: { id: "meeting-agenda", source: "folders", input: "" },
      cwds: ["/minutes", "/progress"], recoverAfterInterruption: false,
    }));
  });

  it("切换周报来源时清除上一个范围，只绑定本机项目", async () => {
    const before = useProjectsStore.getState().projects;
    useProjectsStore.setState({ projects: [
      { id: "local", name: "本机验收" }, { id: "shared", name: "共享项目", originShared: {} },
    ] as typeof before });
    try {
      render(<AutomationPanel />);
      fireEvent.click(await screen.findByRole("button", { name: "工作周报草稿" }));
      vi.mocked(filesystemPickDirectory).mockResolvedValueOnce("/logs");
      fireEvent.click(await screen.findByLabelText("工作日志"));
      await waitFor(() => expect(screen.getByLabelText("工作日志")).toHaveTextContent("/logs"));
      fireEvent.change(screen.getByLabelText("资料来源"), { target: { value: "project" } });
      expect(screen.queryByRole("option", { name: "共享项目" })).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("周报所属项目"), { target: { value: "local" } });
      expect(useAutomationEditorStore.getState().draft).toMatchObject({
        template: { source: "project" }, projectId: "local", projectWeeklyReport: true, cwds: [],
      });
      fireEvent.change(screen.getByLabelText("资料来源"), { target: { value: "folders" } });
      expect(useAutomationEditorStore.getState().draft).toMatchObject({
        template: { source: "folders" }, projectId: undefined, projectWeeklyReport: false, cwds: [],
      });
      expect(screen.getByRole("button", { name: "创建任务" })).toBeDisabled();
    } finally {
      useProjectsStore.setState({ projects: before });
    }
  });

  it("邮箱草稿不能使用未授权的连接器", async () => {
    vi.mocked(mcpList).mockResolvedValue([{ name: "mail", enabled: true, authRequired: true }] as never);
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "更多模板" }));
    fireEvent.click(screen.getByText("邮件回复草稿"));
    expect(await screen.findByText(/请连接并选择工作邮箱/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建任务" })).toBeDisabled();
    expect(screen.queryByRole("option", { name: "mail" })).not.toBeInTheDocument();
  });

  it("频率切换：按间隔显示 每 N 小时，单次显示日期选择", async () => {
    render(<AutomationPanel />);
    await waitFor(() => screen.getByRole("button", { name: "新建定时任务" }));
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));
    openAdvanced();
    await waitFor(() => screen.getByText("执行频率"));
    fireEvent.click(screen.getByText("按间隔"));
    expect(screen.getByText("每")).toBeInTheDocument();
    expect(screen.getByText("小时")).toBeInTheDocument();
    fireEvent.click(screen.getByText("单次"));
    // 单次模式下隐藏生效日期区间
    expect(screen.queryByText(/生效日期区间/)).not.toBeInTheDocument();
    // 切回周期恢复
    fireEvent.click(screen.getByText("周期"));
    expect(screen.getByText(/生效日期区间/)).toBeInTheDocument();
  });
});

describe("AutomationPermissionConfirmDialog 可访问性", () => {
  it("默认聚焦安全操作，支持 Tab 圈定、Escape 和焦点恢复", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const onFallback = vi.fn();
    const view = (open: boolean) => (
      <>
        <button type="button">打开权限确认</button>
        <AutomationPermissionConfirmDialog
          open={open}
          onConfirm={onConfirm}
          onCancel={onCancel}
          onFallbackToDefault={onFallback}
        />
      </>
    );
    const { rerender } = render(view(false));
    const invoker = screen.getByRole("button", { name: "打开权限确认" });
    invoker.focus();

    rerender(view(true));
    const dialog = screen.getByRole("alertdialog", { name: "确认完全访问？" });
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    expect(cancel).toHaveFocus();

    const acknowledgement = within(dialog).getByRole("checkbox", { name: /我已了解风险/ });
    fireEvent.click(acknowledgement);
    const confirm = within(dialog).getByRole("button", { name: "确认授权" });
    await waitFor(() => expect(confirm).toBeEnabled());
    confirm.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(acknowledgement).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    rerender(view(false));
    expect(invoker).toHaveFocus();
  });
});

describe("AutomationPanel（有任务/有记录）", () => {
  const baseAutomation = {
    id: "a1",
    name: "每日 AI 新闻推送",
    prompt: "整理 AI 新闻",
    cwds: [],
    status: "ACTIVE" as const,
    skills: [],
    connectorIds: [],
    permissionMode: "fullAccess" as const,
    scheduleType: "recurring" as const,
    schedule: {
      freq: "DAILY" as const,
      interval: 1,
      byday: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
      bymonthday: [],
      bymonth: [],
      byhour: 9,
      byminute: 0,
      intervalHours: 1,
    },
    pushToWeChat: false,
    createdAt: new Date().toISOString(),
  };

  it("打开通知指定的运行，结果可读后才清除该次未读状态", async () => {
    const old = { id: "old", automationId: baseAutomation.id, automationName: baseAutomation.name,
      status: "success", sessionId: "reused", archived: false, startedAt: "2026-10-01T00:00:00Z" };
    const recent = { ...old, id: "new", startedAt: "2026-10-02T00:00:00Z" };
    snapshot = { automations: [baseAutomation], records: [recent, old] };
    const oldEntry: NotificationEntry = { id: 11, automationId: old.automationId, dedupeKey: "automation-terminal:old",
      kind: "session_complete", at: old.startedAt, title: "已完成", severity: "info", read: false };
    let releaseFirstRead!: (entries: NotificationEntry[]) => void;
    vi.mocked(notificationList)
      .mockImplementationOnce(() => new Promise(resolve => { releaseFirstRead = resolve; }))
      .mockResolvedValue([{ ...oldEntry, id: 12, dedupeKey: "automation-terminal:new" }, oldEntry]);
    let finish!: (result: Awaited<ReturnType<typeof automationRunResult>>) => void;
    vi.mocked(automationRunResult).mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    const view = (refreshSignal: number) => <AutomationPanel
      navigation={{ kind: "task", automationId: old.automationId, recordId: old.id, sequence: 1 }} refreshSignal={refreshSignal} />;
    const { rerender } = render(view(0));
    await waitFor(() => expect(automationRunResult).toHaveBeenCalledWith(old.id));
    expect(notificationMarkRead).not.toHaveBeenCalled();
    await act(async () => finish({ text: "指定运行结果", truncated: false }));
    expect(await screen.findByText("指定运行结果")).toBeVisible();
    await waitFor(() => expect(notificationList).toHaveBeenCalledTimes(1));
    rerender(view(1));
    await act(async () => releaseFirstRead([]));
    await waitFor(() => expect(notificationMarkRead).toHaveBeenCalledExactlyOnceWith(oldEntry.id));
    expect(automationRunResult).not.toHaveBeenCalledWith(recent.id);
  });

  it("保留运行中预览，等终态请求成功后才标记已读", async () => {
    const run = { id: "live", automationId: baseAutomation.id, automationName: baseAutomation.name,
      status: "running", sessionId: "reused", archived: false, startedAt: "2026-10-01T00:00:00Z" };
    snapshot = { automations: [baseAutomation], records: [run] };
    vi.mocked(automationRunResult).mockResolvedValue({ text: "正在整理资料", truncated: false });
    const view = (refreshSignal: number) => <AutomationPanel
      navigation={{ kind: "task", automationId: run.automationId, recordId: run.id, sequence: 1 }} refreshSignal={refreshSignal} />;
    const { rerender } = render(view(0));
    expect(await screen.findByText("正在整理资料")).toBeVisible();
    const entry: NotificationEntry = { id: 23, automationId: run.automationId, dedupeKey: "automation-terminal:live",
      kind: "session_complete", at: run.startedAt, title: "已完成", severity: "info", read: false };
    vi.mocked(notificationList).mockResolvedValue([entry]);
    let finish!: (result: Awaited<ReturnType<typeof automationRunResult>>) => void;
    vi.mocked(automationRunResult).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    snapshot = { ...snapshot, records: [{ ...run, status: "success", finishedAt: "2026-10-01T00:00:01Z" }] };
    rerender(view(1));
    expect(await screen.findByText("正在读取最终结果…")).toBeVisible();
    expect(screen.getByText("正在整理资料")).toBeVisible();
    expect(notificationMarkRead).not.toHaveBeenCalled();
    await act(async () => finish({ text: "最终运行结果", truncated: false }));
    expect(await screen.findByText("最终运行结果")).toBeVisible();
    await waitFor(() => expect(notificationMarkRead).toHaveBeenCalledExactlyOnceWith(entry.id));
  });

  it("指定运行已删除时说明原因，并让用户主动选择其他运行", async () => {
    const remaining = { id: "remaining", automationId: baseAutomation.id, automationName: baseAutomation.name,
      status: "success", sessionId: "reused", archived: false, startedAt: "2026-10-02T00:00:00Z" };
    snapshot = { automations: [baseAutomation], records: [remaining] };
    vi.mocked(automationRunResult).mockResolvedValue({ text: "另一轮的结果", truncated: false });
    render(<AutomationPanel navigation={{
      kind: "task", automationId: remaining.automationId, recordId: "deleted", sequence: 1,
    }} />);
    expect(await screen.findByText("这次运行已被删除或暂时无法查看。")).toBeVisible();
    expect(automationRunResult).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "查看运行历史" }));
    expect(screen.getByRole("heading", { name: /运行历史/ })).toHaveFocus();
    fireEvent.click(within(screen.getByRole("region", { name: "运行历史" })).getByRole("button", { name: /已完成/ }));
    expect(await screen.findByText("另一轮的结果")).toBeVisible();
  });

  it("未读入口只列出待查看的记录，查看后返回仍能找到其他未读", async () => {
    const first = { id: "run-1", automationId: baseAutomation.id, automationName: "日报",
      status: "success", archived: false, startedAt: "2026-10-01T00:00:00Z" };
    const second = { ...first, id: "run-2", automationId: "weekly", automationName: "周报" };
    const archived = { ...first, id: "archived", automationName: "旧记录", archived: true };
    snapshot = { automations: [baseAutomation], records: [first, second, archived] };
    vi.mocked(notificationList).mockResolvedValue([first, second, archived].map((record, index) => ({
      id: index + 1, automationId: record.automationId, dedupeKey: `automation-terminal:${record.id}`,
      kind: "session_complete", at: record.startedAt, title: "已完成", severity: "info", read: false,
    })));

    const { rerender } = render(<AutomationPanel navigation={{ kind: "unread", sequence: 1 }} />);
    expect(await screen.findByText("日报")).toBeVisible();
    expect(screen.getAllByText("未读")).toHaveLength(2);
    expect(screen.queryByText("旧记录")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /日报.*未读/ }));
    await waitFor(() => expect(notificationMarkRead).toHaveBeenCalledExactlyOnceWith(1));
    fireEvent.click(screen.getByRole("button", { name: "运行记录" }));
    expect(screen.queryByText("日报")).not.toBeInTheDocument();
    expect(screen.getByText("周报")).toBeVisible();
    expect(screen.getByText("未读运行结果")).toHaveFocus();
    rerender(<AutomationPanel />);
    expect(screen.getByRole("tab", { name: "任务" })).toHaveAttribute("aria-selected", "true");
  });

  it("危险操作确认弹窗默认聚焦取消、圈定 Tab 并在 Escape 后恢复触发器", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    render(<AutomationPanel />);

    fireEvent.click(await screen.findByRole("button", { name: baseAutomation.name }));
    const trigger = screen.getByRole("button", { name: "删除任务" }); trigger.focus(); fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: `删除 ${baseAutomation.name}？` });
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    const remove = within(dialog).getByRole("button", { name: "删除" });
    expect(cancel).toHaveFocus();

    remove.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(cancel).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: `删除 ${baseAutomation.name}？` })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it.each(["cards", "list"])("%s 视图的编辑、运行和管理是独立控件，编辑不触发实际运行", async (view) => {
    localStorage.setItem("echo.resource-view.automations", view);
    snapshot = { automations: [baseAutomation], records: [] };
    render(<AutomationPanel />);
    const edit = await screen.findByRole("button", { name: `编辑定时任务「${baseAutomation.name}」` });
    const run = screen.getByRole("button", { name: `立即运行「${baseAutomation.name}」` });
    const manage = screen.getByRole("switch", { name: `启用定时任务「${baseAutomation.name}」` });
    for (const control of [edit, run, manage]) {
      expect(control.parentElement?.closest('button, [role="button"]')).toBeNull();
    }
    fireEvent.click(edit);
    expect(await screen.findByRole("textbox", { name: "名称" })).toHaveValue(baseAutomation.name);
    expect(automationsRun).not.toHaveBeenCalled();
  });

  it.each(["cards", "list"])("%s 视图可暂停、恢复并手动运行指定任务", async (view) => {
    localStorage.setItem("echo.resource-view.automations", view);
    snapshot = { automations: [baseAutomation], records: [] };
    vi.mocked(automationsSetStatus).mockImplementation(async (id, status) => {
      snapshot = { ...snapshot, automations: snapshot.automations.map(task => task.id === id ? { ...task, status } : task) };
    });
    render(<AutomationPanel />);
    const toggle = await screen.findByRole("switch", { name: `启用定时任务「${baseAutomation.name}」` });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(automationsSetStatus).toHaveBeenLastCalledWith(baseAutomation.id, "PAUSED");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(automationsSetStatus).toHaveBeenLastCalledWith(baseAutomation.id, "ACTIVE");
    fireEvent.click(screen.getByRole("button", { name: `立即运行「${baseAutomation.name}」` }));
    await waitFor(() => expect(automationsRun).toHaveBeenCalledExactlyOnceWith(baseAutomation.id));
    expect(screen.getByRole("list", { name: "定时任务列表" })).toHaveAttribute("data-view", view);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(automationsSave).not.toHaveBeenCalled();
  });

  it("键盘切换视图、筛选和重新打开保留偏好及任务操作，不会误执行", async () => {
    const user = userEvent.setup();
    snapshot = { automations: [baseAutomation], records: [] };
    const first = render(<AutomationPanel />);
    await screen.findByRole("button", { name: baseAutomation.name });
    const list = screen.getByRole("list", { name: "定时任务列表" });
    const row = within(list).getByRole("listitem");
    const viewButton = screen.getByRole("button", { name: "列表视图" });
    viewButton.focus();
    await user.keyboard("{Enter}");
    expect(viewButton).toHaveFocus();
    expect(list).toHaveAttribute("data-view", "list");
    expect(within(list).getByRole("listitem")).toBe(row);
    expect(within(row).getByRole("switch", { name: `启用定时任务「${baseAutomation.name}」` })).toBeEnabled();
    expect(within(row).getByRole("button", { name: `立即运行「${baseAutomation.name}」` })).toBeEnabled();
    expect(within(row).getByRole("button", { name: `编辑定时任务「${baseAutomation.name}」` })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /^已暂停/ }));
    expect(screen.getByText("没有匹配的定时任务")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^全部/ }));
    expect(screen.getByRole("list", { name: "定时任务列表" })).toHaveAttribute("data-view", "list");
    first.unmount();
    render(<AutomationPanel />);
    const reopened = await screen.findByRole("list", { name: "定时任务列表" });
    expect(reopened).toHaveAttribute("data-view", "list");
    fireEvent.click(screen.getByRole("button", { name: "卡片视图" }));
    expect(reopened).toHaveAttribute("data-view", "cards");
    expect(screen.getByRole("button", { name: "卡片视图" })).toHaveAttribute("aria-pressed", "true");
    expect(automationsRun).not.toHaveBeenCalled();
    expect(automationsSave).not.toHaveBeenCalled();
    expect(automationsDelete).not.toHaveBeenCalled();
  });

  it("跨视图切换保留批量选择和状态，启停及执行控件不会混入选择模式", async () => {
    snapshot = { automations: [baseAutomation, { ...baseAutomation, id: "paused-view", name: "暂停的另一任务", status: "PAUSED" }], records: [] };
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "批量管理" }));
    const select = screen.getByRole("checkbox", { name: `选择定时任务「${baseAutomation.name}」` });
    fireEvent.click(select);
    for (const name of ["列表视图", "卡片视图"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getByRole("checkbox", { name: `选择定时任务「${baseAutomation.name}」` })).toBeChecked();
      expect(screen.getAllByRole("listitem")).toHaveLength(2);
      expect(within(screen.getByRole("listitem", { name: "定时任务 暂停的另一任务" })).getByText("已暂停")).toBeVisible();
      expect(screen.queryByRole("switch")).toBeNull();
      expect(screen.queryByRole("button", { name: /^立即运行「/ })).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "退出管理" }));
    expect(screen.getAllByRole("switch")).toHaveLength(2);
    expect(screen.queryByRole("checkbox", { name: /^选择定时任务/ })).toBeNull();
    expect(automationsRun).not.toHaveBeenCalled();
    expect(automationsDelete).not.toHaveBeenCalled();
  });

  it("批量选择通过独立复选控件完成，不进入编辑或执行任务", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "批量管理" }));
    const select = screen.getByRole("checkbox", { name: `选择定时任务「${baseAutomation.name}」` });
    expect(select).not.toBeChecked();
    fireEvent.click(select);
    expect(select).toBeChecked();
    expect(screen.queryByRole("textbox", { name: "名称" })).toBeNull();
    expect(automationsRun).not.toHaveBeenCalled();
  });

  it("普通列表和批量管理始终显示启用、暂停、错过、结束及过期状态", async () => {
    const tasks = [
      baseAutomation,
      { ...baseAutomation, id: "paused", name: "暂停任务", status: "PAUSED" as const },
      { ...baseAutomation, id: "missed", name: "错过任务", status: "PAUSED" as const, scheduleType: "once" as const, scheduledDate: "2020-01-01" },
      { ...baseAutomation, id: "ended", name: "结束任务", status: "PAUSED" as const, scheduleType: "once" as const, scheduledDate: "2020-01-01" },
      { ...baseAutomation, id: "expired", name: "过期任务", validUntilDate: "2020-01-01" },
    ];
    snapshot = { automations: tasks, records: [{
      id: "ended-run", automationId: "ended", automationName: "结束任务", status: "success",
      startedAt: "2020-01-01T01:00:00Z", scheduledFor: "2020-01-01T01:00:00Z", archived: false,
    }] };
    const { rerender } = render(<AutomationPanel refreshSignal={0} />);
    await screen.findByRole("button", { name: baseAutomation.name });
    const assertStates = () => {
      for (const [index, state] of ["已启用", "已暂停", "已错过", "计划已结束", "已过有效期"].entries()) {
        expect(within(screen.getByRole("listitem", { name: `定时任务 ${tasks[index].name}` })).getByText(state)).toBeVisible();
      }
    };
    assertStates();
    fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
    assertStates();
    fireEvent.click(screen.getByRole("button", { name: "暂停任务" }));
    expect(screen.getByRole("checkbox", { name: "选择定时任务「暂停任务」" })).toBeChecked();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(automationsRun).not.toHaveBeenCalled();
    expect(automationsDelete).not.toHaveBeenCalled();

    snapshot = { ...snapshot, automations: tasks.map(task => ({ ...task, status: "PAUSED" as const })) };
    rerender(<AutomationPanel refreshSignal={1} />);
    const activeRow = screen.getByRole("listitem", { name: `定时任务 ${baseAutomation.name}` });
    expect(await within(activeRow).findByText("已暂停")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "选择定时任务「暂停任务」" })).toBeChecked();
  });

  it("新建和模板入口直接展示，模板可返回列表或创建待确认草稿", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    render(<AutomationPanel />);
    const templates = await screen.findByRole("button", { name: "从模板添加" });
    expect(screen.getByRole("button", { name: "新建定时任务" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "更多新建方式" })).toBeNull();
    fireEvent.click(templates);
    expect(document.querySelectorAll(".template-card").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
    expect(screen.getByRole("button", { name: baseAutomation.name })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "从模板添加" }));
    fireEvent.click(document.querySelector<HTMLButtonElement>(".template-card")!);
    expect(await screen.findByRole("dialog", { name: "新建定时任务" })).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "任务要求" })).not.toBeInTheDocument();
    expect(document.querySelector(".atm-template-form details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "任务设置" }));
    expect(screen.getByRole("textbox", { name: "名称" })).not.toHaveValue("");
    expect(screen.getByRole("textbox", { name: "任务要求" })).not.toHaveValue("");
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "今早优先事项" } });
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.getByRole("heading", { name: "今早优先事项" })).toBeVisible();
    expect(automationsSave).not.toHaveBeenCalled();
    expect(automationsRun).not.toHaveBeenCalled();
  });

  it("任务列表：显示名称与调度摘要", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    render(<AutomationPanel />);
    await waitFor(() => expect(screen.getByText("每日 AI 新闻推送")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /已启用/ })).toBeInTheDocument();
    expect(screen.getByText("每天 09:00")).toBeInTheDocument();
    // 有任务时工具栏出现搜索/批量管理/添加自动化
    expect(screen.getByPlaceholderText("搜索定时任务")).toBeInTheDocument();
    expect(screen.getByText("批量管理")).toBeInTheDocument();
    expect(screen.getByText("新建定时任务")).toBeInTheDocument();
  });

  it("后台运行正常时，任务列表保持简洁", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      render(<AutomationPanel />);
      expect(await screen.findByRole("button", { name: baseAutomation.name })).toBeVisible();
      expect(screen.queryByRole("status", { name: "定时任务后台运行" })).not.toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });

  it("读取后台运行设置失败时可重试，并根据实际设置更新提醒", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    const onOpenSettings = vi.fn();
    vi.mocked(desktopPreferencesGet).mockRejectedValueOnce(new Error("暂时无法读取"))
      .mockResolvedValueOnce({ closeToTray: false, showNotificationTaskTitle: true });
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      render(<AutomationPanel onOpenSettings={onOpenSettings} />);
      const notice = await screen.findByRole("status", { name: "定时任务后台运行" });
      expect(notice).toHaveTextContent("暂时无法确认后台运行设置");
      fireEvent.click(within(notice).getByRole("button", { name: "重试读取" }));
      await waitFor(() => expect(notice).toHaveTextContent("关闭主窗口会停止本机定时任务"));
      fireEvent.click(within(notice).getByRole("button", { name: "后台运行设置" }));
      expect(onOpenSettings).toHaveBeenCalledWith("general");
      fireEvent(window, new Event("echo:desktop-preferences-changed"));
      await waitFor(() => expect(notice).not.toBeInTheDocument());
    } finally { vi.unstubAllGlobals(); }
  });

  it("运行记录：按天分组显示", async () => {
    snapshot = {
      automations: [baseAutomation],
      records: [
        {
          id: "r1",
          automationId: "a1",
          automationName: "每日 AI 新闻推送",
          status: "success",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          archived: false,
        },
      ],
    };
    render(<AutomationPanel />);
    fireEvent.click(screen.getByText("运行记录"));
    await waitFor(() => expect(screen.getByText("今天")).toBeInTheDocument());
    expect(screen.getByText("每日 AI 新闻推送")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
  });

  it("运行记录：点击可打开对应 Agent 会话", async () => {
    const onOpenSession = vi.fn();
    snapshot = {
      automations: [baseAutomation],
      records: [
        {
          id: "r-session",
          automationId: "a1",
          automationName: "可查看结果的任务",
          status: "success",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          sessionId: "session-123",
          cwd: "/workspace/project",
          archived: false,
        },
      ],
    };
    render(<AutomationPanel onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByText("运行记录"));
    const row = await screen.findByRole("button", { name: /可查看结果的任务/ });
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("button", { name: "查看完整会话" }));
    expect(onOpenSession).toHaveBeenCalledWith("session-123", "/workspace/project");
  });

  it("人工接管的运行可筛选、归档并打开会话，不显示失败重试", async () => {
    snapshot = {automations: [baseAutomation], records: [{
      id: "r-interrupted", automationId: "a1", automationName: "人工继续的任务", status: "interrupted",
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      sessionId: "manual-session", archived: false,
    }]};
    const onOpenSession = vi.fn();
    render(<AutomationPanel onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByText("运行记录"));
    expect(await screen.findByText("已人工接管")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "筛选运行记录"}));
    fireEvent.click(screen.getByRole("button", {name: "中断或人工接管"}));
    fireEvent.click(screen.getByRole("button", {name: /人工继续的任务/}));
    fireEvent.click(screen.getByRole("button", { name: "查看完整会话" }));
    expect(onOpenSession).toHaveBeenCalledWith("manual-session", undefined);
    expect(screen.queryByRole("button", {name: /重新运行/})).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "归档记录" })).toBeEnabled();
  });

  it("失败记录可使用当前自动化配置重新运行", async () => {
    snapshot = {
      automations: [baseAutomation],
      records: [{
        id: "r-failed",
        automationId: "a1",
        automationName: "失败的任务",
        status: "failed",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        error: "旧模型不可用",
        archived: false,
      }],
    };
    render(<AutomationPanel />);
    fireEvent.click(screen.getByText("运行记录"));

    fireEvent.click(await screen.findByRole("button", { name: "重新运行“失败的任务”" }));
    await waitFor(() => expect(automationsRun).toHaveBeenCalledWith("a1"));
  });

  it("删除运行记录需确认，失败时明确提示记录删除失败", async () => {
    snapshot = {
      automations: [baseAutomation],
      records: [{
        id: "r-delete", automationId: baseAutomation.id, automationName: baseAutomation.name,
        status: "success", startedAt: new Date().toISOString(), archived: false,
      }],
    };
    vi.mocked(automationRecordsDelete).mockClear().mockRejectedValueOnce(new Error("磁盘忙"));
    const onToast = vi.fn();
    render(<AutomationPanel onToast={onToast} />);
    fireEvent.click(await screen.findByText("运行记录"));
    fireEvent.click(await screen.findByTitle("删除"));
    const dialog = screen.getByRole("dialog", { name: "删除这条运行记录？" });
    expect(dialog).toHaveAccessibleDescription("删除后无法恢复。");
    expect(automationRecordsDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("删除运行记录失败：磁盘忙"));
    expect(automationRecordsDelete).toHaveBeenCalledExactlyOnceWith("r-delete");
    expect(automationsDelete).not.toHaveBeenCalled();
  });

  it("排队中的任务展示真实状态并防止重复运行或删除记录", async () => {
    snapshot = {
      automations: [baseAutomation],
      records: [
        {
          id: "r-queued",
          automationId: "a1",
          automationName: "正在排队的任务",
          status: "queued",
          startedAt: new Date().toISOString(),
          archived: false,
        },
      ],
    };
    render(<AutomationPanel />);

    const runButton = await screen.findByLabelText("立即运行「每日 AI 新闻推送」");
    expect(runButton).toBeDisabled();

    fireEvent.click(screen.getByText("运行记录"));
    expect(await screen.findByText("排队中")).toBeInTheDocument();
    expect(screen.queryByTitle("归档")).not.toBeInTheDocument();
    expect(screen.queryByTitle("删除")).not.toBeInTheDocument();
  });

  it("忽略晚到的旧快照响应", async () => {
    let resolveOld!: (value: AutomationSnapshot) => void;
    const oldRequest = new Promise<AutomationSnapshot>((resolve) => { resolveOld = resolve; });
    const freshSnapshot: AutomationSnapshot = {
      automations: [{ ...baseAutomation, id: "fresh", name: "新快照任务" }],
      records: [],
    };
    vi.mocked(automationsSnapshot)
      .mockImplementationOnce(() => oldRequest)
      .mockResolvedValueOnce(freshSnapshot);

    const { rerender } = render(<AutomationPanel onToast={() => {}} />);
    rerender(<AutomationPanel onToast={() => undefined} />);
    expect(await screen.findByText("新快照任务")).toBeInTheDocument();

    await act(async () => {
      resolveOld({
        automations: [{ ...baseAutomation, id: "old", name: "旧快照任务" }],
        records: [],
      });
      await oldRequest;
    });
    expect(screen.queryByText("旧快照任务")).not.toBeInTheDocument();
    expect(screen.getByText("新快照任务")).toBeInTheDocument();
  });

  it("后台调度事件会立即刷新运行记录", async () => {
    snapshot = { automations: [baseAutomation], records: [] };
    const { rerender } = render(<AutomationPanel refreshSignal={0} />);
    await waitFor(() => expect(automationsSnapshot).toHaveBeenCalledTimes(1));

    snapshot = {
      automations: [baseAutomation],
      records: [{
        id: "scheduled-run",
        automationId: baseAutomation.id,
        automationName: baseAutomation.name,
        status: "running",
        startedAt: new Date().toISOString(),
        archived: false,
      }],
    };
    rerender(<AutomationPanel refreshSignal={1} />);
    fireEvent.click(screen.getByText("运行记录"));

    expect(await screen.findByText("运行中")).toBeInTheDocument();
    expect(automationsSnapshot).toHaveBeenCalledTimes(2);
  });
});


describe("自动化专家稳定引用", () => {
  const ready = async () => { await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull()); openAdvanced(); };
  it("新选择保存稳定定义路径，并在编辑草稿中保留", async () => {
    beginRunnableEditor();
    vi.mocked(agentsList).mockResolvedValue([{name: "Identity Expert", scope: "project", path: "/tmp/.echo-agent/agents/stable.md", raw: "---\nname: Identity Expert\n---\nRole"}]);
    render(<AutomationPanel />); await ready();
    fireEvent.click(screen.getByRole("button", {name: "召唤专家"}));
    fireEvent.click(screen.getByRole("button", {name: "Identity Expert"}));
    expect(useAutomationEditorStore.getState().draft?.expertPath).toBe("/tmp/.echo-agent/agents/stable.md");
    fireEvent.click(screen.getByRole("button", {name: /保存修改|创建任务|保存中/}));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({expertId: "Identity Expert", expertName: "Identity Expert", expertPath: "/tmp/.echo-agent/agents/stable.md"}), expect.objectContaining({id:"job-a"})));
  });
  it("选择内置专家时显示所选专家并保存目录标识", async () => {
    beginRunnableEditor();
    vi.mocked(agentsList).mockResolvedValue([{
      name: "软件开发专家", scope: "bundled", builtinId: "software-development",
      path: "/installed/resources/agents/developer.md", raw: "Role",
    }]);
    render(<AutomationPanel />);
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "召唤专家" }));
    fireEvent.click(screen.getByRole("button", { name: "软件开发专家" }));
    expect(useAutomationEditorStore.getState().draft?.builtinExpertId).toBe("software-development");
    expect(useAutomationEditorStore.getState().draft?.expertPath).toBeUndefined();
    expect(screen.getByRole("button", { name: "软件开发专家", expanded: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /保存修改|创建任务|保存中/ }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({
      builtinExpertId: "software-development", expertPath: undefined,
    }), expect.objectContaining({id:"job-a"})));
  });
  it("旧专家引用缺少路径时清楚提示重新选择，不因目录里存在同名专家而默默保存", async () => {
    beginRunnableEditor();
    useAutomationEditorStore.getState().setDraft(draft => draft && ({...draft, expertId: "Old Expert", expertName: "Old Expert"}));
    vi.mocked(agentsList).mockResolvedValue([{name: "Old Expert", scope: "project", path: "/tmp/.echo-agent/agents/replacement.md", raw: "Other role"}]);
    const toast = vi.fn(); render(<AutomationPanel onToast={toast} />); await ready();
    expect(screen.getByRole("button", {name: "Old Expert · 需重新选择"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: /保存修改|创建任务|保存中/}));
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("重新选择专家")); expect(automationsSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Old Expert · 需重新选择"}));
    fireEvent.click(screen.getByRole("button", {name: "Old Expert"}));
    fireEvent.click(screen.getByRole("button", {name: /保存修改|创建任务|保存中/}));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({expertPath: "/tmp/.echo-agent/agents/replacement.md"}), expect.objectContaining({id:"job-a"})));
  });
});


describe("定时任务会话、结果与控制闭环", () => {
  it("可以移除失效的附加目录，清空主目录输入时保留附加目录", async () => {
    const task = beginRunnableEditor();
    useAutomationEditorStore.getState().close();
    snapshot = { automations: [{ ...task, cwds: ["/history/main", "/old/missing"] }], records: [] };
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑定时任务「原任务」" }));
    openAdvanced();
    const field = screen.getByRole("textbox", { name: /工作目录/ });
    fireEvent.change(field, { target: { value: "" } });
    expect(screen.getByText("/old/missing")).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "/history/new" } });
    fireEvent.click(screen.getByRole("button", { name: "移除附加目录 /old/missing" }));
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ cwds: ["/history/new"] }), expect.objectContaining({id:"job-a"})));
  });

  it("重新编辑含逗号的工作目录后可保存并立即运行", async () => {
    const task = beginRunnableEditor();
    useAutomationEditorStore.getState().close();
    snapshot = { automations: [{ ...task, cwds: ["/history/Reports,2026"] }], records: [] };
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑定时任务「原任务」" }));
    openAdvanced();
    expect(screen.getByRole("textbox", { name: /工作目录/ })).toHaveValue("/history/Reports,2026");
    const run = screen.getByRole("button", { name: "保存并立即运行" });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(automationsRun).toHaveBeenCalledExactlyOnceWith(task.id));
    expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ cwds: ["/history/Reports,2026"] }), expect.objectContaining({id:"job-a"}));
  });

  it("筛选后全选按当前任务身份判断，不因旧选择数量相同而选错任务", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.automations.push({ ...task, id: "other-task", name: "另一任务", status: "PAUSED" });
    render(<AutomationPanel />); fireEvent.click(await screen.findByRole("button", { name: "批量管理" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择定时任务「原任务」" }));
    fireEvent.click(screen.getByRole("button", { name: /^已暂停/ }));
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    expect(screen.getByRole("checkbox", { name: "选择定时任务「另一任务」" })).toBeChecked();
  });

  it("工作目录历史选项在 WebKit 空失焦目标后仍能选中", async () => {
    beginRunnableEditor(); vi.mocked(agentListWorkspaces).mockResolvedValue([{ cwd: "/history/workspace", sessionCount: 1 }]);
    render(<AutomationPanel />); await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull()); openAdvanced();
    const input = screen.getByRole("textbox", { name: /工作目录/ }); fireEvent.change(input, { target: { value: "" } });
    const option = screen.getByRole("button", { name: "/history/workspace" });
    fireEvent.mouseDown(option); fireEvent.blur(input, { relatedTarget: null }); fireEvent.mouseUp(option); fireEvent.click(option);
    expect(useAutomationEditorStore.getState().draft?.cwds).toEqual(["/history/workspace"]);
    await waitFor(() => expect(agentsList).toHaveBeenCalledWith("/history/workspace"));
    expect(skillsList).toHaveBeenCalledWith("/history/workspace");
  });

  it("高级设置默认折叠，旧任务默认新会话，关闭后真实保存配置", async () => {
    beginRunnableEditor();
    render(<AutomationPanel />);
    expect(screen.queryByRole("switch", { name: "每次运行都开启新会话" })).toBeNull();
    openAdvanced();
    const toggle = screen.getByRole("switch", { name: "每次运行都开启新会话" });
    expect(toggle).toHaveAttribute("aria-checked", "true"); fireEvent.click(toggle);
    expect(screen.getByText(/后续运行沿用此任务的专属会话/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("正在加载工作空间、模型与运行时能力…")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(automationsSave).toHaveBeenCalledWith(expect.objectContaining({ newSessionEachRun: false }), expect.objectContaining({id:"job-a"})));
  });

  it("任务名称打开结果详情，历史按记录读取，完整会话由明确入口打开", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [
      { id: "first", automationId: task.id, automationName: task.name, sessionId: "shared", promptId: "p1", status: "success", startedAt: "2026-10-01T00:00:00Z", archived: false },
      { id: "second", automationId: task.id, automationName: task.name, sessionId: "shared", promptId: "p2", status: "success", startedAt: "2026-10-02T00:00:00Z", archived: false },
    ];
    vi.mocked(automationRunResult).mockImplementation(async id => ({ text: id === "first" ? "第一轮独立结果" : "第二轮独立结果", truncated: false }));
    const open = vi.fn(); render(<AutomationPanel onOpenSession={open} />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    expect(await screen.findByText("第二轮独立结果")).toBeInTheDocument(); expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /10-01.*手动运行/ }));
    expect(await screen.findByText("第一轮独立结果")).toBeInTheDocument(); expect(screen.queryByText("第二轮独立结果")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看完整会话" })); expect(open).toHaveBeenCalledWith("shared", undefined);
  });

  it("重置明确确认且保留全部历史，不会立即执行", async () => {
    const task = beginRunnableEditor(); task.newSessionEachRun = false; useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "old", automationId: task.id, automationName: task.name, status: "success", startedAt: "2026-10-01T00:00:00Z", archived: false }];
    render(<AutomationPanel />); fireEvent.click(await screen.findByRole("button", { name: task.name }));
    fireEvent.click(screen.getByRole("button", { name: "重置会话上下文" })); expect(automationsResetSession).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "重置任务会话上下文？" })).getByRole("button", { name: "重置上下文" }));
    await waitFor(() => expect(automationsResetSession).toHaveBeenCalledWith(task.id));
    expect(screen.getByRole("region", { name: "运行历史" }).querySelectorAll("button")).toHaveLength(1); expect(automationsRun).not.toHaveBeenCalled();
  });

  it("通知失败与任务成功分开呈现，不引导重复执行", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "delivered", automationId: task.id, automationName: task.name, status: "success", notificationDelivery: "通知投递未全部成功", startedAt: "2026-10-01T00:00:00Z", archived: false }];
    const settings = vi.fn(); render(<AutomationPanel onOpenSettings={settings} />); fireEvent.click(await screen.findByRole("button", { name: task.name }));
    const result = screen.getByRole("region", { name: "本次运行结果" }); expect(result).toHaveTextContent("已完成"); expect(result).toHaveTextContent("通知投递未全部成功");
    expect(screen.queryByRole("button", { name: "使用当前配置重试" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "检查通知设置" })); expect(settings).toHaveBeenCalledWith("notifications");
  });

  it.each([true, false])("在运行详情确认发布决定 %s", async (approve) => {
    const task = beginRunnableEditor();
    useAutomationEditorStore.getState().close();
    snapshot.records = [{
      id: "pending-review", automationId: task.id, automationName: task.name,
      status: approve ? "success" : "failed", publicationPending: true, startedAt: "2026-10-01T00:00:00Z", archived: false,
    }];
    vi.mocked(automationPublicationDecide).mockImplementation(async () => {
      snapshot = { ...snapshot, records: snapshot.records.map(record => ({ ...record, publicationPending: false })) };
    });
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));
    const result = await screen.findByRole("region", { name: "本次运行结果" });
    fireEvent.click(within(result).getByRole("button", { name: approve ? "发布通知" : "拒绝发布" }));
    expect(automationPublicationDecide).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: approve ? "发布本次运行通知？" : "拒绝发布本次运行通知？" });
    fireEvent.click(within(dialog).getByRole("button", { name: approve ? "确认发布" : "拒绝发布" }));
    await waitFor(() => expect(automationPublicationDecide).toHaveBeenCalledWith("pending-review", approve));
    await waitFor(() => expect(within(result).queryByRole("button", { name: "发布通知" })).toBeNull());
    expect(automationsRun).not.toHaveBeenCalled();
  });

  it.each([0, 1_700_000_000_123, Number.MAX_SAFE_INTEGER])("活动时间 %s 不阻断结果和运行操作", async (timestamp) => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "active-time", automationId: task.id, automationName: task.name,
      status: "running", startedAt: "2026-10-01T00:00:00Z", archived: false, sessionId: "active-time-session" }];
    vi.mocked(automationRunResult).mockResolvedValue({ text: "正在汇总结果", truncated: false,
      progress: { totalTools: 2, completedTools: 1, failedTools: 0, activeTool: "汇总", lastActivityAt: timestamp } });
    render(<AutomationPanel />);
    fireEvent.click(await screen.findByRole("button", { name: task.name }));

    expect(await screen.findByText("正在汇总结果")).toBeVisible();
    expect(screen.getByRole("button", { name: "停止本次运行" })).toBeEnabled();
    const progress = screen.getByRole("status", { name: "本次执行进度" });
    expect(progress).toHaveTextContent("已处理 1/2 项操作");
    if (timestamp === Number.MAX_SAFE_INTEGER) {
      expect(progress.querySelector("time")).toBeNull();
    } else {
      expect(progress.querySelector("time")).toHaveAttribute("datetime", new Date(timestamp).toISOString());
    }
  });

  it("停止排队轮次只调用该记录的停止接口，不修改未来计划", async () => {
    const task = beginRunnableEditor(); useAutomationEditorStore.getState().close();
    snapshot.records = [{ id: "queued-one", automationId: task.id, automationName: task.name, status: "queued", startedAt: "2026-10-01T00:00:00Z", archived: false }];
    vi.mocked(automationRunStop).mockImplementationOnce(async () => { snapshot = { ...snapshot, records: snapshot.records.map(run => ({ ...run, status: "stopped" })) }; });
    render(<AutomationPanel />); fireEvent.click(await screen.findByRole("button", { name: task.name }));
    fireEvent.click(screen.getByRole("button", { name: "停止本次运行" }));
    await waitFor(() => expect(automationRunStop).toHaveBeenCalledWith("queued-one"));
    await waitFor(() => expect(screen.getByRole("region", { name: "本次运行结果" })).toHaveTextContent("已停止"));
    expect(snapshot.automations[0].status).toBe("ACTIVE"); expect(automationsRun).not.toHaveBeenCalled();
  });
});
