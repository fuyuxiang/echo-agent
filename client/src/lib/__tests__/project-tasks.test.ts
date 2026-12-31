import { describe, expect, it } from "vitest";
import { projectTaskRows, projectAssetRows, unifyProjectTasks } from "../project-tasks";
import { projectTaskState } from "../project-workspace-model";
import type { ProjectMeta } from "@/stores/projects-store";
import type { TeamProjectSnapshot } from "../team-project-client";
const project: ProjectMeta = { id:"p",name:"历史项目",createdAt:"2026-01-01",tasks:[{id:"t",title:"旧任务",source:"manual",scope:"personal",status:"paused",sessionId:"s"}],conversations:[{sessionId:"s",title:"原会话",createdAt:"2026-01-01"},{sessionId:"old",title:"独立会话",createdAt:"2026-01-02",archived:true}],assets:[],plans:[],experts:[],skills:[],connectors:[],members:[] };
const remote = { id:"r",title:"服务器当前标题",status:"review",description:"当前说明",acceptance:"验收",assigneeId:"a",assigneeName:"A",revision:3,updatedAt:100 } as const;
const snapshot: TeamProjectSnapshot = {id:"shared",name:"项目",goal:"",scopeId:"scope",ownerId:"a",role:"admin",revision:2,updatedAt:100,tasks:[remote],assets:[],runs:[],events:[],members:[],decisions:[]};
describe("one task per project session", () => {
 it("preserves the original history and all legacy task fields with idempotent session migration", () => {
  const tasks=unifyProjectTasks(project.tasks,project.conversations);
  expect(tasks).toHaveLength(2);expect(tasks[0]).toEqual(project.tasks[0]);
  expect(tasks[1]).toMatchObject({sessionId:"old",source:"conversation",sessionArchived:true,title:"独立会话"});
  expect(unifyProjectTasks(tasks,project.conversations)).toEqual(tasks);
  expect(project.conversations).toHaveLength(2);
 });
 it("preserves colliding task ids instead of losing the history entry",()=>{
  const tasks=unifyProjectTasks([{...project.tasks[0],id:"session:old"}],project.conversations);
  expect(new Set(tasks.map(t=>t.id)).size).toBe(tasks.length);expect(tasks.some(t=>t.sessionId==="old")).toBe(true);
 });
 it("shows the remote task exactly once and uses its authoritative title and state",()=>{
  const linked={...project,tasks:[{...project.tasks[0],sharedTasks:{account:{projectId:"shared",taskId:"r"}}}]};
  const rows=projectTaskRows(linked,snapshot,"account");
  expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({title:remote.title,remote,sessionId:"s",private:false});
  expect(rows[1].private).toBe(true);
  expect(projectTaskRows(linked,null,"account",{},"a","shared")[0]).toMatchObject({remoteId:"r",private:false});
 });
 it("merges the current member's run with a historical local session without revealing another member's session",()=>{
  const state={...snapshot,runs:[{id:"run",taskId:"r",actorId:"a",sessionId:"s",status:"completed" as const,summary:"report",modelId:null,expertName:null,expertVersion:null,updatedAt:100}]};
  expect(projectTaskRows(project,state,"account",{},"a")).toHaveLength(2);
  const foreign=projectTaskRows(project,state,"other",{},"b");expect(foreign).toHaveLength(3);expect(foreign[2].sessionId).toBeUndefined();
 });
 it("keeps the active local claim on its one shared task before the first run is registered", () => {
  const originShared = {account:"account",projectId:"shared",taskId:"r"};
  const activeExecution = {sessionId:"claim",actorId:"a",expiresAt:Date.now()+60_000};
  const state = {...snapshot,tasks:[{...remote,status:"in_progress" as const,executionBusy:true,activeExecution}]};
  const data = {...project,tasks:[],conversations:[{sessionId:"claim",title:"启动",createdAt:"2026-01-01",originShared}]};
  expect(projectTaskRows(data,state,"account",{},"a")).toMatchObject([{sessionId:"claim",remoteId:"r",private:false}]);
  expect(projectTaskRows(data,state,"account",{},"b")[0].sessionId).toBeUndefined();
  expect(projectTaskRows({...data,conversations:[]},state,"account",{},"a")[0].sessionId).toBeUndefined();
 });
 it("releases an expired assignment for a new claim without overriding current local work", () => {
  const task = {...remote,assignmentId:"batch",status:"in_progress" as const};
  const run = {id:"expired",taskId:"r",actorId:"a",sessionId:"previous",status:"running" as const,
    executionExpired:true,summary:"",modelId:null,expertName:null,expertVersion:null,updatedAt:100};
  const state = {...snapshot,executionLeases:true,tasks:[task],runs:[run]};
  const rows = (data: TeamProjectSnapshot) => projectTaskRows(project,data,"account",{},"a").find(row=>row.remoteId==="r")!;
  expect(projectTaskState(rows(state))).toBe("unknown");
  expect(projectTaskState(rows({...state,runs:[]}))).toBe("unknown");
  expect(projectTaskState(rows(state),{sessionId:"previous",status:"working"} as import("../types").SessionSummary)).toBe("running");
  expect(projectTaskState(rows({...state,tasks:[{...task,executionBusy:true}]}))).toBe("running");
  expect(projectTaskState(rows({...state,executionLeases:false}))).toBe("running");
 });
 it("does not unlock a pending shared creation or reuse another account's task link",()=>{
  const linked={...project,tasks:[{...project.tasks[0],sharedTasks:{account:{projectId:"shared",requestId:"key"}}}]};
  expect(projectTaskRows(linked,null,"account",{},"a","shared")[0].private).toBe(false);
  expect(projectTaskRows(linked,null,"other",{},"b","shared")[0].private).toBe(true);
 });
 it("keeps the restored execution ID on its one shared row and leaves a same-name personal task alone", () => {
  const originShared = { account: "account", projectId: "shared", taskId: "r" };
  const run = { id: "run", taskId: "r", actorId: "a", sessionId: "old-run", status: "completed" as const, summary: "", modelId: null, expertName: null, expertVersion: null, updatedAt: 100 };
  const data = { ...project, tasks: [], conversations: [
    { sessionId: "personal", title: remote.title, createdAt: "2026-01-01" },
    { sessionId: "restored", title: "改名后", createdAt: "2026-01-01", originShared },
  ] };
  const state = { ...snapshot, runs: [run] };
  const rows = projectTaskRows(data, state, "account", {}, "a");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ sessionId: "personal", private: true });
  expect(rows[1]).toMatchObject({ sessionId: "restored", title: remote.title, remote, private: false });
  const published = { ...data, tasks: [{ ...project.tasks[0], sessionId: "personal", sharedTasks: { account: originShared } }] };
  expect(projectTaskRows(published, state, "account", {}, "a")).toMatchObject([
    { sessionId: "restored", local: { sessionId: "personal" }, remote, private: false },
  ]);
  const copies = { ...data, conversations: [...data.conversations, { ...data.conversations[1], sessionId: "copy" }] };
  expect(projectTaskRows(copies, state, "account", {}, "a")[1].sessionId).toBe(run.sessionId);
  expect(projectTaskRows(data, state, "other", {}, "b").some(row => row.sessionId === "restored")).toBe(false);
  expect(projectTaskRows(data, { ...state, id: "other" }, "account", {}, "a").some(row => row.sessionId === "restored")).toBe(false);
 });
 it("merges a local document with the latest shared version without guessing by filename",()=>{
  const asset={id:"doc2",familyId:"family",title:"需求.md",version:2,status:"ready",ftsStatus:"ready",byteSize:12,currentDocumentId:"doc2",updatedAt:100};
  const local={...project,assets:[{id:"file",name:"需求.md",kind:"file" as const,sharedAssets:{account:{projectId:"shared",documentId:"doc1",familyId:"family"}}},{id:"private",name:"需求.md",kind:"file" as const}]};
  const rows=projectAssetRows(local,{...snapshot,assets:[asset]},"account");expect(rows).toHaveLength(2);expect(rows[0].remote).toEqual(asset);expect(rows[1].remote).toBeUndefined();
 });

 it("keeps organization runs and copied documents in their owning account and project", () => {
  const origin = { account: "account", projectId: "shared" };
  const run = { id: "run", taskId: "r", actorId: "a", sessionId: "org-run", status: "completed" as const, summary: "", modelId: null, expertName: null, expertVersion: null, updatedAt: 100 };
  const linked = {
   ...project,
   conversations: [...project.conversations, { sessionId: run.sessionId, title: "组织执行", createdAt: "2026-01-01", originShared: { ...origin, taskId: "r" } }],
   assets: [{ id: "copy", name: "组织资料", kind: "file" as const, originShared: origin }, { id: "local", name: "本机资料", kind: "file" as const }],
  };
  const current = projectTaskRows(linked, { ...snapshot, runs: [run] }, "account", {}, "a");
  expect(current.filter(row => row.remoteId === "r")).toEqual([expect.objectContaining({ sessionId: run.sessionId })]);
  expect(projectTaskRows(linked, { ...snapshot, runs: [run] }, "other", {}, "b").some(row => row.sessionId === run.sessionId)).toBe(false);
  expect(projectAssetRows(linked, null, "account", {}, "shared").map(row => row.id)).toEqual(["copy", "local"]);
  expect(projectAssetRows(linked, null, "account", {}, "other-project").map(row => row.id)).toEqual(["local"]);
  expect(projectAssetRows(linked, null, "other", {}, "shared").map(row => row.id)).toEqual(["local"]);
 });
});
it("keeps earlier local file versions under the same shared material",()=>{
 const link={projectId:"shared",documentId:"doc1",familyId:"family"};
 const local={...project,assets:[{id:"old",name:"old.md",path:"/old.md",kind:"file" as const,sharedAssets:{account:link}},{id:"new",name:"new.md",path:"/new.md",kind:"file" as const,sharedAssets:{account:{...link,documentId:"doc2"}}}]};
 const asset={id:"doc2",familyId:"family",title:"需求.md",version:2,status:"ready",ftsStatus:"ready",byteSize:12,currentDocumentId:"doc2",updatedAt:100};
 const rows=projectAssetRows(local,{...snapshot,assets:[asset]},"account");expect(rows).toHaveLength(1);expect(rows[0].local?.path).toBe("/new.md");expect(rows[0].previousLocals?.[0].path).toBe("/old.md");expect(local.assets).toHaveLength(2);
});
