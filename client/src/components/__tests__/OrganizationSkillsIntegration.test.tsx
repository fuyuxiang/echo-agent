import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  skillsList: vi.fn(),
  skillsToggle: vi.fn(),
  skillsRemove: vi.fn(),
  skillsUninstallPackage: vi.fn(),
  internalReload: vi.fn(),
  orgSetSkillPreference: vi.fn(),
  listenOrgSkillsChanged: vi.fn(),
  orgSession: vi.fn(),
  orgListScopes: vi.fn(),
  orgSubmitSkill: vi.fn(),
}));

vi.mock("@/lib/agent-client", () => ({
  skillsList: mocks.skillsList,
  skillsPreview: vi.fn(async () => "技能文档正文"),
  skillsRemove: mocks.skillsRemove,
  skillsToggle: mocks.skillsToggle,
  internalReload: mocks.internalReload,
  skillsUninstallPackage: mocks.skillsUninstallPackage,
}));
vi.mock("@/lib/org-client", () => ({
  orgSetSkillPreference: mocks.orgSetSkillPreference,
  listenOrgSkillsChanged: mocks.listenOrgSkillsChanged,
  orgSession: mocks.orgSession,
  orgListScopes: mocks.orgListScopes,
  orgSubmitSkill: mocks.orgSubmitSkill,
}));
vi.mock("../experts-panel/skills/ImportSkillModal", () => ({ ImportSkillModal: () => null }));

import { SkillsTab } from "../experts-panel/skills/SkillsTab";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";

function organizationSkill(mandatory: boolean) {
  return {
    name: mandatory ? "security-policy" : "weekly-report",
    displayName: mandatory ? "安全规范" : "组织周报",
    description: mandatory ? "执行组织安全规范" : "生成团队周报",
    scope: "server",
    enabled: true,
    path: `/tmp/skills/organization/${mandatory ? "security" : "weekly"}/SKILL.md`,
    version: "1.2.0",
    orgManaged: true,
    orgSkillId: mandatory ? "skill-security" : "skill-weekly",
    orgVersionId: "version-1",
    orgScopeKind: mandatory ? "org" : "team",
    orgMandatory: mandatory,
    orgAllowPersonalOverride: !mandatory,
  };
}

describe("专家技能页的组织 Skill 集成", () => {
  beforeEach(() => {
    resetOrgSessionMirror();
    vi.clearAllMocks();
    mocks.skillsToggle.mockReset().mockResolvedValue(undefined);
    mocks.internalReload.mockReset().mockResolvedValue(undefined);
    localStorage.clear();
    mocks.skillsList.mockResolvedValue([
      organizationSkill(true),
      organizationSkill(false),
      {
        name: "local-analysis",
        displayName: "本地分析",
        description: "本地用户技能",
        scope: "user",
        enabled: true,
        path: "/tmp/skills/local-analysis/SKILL.md",
      },
    ]);
    mocks.orgSetSkillPreference.mockResolvedValue({ skillId: "skill-weekly", enabled: false });
    mocks.listenOrgSkillsChanged.mockResolvedValue(vi.fn());
    mocks.orgSession.mockResolvedValue({
      loggedIn: true,
      accountGeneration: 7,
      bootstrap: { policy: { allowSkillSubmission: true } },
    });
    mocks.orgListScopes.mockResolvedValue([
      { id: "personal", kind: "personal", name: "我的空间" },
      { id: "team-1", kind: "team", name: "研发团队" },
    ]);
    mocks.orgSubmitSkill.mockResolvedValue({
      submissionId: "submission-1",
      skillId: "shared-1",
      version: "1.0.0",
      state: "pending",
    });
  });

  it("技能页直接读取全局目录且不再要求选择来源", async () => {
    render(<SkillsTab pills={<span>页签</span>} />);

    expect(await screen.findByText("安全规范")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "已安装技能" })).toBeInTheDocument();
    expect(screen.queryByText("选择来源目录")).not.toBeInTheDocument();
    expect(mocks.skillsList).toHaveBeenCalled();
    expect(screen.getByText("组织周报")).toBeInTheDocument();
    expect(screen.getByText("全组织共享")).toBeInTheDocument();
    expect(screen.getByText("团队共享")).toBeInTheDocument();
    expect(screen.getAllByText("组织托管")).toHaveLength(2);
    expect(screen.getAllByText("v1.2.0")).toHaveLength(2);
  });

  it("组织强制技能在卡片和详情均不可停用、卸载或上传", async () => {
    render(<SkillsTab pills={<span>页签</span>} />);
    const open = await screen.findByRole("button", { name: "查看技能 安全规范 详情" });
    expect(screen.getByRole("checkbox", { name: "组织强制启用安全规范" })).toBeDisabled();
    fireEvent.click(open);
    const detail = screen.getByRole("dialog", { name: "技能详情：安全规范" });
    expect(within(detail).getByText("组织强制启用")).toBeVisible();
    expect(within(detail).queryByRole("button", { name: /安装|卸载|上传|移除/ })).toBeNull();
    expect(within(detail).queryByRole("checkbox")).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "完成" }));
    expect(mocks.orgSetSkillPreference).not.toHaveBeenCalled();
    expect(mocks.skillsToggle).not.toHaveBeenCalled();
  });

  it("可选组织技能在详情确认卸载，取消保留详情，确认后使用服务器偏好", async () => {
    render(<SkillsTab pills={null} />);
    const open = await screen.findByRole("button", { name: "查看技能 组织周报 详情" });
    expect(screen.queryByRole("checkbox", { name: /组织周报/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /更多操作|卸载/ })).toBeNull();
    fireEvent.click(open);
    const detail = screen.getByRole("dialog", { name: "技能详情：组织周报" });
    expect(within(detail).queryByRole("button", { name: /上传|移除/ })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "卸载技能" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(mocks.orgSetSkillPreference).not.toHaveBeenCalled();
    const restored = await screen.findByRole("dialog", { name: "技能详情：组织周报" });
    fireEvent.click(within(restored).getByRole("button", { name: "卸载技能" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "卸载" }));
    await waitFor(() => expect(mocks.orgSetSkillPreference).toHaveBeenCalledExactlyOnceWith("skill-weekly", false));
    expect(mocks.skillsToggle).not.toHaveBeenCalled();
    expect(mocks.skillsUninstallPackage).not.toHaveBeenCalled();
  });

  it("可选组织技能在详情安装时也走服务器偏好", async () => {
    mocks.skillsList.mockResolvedValueOnce([{ ...organizationSkill(false), enabled: false }]);
    render(<SkillsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看技能 组织周报 详情" }));
    const detail = screen.getByRole("dialog", { name: "技能详情：组织周报" });
    fireEvent.click(within(detail).getByRole("button", { name: "安装" }));
    await waitFor(() => expect(mocks.orgSetSkillPreference).toHaveBeenCalledExactlyOnceWith("skill-weekly", true));
    expect(mocks.skillsToggle).not.toHaveBeenCalled();
  });

  it("组织技能变化后的新扫描不会被旧扫描迟到结果覆盖", async () => {
    let resolveOld!: (skills: ReturnType<typeof organizationSkill>[]) => void;
    let notify!: () => void;
    mocks.skillsList.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; })).mockResolvedValueOnce([]);
    mocks.listenOrgSkillsChanged.mockImplementationOnce(async (handler) => { notify = handler; return vi.fn(); });
    render(<SkillsTab pills={null} />);
    await waitFor(() => expect(mocks.listenOrgSkillsChanged).toHaveBeenCalled());
    await act(async () => notify());
    await screen.findByText("还没有已安装的技能");
    await act(async () => resolveOld([organizationSkill(false)]));
    expect(screen.queryByText("组织周报")).toBeNull();
    expect(screen.getByText("还没有已安装的技能")).toBeInTheDocument();
  });

  it("本地技能从详情选择组织范围并打包上传", async () => {
    render(<SkillsTab pills={<span>页签</span>} />);
    const open = await screen.findByRole("button", { name: "查看技能 本地分析 详情" });
    expect(screen.queryByRole("button", { name: /更多操作|上传到组织/ })).toBeNull();
    fireEvent.click(open);
    const detail = screen.getByRole("dialog", { name: "技能详情：本地分析" });
    expect(within(detail).queryByRole("button", { name: /卸载|移除/ })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "上传到组织" }));

    expect(await screen.findByRole("heading", { name: "上传到组织" })).toBeInTheDocument();
    expect(screen.getByRole("combobox")).toHaveValue("team-1");
    fireEvent.click(screen.getByRole("button", { name: "提交分享" }));

    await waitFor(() => expect(mocks.orgSubmitSkill).toHaveBeenCalledWith(
      "/tmp/skills/local-analysis/SKILL.md",
      "team-1",
      undefined,
      7,
    ));
  });

  it.each([
    { managed: true, action: "卸载技能", confirm: "卸载" },
    { managed: false, action: "从配置中移除", confirm: "移除" },
  ])("本机技能在详情执行「$action」时只调用对应接口", async ({ managed, action, confirm }) => {
    const path = "/tmp/skills/analysis/SKILL.md";
    const configuredPath = "/tmp/skills";
    mocks.skillsList.mockResolvedValueOnce([{
      name: "analysis", scope: "user", enabled: true, managed, path, configuredPath,
    }]);
    render(<SkillsTab pills={null} cwd="/workspace" />);
    fireEvent.click(await screen.findByRole("button", { name: "查看技能 analysis 详情" }));
    const detail = screen.getByRole("dialog", { name: "技能详情：analysis" });
    expect(within(detail).getByRole("button", { name: "上传到组织" })).toBeEnabled();
    fireEvent.click(within(detail).getByRole("button", { name: action }));
    const confirmation = await screen.findByRole("alertdialog");
    expect(mocks.skillsUninstallPackage).not.toHaveBeenCalled();
    expect(mocks.skillsRemove).not.toHaveBeenCalled();
    if (!managed) expect(confirmation).toHaveTextContent("原文件保留");
    fireEvent.click(within(confirmation).getByRole("button", { name: confirm }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    if (managed) {
      expect(mocks.skillsUninstallPackage).toHaveBeenCalledExactlyOnceWith(path);
      expect(mocks.skillsRemove).not.toHaveBeenCalled();
    } else {
      expect(mocks.skillsRemove).toHaveBeenCalledExactlyOnceWith(configuredPath, "/workspace");
      expect(mocks.skillsUninstallPackage).not.toHaveBeenCalled();
    }
  });

  it("切换组织账号后，丢弃旧技能上传的成功回执", async () => {
    let finish!: () => void;
    mocks.orgSubmitSkill.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ state: "pending" });
    }));
    useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "alice", accountGeneration: 7 });
    const onToast = vi.fn();
    const view = render(<SkillsTab pills={null} onToast={onToast} />);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "查看技能 本地分析 详情" }));
      fireEvent.click(screen.getByRole("button", { name: "上传到组织" }));
      expect(await screen.findByRole("combobox")).toHaveValue("team-1");
      const submit = screen.getByRole("button", { name: "提交分享" });
      expect(submit).toBeEnabled();
      fireEvent.click(submit);
      expect(mocks.orgSubmitSkill).toHaveBeenCalledOnce();
      act(() => useOrgSessionStore.getState().setSession({ loggedIn: true, accountId: "bob", accountGeneration: 8 }));
      expect(screen.queryByRole("dialog", { name: "上传技能「本地分析」" })).toBeNull();
      await act(async () => finish());
      expect(onToast).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      resetOrgSessionMirror();
    }
  });
});

it("workspace changes keep skill list and toggle on the same cwd, including a late mutation ACK", async () => {
  let finish!: () => void;
  mocks.skillsToggle.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  mocks.skillsList.mockImplementation(async (cwd: string) => [{ name: cwd === "/synthetic/A" ? "skill-A" : "skill-B", enabled: true, scope: "local" }]);
  const { rerender } = render(<SkillsTab cwd="/synthetic/A" pills={null} />);
  await screen.findByText("skill-A");
  fireEvent.click(screen.getByRole("checkbox", { name: "停用skill-A" }));
  expect(mocks.skillsToggle).toHaveBeenCalledWith("skill-A", false, "/synthetic/A");
  rerender(<SkillsTab cwd="/synthetic/B" pills={null} />);
  await screen.findByText("skill-B");
  await act(async () => { finish(); });
  expect(mocks.skillsList).toHaveBeenLastCalledWith("/synthetic/B", true);
  expect(screen.queryByText("skill-A")).not.toBeInTheDocument();
});

it("explicit refresh waits for the runtime ACK before publishing the refreshed skill list", async () => {
  let finish!: () => void;
  mocks.internalReload.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  mocks.skillsList.mockResolvedValue([{ name: "refresh-marker", enabled: true }]);
  render(<SkillsTab cwd="/synthetic" pills={null} />);
  await screen.findByText("refresh-marker");
  const refresh = screen.getByRole("button", { name: "刷新技能" });
  // Rendering the list precedes the async scan's finally block. Wait for the
  // real enabled state before clicking, especially under the full suite load.
  await waitFor(() => expect(refresh).toBeEnabled());
  const before = mocks.skillsList.mock.calls.length;
  fireEvent.click(refresh);
  expect(mocks.internalReload).toHaveBeenCalledWith("skills");
  expect(mocks.skillsList).toHaveBeenCalledTimes(before);
  expect(screen.getByRole("button", { name: "刷新技能" })).toBeDisabled();
  await act(async () => { finish(); });
  await waitFor(() => expect(mocks.skillsList).toHaveBeenCalledTimes(before + 1));
});
