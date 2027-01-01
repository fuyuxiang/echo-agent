import { act } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { captureTeamProjectOperation, projectCollaborationCapabilities, projectConnectionIssue, teamProjectRequest, teamProjectUpload, teamSubmitDelivery } from "../team-project-client";
import { isProjectChatDeliveryUncertain } from "../project-conversation";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("@/lib/org-client", () => ({ orgSession: vi.fn() }));
beforeEach(() => {
 vi.clearAllMocks();
 vi.mocked(invoke).mockReset().mockResolvedValue({});
 useOrgSessionStore.setState({ session: { loggedIn: true, accountGeneration: 7, serverUrl: "https://org.example", user: { id: "a", username: "a", displayName: "A", role: "member", clearance: 0 } }, boundaryRevision: 1 });
});
it("binds requests and uploads to the native account generation captured before an operation", async () => {
 const operation = captureTeamProjectOperation();
 await teamProjectRequest("snapshot", "project", undefined, undefined, operation);
 vi.mocked(invoke).mockResolvedValueOnce({version:6,projectEchoMainOnly:true});
 await teamProjectUpload("project", "/authorized/file.md", undefined, operation);
 expect(invoke).toHaveBeenCalledWith("org_project_request", expect.objectContaining({ expectedGeneration: 7 }));
 expect(invoke).toHaveBeenCalledWith("org_project_upload", expect.objectContaining({ expectedGeneration: 7 }));
});
it("rejects an old multi-step operation before sending any request under a new identity", () => {
 const operation = captureTeamProjectOperation();
 act(() => useOrgSessionStore.getState().clearSession());
 expect(() => teamProjectUpload("project", "/authorized/file.md", undefined, operation)).toThrow("组织身份或权限已变化");
 expect(invoke).not.toHaveBeenCalled();
});
it.each([
  ["connection","HTTP 502: unauthorized","connection",true],
  ["unknown","organization response exceeds the response safety limit","connection",true],
  ["rejected","invalid request",undefined,false],
  ["forbidden","403 无权操作",undefined,false],
  ["access","已失去项目成员权限","access",false],
] as const)("保留原生项目失败类型与提交状态 · %s",async (kind,message,issue,uncertain) => {
  vi.mocked(invoke).mockRejectedValueOnce({kind,message});
  const error = await teamProjectRequest("sendConversationMessage","p").catch(error => error);
  expect(error).toMatchObject({kind,message});
  expect(projectConnectionIssue(error)).toBe(issue);
  expect(isProjectChatDeliveryUncertain(error)).toBe(uncertain);
});

it("submits the exact previewed file version for private review with the captured account", async () => {
 const body = { expectedRevision: 3, expectedFileRevision: "a".repeat(64), clientRequestId: "submission-receipt" };
 const receipt = { delivery: { id: "delivery", status: "submitted", version: 1 }, revision: 4 };
 vi.mocked(invoke).mockResolvedValueOnce(receipt);

 await expect(teamSubmitDelivery("project", "task", "/authorized/file.md", body, captureTeamProjectOperation())).resolves.toEqual(receipt);
 expect(invoke).toHaveBeenCalledExactlyOnceWith("org_project_submit_delivery", {
  request: { projectId: "project", taskId: "task", filePath: "/authorized/file.md", ...body },
  expectedGeneration: 7,
 });
});

it("falls back to a working original project API when an old router treats capabilities as a project ID", async () => {
 vi.mocked(invoke).mockRejectedValueOnce(new Error("项目不存在或已失去成员权限")).mockResolvedValueOnce([]);
 await expect(projectCollaborationCapabilities()).resolves.toEqual({version:1,memberSearch:false,memberRoles:false,idempotentCreate:false});
 expect(invoke).toHaveBeenLastCalledWith("org_project_request",expect.objectContaining({action:"list",expectedGeneration:7}));
});
it("accepts an explicit task file capability independently of analysis permissions", async () => {
 vi.mocked(invoke).mockResolvedValueOnce({version:6,projectTaskChatFiles:true})
   .mockResolvedValueOnce({version:6,projectTaskChatFiles:1,projectEchoAnalysis:true});
 expect(await projectCollaborationCapabilities()).toHaveProperty("projectTaskChatFiles",true);
 expect(await projectCollaborationCapabilities()).not.toHaveProperty("projectTaskChatFiles");
});
it("only accepts explicit main-only guarantees and ignores legacy services", async () => {
 const basic = {version: 6, memberSearch: false, memberRoles: false, idempotentCreate: false};
 const enabled = { ...basic, documentPlanVersion:1, projectEchoAnalysis: true, projectEchoDocuments: true, projectEchoMainOnly:true, projectDocumentStates:true, projectEchoRevision: 42 };
 vi.mocked(invoke).mockResolvedValueOnce(enabled).mockResolvedValueOnce({
   ...basic, documentPlanVersion:"1", projectEchoAnalysis: "true", projectEchoDocuments: 1, projectEchoMainOnly:"true", projectEchoVision: "vision", projectEchoOcrFallback: "https://host/private?key",
 });
 await expect(projectCollaborationCapabilities()).resolves.toEqual(enabled);
 await expect(projectCollaborationCapabilities()).resolves.toEqual(basic);
});
it.each([undefined, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("does not accept an invalid Echo revision %s", async projectEchoRevision => {
 vi.mocked(invoke).mockResolvedValueOnce({ version:6, projectEchoAnalysis:true, projectEchoRevision });
 expect(await projectCollaborationCapabilities()).not.toHaveProperty("projectEchoRevision");
});
it("reports an unsupported service in user terms and never attempts a write during capability detection", async () => {
 vi.mocked(invoke).mockRejectedValueOnce(new Error("接口不存在")).mockRejectedValueOnce(new Error("接口不存在"));
 await expect(projectCollaborationCapabilities()).rejects.toThrow("个人项目仍可正常使用");
 expect(vi.mocked(invoke).mock.calls.map(([,args])=>(args as {action:string}).action)).toEqual(["capabilities","list"]);
});

it("rejects project indexing on older services before sending bytes", async () => {
 vi.mocked(invoke).mockResolvedValueOnce({version:6,projectEchoVision:"vision"});
 await expect(teamProjectUpload("project","/private.docx")).rejects.toThrow(/升级/);
 expect(invoke).toHaveBeenCalledTimes(1);
});
