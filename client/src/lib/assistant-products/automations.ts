import { useProjectsStore } from "@/stores/projects-store";
import { buildDraft, defaultSchedule } from "@/components/automation/schedule-utils";
import { automationRunResult, automationRunStop, automationsDelete, automationsRun, automationsSave, automationsSetStatus, automationsSnapshot } from "../agent-client";
import type { Automation } from "../types";
import { canStoreDecision } from "../project-decision";
import { check, choose, need, type Plan, type ProductTicket, type Navigation } from "./common";

const days = {MO:"周一",TU:"周二",WE:"周三",TH:"周四",FR:"周五",SA:"周六",SU:"周日",DAILY:"每天"};
function timing(ticket: ProductTicket, weekly: boolean) {
  const { time } = ticket.request;
  const day = choose(ticket.request.day, Object.keys(days) as (keyof typeof days)[]);
  check(time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) && (!weekly || day !== "DAILY"),"请指定有效的本机日期和时间。");
  const [byhour,byminute] = time.split(":").map(Number);
  const schedule = {...defaultSchedule(),byhour,byminute};
  if (day !== "DAILY") { schedule.freq = "WEEKLY"; schedule.byday = [day]; }
  return {schedule, when: days[day] + " " + time + " · " + Intl.DateTimeFormat().resolvedOptions().timeZone};
}
const summary = ({id,name,status,lastRunAt,nextRunAt,projectId,pushToWeChat}:Automation) =>
  ({id,name,status,lastRunAt,nextRunAt,projectId,pushToWeChat});
const saved = (task:Automation) => {
  check(task.id);
  return {...summary(task),message:"计划《" + task.name + "》 #" + task.id + " · " + task.status
    + (task.nextRunAt ? "\n下次运行 " + task.nextRunAt : "\n尚无下次运行时间") + " · 需要本机在线"};
};
export async function automationAction(ticket:ProductTicket, _navigation?:Navigation):Promise<Plan> {
  const {request:a, project} = ticket;
  const local = useProjectsStore.getState().projects.find(p => p.id === project?.id);
  check(!ticket.team && (project ? local && !local.originShared && local.name === project.name && local.id === a.projectId : !a.projectId));
  const snapshot = await automationsSnapshot();
  const tasks = snapshot.automations.filter(t => (t.projectId || undefined) === project?.id);
  const records = snapshot.records.filter(r => tasks.some(t => t.id === r.automationId) && (!r.executionConfig?.projectId || r.executionConfig.projectId === project?.id));
  if (a.operation === "listAutomations") return {result:{
    tasks:tasks.slice(0,80).map(summary),
    records:records.slice(-50).map(({id,automationId,status,startedAt,finishedAt,needsAttention}) => ({id,automationId,status,startedAt,finishedAt,needsAttention})),
    partial:tasks.length > 80 || records.length > 50,
  }};
  const location = project ? "本机项目《" + project.name + "》 #" + project.id : "默认任务目录";
  if (a.operation === "createAutomation" || a.operation === "weeklyReport") {
    const weekly = a.operation === "weeklyReport";
    check(!weekly || (project && !a.text), "周报只使用运行时项目记录，不接受临时附件或自定义取数路径。");
    const name = need(a.name);
    const prompt = weekly ? "汇总本周项目进展、交付成果和待处理事项，生成项目周报，保留来源，仅交给本人。" : need(a.text);
    check(canStoreDecision(prompt) && !/(?:[/\\]|附件|临时文件|本轮|这份|刚发|attachment|file:)/i.test(prompt),"长期任务需要独立指令，不可复用单次授权、路径或凭据。");
    check(!tasks.some(v => v.name === name),"已有同名计划，请确认后改期或更名。");
    const {schedule,when} = timing(ticket,weekly);
    return {title:"创建自动化《" + name + "》",detail:[when,location,weekly ? "每次读取本项目从周一至运行时登记的记录" : "每次独立运行，不使用本轮附件",prompt,"默认权限 · 需要本机在线 · 仅本人查看"].join("\n"),
      version:[local?.createdAt,when],apply:async () => saved(await automationsSave({
        ...buildDraft(),name,prompt,schedule,createdAt:"",projectId:project?.id,projectWeeklyReport:weekly,
        permissionMode:"default",pushToWeChat:false,newSessionEachRun:true,recoverAfterInterruption:false,
      }))};
  }
  const record = records.find(r => r.id === a.target);
  if (a.operation === "resultAutomation" || a.operation === "stopAutomation") {
    check(record);
    const {id,status,automationName,startedAt,finishedAt} = record;
    if (a.operation === "resultAutomation") {
      const output = !ticket.remote && status === "success" ? await automationRunResult(id) : undefined;
      return {result:{id,status,automationName,startedAt,finishedAt,text:output?.text.slice(0,4000),
        truncated:output && (output.truncated || output.text.length > 4000),outputRequiresDesktop:!!ticket.remote}};
    }
    check(status === "running" || status === "queued");
    return {title:"停止本次运行",detail:[location,automationName,id,startedAt].join("\n"),version:record,
      apply:async () => {await automationRunStop(id); return {message:"已申请停止运行 #" + id + "，请核对运行状态。"};}};
  }
  const row = tasks.find(t => t.id === a.target);
  check(row);
  const detail = [location, "《" + row.name + "》 #" + row.id, row.prompt,
    row.permissionMode === "fullAccess" ? "完全访问权限" : "默认权限",
    row.pushToWeChat ? "结果会推送到绑定微信" : "不推送到微信",
    "工作目录 " + row.cwds.length + " 个 · 技能 " + row.skills.length + " 个 · 连接器 " + row.connectorIds.length + " 个",
    "需要本机在线"].join("\n");
  const base = {version:row, detail};
  switch (a.operation) {
    case "rescheduleAutomation": {
      check(row.scheduleType === "recurring");
      const {schedule,when} = timing(ticket,!!row.projectWeeklyReport);
      return {...base,title:"修改定时计划",detail:detail + "\n改为 " + when,
        apply:async () => saved(await automationsSave({...row,schedule}, row))};
    }
    case "deleteAutomation":
      return {...base,title:"删除定时计划",apply:async () => {
        await automationsDelete(row.id);
        check(!(await automationsSnapshot()).automations.some(v => v.id === row.id));
        return {message:"已删除计划 #" + row.id};
      }};
    case "pauseAutomation":
    case "resumeAutomation": {
      const status = a.operation === "pauseAutomation" ? "PAUSED" : "ACTIVE";
      return {...base,title:status === "ACTIVE" ? "恢复计划" : "暂停计划",apply:async () => {
        await automationsSetStatus(row.id,status);
        const updated = (await automationsSnapshot()).automations.find(v => v.id === row.id);
        check(updated?.status === status);
        return saved(updated);
      }};
    }
    case "runAutomation":
      return {...base,title:"立即运行计划",apply:async () => {
        const runId = await automationsRun(row.id);
        check(runId);
        return {runId,status:"submitted",message:"已提交运行 #" + runId + "，完成状态请查运行记录。"};
      }};
    default: throw new Error("无效的计划操作");
  }
}
