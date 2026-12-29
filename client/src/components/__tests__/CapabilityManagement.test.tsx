import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ExpertsTab } from "../experts-panel/experts/ExpertsTab";
import { AssistantsPanel } from "../AssistantsPanel";
import { SkillsTab } from "../experts-panel/skills/SkillsTab";
import { ConnectorsTab } from "../experts-panel/connectors/ConnectorsTab";
import { PluginsPanel } from "../PluginsPanel";
import { useSessionStore } from "@/stores/session-store";
import type { AgentEntry } from "@/lib/types";

const api = vi.hoisted(() => ({
  agentsList: vi.fn(), skillsList: vi.fn(), skillsToggle: vi.fn(), internalReload: vi.fn(), pluginsList: vi.fn(), pluginsAction: vi.fn(),
  mcpList: vi.fn(), mcpToggle: vi.fn(), mcpConfigPath: vi.fn(), mcpConfigRead: vi.fn(), mcpConfigSave: vi.fn(),
  onMcpStatusEvent: vi.fn(),
  listenOrgSkillsChanged: vi.fn(),
  agentsSave: vi.fn(), agentsDelete: vi.fn(), setBuiltinInstalled: vi.fn(),
}));
vi.mock("@/lib/agent-client", async (original) => ({ ...await original<object>(), ...api }));
vi.mock("@/lib/org-client", async (original) => ({
  ...await original<object>(), listenOrgSkillsChanged: api.listenOrgSkillsChanged,
}));

const expert = { name: "测试专家", path: "/agents/review.md", scope: "user", raw: "检查需求", description: "评审需求" };
const softwareExpert: AgentEntry = {
  name: "软件开发专家", scope: "bundled", desktopBuiltin: true, builtinId: "software-development",
  identity: "builtin:software-development",
  path: "C:\\EchoPilot\\desktop-capabilities\\agents\\软件开发专家.md", raw: "内置项目指令", builtinStatus: "notInstalled",
};
const skill = { name: "review", displayName: "测试技能", scope: "user", enabled: true, description: "评审需求" };
const plugin = { id: "user/review", name: "测试插件", enabled: true, trusted: true, root: "/plugins/review" };
const connector = {
  name: "review", displayName: "测试连接器", transport: "stdio", target: "review-tool", enabled: true,
  source: "user", status: "ready", live: false, editable: true, tools: [], args: [], env: {}, setupValues: {},
};

describe("统一扩展管理的真实页面交互", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    useSessionStore.getState().setSession(null);
    api.agentsList.mockResolvedValue([expert]);
    api.skillsList.mockResolvedValue([skill]);
    api.internalReload.mockResolvedValue(undefined);
    api.pluginsList.mockResolvedValue({ plugins: [plugin] });
    api.pluginsAction.mockResolvedValue({ status: "success" });
    api.mcpList.mockResolvedValue([connector]);
    api.onMcpStatusEvent.mockResolvedValue(() => {});
    api.listenOrgSkillsChanged.mockResolvedValue(() => {});
    api.mcpConfigPath.mockResolvedValue("/review/mcp.json");
    api.mcpConfigRead.mockResolvedValue({ filePath: "/review/mcp.json", content: '{"mcpServers":{"existing":{}}}' });
    api.mcpConfigSave.mockResolvedValue({ appliedLive: false, serverCount: 1, warnings: [] });
    api.mcpToggle.mockResolvedValue({ warnings: [] });
  });

  it.each([
    { title: "我的专家", search: "搜索专家", item: "查看专家 测试专家 详情", page: () => <ExpertsTab pills={null} /> },
    { title: "已安装技能", search: "搜索已安装技能", item: "测试技能", page: () => <SkillsTab pills={null} /> },
    { title: "已配置连接器", search: "搜索连接器", item: "测试连接器", page: () => <ConnectorsTab pills={null} /> },
    { title: "已安装插件", search: "搜索插件", item: "测试插件", page: () => <PluginsPanel sessionId="review-session" /> },
  ])("$title 搜索无结果后可清空并恢复条目", async ({ title, search, item, page }) => {
    render(page());
    expect(screen.getByRole("region", { name: title })).toBeInTheDocument();
    await waitFor(() => expect(document.body.textContent).toContain(item.startsWith("查看专家") ? "测试专家" : item));
    fireEvent.change(screen.getByRole("textbox", { name: search }), { target: { value: "   测试   " } });
    expect(screen.queryByText(/没有找到与/)).toBeNull();
    if (item.startsWith("查看专家")) expect(screen.getByRole("button", { name: item })).toBeInTheDocument();
    else expect(screen.getByText(item)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: search }), { target: { value: "不存在的能力" } });
    expect(await screen.findByText(/没有找到与「不存在的能力」匹配/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(screen.getByRole("textbox", { name: search })).toHaveValue("");
    if (item.startsWith("查看专家")) expect(screen.getByRole("button", { name: item })).toBeInTheDocument();
    else expect(screen.getByText(item)).toBeInTheDocument();
  });

  it("我的专家为空时仅显示提示，刷新后显示新增专家", async () => {
    const builtin = { ...expert, name: "内置评审专家", path: "/bundled/review.md", scope: "bundled", builtinStatus: "notInstalled" };
    api.agentsList.mockResolvedValueOnce([builtin]).mockResolvedValueOnce([builtin, expert]);
    render(<ExpertsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "我的专家（0）" }));
    expect(screen.getByRole("status")).toHaveTextContent("还没有创建任何专家");
    expect(screen.queryByText("推荐模板")).not.toBeInTheDocument();
    expect(screen.queryByText("从已有专家创建")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建专家" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "刷新专家" }));
    expect(await screen.findByRole("button", { name: "查看专家 测试专家 详情" })).toBeInTheDocument();
    expect(screen.queryByText("还没有创建任何专家")).not.toBeInTheDocument();
  });

  it("我的专家有已安装专家时仅显示专家列表，创建按钮打开空白草稿", async () => {
    const installed = { ...expert, scope: "bundled", builtinStatus: "installed" };
    api.agentsList.mockResolvedValue([installed]);
    render(<ExpertsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "我的专家（1）" }));
    const list = screen.getByRole("list", { name: "我的专家" });
    expect(within(list).getByRole("button", { name: "查看专家 测试专家 详情" })).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "与测试专家对话" })).toHaveTextContent("对话");
    expect(within(list).queryByText("已安装")).toBeNull();
    expect(within(list).queryByRole("button", { name: /更多操作|创建副本|卸载/ })).toBeNull();
    expect(screen.queryByText("推荐模板")).not.toBeInTheDocument();
    expect(screen.queryByText("从已有专家创建")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建专家" }));
    const editor = await screen.findByRole("dialog", { name: "创建专家" });
    expect(within(editor).getByRole("textbox", { name: "专家名称" })).toHaveValue("");
    expect(within(editor).getByRole("textbox", { name: "专家指令" })).toHaveValue("");
    expect(api.agentsSave).not.toHaveBeenCalled();
  });

  it("同名专家分别可用，安装状态和领域筛选按稳定身份处理", async () => {
    const presentation: AgentEntry = {
      ...softwareExpert, name: "汇报 PPT 制作", builtinId: "presentation-production", identity: "builtin:presentation-production", path: "/catalog/slides.md",
      builtinStatus: "unavailable",
    };
    const project: AgentEntry = {
      ...softwareExpert, scope: "project", builtinId: undefined, identity: "local:project-software", description: "项目专家说明",
      path: "/workspace/.echo-agent/agents/软件开发专家.md", raw: "项目专家指令", builtinStatus: undefined,
    };
    api.agentsList.mockResolvedValueOnce([presentation, softwareExpert, project])
      .mockResolvedValueOnce([presentation, { ...softwareExpert, builtinStatus: "installed" }, project])
      .mockResolvedValueOnce([presentation, softwareExpert, project]);
    api.setBuiltinInstalled.mockResolvedValue(undefined);
    const onUse = vi.fn();
    render(<AssistantsPanel onUseAssistant={onUse} />);

    const detailsName = "查看专家 软件开发专家 详情";
    const list = await screen.findByRole("list", { name: "内置专家目录" });
    expect(within(list).getByRole("button", { name: "安装专家 软件开发专家" })).toHaveTextContent("安装");
    expect(within(list).queryByText("未安装")).toBeNull();
    expect(within(list).getByText("不可用")).toBeVisible();
    const opener = within(list).getByRole("button", { name: detailsName });
    fireEvent.click(opener);
    const details = screen.getByRole("dialog", { name: softwareExpert.name });
    expect(within(details).queryByRole("button", { name: /开始对话|创建副本|卸载专家/ })).toBeNull();
    fireEvent.click(within(details).getByRole("button", { name: "安装" }));
    expect(await within(details).findByRole("button", { name: "卸载专家" })).toBeVisible();
    expect(within(details).queryByRole("button", { name: "安装" })).toBeNull();
    expect(api.setBuiltinInstalled).toHaveBeenCalledWith("expert", softwareExpert.name, true);
    fireEvent.click(within(details).getByRole("button", { name: "开始对话" }));
    expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ name: softwareExpert.name, builtinStatus: "installed" }));

    fireEvent.click(screen.getByRole("button", { name: "研发与体验" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "我的专家（2）" }));
    const personal = screen.getByRole("list", { name: "我的专家" });
    expect(within(personal).getAllByRole("listitem")).toHaveLength(2);
    const projectRow = within(personal).getAllByRole("listitem").find(row => row.textContent?.includes("项目专家说明"));
    expect(projectRow).toBeDefined();
    fireEvent.click(within(projectRow!).getByRole("button", { name: detailsName }));
    const projectDetails = screen.getByRole("dialog", { name: softwareExpert.name });
    fireEvent.click(within(projectDetails).getByRole("button", { name: "开始对话" }));
    expect(onUse).toHaveBeenLastCalledWith(project);
  });

  it("专家安装已保存而会话刷新失败时，可在已安装项上重试技能刷新", async () => {
    const installed = { ...softwareExpert, builtinStatus: "installed" };
    api.agentsList.mockResolvedValueOnce([softwareExpert]).mockResolvedValue([installed]);
    api.setBuiltinInstalled.mockRejectedValueOnce(new Error("技能配置已保存，但现有会话刷新失败，请重试刷新"));
    render(<AssistantsPanel />);

    const openExpert = await screen.findByRole("button", { name: `查看专家 ${softwareExpert.name} 详情` });
    fireEvent.click(openExpert);
    let dialog = screen.getByRole("dialog", { name: softwareExpert.name });
    fireEvent.click(within(dialog).getByRole("button", { name: "安装" }));
    expect(await within(dialog).findByRole("button", { name: "卸载专家" })).toBeVisible();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("现有会话刷新失败");

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭专家详情" }));
    expect(screen.queryByRole("button", { name: /重试刷新/ })).toBeNull();
    fireEvent.click(openExpert);
    dialog = screen.getByRole("dialog", { name: softwareExpert.name });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("现有会话刷新失败");
    fireEvent.click(within(dialog).getByRole("button", { name: "重试刷新技能" }));

    await waitFor(() => expect(api.internalReload).toHaveBeenCalledWith("skills"));
    expect(api.setBuiltinInstalled).toHaveBeenCalledExactlyOnceWith("expert", softwareExpert.name, true);
    await waitFor(() => expect(within(dialog).queryByRole("alert")).toBeNull());
    expect(within(dialog).getByRole("button", { name: "卸载专家" })).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "重试刷新技能" })).toBeNull();
  });

  it("另一个专家安装被拒绝后保留已安装专家的刷新重试", async () => {
    const other = {
      ...softwareExpert, name: "汇报 PPT 制作", builtinId: "presentation-production",
      identity: "builtin:presentation-production", path: "/catalog/slides.md",
    };
    const installed = { ...softwareExpert, builtinStatus: "installed" as const };
    api.agentsList.mockResolvedValueOnce([softwareExpert, other]).mockResolvedValue([installed, other]);
    api.setBuiltinInstalled.mockRejectedValueOnce(new Error("现有会话刷新失败"))
      .mockRejectedValueOnce(new Error("组织策略不允许安装技能"));
    render(<AssistantsPanel />);

    fireEvent.click(await screen.findByRole("button", { name: `安装专家 ${softwareExpert.name}` }));
    expect(await screen.findByText(/现有会话刷新失败/)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: `安装专家 ${other.name}` })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: `安装专家 ${other.name}` }));
    expect(await screen.findByText(/组织策略不允许安装技能/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: `查看专家 ${softwareExpert.name} 详情` }));
    const detail = screen.getByRole("dialog", { name: softwareExpert.name });
    const retry = within(detail).getByRole("button", { name: "重试刷新技能" });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);

    await waitFor(() => expect(within(detail).queryByRole("alert")).toBeNull());
    fireEvent.click(within(detail).getByRole("button", { name: "关闭专家详情" }));
    expect(screen.queryByText(/现有会话刷新失败/)).toBeNull();
    expect(screen.getByText(/组织策略不允许安装技能/)).toBeVisible();
    expect(api.internalReload).toHaveBeenCalledExactlyOnceWith("skills");
    expect(api.setBuiltinInstalled).toHaveBeenCalledTimes(2);
  });

  it("重新进入专家页，可只刷新运行时技能而不再次安装", async () => {
    const expertWithSkills = { ...softwareExpert, skills: ["bundled:document-inspection"] };
    api.agentsList.mockResolvedValueOnce([expertWithSkills])
      .mockResolvedValue([{ ...expertWithSkills, builtinStatus: "installed" }]);
    api.setBuiltinInstalled.mockRejectedValueOnce(new Error("现有会话刷新失败"));
    const { unmount } = render(<AssistantsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: `安装专家 ${expertWithSkills.name}` }));
    expect(await screen.findByText(/现有会话刷新失败/)).toBeVisible();
    unmount();

    render(<AssistantsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: `查看专家 ${expertWithSkills.name} 详情` }));
    const detail = screen.getByRole("dialog", { name: expertWithSkills.name });
    fireEvent.click(within(detail).getByRole("button", { name: "刷新技能" }));
    await waitFor(() => expect(api.internalReload).toHaveBeenCalledExactlyOnceWith("skills"));
    expect(api.setBuiltinInstalled).toHaveBeenCalledExactlyOnceWith("expert", expertWithSkills.name, true);
  });

  it("内置专家仅在详情提供创建副本和卸载，确认卸载后才更新目录", async () => {
    api.agentsList.mockResolvedValueOnce([{ ...softwareExpert, builtinStatus: "installed" }])
      .mockResolvedValue([softwareExpert]);
    render(<AssistantsPanel />);
    const open = await screen.findByRole("button", { name: `查看专家 ${softwareExpert.name} 详情` });
    expect(screen.queryByRole("button", { name: /更多操作|创建副本|卸载专家|刷新技能/ })).toBeNull();
    fireEvent.click(open);
    const detail = screen.getByRole("dialog", { name: softwareExpert.name });
    expect(within(detail).queryByRole("button", { name: /编辑|删除专家|刷新技能/ })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "创建副本" }));
    const editor = await screen.findByRole("dialog", { name: "创建专家" });
    expect(within(editor).getByRole("textbox", { name: "专家名称" })).toHaveValue(`${softwareExpert.name}（副本）`);
    expect(within(editor).getByRole("textbox", { name: "专家指令" })).toHaveValue(softwareExpert.raw);
    fireEvent.click(within(editor).getByRole("button", { name: "取消" }));
    expect(api.agentsSave).not.toHaveBeenCalled();
    fireEvent.click(open);
    fireEvent.click(screen.getByRole("button", { name: "卸载专家" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("关联技能");
    expect(api.setBuiltinInstalled).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "卸载" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.setBuiltinInstalled).toHaveBeenCalledExactlyOnceWith("expert", softwareExpert.name, false);
    expect(screen.getByRole("button", { name: `安装专家 ${softwareExpert.name}` })).toBeVisible();
  });

  it("自建专家可直接对话，通过详情编辑，取消删除后回到详情", async () => {
    const onUse = vi.fn();
    render(<AssistantsPanel onUseAssistant={onUse} />);
    fireEvent.click(await screen.findByRole("button", { name: "与测试专家对话" }));
    expect(onUse).toHaveBeenCalledWith(expert);
    expect(screen.queryByText("空闲")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /更多操作|编辑|删除专家/ })).toBeNull();
    const open = screen.getByRole("button", { name: "查看专家 测试专家 详情" });
    fireEvent.click(open);
    const details = screen.getByRole("dialog", { name: expert.name });
    expect(within(details).queryByRole("button", { name: /创建副本|卸载专家/ })).toBeNull();
    fireEvent.click(within(details).getByRole("button", { name: "编辑" }));
    const editor = await screen.findByRole("dialog", { name: "编辑 测试专家" });
    expect(within(editor).getByRole("textbox", { name: "专家名称" })).toHaveValue(expert.name);
    fireEvent.click(within(editor).getByRole("button", { name: "取消" }));
    fireEvent.click(open);
    fireEvent.click(screen.getByRole("button", { name: "删除专家" }));
    const confirmation = await screen.findByRole("alertdialog");
    expect(api.agentsDelete).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "取消" }));
    const returned = await screen.findByRole("dialog", { name: expert.name });
    fireEvent.click(within(returned).getByRole("button", { name: "关闭专家详情" }));
    expect(screen.getByRole("button", { name: "查看专家 测试专家 详情" })).toBeInTheDocument();
    expect(api.agentsDelete).not.toHaveBeenCalled();
  });

  it("技能刷新失败保留条目，重试成功后恢复正常", async () => {
    api.skillsList.mockResolvedValueOnce([skill]).mockRejectedValueOnce(new Error("目录暂不可用")).mockResolvedValueOnce([skill]);
    render(<SkillsTab pills={null} />);
    await screen.findByText("测试技能");
    const refresh = screen.getByRole("button", { name: "刷新技能" });
    await waitFor(() => expect(refresh).toBeEnabled());
    fireEvent.click(refresh);
    expect(await screen.findByRole("alert")).toHaveTextContent("目录暂不可用");
    expect(screen.getByRole("alert")).toHaveTextContent("下方保留上次加载的结果");
    expect(screen.getByText("测试技能")).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "重试" });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(api.internalReload).toHaveBeenCalledTimes(2);
    expect(api.internalReload).toHaveBeenLastCalledWith("skills");
    expect(api.skillsList).toHaveBeenCalledTimes(3);
  });

  it("技能卡片不用悬停提示重复可见的名称，说明文字保持可读", async () => {
    render(<SkillsTab pills={null} />);
    const name = await screen.findByRole("button", { name: "查看技能 测试技能 详情" });
    expect(name).toHaveTextContent("测试技能");
    expect(name).not.toHaveAttribute("title");
    expect(name).not.toHaveAttribute("data-tip");
    expect(screen.getByText("评审需求")).toBeInTheDocument();
  });

  it("技能目录可直接安装和启停，切换到我的技能后从详情卸载", async () => {
    const installed = { ...skill, name: "echo-table-analysis", displayName: "表格分析", scope: "bundled",
      desktopBuiltin: true, qualifiedName: "bundled:echo-table-analysis", builtinStatus: "installed" };
    const available = { ...installed, enabled: false, builtinStatus: "notInstalled" };
    api.skillsList.mockResolvedValueOnce([available]).mockResolvedValueOnce([installed])
      .mockResolvedValueOnce([{ ...installed, enabled: false }]).mockResolvedValue([available]);
    render(<SkillsTab pills={null} cwd="/workspace" />);
    const list = await screen.findByRole("list", { name: "内置技能目录" });
    expect(within(list).queryByText("未安装")).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "安装技能 表格分析" }));
    const toggle = await within(list).findByRole("checkbox", { name: "停用表格分析" });
    expect(api.setBuiltinInstalled).toHaveBeenCalledExactlyOnceWith("skill", installed.name, true);
    expect(within(list).queryByText("已安装")).toBeNull();
    expect(within(list).queryByRole("button", { name: /更多操作|上传到组织|卸载/ })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    expect(await within(list).findByRole("checkbox", { name: "启用表格分析" })).not.toBeChecked();
    expect(api.skillsToggle).toHaveBeenCalledExactlyOnceWith(installed.qualifiedName, false, "/workspace");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "我的技能（1）" }));
    const personal = screen.getByRole("list", { name: "已安装技能" });
    expect(within(personal).queryByRole("button", { name: /更多操作|上传到组织|卸载/ })).toBeNull();
    fireEvent.click(within(personal).getByRole("button", { name: "查看技能 表格分析 详情" }));
    const detail = screen.getByRole("dialog", { name: "技能详情：表格分析" });
    expect(within(detail).getByRole("checkbox", { name: "启用表格分析" })).not.toBeChecked();
    expect(within(detail).queryByRole("button", { name: "上传到组织" })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "卸载技能" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(api.setBuiltinInstalled).toHaveBeenCalledTimes(1);
    fireEvent.click(within(confirm).getByRole("button", { name: "卸载" }));
    expect(await screen.findByText("还没有已安装的技能")).toBeVisible();
    expect(api.setBuiltinInstalled).toHaveBeenLastCalledWith("skill", installed.name, false);
  });

  it("当前工作区不可用的内置技能只能在详情卸载", async () => {
    api.skillsList.mockResolvedValue([{ ...skill, scope: "bundled", desktopBuiltin: true, builtinStatus: "unavailable" }]);
    render(<SkillsTab pills={null} />);
    const list = await screen.findByRole("list", { name: "内置技能目录" });
    expect(within(list).getByText("当前工作区不可用")).toBeVisible();
    expect(within(list).queryByRole("checkbox")).toBeNull();
    expect(within(list).queryByRole("button", { name: /安装|卸载|更多操作/ })).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "查看技能 测试技能 详情" }));
    const detail = screen.getByRole("dialog", { name: "技能详情：测试技能" });
    expect(within(detail).queryByRole("checkbox")).toBeNull();
    expect(within(detail).getByRole("button", { name: "卸载技能" })).toBeEnabled();
  });

  it("连接器页面支持无会话启停，继续调用原持久化接口", async () => {
    render(<ConnectorsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看详情 测试连接器" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "停用 MCP 服务 测试连接器" }));
    await waitFor(() => expect(api.mcpToggle).toHaveBeenCalledWith(undefined, "review", false));
    expect(useSessionStore.getState().sessionId).toBeNull();
  });

  it("停用已落盘但会话未确认时保留告警，可原样重试停用", async () => {
    api.mcpToggle.mockResolvedValueOnce({ persisted: true, appliedLive: false,
      warnings: ["新工具调用已阻止，仍有会话未确认卸载"] });
    api.mcpList.mockResolvedValueOnce([connector]).mockResolvedValue([{ ...connector, enabled: false }]);
    render(<ConnectorsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看详情 测试连接器" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "停用 MCP 服务 测试连接器" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("仍有会话未确认卸载");
    const retry = screen.getByRole("button", { name: "重试切换" });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(screen.getByRole("checkbox", { name: "启用 MCP 服务 测试连接器" })).not.toBeChecked();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(api.mcpToggle).toHaveBeenCalledTimes(2);
    expect(api.mcpToggle).toHaveBeenLastCalledWith(undefined, "review", false);
  });

  it("启用已落盘但会话未确认时保留告警，可原样重试启用", async () => {
    api.mcpToggle.mockResolvedValueOnce({ persisted: true, appliedLive: false,
      warnings: ["启用状态已保存，仍有会话未确认恢复"] });
    api.mcpList.mockResolvedValueOnce([{ ...connector, enabled: false }]).mockResolvedValue([connector]);
    render(<ConnectorsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看详情 测试连接器" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "启用 MCP 服务 测试连接器" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("仍有会话未确认恢复");
    const retry = screen.getByRole("button", { name: "重试切换" });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(screen.getByRole("checkbox", { name: "停用 MCP 服务 测试连接器" })).toBeChecked();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(api.mcpToggle).toHaveBeenCalledTimes(2);
    expect(api.mcpToggle).toHaveBeenLastCalledWith(undefined, "review", true);
  });

  it("待启动的连接器不会被显示为零工具故障，地址收进详情后仍可搜索", async () => {
    render(<ConnectorsTab pills={null} />);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索连接器" }), { target: { value: "review-tool" } });
    const name = await screen.findByText("测试连接器");
    expect(screen.getByText("待任务启动")).toBeInTheDocument();
    expect(screen.queryByText("0 个工具")).toBeNull();
    expect(screen.queryByText("review-tool")).toBeNull();
    fireEvent.click(name);
    expect(screen.getByText("review-tool")).toBeInTheDocument();
    expect(screen.getByText("启动任务后将连接服务并获取工具")).toBeInTheDocument();
  });

  it("连接器固定紧凑列表，忽略旧卡片偏好并保留展开详情和控件", async () => {
    localStorage.setItem("echo.resource-view.connectors", "cards");
    const view = render(<ConnectorsTab pills={null} />);
    const name = await screen.findByText("测试连接器");
    const list = screen.getByRole("list", { name: "已配置连接器" });
    expect(list).toHaveAttribute("data-view", "list");
    expect(list).toHaveAttribute("data-layout", "compact");
    expect(screen.queryByText("已启用，启动任务后连接")).toBeNull();
    fireEvent.click(name);
    const main = name.closest("button")!;
    const details = document.getElementById(main.getAttribute("aria-controls")!);
    expect(details).toHaveTextContent("review-tool");
    const toggle = screen.getByRole("checkbox", { name: "停用 MCP 服务 测试连接器" });

    expect(screen.queryByRole("button", { name: "卡片视图" })).toBeNull();
    expect(screen.queryByRole("button", { name: "列表视图" })).toBeNull();
    expect(list).toHaveAttribute("data-view", "list");
    expect(main).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(main.getAttribute("aria-controls")!)).toBe(details);
    expect(screen.getByRole("checkbox", { name: "停用 MCP 服务 测试连接器" })).toBe(toggle);
    expect(api.mcpToggle).not.toHaveBeenCalled();

    view.unmount();
    render(<ConnectorsTab pills={null} />);
    await screen.findByText("测试连接器");
    expect(screen.getByRole("list", { name: "已配置连接器" })).toHaveAttribute("data-view", "list");
  });

  it("配置入口保留已有内容，拒绝无效 JSON，保存后可回到连接器列表", async () => {
    render(<ConnectorsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑配置" }));
    const input = await screen.findByRole("textbox", { name: "MCP 配置内容" });
    expect(input).toHaveValue('{"mcpServers":{"existing":{}}}');
    fireEvent.change(input, { target: { value: "{" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无效的 JSON");
    expect(api.mcpConfigSave).not.toHaveBeenCalled();
    const content = '{"mcpServers":{"configured":{"command":"review"}}}';
    fireEvent.change(input, { target: { value: content } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.mcpConfigSave).toHaveBeenCalledWith(content, undefined));
    await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "返回连接器列表" }));
    expect(await screen.findByRole("region", { name: "已配置连接器" })).toBeInTheDocument();
  });

  it("读取配置失败时无法用空配置覆盖原文件，重试后才允许编辑", async () => {
    api.mcpConfigRead.mockRejectedValueOnce(new Error("原配置暂不可读"));
    render(<ConnectorsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑配置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("原配置暂不可读");
    expect(screen.queryByRole("textbox", { name: "MCP 配置内容" })).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(api.mcpConfigSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("textbox", { name: "MCP 配置内容" })).toHaveValue('{"mcpServers":{"existing":{}}}');
  });

  it("保存失败保留配置草稿，取消时确认后可继续编辑", async () => {
    api.mcpConfigSave.mockRejectedValueOnce(new Error("文件不可写"));
    render(<ConnectorsTab pills={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑配置" }));
    const input = await screen.findByRole("textbox", { name: "MCP 配置内容" });
    const draft = '{"mcpServers":{"draft":{}}}';
    fireEvent.change(input, { target: { value: draft } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("文件不可写");
    expect(input).toHaveValue(draft);
    fireEvent.click(screen.getByRole("button", { name: "返回连接器列表" }));
    const confirmation = await screen.findByRole("alertdialog", { name: "舍弃未保存的修改？" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "取消" }));
    expect(input).toHaveValue(draft);
  });
});
