import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectMaterials } from "../ProjectMaterials";
import { filesystemPickFiles, openLocalPath, projectAssetsImport, projectAssetsUse } from "@/lib/agent-client";
import { teamProjectUpload, type SharedAsset, type TeamProjectSnapshot } from "@/lib/team-project-client";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";

vi.mock("@/lib/agent-client", () => ({
  filesystemPickFiles: vi.fn(), openLocalPath: vi.fn(), projectAssetsImport: vi.fn(), projectAssetsUse: vi.fn(),
  projectsSave: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/team-project-client", async original => ({
  ...await original<object>(), teamProjectUpload: vi.fn(),
}));

const project: ProjectMeta = {
  id: "p", name: "投标文件", createdAt: "2026-01-02", cwd: "/project", connectors: [], experts: [],
  skills: [], plans: [], tasks: [], assets: [], members: [], conversations: [], sharedProjects: { account: "team" },
};
const shared: SharedAsset = {
  id: "doc", title: "报价.xlsx", familyId: "series", version: 3, updatedAt: Date.now(), currentDocumentId: "doc",
  status: "ready", ftsStatus: "ready", byteSize: 20,
};
const copy = {
  name: "报价.xlsx", kind: "file" as const, path: "/local/报价.xlsx", sizeBytes: 24,
  updatedAt: "2026-01-01", fileRevision: "expected",
};
function setup(p: ProjectMeta, remote = false) {
  const snapshot: TeamProjectSnapshot | null = remote ? {
    id: "team", name: p.name, role: "admin", tasks: [], members: [], decisions: [], events: [], assets: [shared],
    goal: "", ownerId: "owner", scopeId: "", revision: 1, updatedAt: Date.now(),
  } : null;
  const workspace = { key: "test", snapshot, error: "", loading: false, refresh: vi.fn(), mutate: vi.fn() } satisfies ProjectWorkspace;
  useProjectsStore.setState({ projects: [p], persistError: null, persisting: false });
  const settings = vi.fn();
  const props = { project: p, sharedId: remote ? "team" : undefined, workspace, account: "account", selectedAssetIds: [], onWorkspaceSettings: settings };
  const view = render(<ProjectMaterials {...props} />);
  return { workspace, settings, props, view };
}
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  useOrgSessionStore.setState({ boundaryRevision: 1, session: { loggedIn: true, accountId: "account", accountGeneration: 1,
    serverUrl: "https://example.test", user: { id: "owner", username: "owner", displayName: "项目经理", role: "member", clearance: 0 } } });
  vi.mocked(filesystemPickFiles).mockResolvedValue(["/folder/报价.xlsx"]);
  vi.mocked(projectAssetsImport).mockResolvedValue([copy]);
  vi.mocked(projectAssetsUse).mockResolvedValue([copy.path]);
  vi.mocked(teamProjectUpload).mockResolvedValue({ docId: "new", familyId: "series", status: "ready" });
});

it("工作文件只打开项目已有目录，目录关联复用项目设置", async () => {
  const { settings } = setup(project);
  fireEvent.click(screen.getByRole("button", { name: "工作文件" }));
  expect(openLocalPath).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开目录" }));
  await waitFor(() => expect(openLocalPath).toHaveBeenCalledWith("/project"));
  fireEvent.click(screen.getByRole("button", { name: "更换目录" }));
  expect(settings).toHaveBeenCalledOnce();
});

it("团队选择文件后须确认，取消不导入也不上传", async () => {
  setup(project, true);
  fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
  const dialog = within(await screen.findByRole("dialog", { name: "共享 1 份资料到项目？" }));
  expect(dialog.getByText("报价.xlsx")).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "添加资料" })).toBeEnabled());
  expect(projectAssetsImport).not.toHaveBeenCalled();
  expect(teamProjectUpload).not.toHaveBeenCalled();
});

it("上传新版前核对已导入副本，保留服务端版本约束", async () => {
  setup(project, true);
  fireEvent.click(screen.getByRole("button", { name: "报价.xlsx 更多操作" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "更新版本" }));
  const dialog = within(await screen.findByRole("dialog", { name: "更新「报价.xlsx」的共享版本？" }));
  expect(dialog.getByText(/当前版本为 v3/)).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: "上传新版本" }));
  await waitFor(() => expect(teamProjectUpload).toHaveBeenCalledWith("team", copy.path, shared, expect.objectContaining({ expectedGeneration: 1 })));
  expect(projectAssetsUse).toHaveBeenCalledWith("p", [copy.path], "share", { [copy.path]: copy.fileRevision });
  await waitFor(() => expect(useProjectsStore.getState().projects[0].assets[0]?.sharedAssets?.account?.documentId).toBe("new"));
});

it("本机副本发生变化时阻止共享", async () => {
  setup({ ...project, assets: [{ id: "local-doc", ...copy }] }, true);
  vi.mocked(projectAssetsUse).mockRejectedValueOnce(new Error("项目资料内容已变化"));
  fireEvent.click(within(screen.getByText(/仅自己可见/).closest("article")!).getByRole("button", { name: "报价.xlsx 更多操作" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "共享到项目" }));
  fireEvent.click(screen.getByRole("button", { name: "共享文件" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("内容已变化");
  expect(projectAssetsUse).toHaveBeenCalledWith("p", [copy.path], "share", { [copy.path]: copy.fileRevision });
  expect(teamProjectUpload).not.toHaveBeenCalled();
});

it("只根据任务关联的输入文件修订提示成果可能需要更新，同名文件不产生影响", async () => {
  const p: ProjectMeta = {
    ...project, tasks: [{ id: "task", sessionId: "session", title: "核对报价", scope: "personal", source: "manual", status: "completed",
      inputResources: [{ id: "input", title: copy.name }], inputRevisions: { input: copy.fileRevision } }],
    assets: [{ id: "input", ...copy }, { id: "other", ...copy, path: "/other/报价.xlsx", fileRevision: "different" },
      { id: "result", name: "投标.md", kind: "file", purpose: "output", sourceSessionId: "session", path: "/local/投标.md" }],
  };
  const { props, view } = setup(p);
  fireEvent.click(screen.getByRole("tab", { name: /任务成果/ }));
  expect(screen.getByText("来源任务 · 核对报价")).toBeVisible();
  expect(screen.queryByText(/成果可能需要更新/)).toBeNull();
  expect(projectAssetsUse).not.toHaveBeenCalled();
  const preview = vi.fn();
  view.rerender(<ProjectMaterials {...props} onPreview={preview} project={{ ...p, assets: p.assets.map(a => a.id === "input" ? { ...a, fileRevision: "new" } : a) }} />);
  fireEvent.click(screen.getByText("需核对输入资料（1）"));
  expect(screen.getByText(/成果可能需要更新/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "查看新版「报价.xlsx」" }));
  expect(preview).toHaveBeenCalledWith({ asset: expect.objectContaining({ local: expect.objectContaining({ id: "input", fileRevision: "new" }) }) });
});

it("共享确认期间权限被收回时取消实际导入和上传", async () => {
  const { props, view, workspace } = setup(project, true);
  fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
  await screen.findByRole("dialog", { name: "共享 1 份资料到项目？" });
  view.rerender(<ProjectMaterials {...props} workspace={{ ...workspace, snapshot: { ...workspace.snapshot!, role: "viewer" } }} />);
  fireEvent.click(screen.getByRole("button", { name: "确认共享" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("共享权限已变化");
  expect(projectAssetsImport).not.toHaveBeenCalled();
  expect(teamProjectUpload).not.toHaveBeenCalled();
});

it("明确标记新旧团队文件，旧版保留独立打开入口", async () => {
  setup({ ...project, assets: [{ id: "local-doc", ...copy, sharedAssets: { account: {
    documentId: "previous", familyId: shared.familyId, projectId: "team",
  } } }] }, true);
  expect(screen.getByText(/本机副本为旧版/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "报价.xlsx 更多操作" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "打开本机旧版" }));
  await waitFor(() => expect(openLocalPath).toHaveBeenCalledWith(copy.path));
});

it("本机项目收起群文件，团队按来源和权限展示三类文件并可重新索引", async () => {
  const { props, view } = setup(project, false);
  expect(screen.queryByRole("tab", { name: /群聊文件/ })).toBeNull();
  view.unmount();
  const team = setup(props.project, true);
  const snapshot = team.workspace.snapshot!;
  snapshot.role = "collaborator";
  snapshot.assets = [{ ...shared, indexStatus:"failed", canReindex:true, chatSource:{ messageId:"src",fileId:"f",revision:1 } }];
  snapshot.tasks = [{ id:"job", title:"评审", description:"", acceptance:"", status:"review", assigneeId:null, assigneeName:null, revision:1, updatedAt:1,
    deliveries: ["other","owner"].map((submitterId,i)=>({id:"d"+i,title:submitterId+".pdf",submitterId,version:i+1,submittedAt:1,status:"submitted",byteSize:34})) }];
  const locate = vi.fn();
  team.view.rerender(<ProjectMaterials {...team.props} actorId="owner" mainOnly onLocate={locate}/>);
  expect(screen.getAllByRole("tab")).toHaveLength(3);
  expect(screen.getByText(/索引失败/)).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"定位原消息"}));
  expect(locate).toHaveBeenCalledWith("src");
  fireEvent.click(screen.getByRole("button",{name:"报价.xlsx 更多操作"}));
  fireEvent.click(await screen.findByRole("menuitem",{name:"重新索引"}));
  await waitFor(()=>expect(team.workspace.mutate).toHaveBeenCalledWith("reindexProjectAsset",{version:3},"doc"));
  fireEvent.click(screen.getByRole("tab",{name:/任务成果/}));
  expect(screen.getByText("owner.pdf")).toBeVisible();
  expect(screen.queryByText("other.pdf")).toBeNull();
});

it("不同页签分别保留筛选和滚动位置，退出授权后立刻收起旧团队条目",()=>{
  const {view,props,workspace}=setup(project,true);
  const search=()=>screen.getByRole("searchbox");
  const list=()=>screen.getByRole("tabpanel").querySelector(".project-files-list")!;
  fireEvent.change(search(),{target:{value:"报价"}});
  list().scrollTop=115;
  fireEvent.click(screen.getByRole("tab",{name:/任务成果/}));
  expect(search()).toHaveValue("");
  fireEvent.change(search(),{target:{value:"复盘"}});
  fireEvent.keyDown(screen.getByRole("tab",{name:/任务成果/}),{key:"Home"});
  expect(search()).toHaveValue("报价");
  expect(list().scrollTop).toBe(115);
  view.rerender(<ProjectMaterials {...props} workspace={{...workspace,snapshot:null,error:"无权访问"}}/>);
  expect(screen.queryByText("报价.xlsx")).toBeNull();
  expect(screen.getByText("无权访问")).toBeVisible();
});
