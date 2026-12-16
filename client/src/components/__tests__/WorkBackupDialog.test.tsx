// @vitest-environment jsdom
import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { filesystemPickFiles } from "@/lib/agent-client";
import {
  discardWorkPreview, exportWorkBackup, importWorkBackup, inspectWorkBackup, listWorkRecords, unlockWorkBackup,
  type WorkBackupRequest, type WorkCatalog, type WorkPreview,
} from "@/lib/work-backup";
import { WorkBackupDialog } from "../WorkBackupDialog";

vi.mock("@/lib/agent-client", () => ({ filesystemPickFiles: vi.fn() }));
vi.mock("@/lib/work-backup", () => ({
  listWorkRecords: vi.fn(),
  exportWorkBackup: vi.fn(),
  inspectWorkBackup: vi.fn(),
  unlockWorkBackup: vi.fn(),
  importWorkBackup: vi.fn(),
  discardWorkPreview: vi.fn(),
}));

const catalog: WorkCatalog = {
  projects: [
    { id: "web", name: "官网改版", discussion: true, sessions: [
      { id: "copy", title: "首页文案调整", archived: false },
      { id: "interviews", title: "整理用户访谈", archived: false },
    ] },
    { id: "empty", name: "空项目", discussion: false, sessions: [] },
  ],
  sessions: [
    { id: "weekly", title: "本周工作总结", archived: false },
    { id: "monthly", title: "月度复盘", archived: true },
  ],
};
const preview: WorkPreview = {
  token: "preview-token", fileName: "Echo.zip", projects: 2, conversations: 5,
  files: 0, added: 4, skipped: 1, missingFolders: ["官网改版"],
};
const mixed: WorkCatalog = {
  projects: [{ id: "web", name: "官网改版", discussion: false, sessions: [
    { id: "personal", title: "同名任务", archived: false },
    { id: "shared", title: "同名任务", archived: false, organization: true },
  ] }],
  sessions: [],
};
const locked: WorkPreview = {
  ...preview, projects: 1, conversations: 1, added: 1, skipped: 0, organizationLocked: true, organizationCount: 1,
};
const password = "test-组织-123";
const enter = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const button = (name: string) => screen.getByRole("button", { name });
const check = (name: string) => screen.getByRole("checkbox", { name });
async function show(request: WorkBackupRequest) {
  const onClose = vi.fn();
  const onView = vi.fn();
  const view = render(<StrictMode><WorkBackupDialog request={request} onClose={onClose} onView={onView} /></StrictMode>);
  if (request.mode === "export") await screen.findByRole("button", { name: "导出备份" });
  else await screen.findByText(preview.fileName);
  return { ...view, onClose, onView };
}

describe("工作记录备份与还原", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(listWorkRecords).mockResolvedValue(catalog);
    vi.mocked(exportWorkBackup).mockResolvedValue("/tmp/Echo.zip");
    vi.mocked(inspectWorkBackup).mockResolvedValue(preview);
    vi.mocked(discardWorkPreview).mockResolvedValue(undefined);
  });

  it.each(["export", "import"] as const)("旧桌面进程缺少 %s 命令时引导完全退出，不提供无效重试", async mode => {
    if (mode === "export") vi.mocked(listWorkRecords).mockRejectedValueOnce("Command work_backup_catalog not found");
    else vi.mocked(inspectWorkBackup).mockRejectedValueOnce(new Error("Command work_backup_inspect not found"));
    const onClose = vi.fn();
    render(<WorkBackupDialog request={{ mode }} onClose={onClose} onView={vi.fn()} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("系统托盘退出 EchoPilot，再重新打开");
    expect(alert).not.toHaveTextContent(/work_backup_|校验失败/);
    expect(screen.queryByRole("button", { name: /重试|重新选择/ })).not.toBeInTheDocument();
    fireEvent.click(button("知道了"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("读取记录遇到普通错误时显示具体原因并允许重试", async () => {
    vi.mocked(listWorkRecords).mockRejectedValueOnce(new Error("记录文件暂时被占用"));
    render(<WorkBackupDialog request={{ mode: "export" }} onClose={vi.fn()} onView={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("读取本机记录失败：记录文件暂时被占用");
    fireEvent.click(button("重试"));
    expect(await screen.findByRole("button", { name: "导出备份" })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("从设置默认备份所有本机数据，包含归档对话和空项目", async () => {
    await show({ mode: "export" });
    expect(screen.getByRole("radio", { name: "全部项目和对话" })).toBeChecked();
    expect(screen.getByText("2 个项目 · 5 条对话")).toBeVisible();
    expect(screen.getByText(/1 条对话已归档/)).toBeVisible();
    expect(screen.queryByText(/组织关联任务/)).not.toBeInTheDocument();
    fireEvent.click(button("导出备份"));
    expect(await screen.findByText("备份已导出")).toBeVisible();
    expect(exportWorkBackup).toHaveBeenCalledExactlyOnceWith({ all: true, projectIds: [], discussionIds: [], sessionIds: [] }, []);
  });

  it("单个项目注明仍然不能迁移的组织任务数量", async () => {
    vi.mocked(listWorkRecords).mockResolvedValueOnce({
      ...catalog,
      excludedOrganizationTasks: 3,
      projects: [{ ...catalog.projects[0], excludedOrganizationTasks: 1 }, catalog.projects[1]],
    });
    await show({ mode: "export", projectId: "web" });
    expect(screen.getByRole("note")).toHaveTextContent("该项目有 1 条组织关联任务暂时无法备份");
    expect(screen.getByText("不含 1 条组织任务")).toBeVisible();
    expect(screen.getByText("已选 1 个项目 · 3 条对话")).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "全部项目和对话" }));
    expect(screen.getByText("2 个项目 · 5 条对话")).toBeVisible();
    expect(screen.getByRole("note")).toHaveTextContent("本机有 3 条组织关联任务");
    expect(screen.getByRole("note")).toHaveTextContent("未计入所选对话");
  });

  it("无可迁移任务时说明原因并禁止导出", async () => {
    vi.mocked(listWorkRecords).mockResolvedValueOnce({ projects: [], sessions: [], excludedOrganizationTasks: 1 });
    await show({ mode: "export", sessionIds: ["excluded"] });
    expect(screen.getByRole("alert")).toHaveTextContent("本机有 1 条组织关联任务");
    expect(button("导出备份")).toBeDisabled();
    expect(exportWorkBackup).not.toHaveBeenCalled();
  });

  it("从项目右键进入时分别选中同名个人和组织任务，密码符合要求并确认一致后才能一起导出", async () => {
    vi.mocked(listWorkRecords).mockResolvedValueOnce(mixed);
    await show({ mode: "export", projectId: "web" });
    expect(check("同名任务")).toBeChecked();
    expect(check("同名任务（组织）")).toBeChecked();
    expect(screen.getByText("组织")).toBeVisible();
    expect(screen.getByText("已选 1 个项目 · 2 条对话")).toBeVisible();
    expect(button("导出备份")).toBeDisabled();
    for (const invalid of [" ".repeat(10), "📖".repeat(9), "文".repeat(129)]) {
      enter("备份密码", invalid);
      enter("确认备份密码", invalid);
      expect(button("导出备份")).toBeDisabled();
    }
    enter("备份密码", password);
    expect(screen.getByText(/两次输入的密码不一致/)).toBeVisible();
    expect(button("导出备份")).toBeDisabled();
    enter("确认备份密码", password);
    fireEvent.click(button("导出备份"));
    await screen.findByText("备份已导出");
    expect(exportWorkBackup).toHaveBeenCalledExactlyOnceWith({
      all: false, projectIds: ["web"], discussionIds: [], sessionIds: ["personal", "shared"],
    }, [], password);
  });

  it("默认全部选中时可一键排除组织任务，切换选择时清除密码且不传给个人导出", async () => {
    vi.mocked(listWorkRecords).mockResolvedValueOnce(mixed);
    await show({ mode: "export" });
    expect(screen.getByText("加密 1 条组织任务")).toBeVisible();
    enter("备份密码", password);
    fireEvent.click(button("仅选个人记录"));
    expect(check("同名任务")).toBeChecked();
    expect(check("同名任务（组织）")).not.toBeChecked();
    expect(screen.queryByLabelText("备份密码")).not.toBeInTheDocument();
    fireEvent.click(check("同名任务（组织）"));
    expect(screen.getByLabelText("备份密码")).toHaveValue("");
    fireEvent.click(check("同名任务（组织）"));
    fireEvent.click(button("导出备份"));
    await screen.findByText("备份已导出");
    expect(exportWorkBackup).toHaveBeenCalledExactlyOnceWith({
      all: false, projectIds: ["web"], discussionIds: [], sessionIds: ["personal"],
    }, []);
  });

  it("组织任务导出权限校验失败后保留选择并清空密码", async () => {
    vi.mocked(listWorkRecords).mockResolvedValueOnce(mixed);
    vi.mocked(exportWorkBackup).mockRejectedValueOnce(new Error("请登录原组织账号"));
    await show({ mode: "export", sessionIds: ["shared"] });
    enter("备份密码", password);
    enter("确认备份密码", password);
    fireEvent.click(button("导出备份"));
    expect(await screen.findByRole("alert")).toHaveTextContent("请登录原组织账号");
    expect(check("同名任务（组织）")).toBeChecked();
    expect(screen.getByLabelText("备份密码")).toHaveValue("");
    expect(screen.getByLabelText("确认备份密码")).toHaveValue("");
    expect(button("导出备份")).toBeDisabled();
  });

  it("混选项目讨论、项目任务与独立任务，导出前可检查和移除文件", async () => {
    vi.mocked(filesystemPickFiles).mockResolvedValue(["/tmp/1.md", "/tmp/1.md", "/tmp/2.md"]);
    await show({ mode: "export" });
    fireEvent.click(screen.getByRole("radio", { name: "自选内容" }));
    expect(button("导出备份")).toBeDisabled();
    fireEvent.click(check("官网改版"));
    fireEvent.click(check("首页文案调整"));
    expect(check("官网改版")).toBePartiallyChecked();
    fireEvent.click(check("月度复盘"));
    expect(screen.getByText("已选 1 个项目 · 3 条对话")).toBeVisible();
    fireEvent.click(check("附带工作区文件"));
    fireEvent.click(await screen.findByRole("button", { name: "移除 2.md" }));
    fireEvent.click(button("导出备份"));
    expect(await screen.findByText("1 个项目 · 3 条对话 · 1 个文件")).toBeVisible();
    expect(exportWorkBackup).toHaveBeenCalledExactlyOnceWith({
      all: false, projectIds: ["web"], discussionIds: ["web"], sessionIds: ["interviews", "monthly"],
    }, ["/tmp/1.md"]);
  });

  type Preset = Omit<Extract<WorkBackupRequest, { mode: "export" }>, "mode">;
  it.each<[Preset, string[], string[], string[]]>([
    [{ projectId: "web" }, ["web"], ["web"], ["copy", "interviews"]],
    [{ projectId: "empty" }, ["empty"], [], []],
    [{ discussionId: "web" }, ["web"], ["web"], []],
    [{ sessionIds: ["copy"] }, ["web"], [], ["copy"]],
    [{ sessionIds: ["weekly", "monthly"] }, [], [], ["weekly", "monthly"]],
  ])("快捷入口自动勾选范围 %o", async (preset, projectIds, discussionIds, sessionIds) => {
    await show({ mode: "export", ...preset });
    fireEvent.click(button("导出备份"));
    await screen.findByText("备份已导出");
    expect(exportWorkBackup).toHaveBeenCalledExactlyOnceWith({ all: false, projectIds, discussionIds, sessionIds }, []);
  });

  it.each<Preset>([
    { projectId: "gone" }, { discussionId: "empty" }, { sessionIds: ["gone"] },
  ])("找不到快捷入口指定的记录 %o 时不会意外导出全部对话", async preset => {
    await show({ mode: "export", ...preset });
    expect(screen.getByRole("alert")).toHaveTextContent("部分所选内容在本机没有可备份的记录");
    expect(button("导出备份")).toBeDisabled();
    expect(screen.getByRole("radio", { name: "自选内容" })).toBeChecked();
  });

  it("批量备份时提示缺失项，保留仍可选的对话", async () => {
    await show({ mode: "export", sessionIds: ["weekly", "gone"] });
    expect(screen.getByRole("alert")).toHaveTextContent("部分所选内容在本机没有可备份的记录");
    expect(check("本周工作总结")).toBeChecked();
    expect(button("导出备份")).toBeEnabled();
  });

  it("取消保存或写入失败时保留选择，允许再次导出", async () => {
    vi.mocked(exportWorkBackup).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("文件不可写"));
    await show({ mode: "export", sessionIds: ["monthly"] });
    fireEvent.click(button("导出备份"));
    await waitFor(() => expect(button("导出备份")).toBeEnabled());
    fireEvent.click(button("导出备份"));
    expect(await screen.findByRole("alert")).toHaveTextContent("文件不可写");
    expect(check("月度复盘")).toBeChecked();
    fireEvent.click(button("导出备份"));
    await screen.findByText("备份已导出");
    expect(exportWorkBackup).toHaveBeenCalledTimes(3);
  });

  it("原生选择器在 StrictMode 下只调用一次，取消后清理预览文件", async () => {
    const { onClose, unmount } = await show({ mode: "import" });
    expect(inspectWorkBackup).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/新增 4 条对话，跳过 1 条/)).toBeVisible();
    expect(screen.getByText(/「官网改版」需要重新关联文件夹/)).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(discardWorkPreview).toHaveBeenCalledExactlyOnceWith(preview.token);
    expect(importWorkBackup).not.toHaveBeenCalled();
  });

  it("解锁失败能重试，成功后重新显示完整的去重数量，用户确认后才开始导入", async () => {
    vi.mocked(inspectWorkBackup).mockResolvedValueOnce(locked);
    vi.mocked(unlockWorkBackup).mockRejectedValueOnce(new Error("备份密码不正确"))
      .mockResolvedValueOnce({ ...locked, conversations: 2, skipped: 1, organizationLocked: false });
    vi.mocked(importWorkBackup).mockResolvedValueOnce({ added: 1, skipped: 1, sessionId: "shared" });
    const { unmount } = await show({ mode: "import" });
    expect(screen.getByText("个人部分 · 1 个项目 · 1 条对话")).toBeVisible();
    expect(screen.getByText(/1 条组织任务待解锁/)).toBeVisible();
    expect(button("解锁组织任务")).toBeDisabled();
    enter("备份密码", "incorrect-test");
    fireEvent.click(button("解锁组织任务"));
    expect(await screen.findByRole("alert")).toHaveTextContent("备份密码不正确");
    expect(screen.getByLabelText("备份密码")).toHaveValue("");
    expect(discardWorkPreview).not.toHaveBeenCalled();
    enter("备份密码", password);
    fireEvent.keyDown(screen.getByLabelText("备份密码"), { key: "Enter" });
    expect(await screen.findByText(/已解锁 1 条组织任务/)).toBeVisible();
    expect(screen.getByText(/新增 1 条对话，跳过 1 条已有对话/)).toBeVisible();
    expect(screen.queryByLabelText("备份密码")).not.toBeInTheDocument();
    expect(unlockWorkBackup).toHaveBeenLastCalledWith(locked.token, password);
    expect(importWorkBackup).not.toHaveBeenCalled();
    fireEvent.click(button("确认导入"));
    await screen.findByText("导入完成");
    expect(importWorkBackup).toHaveBeenCalledExactlyOnceWith(locked.token);
    unmount();
    expect(discardWorkPreview).not.toHaveBeenCalled();
  });

  it("未解锁时可只导入个人记录并提示再次使用同一份备份", async () => {
    vi.mocked(inspectWorkBackup).mockResolvedValueOnce(locked);
    vi.mocked(importWorkBackup).mockResolvedValueOnce({ added: 1, skipped: 0, sessionId: "personal" });
    await show({ mode: "import" });
    fireEvent.click(button("仅导入个人记录"));
    expect(await screen.findByText(/本次仅导入个人记录/)).toHaveTextContent("同一份 ZIP");
    expect(importWorkBackup).toHaveBeenCalledExactlyOnceWith(locked.token);
    expect(unlockWorkBackup).not.toHaveBeenCalled();
  });

  it("仅有组织部分时必须解锁，权限不足时可直接取消并丢弃预览", async () => {
    vi.mocked(inspectWorkBackup).mockResolvedValueOnce({ ...locked, added: 0, projects: 0, conversations: 0, missingFolders: [] });
    vi.mocked(unlockWorkBackup).mockRejectedValueOnce(new Error("缺少项目权限"));
    const { unmount } = await show({ mode: "import" });
    expect(screen.queryByRole("button", { name: /仅导入个人记录|确认导入/ })).not.toBeInTheDocument();
    enter("备份密码", password);
    fireEvent.click(button("解锁组织任务"));
    expect(await screen.findByRole("alert")).toHaveTextContent("缺少项目权限");
    unmount();
    expect(discardWorkPreview).toHaveBeenCalledExactlyOnceWith(locked.token);
    expect(importWorkBackup).not.toHaveBeenCalled();
  });

  it("预览确认成功后跳转到恢复的会话，不再次使用预览令牌", async () => {
    const result = { sessionId: "imported", added: 4, skipped: 1 };
    vi.mocked(importWorkBackup).mockResolvedValueOnce(result);
    const { onView, unmount } = await show({ mode: "import" });
    expect(importWorkBackup).not.toHaveBeenCalled();
    fireEvent.click(button("确认导入"));
    fireEvent.click(await screen.findByRole("button", { name: "查看对话" }));
    expect(importWorkBackup).toHaveBeenCalledExactlyOnceWith(preview.token);
    expect(onView).toHaveBeenCalledExactlyOnceWith(result);
    unmount();
    expect(discardWorkPreview).not.toHaveBeenCalled();
  });

  it("数据已写入但项目未刷新时保留成功结果并提示重启", async () => {
    const refreshWarning = "项目列表未刷新，请重启应用查看。";
    vi.mocked(importWorkBackup).mockResolvedValueOnce({ projectId: "web", added: 4, skipped: 1, refreshWarning });
    await show({ mode: "import" });
    fireEvent.click(button("确认导入"));
    expect(await screen.findByText("导入完成")).toBeVisible();
    expect(screen.getByText(refreshWarning)).toBeVisible();
    expect(screen.queryByRole("button", { name: "重新选择" })).not.toBeInTheDocument();
    expect(button("完成")).toBeEnabled();
  });

  it("即使对话重复也会在确认前说明随附文件另存的规则", async () => {
    vi.mocked(inspectWorkBackup).mockResolvedValue({ ...preview, added: 0, skipped: 5, files: 1 });
    await show({ mode: "import" });
    expect(screen.getByText(/每次导入都会把随附文件保存到新文件夹/)).toBeVisible();
  });

  it("没有模型时可从导入结果直接前往模型设置，完全重复时明确保留本机记录", async () => {
    vi.mocked(inspectWorkBackup).mockResolvedValueOnce({ ...preview, added: 0, skipped: 5 });
    vi.mocked(importWorkBackup).mockResolvedValueOnce({ sessionId: "existing", added: 0, skipped: 5 });
    const onConfigureModel = vi.fn();
    render(<WorkBackupDialog request={{ mode: "import" }} onView={vi.fn()} onClose={vi.fn()} onConfigureModel={onConfigureModel} />);
    fireEvent.click(await screen.findByRole("button", { name: "确认导入" }));
    expect(await screen.findByText("这些对话已在本机")).toBeVisible();
    expect(screen.getByText(/已跳过 5 条已有对话/)).toBeVisible();
    expect(button("查看对话")).toBeEnabled();
    fireEvent.click(button("配置模型"));
    expect(onConfigureModel).toHaveBeenCalledTimes(1);
  });
});
