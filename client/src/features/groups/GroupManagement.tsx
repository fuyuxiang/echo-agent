import { InlineButton } from "@/components/Button";
import { Select } from "@/components/Select";
import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { agentsList } from "@/lib/agent-client";
import type { AgentEntry } from "@/lib/types";
import { useAppDialog } from "@/components/AppDialog";
import { groupSaveTeam, groupMemberChange, groupDecision, groupDecisionChange, terminalWork, type Group } from "./group-client";

export function SaveTeamButton({ group, onError }: { group: Group; onError: (error: string) => void }) {
  const dialog = useAppDialog(group.id);
  const [saved, setSaved] = useState(false);
  return <><InlineButton className="groups-text-button" onClick={() => dialog.requestInput({ title: "保存为专家团模板", description: "保存成员、分工和模型选择。同名专家团模板会更新，已有专家团保持自己的配置。", fields: [{ name: "name", label: "模板名称", defaultValue: group.name, required: true, maxLength: 80 }], confirmLabel: "保存模板", onError: error => onError(String(error)), action: async values => { await groupSaveTeam(group.id, values.name); setSaved(true); } })}>保存为模板</InlineButton>{saved && <p role="status" className="groups-muted">模板已保存。</p>}{dialog.dialog}</>;
}

export function MemberManager({ group, onChanged, onError }: { group: Group; onChanged: () => void; onError: (error: string) => void }) {
  const [experts, setExperts] = useState<AgentEntry[]>([]), [expert, setExpert] = useState(""), [busy, setBusy] = useState(false);
  const dialog = useAppDialog(group.id);
  useEffect(() => { void agentsList().then(setExperts).catch(error => onError(String(error))); }, []);
  const active = group.works.some(work => !terminalWork(work.status));
  const change = async (action: "add" | "remove" | "refresh" | "clear_memory", id?: string) => { setBusy(true); try { await groupMemberChange(group.id, action, id, action === "add" ? expert : undefined); setExpert(""); onChanged(); } catch (error) { onError(String(error)); if (action !== "add") throw error; } finally { setBusy(false); } };
  const availableExperts = experts.filter(entry => (entry.scope === "user" || entry.scope === "bundled")
    && !group.members.some(member => !member.removed && member.expertPath === entry.path));
  return <details className="group-reference"><summary>管理成员</summary><p className="groups-muted">请在当前工作结束后调整成员，历史发言会保留。</p><label>添加本地专家<Select aria-label="添加本地专家" value={expert} disabled={active || busy} onChange={event => setExpert(event.target.value)}><option value="">请选择专家</option>{availableExperts.map(entry => { const selector = entry.identity || entry.path; return <option key={selector} value={selector}>{entry.name}</option>; })}</Select></label><InlineButton className="groups-text-button" disabled={active || busy || !expert} onClick={() => void change("add")}><Plus size={12} />添加成员</InlineButton>{group.members.filter(member => !member.removed && member.expert).map(member => <div className="group-member-management" key={member.id}><strong>{member.name}</strong><InlineButton className="groups-text-button" disabled={active || busy} onClick={() => dialog.requestConfirmation({ title: `更新${member.name}的专家配置？`, description: "将使用本机最新配置重新开始，历史发言保留。", confirmLabel: "更新", action: () => change("refresh", member.id) })}>更新配置</InlineButton><InlineButton className="groups-text-button" disabled={active || busy || member.id === group.coordinatorId} onClick={() => dialog.requestConfirmation({ title: `移除${member.name}？`, description: "历史发言和交付物保留。", confirmLabel: "移除", action: () => change("remove", member.id) })}>移除</InlineButton></div>)}<p className="groups-muted">成员记忆只在本群内复用。更换模型或更新配置会保留记忆；更换工作区会隔离记忆。可直接请成员记住、更正或忘记，也可在此清除。</p>{group.members.filter(member => !member.removed).map(member => <div className="group-member-management" key={`memory-${member.id}`}><strong>{member.name}</strong><InlineButton className="groups-text-button" disabled={active || busy} onClick={() => dialog.requestConfirmation({ title: `清除${member.name}的记忆？`, description: "仅清除该成员的群内记忆，之后不再自动引用旧群聊。聊天记录和群约定保留。", danger: true, confirmLabel: "清除", action: () => change("clear_memory", member.id) })}>清除成员记忆</InlineButton></div>)}{dialog.dialog}</details>;
}

export function DecisionList({ group, onChanged, onError }: { group: Group; onChanged: () => void; onError: (error: string) => void }) {
  const dialog = useAppDialog(group.id);
  const [count, setCount] = useState(20), [showVoided, setShowVoided] = useState(false);
  const [busy, setBusy] = useState(false);
  const records = [...group.decisions].reverse().filter(decision => showVoided || !decision.voided);
  const change = async (id: string, action: "edit" | "void" | "restore", text?: string) => {
    setBusy(true);
    try { await groupDecisionChange(group.id, id, action, text); onChanged(); }
    finally { setBusy(false); }
  };
  if (!group.decisions.length) return null;
  return <section className="group-decisions"><h3>群约定</h3><label className="groups-muted"><input type="checkbox" checked={showVoided} onChange={event => { setShowVoided(event.target.checked); setCount(20); }} />显示已作废约定</label>
    {!records.length && <p className="groups-muted">暂无有效群约定。</p>}
    {records.slice(0, count).map(decision => <div className={`group-decision${decision.voided ? " is-voided" : ""}`} key={decision.id}><p>{decision.text}</p><small>{decision.voided ? "已作废 · 后续工作不再采用" : decision.confirmed ? "已由你确认" : "待你确认"}</small><div className="group-decision__actions">
      {!decision.confirmed && !decision.voided && <InlineButton className="groups-text-button" disabled={busy} onClick={async () => { setBusy(true); try { await groupDecision(group.id, "", "", decision.id); onChanged(); } catch (error) { onError(String(error)); } finally { setBusy(false); } }}>确认为群约定</InlineButton>}
      {!decision.voided && <><InlineButton className="groups-text-button" disabled={busy} onClick={() => dialog.requestInput({ title: "更正群约定", description: "更正后用于后续工作，原内容会保留在修改记录中。", fields: [{ name: "text", label: "约定内容", defaultValue: decision.text, multiline: true, required: true, maxLength: 2000 }], confirmLabel: "保存更正", action: values => change(decision.id, "edit", values.text.trim()) })}>更正</InlineButton><InlineButton className="groups-text-button" disabled={busy} onClick={() => dialog.requestConfirmation({ title: "作废这条群约定？", description: "后续工作不再采用此约定。原记录保留，当前工作继续。", confirmLabel: "作废", action: () => change(decision.id, "void") })}>作废</InlineButton></>}
      {decision.voided && <InlineButton className="groups-text-button" disabled={busy} onClick={() => dialog.requestConfirmation({ title: "恢复这条群约定？", description: decision.text, confirmLabel: "恢复", action: () => change(decision.id, "restore") })}>恢复约定</InlineButton>}
    </div>{!!decision.history?.length && <details className="group-reference"><summary>修改记录（{decision.history.length}）</summary>{decision.history.map((version, index) => <p key={index}><small>{version.action === "void" ? "作废" : version.action === "restore" ? "恢复" : "更正前"} · {new Date(version.changedAt).toLocaleString()}</small><br />{version.text}</p>)}</details>}</div>)}
    {records.length > count && <InlineButton className="groups-text-button" onClick={() => setCount(value => value + 20)}>加载更多约定（{Math.min(count, records.length)} / {records.length}）</InlineButton>}{dialog.dialog}
  </section>;
}
