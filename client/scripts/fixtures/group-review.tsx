import "../../src/styles/index.css";
// Isolated browser fixture; only production group components are rendered.
import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "../../src/components/ThemeProvider";
import { GroupChat } from "../../src/features/groups/GroupChat";
import { Sidebar } from "../../src/components/Sidebar";
import { useGroupEvents, useGroupStore } from "../../src/features/groups/group-store";
import { usePermissionStore } from "../../src/stores/permission-store";
import type { Group, TeamTemplate } from "../../src/features/groups/group-client";
import { groupRequests, groupPublicSeq } from "../../src/features/groups/group-presentation";
import { latestGroupRequestId } from "../../src/features/groups/group-client";

const theme = new URLSearchParams(location.search).get("theme") ?? "light";
localStorage.setItem("echoagent.theme", theme);
document.documentElement.dataset.theme = theme;
import { GroupActionsHost } from "../../src/features/groups/GroupActions";

const callbacks = new Map<number, (event: unknown) => void>(), listeners = new Map<number, string>();
let counter = 0;
const groupId = "project-collaboration";
const models = [{ id: "local/mock", label: "本地验收模型" }];
const seed: Group = {
  id: groupId, localProjectId: "review-project", name: "需求交付协作组",
  goal: "核对审批边界并整理可复核的交付资料", cwd: "/review/团队工作区",
  sourceSessionId: null, sourceTeamId: null, coordinatorId: "coordinator",
  members: ["协调员", "代码专家", "文档助手"].map((name, index) => ({
    id: index ? `expert-${index}` : "coordinator", name, expert: index ? name : null,
    role: index ? `${name}负责专业分析和交付` : "组织协作", modelId: models[0].id,
    sessionId: null, discussionSessionId: null, generation: 0,
  })),
  messages: [], works: [], decisions: [], archived: false, pinned: false, paused: false,
  revision: 1, updatedAt: 1,
};
const groups: Group[] = JSON.parse(sessionStorage.getItem("group-review") ?? JSON.stringify([seed]));
const templates: TeamTemplate[] = JSON.parse(sessionStorage.getItem("group-review-templates") ?? "[]");
let failNextSend = false;
const cleanupReceipts = new Map<string, {groupId:string;sessionIds:string[]}>();
const publicBodies = new Map<string, string>();
for (const group of groups) for (const message of group.messages) publicBodies.set(message.id, JSON.stringify([message.text,message.attachments]));
const presentation = (group: Group, preview = false): Group => {
  const projected = {...structuredClone(group),requests:groupRequests(group),publicSeq:groupPublicSeq(group),latestRequestId:latestGroupRequestId(group)};
  if (preview) projected.messages = projected.messages.filter(message => ["user","assistant"].includes(message.kind) && (message.text.trim() || message.attachments.length)).slice(-1);
  return projected;
};
const changed = (group: Group) => {
  let revision = groupPublicSeq(group);
  for (const message of group.messages) {
    const body = JSON.stringify([message.text,message.attachments]);
    if (["user","assistant"].includes(message.kind) && (message.text.trim() || message.attachments.length) && publicBodies.get(message.id) !== body) message.publicRevision = ++revision;
    publicBodies.set(message.id,body);
  }
  group.revision++; group.updatedAt = Date.now();
  sessionStorage.setItem("group-review", JSON.stringify(groups));
  for (const [id, event] of listeners) if (event === "group://changed") callbacks.get(id)?.({ payload: { groupId: group.id } });
};
const experts = ["业务分析师", "代码专家", "文档助手"].map(name => ({ name, scope: "user", path: `/review/agents/${name}.md`, raw: "", description: `${name}负责专业分析和交付`, modelTags: [] }));
Object.assign(window, { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} }, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
  transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++counter, callback); return counter; },
  unregisterCallback: (id: number) => callbacks.delete(id),
  invoke: async (command: string, args: any = {}) => {
    if (command === "plugin:event|listen") { listeners.set(args.handler, args.event); return args.handler; }
    if (command === "plugin:event|unlisten") { listeners.delete(args.eventId); return; }
    if (command === "agents_list") return experts;
    if (command === "group_list") return groups.map(group => presentation(group,true));
    if (command === "group_cleanup_pending") return [...cleanupReceipts.values()];
    if (command === "group_cleanup_ack") { cleanupReceipts.delete(args.groupId); return; }
    if (command === "group_team_save") {
      const group = groups.find(group => group.id === args.groupId)!;
      const previous = templates.find(template => template.name === args.name);
      const template: TeamTemplate = { id: previous?.id ?? crypto.randomUUID(), name: args.name, description: group.goal, source: "常用团队", members: group.members.filter(member => member.expert && !member.removed).map(member => ({name: member.name, role: member.role, modelId: member.modelId})), coordinatorName: null, coordinatorRole: "组织协作、汇总交付", defaultModelId: "local/mock" };
      if (previous) templates.splice(templates.indexOf(previous), 1, template); else templates.push(template); sessionStorage.setItem("group-review-templates", JSON.stringify(templates)); return template;
    }
    if (command === "group_member_change") {
      const group = groups.find(group => group.id === args.groupId)!;
      if (args.action === "add") group.members.push({id:crypto.randomUUID(), name:args.expert, expert:args.expert, role:`${args.expert}负责专业分析和交付`, modelId:"local/mock", sessionId:null, discussionSessionId:null, generation:0});
      const member = group.members.find(member => member.id === args.memberId);
      if (member && args.action === "remove") member.removed = true;
      if (member && ["refresh", "clear_memory"].includes(args.action)) { member.sessionId = null; member.discussionSessionId = null; if (args.action === "clear_memory") member.generation++; }
      changed(group); return;
    }
    if (command === "group_decision") {
      const group = groups.find(group => group.id === args.groupId)!;
      const decision = group.decisions.find(decision => decision.id === args.decisionId);
      if (decision) decision.confirmed = true;
      else group.decisions.push({id:crypto.randomUUID(), text:args.text, messageId:args.messageId, confirmed:true});
      changed(group); return;
    }
    if (command === "group_metadata") {
      const group = groups.find(group => group.id === args.groupId)!;
      for (const key of ["name", "pinned", "archived"] as const) if (args[key] !== null && args[key] !== undefined) (group as any)[key] = args[key];
      changed(group); return;
    }
    if (command === "group_delete") {
      const index = groups.findIndex(group => group.id === args.groupId);
      cleanupReceipts.set(args.groupId,{groupId:args.groupId,sessionIds:[]});
      if (index >= 0) groups.splice(index, 1);
      sessionStorage.setItem("group-review", JSON.stringify(groups));
      return { sessionIds: [] };
    }
    if (command === "group_decision_change") {
      const group = groups.find(group => group.id === args.groupId)!;
      const decision = group.decisions.find(decision => decision.id === args.decisionId)!;
      if (args.action === "edit") { decision.history ??= []; decision.history.push({text:decision.text,changedAt:Date.now()}); decision.text=args.text; }
      if (args.action === "void") decision.voided=true;
      if (args.action === "restore") decision.voided=false;
      changed(group); return;
    }
    if (command === "group_snapshot") return presentation(groups.find(group => group.id === args.groupId)!);
    if (command === "group_send") {
      if (failNextSend) { failNextSend = false; throw new Error("隔离验收：暂时无法保存，请重试"); }
      const group = groups.find(group => group.id === args.groupId)!;
      if (group.messages.some(message => message.id === args.input.id)) return;
      const targets=args.input.memberIds.length ? args.input.memberIds : [group.coordinatorId];
      const roots=[...new Set(group.works.filter(work => !["completed","failed","cancelled","stopping","uncertain"].includes(work.status) && work.discussion === args.input.discussion && targets.includes(work.memberId)).map(work => work.rootId))];
      const quote=group.messages.find(message => message.id === args.input.replyTo);
      const quoteRoot=quote?.requestId ?? group.works.find(work => work.id === quote?.workId)?.rootId ?? (group.works.some(work => work.rootId === quote?.id) ? quote?.id : undefined);
      const requestId=args.input.newRequest ? undefined : args.input.requestId ?? (targets.length === 1 && roots.length === 1 && (!args.input.replyTo || quoteRoot === roots[0]) ? roots[0] : undefined);
      group.messages.push({ id: args.input.id, seq: group.messages.length + 1, kind: "user", text: args.input.text, createdAt: Date.now(), memberId: null, workId: null, replyTo: args.input.replyTo, attachments: args.input.attachments, toolCalls: [],requestId,sourceRequestId:args.input.sourceRequestId,sourceAttachmentPaths:args.input.sourceAttachmentPaths,memberIds:targets,requestOwnerId:requestId ? null : targets.length === 1 ? targets[0] : group.coordinatorId });
      if (!requestId) for (const memberId of targets) {
        const member = group.members.find(item => item.id === memberId)!;
        const sessionKey = args.input.discussion ? "discussionSessionId" : "sessionId";
        member[sessionKey] ??= crypto.randomUUID();
        group.works.push({ id: crypto.randomUUID(), rootId: args.input.id, parentId: null, continuationOf: null, memberId, prompt: args.input.text, status: "running", discussion: args.input.discussion, sessionId: member[sessionKey], output: "", error: null, createdAt: Date.now(), tokens: 0 });
      }
      changed(group); return;
    }
    if (command === "group_control") {
      const group = groups.find(group => group.id === args.groupId)!;
      if (args.action === "stop_request") { for(const work of group.works) if(work.rootId === args.workId && !["completed","failed","cancelled"].includes(work.status)) work.status="cancelled"; }
      if (args.action === "stop") { group.paused = !args.workId; for (const work of group.works) if ((!args.workId || work.id === args.workId) && !["completed", "failed", "cancelled"].includes(work.status)) work.status = "cancelled"; }
      if (args.action === "retry") {
        group.paused = false;
        const original = group.works.find(work => work.id === args.workId)!;
        if(original.status === "uncertain") original.status = "cancelled";
        const root = crypto.randomUUID();
        group.messages.push({id:root,seq:group.messages.length+1,kind:"user",text:`检查后继续：${original.prompt}`,createdAt:Date.now(),memberId:null,workId:null,replyTo:null,attachments:[],toolCalls:[],sourceRequestId:original.rootId,requestOwnerId:original.memberId});
        group.works.push({...original,id:crypto.randomUUID(),rootId:root,status:"running",error:null,output:"",createdAt:Date.now()});
      }
      if (args.action === "resume") { group.paused = false; group.archived = false; }
      if (args.action === "pause") group.paused = true;
      changed(group); return;
    }
    if (command === "group_settings") { const group = groups.find(group => group.id === args.groupId)!; Object.assign(group, args.input, { members: group.members.map(member => ({ ...member, ...args.input.members.find((item: any) => item.id === member.id) })) }); changed(group); return; }
    if (command === "agent_resolve_permission") return true;
    if (command === "agent_list_pending_interactions") return { permissions: [], questions: [], planApprovals: [], folderTrustRequests: [] };
    if (command === "automation_capability_status") return { supported: true, permissionMode: "ask", locked: false };
    if (command === "group_permission_mode_get" || command === "group_permission_mode_set") {
      const group = groups.find(group => group.id === args.groupId)!;
      if (command === "group_permission_mode_set") {
        const revision = group.permissionRevision ?? 0;
        if (args.expectedRevision != null && args.expectedRevision !== revision) throw new Error("专家团权限已变化，请重新确认");
        if ((group.permissionMode ?? "ask") !== args.mode) {
          group.permissionMode = args.mode;
          group.permissionRevision = revision + 1;
          changed(group);
        }
      }
      return { permissionMode:group.permissionMode ?? "ask", configuredPermissionMode:group.permissionMode ?? "ask", modeRevision:group.permissionRevision ?? 0, autoModeAvailable:true, alwaysApproveAvailable:true, locked:false, runtimeSyncState:"synced", runtimeAppliedMode:group.permissionMode ?? "ask", remainingPending:0 };
    }
    if (command === "permission_mode_get") return { permissionMode: "ask", locked: false };
    if (command === "plugin:dialog|open") return ["/review/需求说明.md"];
    if (command === "subagents_config_get") return { maxDepth: 1 };
    if (command === "path_stat") return { exists: true, kind: "file", absolute: args.path, path: args.path };
    if (command === "reveal_in_folder" || command === "open_path") return;
    if (command.includes("list") || command.includes("commands")) return [];
    return {};
  },
}, groupReview: {
  failSend: () => { failNextSend = true; },
  failExecution: () => {
    const group = groups.find(group => group.id === useGroupStore.getState().currentId)!;
    for (const work of group.works.filter(work => work.status === "running")) {work.status="failed";work.error="隔离验收：模型暂时不可用，已有记录保留";}
    changed(group);
  },
  complete: () => {
    const group = groups.find(group => group.id === useGroupStore.getState().currentId)!;
    for (const work of group.works.filter(work => work.status === "running")) {
      work.status = "completed"; work.output = "已完成需求分析与交付检查。\n\n- 审批通过前允许撤回\n- 需要补充边界验收\n- 交付物已整理"; work.tokens = 180;
      group.messages.push({ id: crypto.randomUUID(), seq: group.messages.length + 1, kind: "assistant", text:work.output, memberId:work.memberId, workId:work.id, replyTo:null, attachments:[], createdAt:Date.now(), toolCalls:[{toolCallId:"read-requirements",title:"读取需求说明",kind:"read",status:"completed",rawInput:{file_path:"/review/需求说明.md"},content:[{type:"content",content:{type:"text",text:"读取需求说明成功"}}]}] });
    }
    changed(group);
  },
  permission: () => {
    const sessionId = useGroupStore.getState().current?.works.find(work => work.status === "running")?.sessionId;
    if (!sessionId) throw new Error("没有已派发的专家团会话");
    usePermissionStore.getState().request({ requestId: "group-permission", sessionId, toolCallId: "tool-write", toolKind: "edit", title: "是否允许写入需求文档？", rawInput: { path: "/review/EchoAgent/需求文档.md" }, options: [{ optionId: "allow-once", kind: "allow", title: "Allow once" }, { optionId: "reject-once", kind: "deny", title: "Reject" }] });
  },
} });
function Review() {
  const current = useGroupStore(state => state.current);
  useGroupEvents(true);
  useEffect(() => { void useGroupStore.getState().select(groupId); }, []);
  const content = current ? (
    <GroupChat group={current} models={models} onToast={() => {}} onOpenSettings={() => {}}
      backLabel="返回项目" onBack={() => void useGroupStore.getState().select(null)} />
  ) : <h1>项目工作台</h1>;
  if (new URLSearchParams(location.search).get("groupShell") !== "1") return content;
  return <div className="app"><div className="app__body">
    <Sidebar activeNav="项目协作" onNewSession={() => {}} onNavigate={() => {}}
      onOpenSettings={() => {}} onOpenSearch={() => {}} onSelect={() => {}} />
    <main className="app__main">{content}</main>
  </div></div>;
}
createRoot(document.getElementById("root")!).render(<ThemeProvider><Review /><GroupActionsHost /></ThemeProvider>);
