import { useState } from "react";
import { CircleCheck, Folder } from "lucide-react";
import { displayPath } from "@/lib/display-path";
import { WorkFolderAction } from "./WorkFolderNotice";

// The confirming button disappears on success. Keep Tab moving through
// the next project instead of restarting at the top of the import dialog.
function focusLinkedRow(status: HTMLSpanElement | null) {
  status?.focus({ preventScroll: true });
}

/** Pending projects use the IDs assigned to them on this computer. */
export function WorkFolderLinks({ projects }: { projects: readonly { id: string; name: string }[] }) {
  const [linked, setLinked] = useState(() => new Map<string, string>());
  if (!projects.length) return null;
  const count = projects.filter(({ id }) => linked.has(id)).length;

  return <section className="work-folder-links" aria-label="项目工作文件夹">
    <div className="work-folder-links__title">
      <strong>项目工作文件夹</strong>
      <span role="status">已关联 {count} / {projects.length}</span>
    </div>
    {count < projects.length && <p>为新任务选择本机文件夹，也可以稍后在项目的「项目主页」中关联。</p>}
    <ul>
      {projects.map(project => {
        const folder = displayPath(linked.get(project.id) ?? "");
        return <li key={project.id}>
          <Folder aria-hidden="true" size={16} />
          <div className="work-folder-links__project">
            <span title={project.name}>{project.name}</span>
            {folder && <small data-tip-overflow={folder} dir="auto">{folder}</small>}
          </div>
          {folder ? <span className="work-folder-links__done" ref={focusLinkedRow} tabIndex={-1}>
            <CircleCheck aria-hidden="true" size={15} />已关联
          </span> : <WorkFolderAction project={project}
            onLinked={path => setLinked(previous => new Map(previous).set(project.id, path))} />}
        </li>;
      })}
    </ul>
  </section>;
}
