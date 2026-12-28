import { Input } from "@/components/ui/input";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown, ChevronRight, CircleCheck, Download, FileArchive, FileText, Folder,
  FolderOpen, FolderSearch, LockKeyhole, MessageSquare, X,
} from "lucide-react";
import { filesystemPickFiles } from "@/lib/agent-client";
import { openLocalPath } from "@/lib/markdown-host";
import { useModalFocus } from "@/lib/use-modal-focus";
import { attachmentBasename } from "@/lib/user-message";
import {
  discardWorkPreview, exportWorkBackup, importWorkBackup, inspectWorkBackup, listWorkRecords, unlockWorkBackup,
  type WorkBackupRequest, type WorkCatalog, type WorkImportResult, type WorkPreview,
  type WorkSelection, type WorkSession,
} from "@/lib/work-backup";
import { InlineButton, Button, IconButton } from "./Button";
import { WorkFolderLinks } from "./WorkFolderLinks";
import "@/styles/work-backup.css";

type ExportRequest = Extract<WorkBackupRequest, { mode: "export" }>;
type Choice = WorkSession & { kind: "session" | "discussion" | "project" };
type Group = { name: string; projectId?: string; choices: Choice[]; excludedOrganizationTasks?: number };
type BackupProps = {
  request: WorkBackupRequest;
  onClose: () => void;
  onView: (result: WorkImportResult) => void;
  onConfigureModel?: () => void;
};

function groupsFor(catalog: WorkCatalog) {
  const session = (s: WorkSession): Choice => ({ ...s, kind: "session" });
  const groups: Group[] = catalog.projects.map(project => {
    const choices = project.sessions.map(session);
    if (project.discussion) choices.unshift({ kind: "discussion", id: project.id, title: "讨论会话", archived: false });
    // A project without any conversations is still a portable record.
    if (!choices.length) choices.push({ kind: "project", id: project.id, title: project.name, archived: false });
    return { name: project.name, projectId: project.id, choices, excludedOrganizationTasks: project.excludedOrganizationTasks };
  });
  if (catalog.sessions.length) groups.push({ name: "独立任务", choices: catalog.sessions.map(session) });
  return groups;
}

function selectedScope(groups: Group[], chosen: Set<Choice>, all: boolean) {
  const projectIds: string[] = [];
  const discussionIds: string[] = [];
  const sessionIds = new Set<string>();
  let archived = 0;
  let organization = 0;
  for (const group of groups) {
    let included = false;
    for (const choice of group.choices) {
      if (!all && !chosen.has(choice)) continue;
      included = true;
      if (choice.kind === "discussion") discussionIds.push(choice.id);
      if (choice.kind === "session" && !sessionIds.has(choice.id)) {
        sessionIds.add(choice.id);
        if (choice.archived) archived++;
        if (choice.organization) organization++;
      }
    }
    if (group.projectId && included) projectIds.push(group.projectId);
  }
  const selection: WorkSelection = all
    ? { all, projectIds: [], discussionIds: [], sessionIds: [] }
    : { all, projectIds, discussionIds, sessionIds: [...sessionIds] };
  return { selection, projects: projectIds.length, conversations: sessionIds.size + discussionIds.length, archived, organization };
}

function validPassword(value: string) {
  const length = Array.from(value).length;
  return value.trim().length > 0 && length >= 10 && length <= 128;
}

function counts(projects: number, conversations: number, files = 0) {
  return [projects > 0 && `${projects} 个项目`, `${conversations} 条对话`, files > 0 && `${files} 个文件`]
    .filter(Boolean).join(" · ");
}

function GroupChoices({ group, chosen, toggle, initialOpen }: {
  group: Group; chosen: Set<Choice>; toggle: (items: Choice[]) => void; initialOpen: boolean;
}) {
  const { name, choices, projectId, excludedOrganizationTasks = 0 } = group;
  const total = choices.length;
  const count = choices.filter(item => chosen.has(item)).length;
  const [open, setOpen] = useState(initialOpen);
  const metadataOnly = choices[0].kind === "project";
  return (
    <div className="work-backup__group" role="group" aria-label={name}>
      <div className="work-backup__parent">
        <label>
          <input type="checkbox" checked={count === total} onChange={() => toggle(choices)}
            ref={el => { if (el) el.indeterminate = count > 0 && count < total; }} />
          {projectId ? <Folder size={16} aria-hidden="true" /> : <MessageSquare size={16} aria-hidden="true" />}
          <span title={name}>{name}</span>
        </label>
        {excludedOrganizationTasks > 0 && <small>不含 {excludedOrganizationTasks} 条组织任务</small>}
        {metadataOnly && !excludedOrganizationTasks && <small>暂无对话</small>}
        {!metadataOnly &&
          <InlineButton type="button" aria-expanded={open} aria-label={`${open ? "收起" : "展开"}${name}`} onClick={() => setOpen(!open)}>
            {count} / {total}
            {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </InlineButton>}
      </div>
      {!metadataOnly && open && choices.map(item => (
        <label key={item.kind + item.id} className="work-backup__child">
          <input type="checkbox" aria-label={item.organization ? `${item.title}（组织）` : item.title}
            checked={chosen.has(item)} onChange={() => toggle([item])} />
          <span title={item.title}>{item.title}</span>
          {item.organization && <small>组织</small>}
          {item.archived && <small>已归档</small>}
        </label>
      ))}
    </div>
  );
}

function ExportForm({ catalog, request, busy, perform, onClose, onSaved }: {
  catalog: WorkCatalog; request: ExportRequest; busy: boolean;
  perform: (task: () => Promise<void>) => void;
  onClose: () => void; onSaved: (path: string, summary: string) => void;
}) {
  const [groups] = useState(() => groupsFor(catalog));
  const [all, setAll] = useState(!request.projectId && !request.discussionId && !request.sessionIds);
  const [preset] = useState(() => {
    const ids = new Set(request.sessionIds);
    const included = new Set<Choice>();
    let foundProject = !request.projectId;
    let foundDiscussion = !request.discussionId;
    for (const group of groups) {
      const wholeProject = request.projectId && request.projectId === group.projectId;
      if (wholeProject) foundProject = true;
      for (const choice of group.choices) {
        const discussion = choice.kind === "discussion" && request.discussionId === choice.id;
        const session = choice.kind === "session" && ids.delete(choice.id);
        if (discussion) foundDiscussion = true;
        if (wholeProject || discussion || session) included.add(choice);
      }
    }
    return { included, missing: !foundProject || !foundDiscussion || ids.size > 0 };
  });
  const [chosen, setChosen] = useState(preset.included);
  const [files, setFiles] = useState<string[]>([]);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const { selection, projects, conversations, archived, organization } = selectedScope(groups, chosen, all);
  const invalidPassword = !!organization && (!validPassword(password) || password !== confirmation);
  function clearPassword() {
    setPassword("");
    setConfirmation("");
  }
  useEffect(() => {
    if (!organization) clearPassword();
  }, [organization]);
  const missing = !all && preset.missing;
  const singleProject = !all && !missing && projects === 1
    ? groups.find(group => group.projectId === selection.projectIds[0]) : undefined;
  const onlyIndependent = !all && !missing && projects === 0 && chosen.size > 0;
  const excluded = onlyIndependent ? 0 : (singleProject ?? catalog).excludedOrganizationTasks ?? 0;
  const summary = counts(projects, conversations);
  function selectPersonal() {
    const selected = all ? groups.flatMap(group => group.choices) : [...chosen];
    setChosen(new Set(selected.filter(choice => !choice.organization)));
    setAll(false);
  }
  function toggle(items: Choice[]) {
    const next = new Set(chosen);
    const remove = items.every(item => next.has(item));
    for (const item of items) {
      if (remove) next.delete(item);
      else next.add(item);
    }
    setChosen(next);
  }
  function pickFiles() {
    perform(async () => {
      const paths = await filesystemPickFiles({ title: "选择随备份携带的工作区文件", multiple: true, maxFiles: 64 });
      const unique = [...new Set([...files, ...paths])];
      if (unique.length > 64) throw new Error("一次最多附带 64 个文件");
      setFiles(unique);
    });
  }

  return <>
    <div className="work-backup__body">
      <fieldset disabled={busy}>
        <div className="work-backup__range">
          <label><input name="backup-range" type="radio" checked={all} onChange={() => setAll(true)} />全部项目和对话</label>
          <label><input name="backup-range" type="radio" checked={!all} onChange={() => setAll(false)} />自选内容</label>
          {!all && chosen.size > 0 && <Button size="compact" variant="ghost" onClick={() => setChosen(new Set())}>清空选择</Button>}
        </div>
        {(missing || excluded > 0) && (
          <p role={missing ? "alert" : "note"} className="work-backup__warning">
            {missing && "部分所选内容在本机没有可备份的记录，请核对备份范围。"}
            {excluded > 0 && `${singleProject ? "该项目" : "本机"}有 ${excluded} 条组织关联任务暂时无法备份，未计入所选对话。`}
          </p>
        )}
        {!groups.length ? <p className="work-backup__summary">本机暂无可备份的项目和对话。</p> : all ? (
          <div className="work-backup__summary">
            <strong>{summary}</strong>
            <p>包含本机项目讨论、项目内任务和独立任务{archived > 0 && `，其中 ${archived} 条对话已归档`}。</p>
          </div>
        ) : (
          <div className="work-backup__tree">
            {groups.map((group, i) => (
              <GroupChoices key={group.projectId ?? "independent"} group={group} chosen={chosen} toggle={toggle}
                initialOpen={chosen.size ? group.choices.some(item => chosen.has(item)) : i === 0 || !group.projectId} />
            ))}
          </div>
        )}
        {organization > 0 && <div className="work-backup__notice work-backup__protection">
          <div className="work-backup__lock-heading">
            <strong><LockKeyhole size={16} aria-hidden="true" />加密 {organization} 条组织任务</strong>
            {conversations > organization && <Button variant="ghost" size="compact" onClick={selectPersonal}>仅选个人记录</Button>}
          </div>
          <p>导出和还原时需登录原组织账号并验证项目权限。密码仅保护组织任务，遗失后无法找回。</p>
          <div className="work-backup__passwords">
            <Input embedded type="password" autoComplete="new-password" aria-label="备份密码" placeholder="备份密码（10–128 个字符）"
              value={password} onChange={event => setPassword(event.target.value)} />
            <Input embedded type="password" autoComplete="new-password" aria-label="确认备份密码" placeholder="再次输入备份密码"
              value={confirmation} onChange={event => setConfirmation(event.target.value)} />
          </div>
          {password && !validPassword(password)
            ? <p role="status">请使用 10–128 个字符，不能全为空格。</p>
            : confirmation && password !== confirmation && <p role="status">两次输入的密码不一致。</p>}
        </div>}
        <div className="work-backup__attachments">
          <div className="work-backup__files">
            <label><input type="checkbox" checked={files.length > 0} disabled={!groups.length}
              onChange={event => event.target.checked ? pickFiles() : setFiles([])} />附带工作区文件</label>
            {files.length > 0 && <>
              <span>已选 {files.length} 个文件</span>
              <Button size="compact" variant="ghost" onClick={pickFiles} disabled={files.length >= 64}>继续添加</Button>
            </>}
          </div>
          {files.length > 0 && <ul aria-label="附带的文件">{files.map(path => (
            <li key={path}>
              <FileText size={16} aria-hidden="true" /><span title={path}>{attachmentBasename(path)}</span>
              <IconButton label={`移除 ${attachmentBasename(path)}`} aria-description={path}
                onClick={() => setFiles(files.filter(f => f !== path))}><X size={14} /></IconButton>
            </li>
          ))}</ul>}
          <p>仅备份本机记录和所选文件，不含模型配置或登录凭据。请妥善保管 ZIP 文件。</p>
        </div>
      </fieldset>
    </div>
    <footer>
      <span role="status">{all ? "保存为 ZIP 文件" : `已选 ${summary}`}</span>
      <Button disabled={busy} onClick={onClose}>取消</Button>
      <Button variant="primary" disabled={busy || invalidPassword || (!projects && !conversations)} onClick={() => perform(async () => {
        clearPassword();
        const path = await (organization ? exportWorkBackup(selection, files, password) : exportWorkBackup(selection, files));
        if (path) onSaved(path, counts(projects, conversations, files.length));
      })}>
        <Download size={16} aria-hidden="true" />导出备份
      </Button>
    </footer>
  </>;
}

function ImportForm({ preview, busy, onUnlock, onImport, onClose }: {
  preview: WorkPreview; busy: boolean; onUnlock: (password: string) => void;
  onImport: () => void; onClose: () => void;
}) {
  const { projects, conversations, files, missingFolders, fileName, added, skipped,
    organizationCount = 0, organizationLocked: locked } = preview;
  const [password, setPassword] = useState("");
  const hasPersonal = projects > 0 || conversations > 0 || files > 0;
  const canUnlock = !busy && !!password.trim();
  function unlock() {
    if (!canUnlock) return;
    setPassword("");
    onUnlock(password);
  }
  return <>
    <div className="work-backup__body">
      <div className="work-backup__summary work-backup__file">
        <FileArchive size={22} aria-hidden="true" />
        <div><strong>{fileName}</strong>
          <p>{locked && !hasPersonal ? "仅含组织任务" : <>{locked && "个人部分 · "}{counts(projects, conversations, files)}</>}</p>
        </div>
        <span><CircleCheck size={16} aria-hidden="true" />已校验</span>
      </div>
      {locked && <div className="work-backup__notice work-backup__protection">
        <strong><LockKeyhole size={16} aria-hidden="true" />{organizationCount} 条组织任务待解锁</strong>
        <p>请登录原组织账号并输入备份密码，验证项目权限后可一起导入。{hasPersonal && "也可以先导入个人记录，稍后再打开同一份 ZIP。"}</p>
        <div className="work-backup__passwords">
          <Input embedded type="password" autoComplete="off" aria-label="备份密码" placeholder="输入导出时设置的备份密码"
            disabled={busy} value={password} onChange={event => setPassword(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) unlock(); }} />
        </div>
      </div>}
      {(!locked || hasPersonal) && <div className="work-backup__notice">
        <strong>{locked ? "个人记录" : "将导入到这台电脑"}</strong>
        {!locked && organizationCount > 0 && <p role="status">已解锁 {organizationCount} 条组织任务，已计入下方数量。</p>}
        <p>新增 {added} 条对话{skipped > 0 && `，跳过 ${skipped} 条已有对话`}。</p>
        <p>本机续聊的内容会保留。同名但历史不同的对话会分别保存。</p>
        {files > 0 && <p>每次导入都会把随附文件保存到新文件夹，不会覆盖已有文件。</p>}
      </div>}
      {missingFolders.length > 0 && <div className="work-backup__notice">
        <strong><FolderSearch size={18} aria-hidden="true" />「{missingFolders[0]}」{missingFolders.length > 1 && `等 ${missingFolders.length} 个项目`}需要重新关联文件夹</strong>
        <p>可以先导入并查看历史对话，需要使用项目文件时再关联本机文件夹。</p>
      </div>}
    </div>
    <footer>
      <Button disabled={busy} onClick={onClose}>取消</Button>
      {(!locked || hasPersonal) && <Button variant={locked ? "secondary" : "primary"} disabled={busy}
        onClick={() => { setPassword(""); onImport(); }}>
        {locked ? "仅导入个人记录" : busy ? "正在导入…" : "确认导入"}
      </Button>}
      {locked && <Button variant="primary" disabled={!canUnlock} onClick={unlock}>解锁组织任务</Button>}
    </footer>
  </>;
}

const RESTART_HINT = "当前桌面端尚未加载备份功能。请从应用菜单或系统托盘退出 EchoPilot，再重新打开。若仍无法使用，请更新桌面端。";

function reason(cause: unknown, prefix = "") {
  const message = (cause instanceof Error ? cause.message : String(cause)).replace(/^Error:\s*/i, "").trim();
  // A hot-reloaded WebView can be newer than the running Tauri process.
  if (/^Command work_backup_\w+ not found$/i.test(message)) return RESTART_HINT;
  return prefix + message;
}

function discard(token: string) {
  void discardWorkPreview(token).catch(() => {});
}

export function WorkBackupDialog({ request, onClose, onView, onConfigureModel }: BackupProps) {
  const [catalog, setCatalog] = useState<WorkCatalog>();
  const [preview, setPreview] = useState<WorkPreview>();
  const [saved, setSaved] = useState<{ path: string; summary: string }>();
  const [result, setResult] = useState<WorkImportResult>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const cancel = () => { if (!inFlight.current) onClose(); };
  const dialogRef = useModalFocus<HTMLDivElement>(true, cancel);
  const pointerOnBackdrop = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const token = useRef<string>();
  const exporting = request.mode === "export";
  const title = saved ? "备份已导出" : result ? "导入完成" : exporting ? "创建备份" : "导入备份";

  useEffect(() => {
    let alive = true;
    // StrictMode may replay the mount. Only the live effect opens a native picker.
    void Promise.resolve().then(async () => {
      if (!alive) return;
      if (exporting) {
        const data = await listWorkRecords();
        if (alive) setCatalog(data);
        return;
      }
      const candidate = await inspectWorkBackup();
      if (!alive) {
        if (candidate) discard(candidate.token);
      } else if (candidate) {
        token.current = candidate.token;
        setPreview(candidate);
      } else closeRef.current();
    }).catch(cause => {
      if (alive) setError(reason(cause, exporting ? "读取本机记录失败：" : "备份校验失败："));
    });
    return () => {
      alive = false;
      if (token.current) discard(token.current);
      token.current = undefined;
    };
  }, [exporting, retry]);

  async function perform(task: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await task(); }
    catch (cause) { setError(reason(cause)); }
    finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  let content: ReactNode;
  if (saved || result) {
    const path = saved?.path ?? result?.filesDirectory;
    content = <>
      <div className="work-backup__body">
        <div className="work-backup__summary work-backup__file" role="status">
          <CircleCheck size={22} aria-hidden="true" />
          <div>
            <strong>{saved ? attachmentBasename(saved.path) : result?.added === 0 && result.skipped > 0
              ? "这些对话已在本机" : `已新增 ${result?.added} 条对话`}</strong>
            <p>{saved ? saved.summary : result?.skipped
              ? `已跳过 ${result.skipped} 条已有对话，保留本机的最新记录。`
              : "已按原项目归类，可以查看历史记录了。"}</p>
          </div>
        </div>
        {saved && <p>把 ZIP 文件复制到新电脑，在「设置 → 数据管理」中选择「导入备份」。</p>}
        {result && preview?.organizationLocked && <p>本次仅导入个人记录。要恢复组织任务，请登录原组织账号，再导入同一份 ZIP 并解锁。</p>}
        {result?.refreshWarning && <p className="work-backup__warning">{result.refreshWarning}</p>}
        {result?.sessionId && onConfigureModel && <div className="work-backup__model">
          <div><strong>在这台电脑上继续对话</strong><p>现在可以查看历史记录。发送新消息前，请先配置模型。</p></div>
          <Button size="compact" onClick={onConfigureModel}>配置模型</Button>
        </div>}
        {result?.pendingFolders?.length ? <WorkFolderLinks projects={result.pendingFolders} /> :
          result && result.pendingFolders === undefined && !!preview?.missingFolders.length && <p>部分项目的工作文件夹尚未关联，不影响查看历史对话。</p>}
        {path && <Button size="compact" variant="ghost" onClick={() => void openLocalPath(path, {
          type: saved ? "file" : "directory", revealOnly: true, onToast: setError,
        })}><FolderOpen size={15} aria-hidden="true" />{saved ? "打开所在文件夹" : "查看导入的文件"}</Button>}
      </div>
      <footer>
        {result && (result.sessionId || (result.projectId && !result.refreshWarning)) ? <>
          <Button onClick={onClose}>完成</Button>
          <Button variant="primary" onClick={() => onView(result)}>{result.sessionId ? "查看对话" : "查看项目"}</Button>
        </> : <Button variant="primary" onClick={onClose}>完成</Button>}
      </footer>
    </>;
  } else if (error === RESTART_HINT) {
    content = <footer><Button variant="primary" onClick={onClose}>知道了</Button></footer>;
  } else if (catalog && request.mode === "export") {
    content = <ExportForm catalog={catalog} request={request} busy={busy} onClose={onClose} perform={perform}
      onSaved={(path, summary) => setSaved({ path, summary })} />;
  } else if (preview) {
    content = <ImportForm preview={preview} busy={busy} onClose={onClose}
      onUnlock={password => void perform(async () => {
        const unlocked = await unlockWorkBackup(preview.token, password);
        if (token.current === preview.token) setPreview(unlocked);
        else discard(unlocked.token);
      })}
      onImport={() => void perform(async () => {
        try {
          const imported = await importWorkBackup(preview.token);
          token.current = undefined;
          setResult(imported);
        } catch (cause) {
          discard(preview.token);
          token.current = undefined;
          setPreview(undefined);
          throw new Error(reason(cause, "导入失败："));
        }
      })} />;
  } else {
    content = error ? <footer>
      <Button onClick={onClose}>取消</Button>
      <Button variant="primary" onClick={() => { setError(""); setRetry(value => value + 1); }}>{exporting ? "重试" : "重新选择"}</Button>
    </footer> : <div className="work-backup__body" role="status">{exporting ? "正在读取本机记录…" : "请选择备份文件，读取后将先预览内容。"}</div>;
  }

  return createPortal(
    <div className="work-backup-overlay"
      onPointerDown={event => { pointerOnBackdrop.current = event.currentTarget === event.target; }}
      onClick={event => { if (pointerOnBackdrop.current && event.target === event.currentTarget) cancel(); }}>
      <div className="work-backup" ref={dialogRef} role="dialog" aria-modal="true" aria-label={title} aria-busy={busy} tabIndex={-1}>
        <header><h2>{title}</h2><IconButton label="关闭" disabled={busy} onClick={cancel}><X size={17} /></IconButton></header>
        {error && <p className="work-backup__error" role="alert">{error}</p>}
        {content}
      </div>
    </div>, document.body,
  );
}
