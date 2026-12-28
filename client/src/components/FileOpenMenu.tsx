import { invoke } from "@tauri-apps/api/core";
import { AppWindow, ChevronDown, ExternalLink, PanelRightOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { authorizeDocumentArtifact } from "@/lib/artifact-catalog";
import { errorMessage } from "@/lib/artifact-access";
import { basenameOf, extOf } from "@/lib/drop-utils";
import { openLocalPath } from "@/lib/markdown-host";
import type { SessionArtifact } from "@/lib/session-artifacts";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";

interface FileApplication {
  id: string;
  name: string;
  isDefault: boolean;
}

const MAX_OPEN_APPLICATIONS = 4;
const OFFICE_SUITES = ["libreoffice", "soffice", "onlyoffice", "onlyoffice desktop editors", "onlyoffice-desktopeditors", "wps office"];
const APPLICATION_PREFERENCES = [
  {
    extensions: [".doc", ".docx", ".odt", ".rtf", ".pages"],
    applications: ["microsoft word", "winword", "pages", "libreoffice writer", "libreoffice-writer", "swriter", ...OFFICE_SUITES, "textedit", "wordpad", "写字板"],
  },
  {
    extensions: [".xls", ".xlsx", ".xlsm", ".ods", ".csv", ".tsv", ".numbers"],
    applications: ["microsoft excel", "excel", "numbers", "libreoffice calc", "libreoffice-calc", "scalc", ...OFFICE_SUITES],
  },
  {
    extensions: [".ppt", ".pptx", ".odp", ".key"],
    applications: ["microsoft powerpoint", "powerpnt", "keynote", "libreoffice impress", "libreoffice-impress", "simpress", ...OFFICE_SUITES],
  },
  {
    extensions: [".pdf"],
    applications: ["preview", "预览", "adobe acrobat", "adobe acrobat reader", "acrobat", "acrord32", "pdf expert", "okular", "evince"],
  },
  {
    extensions: [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".heic", ".svg"],
    applications: ["preview", "预览", "photos", "照片", "mspaint", "gimp", "krita", "gwenview", "eog"],
  },
  {
    extensions: [".txt", ".md", ".markdown", ".log", ".json", ".yaml", ".yml", ".xml"],
    applications: ["textedit", "notepad", "记事本", "notepad++", "visual studio code", "code", "kate", "gedit", "org.gnome.texteditor"],
  },
  {
    extensions: [".mp4", ".mov", ".mkv", ".webm", ".avi", ".mp3", ".wav", ".m4a", ".flac", ".ogg"],
    applications: ["quicktime player", "vlc", "iina", "windows media player", "wmplayer", "mpv"],
  },
];

function visibleApplications(apps: FileApplication[], path: string): FileApplication[] {
  const extension = extOf(path);
  const preferred = APPLICATION_PREFERENCES.find(({ extensions }) => extensions.includes(extension))?.applications ?? [];
  const ranked = apps.map(app => {
    const id = basenameOf(app.id).toLowerCase().replace(/\.(app|exe|desktop)$/, "");
    const name = app.name.trim().toLowerCase();
    const preference = preferred.findIndex(candidate => candidate === id || candidate === name);
    const rank = app.isDefault ? -1 : preference < 0 ? preferred.length : preference;
    return { app, rank };
  });
  // Reserve one row for the system action when the native lookup has no named default.
  const limit = apps.some(app => app.isDefault) ? MAX_OPEN_APPLICATIONS : MAX_OPEN_APPLICATIONS - 1;
  return ranked.sort((first, second) => first.rank - second.rank).slice(0, limit).map(({ app }) => app);
}

export function FileOpenMenu({ file, name, cwd, sessionId, onPreview, onToast }: {
  file: SessionArtifact;
  name: string;
  cwd?: string;
  sessionId?: string;
  onPreview: () => void;
  onToast?: (message: string) => void;
}) {
  const [apps, setApps] = useState<FileApplication[] | "error" | null>(null);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const source = { path: file.path, cwd: cwd ?? null };
  const authorize = async () => {
    if (sessionId) await authorizeDocumentArtifact(sessionId, file);
  };
  const onOpenChange = (open: boolean) => {
    const request = ++generation.current;
    if (!open) return;
    setApps(null);
    void authorize().then(() => invoke<FileApplication[]>("file_open_applications", source))
      .then(result => {
        if (request === generation.current) setApps(visibleApplications(result ?? [], file.path));
      }, () => {
        if (request === generation.current) setApps("error");
      });
  };
  const openWith = (applicationId: string) => {
    void authorize().then(() => invoke("open_file_with_application", { ...source, applicationId }))
      .catch(error => onToast?.(errorMessage(error)));
  };
  const openDefault = () => {
    void authorize().then(() => openLocalPath(file.path, { cwd, onToast, revealFile: false }))
      .catch(error => onToast?.(errorMessage(error)));
  };

  return <ActionMenu label={`打开方式：${name}`} menuLabel="打开方式"
    resetKey={JSON.stringify([file.id, file.path, cwd, sessionId])} onOpenChange={onOpenChange}
    menuClassName="topbar-actions__menu delivery-file-menu" triggerClassName="delivery-file__open-menu"
    trigger={<ChevronDown size={15} aria-hidden="true" />}>
    {({ close }) => <>
      <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item"
        onClick={() => { close(true); onPreview(); }}>
        <PanelRightOpen size={15} aria-hidden="true" />在侧栏预览
      </ActionMenuItem>
      <div className="delivery-file-menu__separator" role="separator" />
      {apps === null ? <div className="delivery-file-menu__status" role="status">正在查找本机应用…</div>
        : <>
          {apps === "error" && <div className="delivery-file-menu__status" role="status">无法读取本机应用列表</div>}
          {(apps === "error" || !apps.some(app => app.isDefault)) &&
            <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item"
              onClick={() => { close(true); openDefault(); }}>
              <ExternalLink size={15} aria-hidden="true" />在系统默认应用中打开
            </ActionMenuItem>}
          {apps !== "error" && apps.map(app => (
            <ActionMenuItem key={app.id} type="button" role="menuitem" className="topbar-actions__item delivery-file-menu__application"
              aria-label={app.isDefault ? `${app.name}（默认）` : undefined}
              onClick={() => { close(true); openWith(app.id); }}>
              <AppWindow size={15} aria-hidden="true" /><span title={app.name}>{app.name}</span>
              {app.isDefault && <small>默认</small>}
            </ActionMenuItem>
          ))}
        </>}
    </>}
  </ActionMenu>;
}
