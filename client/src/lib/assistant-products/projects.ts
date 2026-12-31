import { useOrgSessionStore } from "@/stores/org-session-store";
import { flushProjectPersistence, useProjectsStore } from "@/stores/projects-store";
import { canStoreDecision } from "../project-decision";
import { captureTeamProjectOperation, canEditTeamProject, teamProjectRequest, type ProjectAction, type TeamProjectSnapshot } from "../team-project-client";
import { check, choose, need, type Navigation, type Plan, type ProductTicket } from "./common";

const localState = () => useProjectsStore.getState();
const decisionSafe = (text: string) => check(canStoreDecision(text), "请移除凭证或密码后再操作。");
const workspaceSteps = {
  assignment:["任务分工","在项目讨论中选择原消息，核对草案、负责人和附件后确认分工，再查项目任务。"],
  settings:["项目设置","请在桌面保存设置，重新查看项目名称和目标。工作目录和本机资源需在设置中核对。"],
  materials:["项目资料","请在资料页核对文件及版本，导出需选择保存位置。可再查项目资料清单。"],
  schedule:["项目定时工作","请在桌面设置长期输入和周期，保存后核对计划编号、下一次本机运行时间。"],
  execute:["任务执行","请在任务详情核对工作目录、输入文件、执行设备和权限，再启动执行。请按任务编号复核实际状态。"],
  submit:["任务送审","请在任务详情选择准确文件版本，核对接收方后提交。可再查交付版本与状态，发布需另行确认。"],
} as const;

function workspace(ticket:ProductTicket, navigation:Navigation | undefined, version:unknown, rows:{id:string;title:string}[]):Plan {
  const {request:a,project,team}=ticket;
  check(project && navigation);
  const step=choose(a.value,Object.keys(workspaceSteps) as (keyof typeof workspaceSteps)[]);
  const [label,hint]=workspaceSteps[step];
  const task=rows.find(t=>t.id === a.target);
  check((step === "execute" || step === "submit") ? task : !a.target);
  const boundary=useOrgSessionStore.getState().boundaryRevision;
  const target=(team?"团队项目":"本机项目") + "《" + project.name + "》 #" + project.id
    + (task?" · " + task.title + " #" + task.id:"");
  return {title:"打开" + label,detail:target + "\n" + hint,version:[version,task,boundary],apply:async () => {
    check(boundary === useOrgSessionStore.getState().boundaryRevision);
    navigation.navigate("项目");
    const store=localState();
    if (task) store.setPanelRequest(team ? {kind:"shared-task",sharedProjectId:project.id,taskId:task.id,boundary}
      : {kind:"task",projectId:project.id,taskId:task.id});
    else store.setActiveProjectId(team ? "shared:" + project.id : project.id,false,
      step === "assignment" ? "conversation" : step === "materials" ? "asset" : step === "schedule" ? "schedule" : "settings");
    return {waitingDesktop:true,message:"等待桌面确认 · " + target + "。"+ hint};
  }};
}

const localProject = (ticket: ProductTicket,navigation?:Navigation): Plan => {
  const a = ticket.request;
  const store = localState();
  const p = store.projects.find(v => v.id === ticket.project?.id && v.id === a.projectId);
  const create = a.operation === "createProject";
  check(!store.persistError && !store.persisting && (create ? !ticket.project && !a.projectId :
    p && p.name === ticket.project?.name && !p.originShared));
  const write = (title: string, impact: string, apply: () => string | Promise<string>): Plan => ({
    title,
    detail: ["个人项目 · 仅自己可见", p && ("《" + p.name + "》 #" + p.id), impact].filter(Boolean).join("\n"),
    version: p ?? store.projects.map(v => v.id),
    apply: async () => {
      check(localState().projects === store.projects && !localState().persistError);
      const id = await apply();
      await flushProjectPersistence();
      const saved = localState().projects.find(v => v.id === (p?.id ?? id));
      check(!localState().persistError && (a.operation === "deleteProject" ? !saved : saved));
      let status: string | undefined;
      if (a.operation === "projectTask" || a.operation === "taskStatus") {
        const task = saved?.tasks.find(v => v.id === id);
        check(task && task.status === (a.operation === "projectTask" ? "pending" : a.value));
        status = task.status;
      } else if (a.operation === "projectDecision" || a.operation === "retireDecision") {
        const decision = saved?.decisions?.find(v => v.id === id);
        check(decision && (a.operation === "retireDecision" ? decision.status === "retired" : decision.content === a.text?.trim()));
        status = decision.status;
      }
      return {id, status, name:saved?.name, message:title + "已保存 · " + (saved?.name || p?.name) + " #" + id + (status ? " · " + status : "")};
    },
  });
  if (create) {
    const name = need(a.name);
    check(name.length <= 120 && !store.projects.some(v => v.name === name), "已有同名项目或名称过长。");
    return write("新建个人项目", [name, a.text].filter(Boolean).join("\n"), () => store.add({ name, description:a.text }).id);
  }
  check(p);
  // Private views cannot inherit cached copies from an organization.
  const tasks = p.tasks.filter(t => t.scope !== "shared" && !t.originShared && !t.sessionId
    && (t.localTaskSource || (!t.sourceMessageId && !Object.keys(t.sharedTasks ?? {}).length && t.source !== "project-draft")));
  const assets = p.assets.filter(d => !d.originShared && !d.sourceSessionId && (d.localDocumentSource || !Object.keys(d.sharedAssets ?? {}).length));
  const decisions = (p.decisions ?? []).filter(d => !d.sourceTaskId && !d.sourceMessageId);
  switch (a.operation) {
    case "projectWorkspace":
      check(!Object.keys(p.sharedProjects ?? {}).length,"此本机项目已关联团队，请明确选择团队入口后再打开。");
      return workspace(ticket,navigation,p,tasks);
    case "projectDetails":
      return {result: {id:p.id, name:p.name, goal:p.description, visibility:"private",
        tasks:tasks.slice(0,80).map(({id,title,status}) => ({id,title,status})),
        assets:assets.slice(0,80).map(({id,name,fileRevision}) => ({id,name,fileRevision})),
        decisions:decisions.slice(0,30).map(({id,content,status}) => ({id,content:content.slice(0,500),status})),
        partial:tasks.length !== p.tasks.length || tasks.length > 80 || assets.length !== p.assets.length || assets.length > 80 || decisions.length > 30 || decisions.length !== (p.decisions?.length ?? 0)}};
    case "deleteProject":
      check(!Object.keys(p.sharedProjects ?? {}).length, "关联项目需在桌面确认如何处理共享关系。");
      return write("删除个人项目", "移除项目与关联记录，保留原任务会话。", async () => { await store.remove(p.id, p); return p.id; });
    case "renameProject": {
      const name = need(a.name);
      check(name.length <= 120);
      return write("重命名个人项目", name, () => { store.rename(p.id,name); return p.id; });
    }
    case "projectGoal": {
      const description = need(a.text);
      return write("修改项目目标", description, () => { store.updateConfig(p.id,{description}); return p.id; });
    }
    case "projectTask": {
      const name = need(a.name);
      return write("添加个人待办", [name,a.text].filter(Boolean).join("\n"), () =>
        store.addTask(p.id,name,undefined,{description:a.text}));
    }
    case "taskStatus": {
      const task = tasks.find(v => v.id === need(a.target));
      check(task);
      const status = choose(a.value,["pending","in_progress","paused","completed"] as const);
      return write("调整待办状态", task.title + " #" + task.id + " → " + status, () => { store.moveTask(p.id,task.id,status); return task.id; });
    }
    case "projectDecision":
    case "retireDecision": {
      const d = decisions.find(v => v.id === a.target);
      check(!a.target || d);
      if (a.operation === "retireDecision") {
        check(d);
        return write("停用项目决定", d.content, () => { store.setDecisionRetired(p.id,d.id,true); return d.id; });
      }
      const content = need(a.text);
      decisionSafe(content);
      return write(d ? "修订项目决定" : "新增项目决定", [d?.content,content].filter(Boolean).join("\n→ "), () => {
        store.saveDecision(p.id,{content,rationale:d?.rationale ?? ""}, d?.id);
        const row = localState().projects.find(v=>v.id === p.id)?.decisions?.find(v=>d ? v.id === d.id : !p.decisions?.some(old=>old.id === v.id));
        check(row);
        return row.id;
      });
    }
    default: throw new Error("该操作不适用于个人项目");
  }
};

export async function projectAction(ticket: ProductTicket,navigation?:Navigation): Promise<Plan> {
  const a = ticket.request;
  const create = a.operation === "createTeamProject";
  if (!create && !ticket.team) return localProject(ticket,navigation);
  const identity = captureTeamProjectOperation();
  identity.assertCurrent();
  check(identity.expectedGeneration === ticket.generation);
  const id = ticket.project?.id;
  const call = <T>(action: ProjectAction, body?: unknown, target?: string) =>
    teamProjectRequest<T>(action, id, body, target, identity);
  const snapshot = async () => {
    const row = await call<TeamProjectSnapshot>("snapshot");
    identity.assertCurrent();
    check(row.id === id && Number.isInteger(row.revision) && (row.role === "viewer" || canEditTeamProject(row.role)));
    return row;
  };
  if (create) {
    check(!ticket.project && !a.projectId);
    const name = need(a.name);
    check(name.length <= 120);
    return {title:"创建团队项目", detail:"当前组织 · 团队项目《" + name + "》\n" + (a.text ?? ""), version:identity.expectedGeneration, apply: async () => {
      const result = await call<{id:string}>("create", {name,goal:a.text ?? "",clientRequestId:ticket.id});
      identity.assertCurrent();
      check(result.id);
      return {id:result.id, message:"已创建团队项目《" + name + "》 #" + result.id};
    }};
  }
  check(id && a.projectId);
  const p = await snapshot();
  check(p.name === ticket.project?.name);
  const members = p.members.filter(v => v.status === "active");
  if (a.operation === "projectDetails") return {result:{
    id:a.projectId, name:p.name, goal:p.goal, role:p.role, revision:p.revision, owner:p.ownerId, visibility:"team",
    members:members.slice(0,80).map(({userId,displayName,role}) => ({userId,displayName,role})),
    assets:p.assets.slice(0,80).map(({id,title,version,status}) => ({id,title,version,status})),
    decisions:p.decisions.slice(0,30).map(({id,content,status}) => ({id,content:content.slice(0,500),status})),
    tasks:p.tasks.slice(0,80).map(({id,title,status,delivery,assigneeName}) => ({id,title,status,assigneeName,
      delivery:delivery && {id:delivery.id,title:delivery.title,version:delivery.version,status:delivery.status}})),
    partial:p.tasks.length > 80 || p.assets.length > 80 || members.length > 80 || p.decisions.length > 30,
  }};
  if (a.operation === "projectWorkspace") {
    check(a.value === "materials" || canEditTeamProject(p.role));
    return workspace(ticket,navigation,[p.revision,p.role],p.tasks);
  }
  check(canEditTeamProject(p.role));
  const admin = p.role === "admin";
  const write = (title:string, impact:string, action:ProjectAction, body?:object, target?:string,
    verify?: (next:TeamProjectSnapshot, created?:string) => {id:string; status?:string} | undefined):Plan => ({
    title, detail:"团队项目《" + p.name + "》 #" + p.id + (["reviewDelivery","submitDelivery"].includes(action)
      ? " · 审核说明仅提交人与审核人可见，任务状态对项目成员可见。" : " · 全部项目成员可见") + "\n" + impact,
    version:[p.revision,p.role,p.ownerId,members,p.tasks.find(t => t.id === a.target),p.decisions.find(d => d.id === a.target),
      p.assets.find(v => v.id === a.resourceId)],
    apply:async () => {
      const response = await call<{id?:string;delivery?:{id:string}} | null>(action, body, target);
      identity.assertCurrent();
      if (action === "delete") {
        check(response?.id === id);
        return {id,message:"已删除团队项目 #" + id};
      }
      const next = await snapshot();
      const item = verify?.(next,action === "submitDelivery" ? response?.delivery?.id : response?.id) ?? (!verify ? {id:next.id,status:"已更新"} : undefined);
      check(item,"操作后未能核实目标状态，请刷新查看。");
      return {id:item.id, status:item.status, message:title + " · " + next.name + " #" + item.id + " " + (item.status ?? "已核实")};
    },
  });
  const expectedRevision = p.revision;
  const clientRequestId = ticket.id;
  switch (a.operation) {
    case "renameProject":
    case "projectGoal": {
      check(admin);
      const name = a.operation === "renameProject" ? need(a.name) : p.name;
      const goal = a.operation === "projectGoal" ? need(a.text) : p.goal;
      return write("更新团队项目",name + "\n" + goal,"update",{name,goal,expectedRevision},undefined,
        next => next.name === name && next.goal === goal ? {id:next.id} : undefined);
    }
    case "deleteProject":
      check(admin);
      return write("删除团队项目","所有成员将失去项目访问权限。此操作不可撤销。","delete",{expectedRevision});
    case "changeRole":
    case "inviteMember":
    case "removeMember": {
      check(admin);
      const role = a.operation === "removeMember" ? undefined : choose(a.value,["admin","collaborator","viewer"] as const);
      if (a.operation === "inviteMember") {
        const username = need(a.name);
        return write("邀请成员",username + " · " + role,"addMember",{username,role},undefined,
          next => { const member = next.members.find(v => v.username === username && v.role === role); return member && {id:member.userId,status:member.status}; });
      }
      const member = members.find(v => v.userId === a.memberId);
      check(member && member.userId !== p.ownerId);
      const memberLabel = member.displayName + " #" + member.userId;
      return role ? write("修改成员角色",memberLabel + " → " + role,"updateMember",{role,expectedRevision},member.userId,
        next => next.members.some(v => v.userId === member.userId && v.role === role) ? {id:member.userId,status:role} : undefined)
        : write("移除成员", memberLabel + " 将失去访问权限","removeMember",undefined,member.userId,
          next => !next.members.some(v => v.userId === member.userId && v.status === "active") ? {id:member.userId,status:"已移除"} : undefined);
    }
    case "projectDecision":
    case "retireDecision": {
      const d = p.decisions.find(v => v.id === a.target);
      check(!a.target || (admin && d));
      if (a.operation === "retireDecision") {
        check(d && admin);
        return write("停用团队决定",d.content,"updateDecision",{expectedRevision:d.revision,status:"retired"},d.id,
          next => next.decisions.find(v => v.id === d.id && v.status === "retired"));
      }
      const content = need(a.text);
      decisionSafe(content);
      return write(d ? "修订团队决定" : "新增团队决定", [d?.content,content].filter(Boolean).join("\n→ "), d?"updateDecision":"createDecision",
        {content,rationale:d?.rationale ?? "",...(d ? {expectedRevision:d.revision} : {clientRequestId})},d?.id,
        (next,created) => next.decisions.find(v => v.id === (d?.id || created) && v.content === content));
    }
    case "sharedTask": {
      const title = need(a.name);
      const assignee = members.find(m => m.userId === a.memberId);
      check(!a.memberId || (assignee && canEditTeamProject(assignee.role)));
      return write("新建共享任务", [title,a.text,assignee && ("负责人 " + assignee.displayName + " #" + assignee.userId)].filter(Boolean).join("\n"),"createTask",
        {title,description:a.text,assigneeId:assignee?.userId,clientRequestId},undefined,
        (next,created) => next.tasks.find(t => t.id === created && t.title === title));
    }
  }
  const t = p.tasks.find(t => t.id === a.target);
  check(t);
  const label = t.title + " #" + t.id;
  const revision = {expectedRevision:t.revision};
  const actor = useOrgSessionStore.getState().session?.user?.id;
  switch (a.operation) {
    case "claimTask": {
      check(actor && !t.chatFileInputs?.length && !t.executionBusy && !t.executionGrant
        && t.status !== "accepted" && (!t.assignmentId || !t.assigneeId || t.assigneeId === actor),
        "请从团队任务详情核对负责人、设备和输入文件后接手。");
      const change = t.assigneeId && t.assigneeId !== actor ? " · 原负责人 " + (t.assigneeName || t.assigneeId) : "";
      return write("接手任务",label + change + " · 改为本人负责，标记为进行中，不会启动设备。","claimTask",revision,t.id,
        next => next.tasks.find(v => v.id === t.id && v.assigneeId === actor && v.status === "in_progress" && v.revision === t.revision + 1));
    }
    case "assignTask": {
      const assignee = members.find(m => m.userId === a.memberId);
      check(assignee && canEditTeamProject(assignee.role));
      return write("分配共享任务",label + " → " + assignee.displayName + " #" + assignee.userId,"updateTask",
        {...revision,assigneeId:assignee.userId},t.id,next => next.tasks.find(v => v.id === t.id && v.assigneeId === assignee.userId));
    }
    case "taskStatus": {
      const status = choose(a.value,["pending","in_progress","blocked","review"] as const);
      return write("调整共享任务状态",label + " → " + status,"updateTask",{...revision,status},t.id,next => next.tasks.find(v => v.id === t.id && v.status === status));
    }
    case "submitDelivery": {
      const {deliveryPermissions} = await import("@/components/ProjectReviewDocuments");
      const file = p.assets.find(v => v.id === a.resourceId);
      check(p.reviewDocuments && deliveryPermissions(p,t,actor).submit && file?.status === "ready"
        && (!file.currentDocumentId || file.currentDocumentId === file.id),"请选择本人可送审任务和当前就绪的项目资料。");
      return write("提交现有团队资料送审",[label,file.title + " V" + file.version + " #" + file.id,
        "保留原资料可见范围，送审后尚未验收或发布。",a.text].filter(Boolean).join("\n"),"submitDelivery",
        {...revision,documentId:file.id,clientRequestId,note:a.text},t.id,(next,created) => {
          const delivered = next.tasks.find(v => v.id === t.id)?.delivery;
          return delivered && delivered.id === created && delivered.documentId === file.id && delivered.status === "submitted" ? delivered : undefined;
        });
    }
    case "publishDelivery":
    case "acceptDelivery":
    case "returnDelivery": {
      const d = t.delivery;
      const publish = a.operation === "publishDelivery";
      const {deliveryPermissions} = await import("@/components/ProjectReviewDocuments");
      check(p.reviewDocuments && d && d.id === a.resourceId && deliveryPermissions(p,t,actor)[publish ? "publish" : "review"]);
      const status = publish ? "published" : a.operation === "returnDelivery" ? "returned" : "accepted";
      const note = status === "returned" ? need(a.text) : a.text;
      return write(publish ? "发布已验收成果" : status === "accepted" ? "验收成果（不发布）" : "退回成果",
        [label,d.title + " V" + d.version + " #" + d.id, !publish && note].filter(Boolean).join("\n"),
        publish ? "publishDelivery" : "reviewDelivery",{...revision,deliveryId:d.id,clientRequestId,...(!publish && {decision:status,note})},t.id,
        next => { const updated = next.tasks.find(v => v.id === t.id)?.delivery; return updated?.id === d.id && updated.status === status ? updated : undefined; });
    }
    default: throw new Error("该操作不适用于团队项目");
  }
}
