import { ShieldCheck } from "lucide-react";
import { Button, InlineButton } from "@/components/Button";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, FileText } from "lucide-react";
import { useAppDialog } from "./AppDialog";
import { ProjectDeliveryPreview } from "./ProjectResourcePreview";
import type { ProjectTasksProps } from "./ProjectTasks";
import { sameDocument, taskDocuments, taskExecutionReserved } from "./ProjectTaskContext";
import { filesystemPickFiles } from "@/lib/agent-client";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import { sameTaskOutput, taskIsWaiting, type UnifiedTask } from "@/lib/project-tasks";
import {
  canEditTeamProject, captureTeamProjectOperation, teamSubmitDelivery,
  type ProjectDelivery, type TeamProjectSnapshot, type TeamTask,
} from "@/lib/team-project-client";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { attachmentSizeLabel } from "@/lib/attachment-preview";

const labels = { submitted: "待审核", accepted: "已通过", returned: "已退回", published: "已发布" };
type Receipt = { delivery: ProjectDelivery; revision: number };
type Props = {
  config: ProjectTasksProps;
  row: UnifiedTask;
  outputs: TaskArtifact[];
  actor?: string;
  previewId?: string;
  onPreview: (id?: string) => void;
};
export function deliveryPermissions(snapshot: TeamProjectSnapshot, task: TeamTask, actor?: string) {
  const writer = !!actor && canEditTeamProject(snapshot.role);
  const owner = writer && actor === task.assigneeId;
  const reviewer = writer && (task.reviewerId ? actor === task.reviewerId : snapshot.role === "admin");
  const status = task.deliveryStatus ?? task.delivery?.status;
  const idle = !taskExecutionReserved(snapshot, task);
  return {
    submit: idle && owner && ["pending", "blocked", "review"].includes(task.status)
      && (!status || status === "returned"),
    review: idle && reviewer && task.status === "review" && status === "submitted",
    publish: idle && (writer && task.delivery?.submitterId === actor || reviewer)
      && task.status === "accepted" && status === "accepted",
  };
}

function filename(path: string) { return path.replace(/\\/g, "/").split("/").pop() ?? path; }

/** Every operation targets a specific server revision. Keep the request id across retries of the same dialog. */
function requestKey() {
  let previous: string | undefined;
  let id: string;
  return (value: string) => {
    if (previous !== value) { id = crypto.randomUUID(); previous = value; }
    return id;
  };
}

export function ProjectReviewDocuments(props: Props) {
  const { config, row, outputs, actor, previewId, onPreview } = props;
  const snapshot = config.workspace.snapshot!;
  const task = row.remote!;
  const current = task.delivery;
  const boundary = useOrgSessionStore(s => s.boundaryRevision);
  const scope = JSON.stringify([boundary, config.account, config.project.id, snapshot.id, task.id]);
  const live = useRef({ props, scope });
  live.current = { props, scope };
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { requestInput, requestConfirmation, dialog } = useAppDialog(scope);
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState(false);
  const requestForPreview = useRef(requestKey());
  const uploading = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const allowed = deliveryPermissions(snapshot, task, actor);
  const person = (id?: string | null) => snapshot.members.find(member => id === member.userId)?.displayName ?? "项目成员";
  const reviewer = task.reviewerId ? person(task.reviewerId) : "项目管理员";
  const waiting = taskIsWaiting(row);
  const history = [...(task.deliveries ?? [])].sort((a, b) => b.version - a.version);
  if (current && !history.some(file => file.id === current.id)) history.unshift(current);

  function check(action: keyof ReturnType<typeof deliveryPermissions>) {
    const active = live.current.props;
    const latest = active.row.remote;
    const team = active.config.workspace.snapshot;
    const org = useOrgSessionStore.getState();
    if (!mounted.current || scope !== live.current.scope || org.boundaryRevision !== boundary || org.session?.user?.id !== actor
      || !team?.reviewDocuments || team.id !== config.sharedId || !latest || latest.revision !== task.revision
      || latest.delivery?.id !== current?.id || !deliveryPermissions(team, latest, actor)[action]) {
      throw new Error("任务、审核权限或文件版本已变化，请刷新后重新核对。");
    }
    if (action !== "review" && taskIsWaiting(active.row)) throw new Error("前置任务尚未就绪，请核对输入资料。");
    return active;
  }
  async function finish(result: Receipt, status: ProjectDelivery["status"]) {
    if (!result?.delivery?.id || result.delivery.status !== status || !Number.isInteger(result.revision) || result.revision <= task.revision
      || status !== "submitted" && result.delivery.id !== current?.id) {
      throw new Error("服务端尚未确认操作结果，请刷新后核对。");
    }
    await config.workspace.refresh();
  }
  function submit(source: { path: string } | { shared: true }) {
    const requestId = requestKey();
    const shared = "shared" in source;
    const choices = shared ? taskDocuments(config.project, snapshot) : [];
    const name = shared ? "" : filename(source.path);
    requestInput({
      title: "提交成果审核",
      description: shared ? "已共享的资料仍对项目成员可见。审核人是" + reviewer + "。"
        : "「" + name + "」将作为审核文件上传到「" + snapshot.name + "」，由" + reviewer + "审核。发布前不会加入全体成员的项目资料。",
      fields: [
        ...(shared ? [{ name: "id", label: "共享资料", required: true,
          options: choices.map(doc => ({ value: doc.id, label: doc.title + " · V" + doc.version })) }] : []),
        { name: "note", label: "提交说明", multiline: true, maxLength: 2000, rows: 3 },
      ],
      confirmLabel: shared ? "提交审核" : "上传并提交审核",
      action: async values => {
        const identity = captureTeamProjectOperation();
        const active = check("submit");
        const body = { expectedRevision: task.revision, clientRequestId: requestId(JSON.stringify([values.id, values.note])),
          note: values.note.trim() || undefined };
        if ("shared" in source) {
          const selected = choices.find(doc => doc.id === values.id);
          if (!selected || !taskDocuments(active.config.project, active.config.workspace.snapshot).some(doc => sameDocument(doc, selected)))
            throw new Error("共享文件已更新或无法访问，请重新选择。");
          const receipt = await config.workspace.mutate<Receipt>("submitDelivery", { ...body, documentId: selected.id }, task.id);
          identity.assertCurrent();
          return finish(receipt, "submitted");
        }
        const path = source.path;
        identity.assertCurrent();
        const receipt = await teamSubmitDelivery(snapshot.id, task.id, path, body, identity);
        identity.assertCurrent();
        await finish(receipt, "submitted");
      },
    });
  }
  async function pickFile() {
    if (choosing) return;
    setChoosing(true); setError("");
    try {
      check("submit");
      const [path] = await filesystemPickFiles({ title: "选择要提交审核的文件", multiple: false, maxFiles: 1 });
      if (path) { check("submit"); submit({ path }); }
    } catch (failure) { setError(String(failure).replace(/^Error:\s*/, "")); }
    finally { setChoosing(false); }
  }
  function review(decision: "accepted" | "returned") {
    if (!current) return;
    const requestId = requestKey();
    const returning = decision === "returned";
    requestInput({
      title: returning ? "退回任务修改" : "确认验收任务？",
      description: "「" + current.title + "」· V" + current.version + (returning
        ? " 将保留在历史记录中，负责人可以重新提交。" : " 审核通过后仍需单独发布。"),
      fields: [{ name: "note", label: returning ? "退回原因" : "审核意见", required: returning, multiline: true, maxLength: 2000, rows: 3 }],
      confirmLabel: returning ? "退回任务" : "确认验收",
      action: async ({ note }) => {
        const active = check("review");
        if (!returning && taskIsWaiting(active.row)) throw new Error("前置任务尚未就绪，请核对后再审核。");
        const result = await config.workspace.mutate<Receipt>("reviewDelivery", {
          deliveryId: current.id, clientRequestId: requestId(note), expectedRevision: task.revision, decision, note: note.trim() || undefined,
        }, task.id);
        await finish(result, decision);
      },
    });
  }
  function publish() {
    if (!current) return;
    const clientRequestId = crypto.randomUUID();
    requestConfirmation({
      title: "发布到项目讨论？",
      description: "将「" + current.title + "」V" + current.version + " 发布到「" + snapshot.name
        + "」的讨论与项目资料，全部项目成员均可查看。历史版本会保留。",
      confirmLabel: "发布成果",
      action: async () => {
        check("publish");
        const result = await config.workspace.mutate<Receipt>("publishDelivery",
          { expectedRevision: task.revision, deliveryId: current.id, clientRequestId }, task.id);
        await finish(result, "published");
      },
    });
  }
  const controls = (file: ProjectDelivery) => {
    if (file.status === "published") {
      const discussion = file.messageId ?? task.sourceMessageId;
      return <div className="project-task-actions project-task-review">
        {file.documentId && config.onOpenAsset && <InlineButton type="button" className="pd-btn"
          onClick={() => config.onOpenAsset?.(file.documentId!, true)}>打开项目文件</InlineButton>}
        {discussion && config.onOpenSourceMessage && <InlineButton type="button" className="pd-btn"
          onClick={() => config.onOpenSourceMessage?.(discussion, true)}>查看发布讨论<ArrowUpRight size={14} /></InlineButton>}
      </div>;
    }
    return file.id === current?.id && (allowed.review || allowed.publish) &&
    <div className="project-task-actions project-task-review">
      {allowed.review && <>
        <InlineButton type="button" className="pd-btn" onClick={() => review("returned")}>退回修改</InlineButton>
        <InlineButton type="button" className="pd-btn pd-btn--primary" disabled={waiting} onClick={() => review("accepted")}>确认验收</InlineButton>
      </>}
      {allowed.publish && <InlineButton type="button" className="pd-btn pd-btn--primary" disabled={waiting} onClick={publish}>发布到项目讨论</InlineButton>}
    </div>;
  };
  if (config.mode === "review") {
    const file = outputs.find(item => config.reviewOutput && sameTaskOutput(item, config.reviewOutput));
    const verified=config.verifiedOutput;
    if (submitted || current?.status==="submitted" && actor===current.submitterId && file) return <p role="status">已送审，仅提交人和审核人可见。</p>;
    if (!file || !allowed.submit || !verified) return null;
    const send = async () => {
      if (uploading.current) return;
      uploading.current = true; setChoosing(true); setError("");
      try {
        const identity=captureTeamProjectOperation();
        const active=check("submit");
        if (!active.outputs.some(item=>sameTaskOutput(item,file)) || active.config.verifiedOutput?.revision!==verified.revision ||
            active.config.verifiedOutput?.absolute!==verified.absolute) throw new Error("文件已更改，请重新预览后再送审。");
        const key=JSON.stringify([snapshot.id,task.id,task.revision,verified.absolute,verified.revision]);
        const receipt=await teamSubmitDelivery(snapshot.id,task.id,verified.absolute,{
          expectedRevision:task.revision,expectedFileRevision:verified.revision,clientRequestId:requestForPreview.current(key),
        },identity);
        identity.assertCurrent();
        await finish(receipt,"submitted");
        setSubmitted(true);
      } catch(err) { setError(String(err).replace(/^Error:\s*/,"")); }
      finally { uploading.current=false; setChoosing(false); }
    };
    return <div className="project-task-review project-confirm-review">
      <div>提交给{reviewer}<small>送审后不会直接发布到群里</small></div>
      <Button variant="primary" disabled={waiting || choosing} loading={choosing} onClick={()=>void send()}>
        <ShieldCheck size={16}/>确认送审
      </Button>
      {error && <p role="alert">{error}</p>}
    </div>;
  }
  if (previewId) {
    const file = history.find(item => item.id === previewId);
    return file ? <ProjectDeliveryPreview key={file.id} projectId={snapshot.id} taskId={task.id} file={file} onBack={() => onPreview()}>
      {controls(file)}{dialog}
    </ProjectDeliveryPreview> : <div className="project-task-note">文件已移除或访问权限已变更。
      <InlineButton type="button" className="pd-btn" onClick={() => onPreview()}>返回任务详情</InlineButton>
    </div>;
  }
  const card = (file: ProjectDelivery) => <article className="project-review-file" key={file.id}>
    <InlineButton type="button" className="project-task-link" onClick={() => onPreview(file.id)}>
      <FileText size={16} /><span>V{file.version} · {file.title}</span><ArrowUpRight size={15} />
    </InlineButton>
    <small>{labels[file.status]} · {file.documentId ? "项目成员可见" : "仅提交人和审核人可见"} · {attachmentSizeLabel(file.byteSize)}</small>
    <small>{person(file.submitterId)} 提交 · {new Date(file.submittedAt).toLocaleString()}</small>
    {file.note && <p>{file.note}</p>}
    {!!file.reviewedAt && <small>{file.reviewedBy || file.reviewerId ? person(file.reviewedBy || file.reviewerId) : "项目管理员"} 审核 · {new Date(file.reviewedAt).toLocaleString()}</small>}
    {file.reviewNote && <p>{file.reviewNote}</p>}
    {!!file.publishedAt && <small>已发布 · {new Date(file.publishedAt).toLocaleString()}</small>}
    {controls(file)}
  </article>;
  if (!history.length && !task.deliveryStatus && !allowed.submit && task.status !== "review") return null;
  const previous = history.filter(item => current?.id !== item.id);
  return <section className="project-review-documents">
    <h4>成果与审核</h4>
    {current ? card(current) : task.deliveryStatus
      ? <small>{labels[task.deliveryStatus]} · 当前账号无法查看审核文件。</small>
      : task.status === "review" && <small>{task.assignmentId ? "本轮执行已结束，等待负责人提交审核文件。"
        : "此任务沿用原审核流程，项目管理员可直接验收或退回。" + (task.assigneeId ? "负责人也可先提交审核文件。" : "")}</small>}
    {allowed.submit && <>
      {task.status === "review" && config.onPreviewOutput && outputs.map(output => <InlineButton type="button" key={output.id} className="project-task-link"
        disabled={waiting} onClick={() => config.onPreviewOutput?.(output)}>预览并送审 · {filename(output.path)}<ArrowUpRight size={15} /></InlineButton>)}
      <div className="project-task-actions">
        <InlineButton type="button" className="pd-btn" disabled={waiting || choosing} onClick={() => void pickFile()}>
          {current?.status === "returned" ? "提交新版本" : "提交本机文件"}
        </InlineButton>
        {taskDocuments(config.project, snapshot).length > 0 && <InlineButton type="button" className="pd-btn" disabled={waiting}
          onClick={() => submit({ shared: true })}>提交共享资料</InlineButton>}
      </div>
      {error && <p className="project-inline-error" role="alert">{error}</p>}
    </>}
    {!!previous.length && <details><summary>历史版本 · {previous.length}</summary>{previous.map(card)}</details>}
    {dialog}
  </section>;
}
