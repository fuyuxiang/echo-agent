import {
  meetingDelete, meetingExport, meetingGet, meetingList, meetingMinutesTarget, meetingProcess,
  meetingRecorder, meetingRegenerateMinutes, meetingUpdate, type MeetingRecord,
} from "../meeting-minutes";
import { check, choose, need, type Plan, type Navigation, type ProductTicket } from "./common";

const inputs = {microphone:"麦克风",system:"系统音频",both:"麦克风与系统音频"};
function summary({id,title,status,captureSource,createdAt,updatedAt,durationSeconds,minutesStale}:MeetingRecord) {
  return {id,title,status,captureSource,createdAt,updatedAt,durationSeconds,minutesStale};
}
function receipt(row:MeetingRecord, title:string) {
  return {...summary(row),message:title + " · 《" + row.title + "》 #" + row.id + " · " + row.status};
}

export async function meetingAction(ticket:ProductTicket, navigation?:Navigation):Promise<Plan> {
  const {request:a} = ticket;
  check(!ticket.project && !a.projectId);
  const current = meetingRecorder.current();
  if (a.operation === "meetingList") {
    const rows = await meetingList();
    return {result:{active:current.active && current.meeting ? summary(current.meeting) : null,
      recordings:rows.slice(0,80).map(summary),partial:rows.length > 80}};
  }
  if (a.operation === "meetingStart") {
    const source = choose(a.value,["microphone","system","both"] as const);
    const name = need(a.name);
    check(!current.active,"已有会议正在录音。");
    return {title:"开始会议录音",detail:"《" + name + "》 · " + inputs[source] + "\n录制前请确认已告知参会者。"
      + (ticket.remote ? "等待桌面用户开启录音，微信确认只打开录音页。" : "需设备授权，音频与转写保存在本机。"),
      version:[source,name],apply:async () => {
        check(!meetingRecorder.current().active);
        navigation?.navigate("录音转写");
        if (ticket.remote) return {message:"等待桌面用户在录音转写页开启录音。随后可查询会议状态。",status:"waitingDesktop"};
        const row = await meetingRecorder.start(name,source);
        check(meetingRecorder.current().active && meetingRecorder.current().meeting?.id === row.id);
        return receipt(row,"已启动录音");
      }};
  }
  const id = need(a.target);
  check((await meetingList()).some(row=>row.id === id));
  const row = await meetingGet(id);
  check(row.id === id);
  const label = "《" + row.title + "》 #" + id;
  if (a.operation === "meetingRead") {
    const startIndex = Number(a.value ?? 0);
    check(Number.isSafeInteger(startIndex) && startIndex >= 0);
    const transcript = row.transcript.slice(startIndex,startIndex + 30).map(({start,end,speaker,text}) =>
      ({start,end,speaker,text:text.slice(0,600)}));
    return {result:{...summary(row),transcript,minutes:row.minutes?.slice(0,5000),
      partial:row.transcript.length > startIndex + transcript.length || (row.minutes?.length ?? 0) > 5000,
      next:startIndex + transcript.length}};
  }
  if (["meetingPause","meetingResume","meetingStop"].includes(a.operation)) {
    const stop = a.operation === "meetingStop";
    const pause = a.operation === "meetingPause";
    check(current.active && current.meeting?.id === id && (stop || current.paused !== pause));
    const title = stop ? "结束并保存录音" : pause ? "暂停录音" : "继续录音";
    return {title,detail:label,version:[id,row.createdAt,current.source,current.paused],apply:async () => {
      const live=meetingRecorder.current();
      check(live.active && live.meeting?.id === id && live.paused === current.paused);
      if (stop) return receipt(await meetingRecorder.stop(),"录音已保存，转写与纪要另行查询");
      await meetingRecorder.setPaused(pause);
      const state=meetingRecorder.current();
      check(state.meeting?.id === id && state.paused === pause);
      return receipt(state.meeting,title);
    }};
  }
  check(!["recording","paused","importing","transcribing","summarizing"].includes(row.status));
  const version = summary(row);
  switch (a.operation) {
    case "meetingMinutes": {
      const target = await meetingMinutesTarget();
      check(target.recipient && target.revision && row.transcript.length > 0,"请先转写并核对纪要模型。");
      return {title:"生成会议纪要",detail:label + "\n转写文本将发送到 " + target.recipient + " · " + target.modelId + "，更新本机纪要。",
        version:[version,target],apply:async () => {
          const saved=await meetingRegenerateMinutes(id,target);
          check(saved.id === id && saved.minutes && !saved.minutesStale);
          return receipt(saved,"纪要已生成");
        }};
    }
    case "meetingTranscribe": return {title:"本机转写",detail:label + "\n更新转写，不发送给纪要模型。",version,
      apply:async () => receipt(await meetingProcess(id,false),"本机转写结果")};
    case "meetingExport": {
      const kind = choose(a.value,["audio","minutes","minutes_docx","minutes_pdf","transcript","srt"] as const);
      return {title:"导出会议",detail:label + " · " + kind + "\n等待桌面选择保存位置。",version,
        apply:async () => ({message:await meetingExport(id,kind) ? "已导出 " + kind + " · " + label : "已取消导出。"})};
    }
    case "meetingRename": {
      const title=need(a.name);
      return {title:"修改会议名称",detail:label + " → " + title,version,
        apply:async () => receipt(await meetingUpdate(id,{title}),"会议名称已保存")};
    }
    case "meetingDelete": return {title:"永久删除会议",detail:label + "\n删除录音、转写和纪要，无法撤销。",version,apply:async () => {
      await meetingDelete(id);
      check(!(await meetingList()).some(v=>v.id === id));
      meetingRecorder.clearDeletedMeeting(id);
      return {message:"会议已删除 #" + id};
    }};
    default: throw new Error("会议操作无效");
  }
}
