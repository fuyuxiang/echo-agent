import { invoke } from "@tauri-apps/api/core";
import { memoryConfigGet, memoryConfigSave, memoryRecordsGet, memoryRecordRetire, memoryRecordSave } from "../agent-client";
import { canStoreDecision } from "../project-decision";
import type { ProjectConversationPage } from "../project-conversation";
import { captureTeamProjectOperation, teamProjectRequest, type TeamProjectSnapshot } from "../team-project-client";
import { check, choose, need, type ProductTicket, type Navigation, type Plan } from "./common";

async function experts(ticket:ProductTicket):Promise<Plan> {
  const {project,team,request:a} = ticket;
  check(project && a.projectId && (team || project.id === a.projectId));
  const identity = captureTeamProjectOperation();
  let revision: number | undefined;
  if (team) {
    check(identity.expectedGeneration === ticket.generation);
    const p = await teamProjectRequest<TeamProjectSnapshot>("snapshot",project.id,undefined,undefined,identity);
    identity.assertCurrent();
    check(p.id === project.id && p.name === project.name && (a.operation === "memoryProjectExperts" || p.role === "admin"));
    revision = p.revision;
  }
  const load = async () => {
    const page = team ? await teamProjectRequest<ProjectConversationPage>("conversation",project.id,undefined,undefined,identity)
      : await invoke<ProjectConversationPage>("project_conversation_snapshot",{projectId:project.id,resumeReplies:false});
    if (team) identity.assertCurrent();
    return page.experts;
  };
  const items=await load();
  if (a.operation === "memoryProjectExperts") return {result:{project:a.projectId,
    experts:items.map(({id,name,mode,revision})=>({id,name,mode,revision}))}};
  const expert=items.find(v => v.id === a.target);
  check(expert);
  const clear = a.operation === "memoryClearExpert";
  check(clear || a.operation === "memoryExpertMode");
  const mode = clear ? expert.mode : choose(a.value,["mention","proactive","paused"] as const);
  const label = (team ? "团队项目" : "个人项目") + "《" + project.name + "》 #" + project.id + "\n" + expert.name + " #" + expert.id;
  return {title:clear?"清空本项目的专家记忆":"修改本项目专家参与方式",detail:label + (clear ? "\n无法撤销，其他项目不受影响。" : "\n" + expert.mode + " → " + mode),
    version:[revision,expert],apply:async () => {
      const profile = {name:expert.name,role:expert.role,mode};
      if (team) await teamProjectRequest(clear?"clearConversationExpertMemory":"setConversationExpert",project.id,clear?undefined:profile,expert.id,identity);
      else if (clear) await invoke("project_conversation_clear_expert_memory",{projectId:project.id,expertId:expert.id});
      else await invoke("project_conversation_set_expert",{projectId:project.id,expertId:expert.id,profile});
      const refreshed=(await load()).find(v => v.id === expert.id);
      check(refreshed && refreshed.mode === mode);
      return {message:label + (clear?" 的项目记忆已清空":" 已切换为 " + mode)};
    }};
}

export async function memoryAction(ticket:ProductTicket, _navigation?:Navigation):Promise<Plan> {
  const {request:a} = ticket;
  if (a.operation.includes("Expert")) return experts(ticket);
  check(!ticket.project && !a.projectId);
  if (a.operation === "memoryConfig" || a.operation === "memoryEnabled") {
    const config = await memoryConfigGet();
    if (a.operation === "memoryConfig") return {result:config};
    const enabled = choose(a.value,["on","off"] as const) === "on";
    check(config.revision);
    return {title:enabled ? "启用个人记忆" : "停用个人记忆",detail:"仅修改本机个人记忆开关，不清除既有记录。",version:config,
      apply:async () => {
        const saved = await memoryConfigSave({enabled},config.revision);
        check(saved.enabled === enabled);
        return {message:enabled?"已启用个人记忆":"已停用个人记忆"};
      }};
  }
  const {records} = await memoryRecordsGet();
  const global = records.filter(r => r.status === "active" && r.scope === "global");
  if (a.operation === "memoryRecords") return {result:{scope:"global",total:global.length,
    records:global.slice(0,40).map(({id,kind,key,content,origin,updatedAt,revision}) =>
      ({id,kind,key,content:content.slice(0,500),origin,updatedAt,revision}))}};
  const r = global.find(row => row.id === a.target);
  check(r);
  const forget = a.operation === "memoryForget";
  check(forget || a.operation === "memoryCorrect");
  const content = forget ? "" : need(a.text);
  check(canStoreDecision(content),"记忆不可包含凭证。");
  return {title:forget?"遗忘个人记忆":"更正个人记忆",detail:[r.key + " #" + r.id,r.content,content && "改为 " + content].filter(Boolean).join("\n"),
    version:r.revision,apply:async () => {
      if (forget) {
        await memoryRecordRetire(r);
        check(!(await memoryRecordsGet()).records.some(v => v.id === r.id && v.status === "active"));
        return {message:"已遗忘 #" + r.id};
      }
      const {id,kind,key,keyIsCustom,pinned,validUntil} = r;
      const saved=await memoryRecordSave({id,kind,key,keyIsCustom,pinned,validUntil,expectedRevision:r.revision,scope:"global",content});
      check(saved.id === id && saved.content === content);
      return {message:"已更正个人记忆 #" + id + " · V" + saved.revision};
    }};
}
