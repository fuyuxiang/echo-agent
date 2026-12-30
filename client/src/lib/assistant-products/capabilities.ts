import {
  agentFindSessionSummary, agentSessionUsage, agentSetModel, agentSetSessionExpert, agentsDefaultsGet, agentsDefaultsSave,
  agentsDelete, agentsList, agentsSave, agentsTemplate, mcpAuthTrigger, mcpDelete, mcpList, mcpToggle,
  pluginsAction, pluginsList, providersList, providersTestSavedModelConnection, setBuiltinInstalled,
  skillsList, skillsToggle,
} from "../agent-client";
import { canStoreDecision } from "../project-decision";
import { check, choose, need, type Plan, type ProductTicket, type Navigation } from "./common";

function unique<T>(items:T[]):T {
  check(items.length === 1,"未找到唯一的对象，请核对编号和来源。");
  return items[0];
}
const toggle = (value?:string) => choose(value,["on","off"] as const) === "on";

async function taskAction(ticket:ProductTicket, navigation?:Navigation):Promise<Plan> {
  const a=ticket.request;
  const id=need(a.target);
  const task=await agentFindSessionSummary(id);
  check(task && task.sessionId === id && !task.hidden && !task.assistantConversation && !task.projectAccount && !task.archived);
  const label="本人任务《" + task.title + "》 #" + id;
  if (a.operation === "sessionUsage") {
    const usage=await agentSessionUsage(id);
    const {inputTokens,outputTokens,totalTokens,cachedReadTokens,modelCalls,usageIsIncomplete}=usage;
    return {result:{id,inputTokens,outputTokens,totalTokens,cachedReadTokens,modelCalls,usageIsIncomplete}};
  }
  if (a.operation === "sessionDelete") {
    const remove=navigation?.deleteSession;
    check(remove && !task.projectId && (!task.status || ["completed","stopped","failed"].includes(task.status)),
      "请先结束任务。关联项目的会话请从对应项目管理。");
    const {SESSION_DELETION_NOTICE}=await import("../side-chat-lifecycle");
    const {useSessionsStore}=await import("@/stores/sessions-store");
    const sideChats=useSessionsStore.getState().sideChats[id];
    return {title:"永久删除本人任务",detail:label + "\n" + SESSION_DELETION_NOTICE,version:[task,sideChats],
      apply:async () => {
        check(useSessionsStore.getState().sideChats[id] === sideChats);
        await remove(id,task.cwd);
        check(await agentFindSessionSummary(id) === null,"任务状态尚未确认，请核对删除结果。");
        return {deleted:id,message:label + " 已删除。"};
      }};
  }
  const resource=need(a.resourceId);
  if (a.operation === "sessionExpert") {
    const expert=unique((await agentsList()).filter(e=>e.name === resource && e.scope !== "project"));
    check(expert.raw && (!expert.builtinStatus || expert.builtinStatus === "installed"));
    return {title:"设置任务专家",detail:label + "\n绑定 " + expert.name + " · " + expert.scope + "，不启动执行。",
      version:[task,expert],apply:async () => {
        await agentSetSessionExpert(id,expert.identity || expert.path,expert.name,"local",undefined,expert.path,expert.raw);
        check((await agentFindSessionSummary(id))?.expertName === expert.name);
        return {expertName:expert.name,message:label + " 已绑定专家 " + expert.name + "，没有启动执行。"};
      }};
  }
  if (a.operation === "sessionPlugin") {
    const plugin=unique((await pluginsList(id)).plugins.filter(p => p.id === resource));
    const enabled=toggle(a.value);
    check(!enabled || plugin.trusted === true,"请先在桌面核对并信任插件。");
    return {title:enabled?"启用插件":"停用插件",detail:label + "\n" + plugin.name + " #" + resource + " · 插件更改会影响其他使用该插件的任务。",
      version:[task,plugin],apply:async () => {
        await pluginsAction(id,{type:enabled?"enable":"disable",pluginId:resource});
        check((await pluginsList(id)).plugins.some(v => v.id === resource && v.enabled === enabled));
        return {message:plugin.name + (enabled?" 已启用":" 已停用")};
      }};
  }
  if (a.operation === "sessionModel") {
    const model=unique((await providersList()).models.filter(m => m.modelId === resource));
    return {title:"切换任务模型",detail:label + "\n后续任务内容使用 " + model.providerId + " / " + model.modelId,version:[task,model],
      apply:async () => {
        await agentSetModel(id,resource);
        check((await agentFindSessionSummary(id))?.currentModelId === resource,"模型切换结果尚未核实，请查看任务。");
        return {message:label + " 当前模型 " + resource};
      }};
  }
  check(a.operation === "sessionConnectorAuth");
  const connector=unique((await mcpList(id)).filter(c => c.name === resource));
  check(connector.authRequired && connector.enabled);
  return {title:"授权连接器",detail:label + "\n" + connector.name + " · 需桌面浏览器完成授权。",version:[task,connector],
    apply:async () => {
      const {status}=await mcpAuthTrigger(id,resource);
      return {status,message:resource + " 授权状态 " + status};
    }};
}

export async function capabilityAction(ticket:ProductTicket,_navigation?:Navigation):Promise<Plan> {
  const {request:a}=ticket;
  check(!ticket.project && !a.projectId);
  if (a.operation.startsWith("session")) return taskAction(ticket,_navigation);
  if (a.operation === "pluginList") return {result:{plugins:(await pluginsList()).plugins.map(({id,name,scope,enabled,version,trusted}) =>
    ({id,name,scope,enabled,version,trusted}))}};
  if (a.operation.startsWith("model")) {
    const list=await providersList();
    if (a.operation === "modelList") return {result:{models:list.models.map(({modelId,providerId,name,managed}) =>
      ({modelId,providerId,name,managed,declared:list.modelCapabilities?.[modelId]}))}};
    const m=unique(list.models.filter(v => v.modelId === a.target));
    const provider=unique(list.providers.filter(p => p.id === m.providerId));
    const label=(m.name || m.modelId) + " #" + m.modelId + " · " + m.providerId;
    if (a.operation === "modelTest") return {title:"测试模型连接",detail:label + "\n向已保存的接收服务发送测试请求，不附会话资料。",
      version:[m,provider],apply:async () => {
        await providersTestSavedModelConnection(m.modelId);
        return {message:label + " 连接测试通过"};
      }};
    check(a.operation === "modelDefault");
    const defaults=await agentsDefaultsGet();
    return {title:"更改新任务默认模型",detail:label + "\n保留现有会话与权限设置。",version:[m,provider,defaults],apply:async () => {
      await agentsDefaultsSave({...defaults,defaultModel:m.modelId});
      check((await agentsDefaultsGet()).defaultModel === m.modelId);
      return {message:"默认模型已保存 " + label};
    }};
  }
  if (a.operation.startsWith("expert")) {
    const experts=await agentsList(undefined,true);
    if (a.operation === "expertList") return {result:{experts:experts.map(({name,scope,builtinStatus}) => ({name,scope,builtinStatus}))}};
    if (a.operation === "expertCreate") {
      const name=need(a.name),text=need(a.text);
      check(canStoreDecision(text) && !experts.some(v => v.name === name),"请检查名称是否重复或指令中是否含有凭证。");
      return {title:"创建个人专家",detail:[name,a.value,text].filter(Boolean).join("\n"),version:name,apply:async () => {
        const raw=await agentsTemplate(name,a.value ?? "",text);
        const saved=await agentsSave(name,raw);
        check(saved.name === name);
        return {message:"已创建个人专家 " + name};
      }};
    }
    const e=unique(experts.filter(v => v.name === a.target));
    if (a.operation === "expertDelete") {
      check(e.scope === "user" && !e.desktopBuiltin);
      return {title:"删除个人专家",detail:e.name + " · 删除本机自建定义，不可撤销。",version:e,apply:async () => {
        await agentsDelete(e.path);
        check(!(await agentsList()).some(v => v.path === e.path));
        return {message:"已删除个人专家 " + e.name};
      }};
    }
    check(a.operation === "expertInstall" && e.desktopBuiltin);
    const install=toggle(a.value);
    return {title:install?"安装内置专家":"移除内置专家",detail:e.name,version:e,apply:async () => {
      await setBuiltinInstalled("expert",e.name,install);
      const saved=unique((await agentsList(undefined,true)).filter(v => v.name === e.name));
      check(saved.builtinStatus === (install?"installed":"notInstalled"));
      return {message:e.name + " · " + saved.builtinStatus};
    }};
  }
  if (a.operation.startsWith("skill")) {
    const skills=await skillsList(undefined,true);
    if (a.operation === "skillList") return {result:{skills:skills.map(({name,qualifiedName,scope,enabled,builtinStatus,version}) =>
      ({id:qualifiedName || name,name,scope,enabled,builtinStatus,version}))}};
    const selected=unique(skills.filter(v => (v.qualifiedName || v.name) === a.target));
    const enabled=toggle(a.value), install=a.operation === "skillInstall";
    check(install || a.operation === "skillToggle");
    check(!selected.orgManaged && (install ? selected.desktopBuiltin : !selected.builtinStatus || selected.builtinStatus === "installed"),
      "组织或未安装的技能需要在桌面目录核对。");
    return {title:install?(enabled?"安装内置技能":"移除内置技能"):(enabled?"启用技能":"停用技能"),detail:selected.name + " · " + selected.scope + " · " + a.target,
      version:selected,apply:async () => {
        if (install) await setBuiltinInstalled("skill",selected.name,enabled);
        else await skillsToggle(need(a.target),enabled);
        const saved=unique((await skillsList(undefined,true)).filter(v => (v.qualifiedName || v.name) === a.target));
        check(install ? saved.builtinStatus === (enabled?"installed":"notInstalled") : saved.enabled === enabled);
        return {message:selected.name + " · " + (install?saved.builtinStatus:enabled?"已启用":"已停用")};
      }};
  }
  const servers=await mcpList();
  if (a.operation === "connectorList") return {result:{connectors:servers.map(({name,displayName,enabled,source,status,authRequired,live}) =>
    ({name,displayName,enabled,source,status,authRequired,live}))}};
  const server=unique(servers.filter(v => v.name === a.target));
  check(server.editable && !server.name.startsWith("echoagent-") && server.name !== "echoagent_organization_memory");
  const removing=a.operation === "connectorDelete";
  check(removing || a.operation === "connectorToggle");
  const enabled=!removing && toggle(a.value);
  return {title:removing?"移除连接器":enabled?"启用连接器":"停用连接器",
    detail:server.name + " · " + server.source + " · " + (server.transport ?? "已配置服务") + "\n影响使用此连接器的任务，个人助理不会继承其工具。",
    version:server,apply:async () => {
      const result=removing ? await mcpDelete(undefined,server.name) : await mcpToggle(undefined,server.name,enabled);
      const current=(await mcpList()).find(v => v.name === server.name);
      check(result.persisted && (removing ? !current : current?.enabled === enabled));
      return {enabled,appliedLive:result.appliedLive,message:server.name + (removing?" 已移除":enabled?" 已启用":" 已停用")
        + (result.appliedLive?"，运行时已应用。":"，已保存，请在新任务中核对。")};
    }};
}
