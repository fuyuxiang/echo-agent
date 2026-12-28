import { Input } from "@/components/ui/input";
import { Button as MaiaButton } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/Select";
import { ManagementAction, ManagementToolbar } from "./PageToolbar";
import { SIDEBAR_MENU_ITEMS } from "@/lib/sidebar-menu";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Archive,
  Building2,
  ChevronDown,
  ChevronRight,
  Folder,
  MoreHorizontal,
  Search,
  FileText,
  Download,
  Eye,
  FolderUp,
  Loader2,
  LockKeyhole,
  RefreshCw,
  History,
  PackageOpen,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  listenOrgSkillsChanged,
  orgArchiveDocument,
  orgDownloadDocument,
  orgFetchDocument,
  orgListScopes,
  orgLogin,
  orgPreviewDocument,
  orgRemoveOwnSubmission,
  orgScanDocumentFolder,
  orgImportDocumentFolders,
  orgSession,
  orgSubmitDocument,
  orgSubmitMemoryCandidate,
  orgNewDocumentVersion,
  orgPublishDocument,
  orgPublishSkill,
  orgSetSkillPreference,
  orgSubmitSkill,
  orgSyncSkills,
  type OrgDocument,
  type OrgFolderFile,
  type OrgMemory,
  type OrgMemoryKind,
  type OrgScope,
  type OrgSession,
  type OrgSkill,
  type OrgLibraryResource,
  type MemoryPromotion,
  type Submission,
} from "@/lib/org-client";
import { organizationKnowledgeStatus, organizationSessionBoundary, useOrgSessionStore } from "@/stores/org-session-store";
import { filesystemPickDirectory, filesystemPickFiles } from "@/lib/agent-client";
import { FilePreview } from "./FilePreview";
import { InlineButton, Button } from "./Button";
import organizationHeroImg from "@/assets/organization-hero.png";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { useOrganizationLibrary } from "./organization/use-organization-library";
import { useModalFocus } from "@/lib/use-modal-focus";
import type { AgentEntry } from "@/lib/types";
import type { OrgExpertQuery } from "@/lib/org-client";
import { OrganizationExperts } from "./organization/OrganizationExperts";
import { OrganizationDetailDialog } from "./organization/OrganizationDetailDialog";
import { OrganizationResourceIcon } from "./organization/OrganizationResourceIcon";

const organizationTabs = [
  ["memories", "经验"], ["documents", "文档"], ["skills", "Skill"], ["experts", "专家"], ["overview", "概览"],
] as const;
type Tab = typeof organizationTabs[number][0];
type OrganizationAccount = { boundary: number; expectedGeneration?: number };
const emptyExpertQuery: OrgExpertQuery = { query: "", scopeId: "", mine: false, page: 1 };
const memoryIcons: Record<OrgMemoryKind, number> = { fact: 1, decision: 8, convention: 6, pitfall: 7, howto: 2 };
const documentIcons: Record<string, number> = { pdf: 5, docx: 3, xlsx: 4, pptx: 2, md: 8, image: 2 };

function OrganizationError({ reason, onRetry, busy = false, onDismiss }: {
  reason: string; onRetry?: () => void; busy?: boolean; onDismiss?: () => void;
}) {
  const connection = /error sending request|fetch|network|connect|timed?\s*out|timeout|dns|certificate|tls|ssl/i.test(reason);
  const expired = /\b401\b|unauthorized|token.*expired/i.test(reason);
  const signingKeyChanged = /organization signing key changed/i.test(reason);
  const message = signingKeyChanged ? "组织签名公钥已变更，请联系组织管理员完成迁移。"
    : connection ? "暂时无法连接组织服务，请检查网络和服务地址后重试。"
    : expired ? "组织登录状态已过期，请重新登录。"
      : /[\u4e00-\u9fff]/.test(reason) && !/https?:\/\//.test(reason) ? reason.replace(/^Error:\s*/, "").slice(0, 200)
        : "组织操作未完成，请重试或查看技术详情。";
  return <div className="org-memory__error org-connection-error" role="alert">
    <XCircle size={16} aria-hidden="true" /><div className="org-connection-error__copy"><p>{message}</p>
      {reason.replace(/^Error:\s*/, "") !== message && <details><summary>技术详情</summary><pre>{reason}</pre></details>}
    </div>
    {onRetry && <Button onClick={onRetry} disabled={busy}>{busy ? "重试中…" : "重试"}</Button>}
    {onDismiss && <InlineButton type="button" aria-label="关闭错误提示" onClick={onDismiss}><X size={16} /></InlineButton>}
  </div>;
}

const memoryKindLabel: Record<OrgMemoryKind, string> = {
  fact: "事实",
  decision: "决策",
  convention: "规范",
  pitfall: "问题处理经验",
  howto: "操作手册",
};

const scopeLabel = (kind: OrgScope["kind"]) =>
  kind === "personal" ? "仅自己" : kind === "team" ? "团队" : "全组织";

const stateLabel = (state: string) => ({
  pending: "待组织处理",
  approved: "已通过",
  rejected: "已拒绝",
  withdrawn: "已撤回",
  revoked: "已撤销",
  queued: "排队中",
  scanning: "扫描中",
  passed: "通过",
  processing: "解析中",
  parsing: "解析中",
  chunking: "切分中",
  embedding: "建立索引",
  ready: "可检索",
  failed: "处理失败",
  archived: "已归档",
}[state] ?? state);

const readableBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const submissionIsActive = (submission: Submission) => (
  submission.state === "pending"
  || submission.scanStatus === "queued"
  || submission.scanStatus === "scanning"
);

const documentSubmissionLabel = (submission: Submission) => {
  if (submission.state === "approved") return "已发布";
  if (submission.state !== "pending") return stateLabel(submission.state);
  if (submission.scanStatus === "scanning") return "安全扫描中";
  if (submission.scanStatus === "queued") return "等待安全扫描";
  if (submission.scanStatus === "failed") return "安全检查未通过";
  return submission.scanStatus === "passed" ? "检查通过，待组织处理" : "待组织处理";
};

const documentIsProcessing = (document: OrgDocument) => (
  ["pending", "parsing", "chunking", "embedding"].includes(document.status)
);

function documentRetrievalState(document: OrgDocument) {
  if (document.status === "ready" && document.ftsStatus === "ready" && document.vectorStatus === "degraded") {
    if (document.vectorChunkCount === 0) return {
      label: "可检索 · 关键词模式", title: "当前使用关键词检索，语义检索暂不可用",
    };
    if (document.vectorChunkCount !== undefined && document.vectorChunkCount > 0) return {
      label: "可检索 · 部分语义可用", title: "部分内容支持语义检索，全文仍可通过关键词搜索。",
    };
    return { label: "可检索 · 语义索引待完善", title: "语义索引尚未完整，仍可搜索、查看和下载。" };
  }
  return { label: stateLabel(document.status), title: undefined };
}

async function settleWithConcurrency<T, I>(
  items: I[],
  limit: number,
  task: (item: I) => Promise<T>,
  onProgress: (completed: number) => void,
): Promise<PromiseSettledResult<T>[]> {
  const results = new Array<PromiseSettledResult<T>>(items.length);
  let cursor = 0;
  let completed = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        results[index] = { status: "fulfilled", value: await task(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      } finally {
        completed += 1;
        onProgress(completed);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return results;
}

function memoryTrustLabel(memory: OrgMemory) {
  return memory.trust === "verified" ? "已验证" : memory.trust === "reviewed" ? "已复核" : "内容待验证";
}

function OrganizationSearch({ label, query, onChange, mine, placeholder }: {
  label: string; query: string; onChange: (value: string) => void; mine: boolean; placeholder?: string;
}) {
  return <div className="org-resource-search">
    <Search size={15} aria-hidden="true" />
    <Input embedded type="search" aria-label={label} placeholder={placeholder ?? (mine ? "搜索我的提交" : `${label}、关键词`)}
      maxLength={2000} value={query} onChange={event => onChange(event.target.value)} />
    {query && <InlineButton type="button" aria-label="清空搜索" onClick={() => onChange("")}><X size={14} /></InlineButton>}
  </div>;
}

function SkillInstallation({ skill }: { skill: OrgSkill }) {
  const device = skill.deviceInstallation;
  const state = device?.state ?? (skill.enabled || skill.mandatory ? "pending" : "unknown");
  const label = {
    installed: "本机已安装",
    failed: "本机同步失败",
    pending: "等待本机同步",
    notInstalled: "本机未安装",
    unknown: "本机状态未确认",
  }[state];
  const tone = state === "installed" ? "ready" : state === "failed" ? "failed" : "pending";
  return <span className={`org-state org-state--${tone}`} title={device?.error ?? undefined}>
    {label}{device?.version && ` · v${device.version}`}
  </span>;
}

export function OrganizationMemoryPanel({
  onToast,
  cwd,
  onStartConversation,
  onStartExpert,
}: {
  onToast?: (message: string) => void;
  cwd?: string;
  onStartConversation?: () => void;
  onStartExpert?: (agent: AgentEntry) => void;
}) {
  const library = useOrganizationLibrary();
  const { pages, queries, summary: librarySummary } = library;
  const documents = pages.documents.items;
  const memories = pages.memories.items;
  const skills = pages.skills.items;
  const memoryPromotions = pages["memory-submissions"].items;
  const documentSubmissions = pages["document-submissions"].items;
  const skillSubmissions = pages["skill-submissions"].items;
  const [resourceViews, setResourceViews] = useState<Record<string, "published" | "mine">>({});
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef<Record<string, number>>({});
  const [actionInvoker, setActionInvoker] = useState<HTMLElement | null>(null);
  const [memoryDetail, setMemoryDetail] = useState<OrgMemory | null>(null);
  const [skillDetailId, setSkillDetailId] = useState<string | null>(null);
  const skillDetail = skills.find(skill => skill.skillId === skillDetailId);
  const [expertQuery, setExpertQuery] = useState(emptyExpertQuery);
  const [expertUploadOpen, setExpertUploadOpen] = useState(false);
  const updateExpertQuery = useCallback((patch: Partial<OrgExpertQuery>) => {
    setExpertQuery(current => ({ ...current, page: 1, ...patch }));
  }, []);
  const [skillDialog, setSkillDialog] = useState<{ kind: "upload" } | { kind: "publish"; skill: OrgSkill } | null>(null);
  const skillDialogRef = useModalFocus<HTMLDivElement>(!!skillDialog, () => { if (!busyRef.current) setSkillDialog(null); }, actionInvoker);
  const [session, setSession] = useState<OrgSession | null>(null);
  const mirroredSession = useOrgSessionStore((state) => state.session);
  const sessionBoundary = useOrgSessionStore((state) => state.boundaryRevision);
  const mirrorOrgSession = useOrgSessionStore((state) => state.setSession);
  const loggingOut = useOrgSessionStore((state) => state.loggingOut);
  const [loading, setLoading] = useState(true);
  const [busy, updateBusy] = useState(false);
  const busyRef = useRef(false);
  const setBusy = useCallback((value: boolean) => {
    // React state alone cannot reject two submissions in the same event turn.
    busyRef.current = value;
    updateBusy(value);
  }, []);
  const [uploadProgress, setUploadProgress] = useState<{
    label: string;
    completed: number;
    total: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<{ loaded: boolean; phase: "loading" | "ready" | "failed"; error?: string }>({ loaded: false, phase: "loading" });
  const workspaceLoaded = workspace.loaded;
  const workspaceLoading = workspace.phase === "loading";
  const workspaceUnavailable = workspace.phase === "failed";
  const workspaceFeedback = error ?? workspace.error;
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [tab, setTab] = useState<Tab>("memories");
  const [scopes, setScopes] = useState<OrgScope[]>([]);
  const [writeScope, setWriteScope] = useState("");
  const [publishScope, setPublishScope] = useState("");
  const [folderBatch, setFolderBatch] = useState<{ folder: string; files: OrgFolderFile[]; skipped: number; totalBytes: number; scopeId: string; scopeName: string; rootName: string; directories: string[]; parentFolderId: string | null; account: OrganizationAccount } | null>(null);
  const folderBatchRef = useModalFocus<HTMLDivElement>(!!folderBatch, () => { if (!busyRef.current) setFolderBatch(null); });
  const [uploadIntent, setUploadIntent] = useState<"files" | "folder" | null>(null);
  const uploadDialogRef = useModalFocus<HTMLDivElement>(Boolean(uploadIntent), () => setUploadIntent(null));
  const [preview, setPreview] = useState<{ name: string; content: string; parsed: boolean; docId?: string; nextChunk?: number; more?: boolean; resourceId: string; submission: boolean; sourceType: string; unavailableReason?: string; account: OrganizationAccount } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<{ id: string; name: string; submission: boolean } | null>(null);
  const [publishDocumentTarget, setPublishDocumentTarget] = useState<OrgDocument | null>(null);
  const closePublishDialog = () => { if (!busy) setPublishDocumentTarget(null); };
  const closeRemoveDialog = () => { if (!busy) setRemoveTarget(null); };
  const publishDialogRef = useModalFocus<HTMLDivElement>(Boolean(publishDocumentTarget), closePublishDialog, actionInvoker);
  const removeDialogRef = useModalFocus<HTMLDivElement>(Boolean(removeTarget), closeRemoveDialog, actionInvoker);
  const [showMemoryForm, setShowMemoryForm] = useState(false);
  const memoryFormRef = useModalFocus<HTMLDivElement>(showMemoryForm, () => { if (!busyRef.current) setShowMemoryForm(false); });
  const [memoryKind, setMemoryKind] = useState<OrgMemoryKind>("howto");
  const [memoryContent, setMemoryContent] = useState("");
  const [memoryRationale, setMemoryRationale] = useState("");
  const [memoryOutcome, setMemoryOutcome] = useState("");
  const [memoryWorkspace, setMemoryWorkspace] = useState("");
  const [memoryValidUntil, setMemoryValidUntil] = useState("");
  const workspaceGeneration = useRef(0);
  const workspaceLoad = useRef<{ boundary: number; promise: Promise<void> } | null>(null);
  const previewGeneration = useRef(0);
  const mounted = useRef(true);
  const currentBoundary = () => useOrgSessionStore.getState().boundaryRevision;
  const isCurrentBoundary = (revision: number) => mounted.current && currentBoundary() === revision;
  const organizationAccount: OrganizationAccount = { boundary: sessionBoundary, expectedGeneration: session?.accountGeneration };
  const closePreview = () => {
    previewGeneration.current += 1;
    setPreview(null);
    setPreviewLoading(false);
  };

  const clearWorkspace = useCallback(() => {
    setBusy(false);
    setUploadProgress(null);
    setError(null);
    setWorkspace({ loaded: false, phase: "loading" });
    workspaceGeneration.current += 1;
    workspaceLoad.current = null;
    previewGeneration.current += 1;
    setScopes([]);
    library.clear();
    setResourceViews({});
    scrollPositions.current = {};
    setMemoryDetail(null);
    setSkillDetailId(null);
    setExpertQuery(emptyExpertQuery);
    setExpertUploadOpen(false);
    setSkillDialog(null);
    setActionInvoker(null);
    setWriteScope("");
    setPublishScope("");
    setFolderBatch(null);
    setUploadIntent(null);
    setPreview(null);
    setPreviewLoading(false);
    setRemoveTarget(null);
    setPublishDocumentTarget(null);
    setShowMemoryForm(false);
    setMemoryContent("");
    setMemoryRationale("");
    setMemoryOutcome("");
    setMemoryWorkspace("");
    setMemoryValidUntil("");
    setPassword("");
    setTab("memories");
  }, [library.clear, setBusy]);

  useEffect(() => {
    if (!mirroredSession) return;
    setSession(mirroredSession);
    if (!mirroredSession.loggedIn) {
      if (mirroredSession.serverUrl) setServerUrl(mirroredSession.serverUrl);
      if (mirroredSession.username) setUsername(mirroredSession.username);
    }
  }, [mirroredSession]);

  const loadWorkspace = useCallback((force = false): Promise<void> => {
    const boundary = useOrgSessionStore.getState().boundaryRevision;
    if (!force && workspaceLoad.current?.boundary === boundary) return workspaceLoad.current.promise;
    const generation = ++workspaceGeneration.current;
    const isCurrent = () => useOrgSessionStore.getState().boundaryRevision === boundary
      && workspaceGeneration.current === generation;
    setWorkspace(previous => ({ loaded: previous.loaded, phase: "loading" }));
    const promise = (async () => {
      const nextScopes = await orgListScopes();
      if (!isCurrent()) return;
      await library.refresh();
      if (!isCurrent()) return;
      setScopes(nextScopes);
      setWriteScope((current) => nextScopes.some((scope) => scope.id === current && scope.canPublishDocuments !== false)
        ? current
        : nextScopes.find((scope) => scope.kind === "personal")?.id || nextScopes[0]?.id || "");
      setPublishScope((current) => nextScopes.some((scope) => scope.id === current && scope.kind !== "personal")
        ? current
        : nextScopes.find((scope) => scope.kind === "team")?.id || nextScopes.find((scope) => scope.kind === "org")?.id || "");
      setWorkspace({ loaded: true, phase: "ready" });
    })().catch((reason) => {
      if (isCurrent()) setWorkspace(previous => ({ loaded: previous.loaded, phase: "failed", error: String(reason) }));
      throw reason;
    }).finally(() => {
      if (workspaceLoad.current?.promise === promise) workspaceLoad.current = null;
    });
    workspaceLoad.current = { boundary, promise };
    return promise;
  }, [library.refresh]);

  useEffect(() => useOrgSessionStore.subscribe((next, previous) => {
    if (next.boundaryRevision === previous.boundaryRevision) return;
    clearWorkspace();
    if (!next.session?.loggedIn) setLoading(false);
    // Native login events arrive before the login IPC result. Every signed-in
    // boundary needs a workspace; concurrent callers share its current load.
    if (next.session?.loggedIn) void loadWorkspace().catch(() => {});
  }), [clearWorkspace, loadWorkspace]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      workspaceGeneration.current += 1;
      previewGeneration.current += 1;
    };
  }, []);

  useEffect(() => {
    if (useOrgSessionStore.getState().loggingOut) {
      setLoading(false);
      return;
    }
    let alive = true;
    const boundary = currentBoundary();
    orgSession()
      .then(async (nextSession) => {
        if (!alive || !isCurrentBoundary(boundary)) return;
        setSession(nextSession);
        mirrorOrgSession(nextSession);
        if (nextSession.serverUrl) setServerUrl(nextSession.serverUrl);
        if (nextSession.username || nextSession.user?.username) {
          setUsername(nextSession.username ?? nextSession.user?.username ?? "");
        }
        if (nextSession.loggedIn) await loadWorkspace().catch(() => {});
      })
      .catch((reason) => alive && isCurrentBoundary(boundary) && setError(String(reason)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [loadWorkspace, mirrorOrgSession]);

  useEffect(() => {
    if (!session?.loggedIn) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void listenOrgSkillsChanged(() => {
      if (active && isCurrentBoundary(sessionBoundary) && !busyRef.current) library.retry("skills");
    }).then((dispose) => {
      if (active) unsubscribe = dispose;
      else dispose();
    }).catch((reason) => console.warn("[EchoAgent] Organization Skill updates unavailable:", reason));
    return () => { active = false; unsubscribe?.(); };
  }, [library.retry, session?.loggedIn, sessionBoundary]);

  useEffect(() => {
    if (!session?.loggedIn) return;
    const active = documentSubmissions.some(submissionIsActive)
      || skillSubmissions.some(submissionIsActive)
      || memoryPromotions.some((item) => item.state === "pending")
      || documents.some(documentIsProcessing)
      || !!librarySummary && (librarySummary.memoryPending + librarySummary.documentPending + librarySummary.skillPending + librarySummary.documentProcessing > 0);
    if (!active) return;
    let disposed = false;
    let refreshInFlight = false;
    const timer = window.setInterval(() => {
      if (refreshInFlight || busyRef.current) return;
      refreshInFlight = true;
      void loadWorkspace()
        .catch((reason) => {
          if (!disposed) console.warn("[EchoAgent] Organization workspace polling failed:", reason);
        })
        .finally(() => { refreshInFlight = false; });
    }, 3000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [
    session?.loggedIn,
    documentSubmissions,
    documents,
    loadWorkspace,
    memoryPromotions,
    skillSubmissions,
    librarySummary,
  ]);

  const uploadScope = scopes.find((scope) => scope.id === writeScope);
  const allowSkillSubmission = session?.bootstrap?.policy.allowSkillSubmission !== false;
  const availableDocumentScopes = scopes.filter((scope) => scope.canPublishDocuments !== false
    && (scope.kind !== "personal" || session?.bootstrap?.policy.allowPersonalCloud !== false));
  const allowDocumentUpload = !!uploadScope && availableDocumentScopes.some((scope) => scope.id === uploadScope.id);
  const handleLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    const boundary = currentBoundary();
    if (busyRef.current || useOrgSessionStore.getState().loggingOut) return;
    setBusy(true);
    setError(null);
    try {
      const next = await orgLogin(serverUrl, username, password);
      if (!mounted.current) return;
      if (!isCurrentBoundary(boundary)
        && organizationSessionBoundary(useOrgSessionStore.getState().session) !== organizationSessionBoundary(next)) return;
      setSession(next);
      mirrorOrgSession(next);
      setPassword("");
      await loadWorkspace().catch(() => {});
    } catch (reason) {
      if (isCurrentBoundary(boundary)) setError(String(reason).replace(/^Error:\s*/, ""));
    } finally {
      if (isCurrentBoundary(boundary)) setBusy(false);
      if (isCurrentBoundary(boundary)) setLoading(false);
    }
  };

  const refreshWorkspace = async () => {
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    setError(null);
    const generation = ++workspaceGeneration.current;
    workspaceLoad.current = null;
    setWorkspace(previous => ({ loaded: previous.loaded, phase: "loading" }));
    try {
      const nextSession = await orgSession();
      if (!isCurrentBoundary(boundary)) return;
      setSession(nextSession);
      mirrorOrgSession(nextSession);
      if (nextSession.serverUrl) setServerUrl(nextSession.serverUrl);
      if (nextSession.username || nextSession.user?.username) {
        setUsername(nextSession.username ?? nextSession.user?.username ?? "");
      }
      if (!nextSession.loggedIn) {
        resetWorkspace(nextSession);
        return;
      }
      await loadWorkspace(true).catch(() => {});
    } catch (reason) {
      if (isCurrentBoundary(boundary) && workspaceGeneration.current === generation) {
        setWorkspace(previous => ({ loaded: previous.loaded, phase: "failed", error: String(reason) }));
      }
    } finally {
      if (isCurrentBoundary(boundary)) setBusy(false);
    }
  };

  const resetWorkspace = (signedOutSession: OrgSession = { loggedIn: false }) => {
    setSession(signedOutSession);
    mirrorOrgSession(signedOutSession);
    clearWorkspace();
  };

  const documentUploadFolder = (scopeId: string) => pages.documents.supportsFolders && queries.documents.scopeId === scopeId
    && queries.documents.folderId !== "root" ? queries.documents.folderId ?? null : null;

  const pickAndUploadDocument = async () => {
    const { boundary } = organizationAccount;
    if (!uploadScope || !isCurrentBoundary(boundary)) return;
    setError(null);
    try {
      const paths = await filesystemPickFiles({
        multiple: true,
        maxFiles: 50,
        title: "选择要提交的可检索文档（可多选）",
        extensions: ["md", "txt", "pdf", "docx", "xlsx", "pptx", "png", "jpg", "jpeg"],
      });
      if (!isCurrentBoundary(boundary) || !paths || paths.length === 0) return;
      const folderId = documentUploadFolder(uploadScope.id);
      await uploadDocumentsInBatch(paths.map((path) => ({ path, folderId })), uploadScope.id, organizationAccount);
    } catch (reason) {
      if (isCurrentBoundary(boundary)) setError(`选择文档失败：${String(reason).replace(/^Error:\s*/, "")}`);
    }
  };

  const pickDocumentFolder = async () => {
    const { boundary } = organizationAccount;
    if (!uploadScope || !isCurrentBoundary(boundary)) return;
    if (!pages.documents.supportsFolders) { setError("当前服务器尚不支持保留文件夹结构，请升级组织服务器后重试。单个文档仍可正常上传。"); return; }
    setError(null);
    try {
      const folder = await filesystemPickDirectory();
      if (!isCurrentBoundary(boundary) || !folder) return;
      const result = await orgScanDocumentFolder(folder);
      if (!isCurrentBoundary(boundary)) return;
      setFolderBatch({ folder, files: result.items, skipped: result.skipped, totalBytes: result.totalBytes,
        scopeId: uploadScope.id, scopeName: uploadScope.name,
        rootName: result.rootName || folder.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "上传文件夹",
        directories: result.directories ?? [], parentFolderId: documentUploadFolder(uploadScope.id), account: organizationAccount,
      });
    } catch (reason) {
      if (isCurrentBoundary(boundary)) setError(`扫描文件夹失败：${String(reason).replace(/^Error:\s*/, "")}`);
    }
  };

  const openDocumentUpload = (intent: "files" | "folder") => {
    const currentScope = availableDocumentScopes.find(scope => scope.id === queries.documents.scopeId);
    if (currentScope) setWriteScope(currentScope.id);
    else if (!allowDocumentUpload && availableDocumentScopes[0]) setWriteScope(availableDocumentScopes[0].id);
    setUploadIntent(intent);
  };

  const startDocumentUpload = async () => {
    const intent = uploadIntent;
    if (!intent || !allowDocumentUpload) return;
    setUploadIntent(null);
    if (intent === "folder") await pickDocumentFolder();
    else await pickAndUploadDocument();
  };

  const uploadDocumentsInBatch = async (
    files: Array<{ path: string; title?: string; folderPath?: string; folderId?: string | null }>, scopeId: string,
    account: OrganizationAccount,
    directory?: { paths: string[]; parentFolderId: string | null; rootName: string },
  ) => {
    const { boundary, expectedGeneration } = account;
    if (busyRef.current || !isCurrentBoundary(boundary)) return;
    setBusy(true);
    setError(null);
    setUploadProgress({ label: "正在上传文档", completed: 0, total: files.length });
    let batchError: string | null = null;
    let phase = "上传失败";
    try {
      let uploadedRootId: string | undefined;
      if (directory) {
        setUploadProgress({ label: "正在创建目录", completed: 0, total: files.length });
        const imported = await orgImportDocumentFolders(scopeId, [...new Set(directory.paths)], directory.parentFolderId, expectedGeneration);
        if (!isCurrentBoundary(boundary)) return;
        const folderIds = new Map(imported.folders.map(folder => [folder.path, folder.id]));
        uploadedRootId = folderIds.get(directory.rootName.normalize("NFC"));
        if (!uploadedRootId) throw new Error("服务器未返回上传根目录，请重试");
        files = files.map(file => {
          const folderId = folderIds.get((file.folderPath ?? directory.rootName).normalize("NFC"));
          if (!folderId) throw new Error("服务器未返回完整目录，已停止上传");
          return { ...file, folderId };
        });
      }
      const settled = await settleWithConcurrency(
        files,
        3,
        (file) => {
          if (!isCurrentBoundary(boundary)) throw new Error("组织账号或权限已改变，已停止后续上传");
          return orgSubmitDocument(file.path, scopeId, file.title, undefined, file.folderId, expectedGeneration);
        },
        (completed) => isCurrentBoundary(boundary) && setUploadProgress({
          label: "正在上传文档",
          completed,
          total: files.length,
        }),
      );
      if (!isCurrentBoundary(boundary)) return;
      const failures: string[] = [];
      let done = 0;
      let skipped = 0;
      settled.forEach((result, index) => {
        if (result.status === "fulfilled") {
          if (result.value.dedup || result.value.state === "duplicate") skipped += 1;
          else done += 1;
        }
        else failures.push(`${files[index].title ?? files[index].path}: ${String(result.reason).replace(/^Error:\s*/, "")}`);
      });
      batchError = failures.length > 0 ? failures.slice(0, 3).join("\n") : null;
      setError(batchError);
      if (done > 0 || skipped > 0) {
        onToast?.(`新增 ${done} 个文档，跳过重复 ${skipped} 个${failures.length ? `，失败 ${failures.length} 个` : ""}${done ? "；正在处理文档" : ""}`);
      } else if (directory && files.length === 0) {
        onToast?.("文件夹结构已创建");
      } else {
        onToast?.(`上传失败：${failures[0] ?? "未知原因"}`);
      }
      if (uploadedRootId) {
        library.update("documents", { scopeId, folderId: uploadedRootId, query: "", filter: "" });
        setResourceViews(previous => ({ ...previous, documents: "published" }));
      }
      phase = "刷新列表失败";
      setUploadProgress({ label: "正在刷新列表", completed: files.length, total: files.length });
      await loadWorkspace(true);
      if (isCurrentBoundary(boundary)) setFolderBatch(null);
    } catch (reason) {
      const refreshError = `${phase}：${String(reason).replace(/^Error:\s*/, "")}`;
      if (isCurrentBoundary(boundary)) setError(batchError ? `${batchError}\n${refreshError}` : refreshError);
    } finally {
      if (isCurrentBoundary(boundary)) setUploadProgress(null);
      if (isCurrentBoundary(boundary)) setBusy(false);
    }
  };

  const showDocumentPreview = async (id: string, name: string, sourceType: string, submission: boolean, publishedDocId?: string | null) => {
    const { boundary, expectedGeneration } = organizationAccount;
    if (!isCurrentBoundary(boundary)) return;
    const generation = ++previewGeneration.current;
    const isCurrent = () => isCurrentBoundary(boundary) && previewGeneration.current === generation;
    const source = { name, resourceId: id, submission, sourceType, account: organizationAccount };
    setPreviewLoading(true);
    setPreview(null);
    setError(null);
    const parsedDocId = submission ? publishedDocId : id;
    const officeDocument = ["docx", "xlsx", "pptx"].includes(sourceType.toLowerCase());
    try {
      if (officeDocument && parsedDocId) {
        const parsed = await orgFetchDocument(parsedDocId, null, "0:199", expectedGeneration);
        if (!isCurrent()) return;
        if (parsed.chunks.length > 0) {
          setPreview({ ...source, content: parsed.text, parsed: true, docId: parsedDocId, nextChunk: (parsed.nextSeq ?? 199) + 1, more: parsed.hasMore ?? parsed.chunks.length === 200 });
          return;
        }
      }
      if (officeDocument) {
        setPreview({ ...source, content: "", parsed: false, unavailableReason: "文档内容尚未完成解析。可先下载原件查看，解析完成后再在线查看。" });
        return;
      }
      const result = await orgPreviewDocument(id, submission, sourceType, name, expectedGeneration);
      if (!isCurrent()) return;
      setPreview({ ...source, content: result.content, parsed: false });
    } catch (reason) {
      if (!isCurrent()) return;
      if (officeDocument) {
        setPreview({ ...source, content: "", parsed: false, unavailableReason: "暂时无法读取文档内容。可下载原件在本地查看，稍后重试在线预览。" });
        return;
      }
      if (parsedDocId && !officeDocument) {
        try {
          const parsed = await orgFetchDocument(parsedDocId, null, "0:199", expectedGeneration);
          if (!isCurrent()) return;
          if (parsed.chunks.length === 0) throw new Error("尚无解析内容");
          setPreview({ ...source, content: parsed.text, parsed: true, docId: parsedDocId, nextChunk: (parsed.nextSeq ?? 199) + 1, more: parsed.hasMore ?? parsed.chunks.length === 200 });
          return;
        } catch { /* Show the original preview error. */ }
      }
      if (isCurrent()) setError(`无法在线预览文档：${String(reason).replace(/^Error:\s*/, "")}。可下载原件在本地查看。`);
    } finally { if (isCurrent()) setPreviewLoading(false); }
  };

  const loadMorePreview = async () => {
    if (!preview?.docId || preview.nextChunk === undefined) return;
    const { boundary, expectedGeneration } = preview.account;
    if (!isCurrentBoundary(boundary)) return;
    const generation = previewGeneration.current;
    const docId = preview.docId;
    setPreviewLoading(true);
    try {
      const start = preview.nextChunk;
      const parsed = await orgFetchDocument(docId, null, `${start}:${start + 199}`, expectedGeneration);
      if (!isCurrentBoundary(boundary) || previewGeneration.current !== generation) return;
      setPreview((current) => current?.docId === docId ? {
        ...current,
        content: `${current.content}\n\n${parsed.text}`,
        nextChunk: (parsed.nextSeq ?? start + 199) + 1,
        more: parsed.hasMore ?? parsed.chunks.length === 200,
      } : current);
    } catch (reason) {
      if (isCurrentBoundary(boundary) && previewGeneration.current === generation) setError(String(reason));
    } finally {
      if (isCurrentBoundary(boundary) && previewGeneration.current === generation) setPreviewLoading(false);
    }
  };

  const downloadDocument = async (id: string, name: string, submission: boolean, account = organizationAccount) => {
    const { boundary, expectedGeneration } = account;
    if (!isCurrentBoundary(boundary)) return;
    setError(null);
    try {
      const saved = await orgDownloadDocument(id, submission, name, expectedGeneration);
      if (isCurrentBoundary(boundary) && saved) onToast?.(`已下载“${saved.split(/[\\/]/).pop()}”`);
    } catch (reason) { if (isCurrentBoundary(boundary)) setError(`下载失败：${String(reason).replace(/^Error:\s*/, "")}`); }
  };

  const removeOwnDocument = async () => {
    if (!removeTarget) return;
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    setError(null);
    try {
      if (removeTarget.submission) await orgRemoveOwnSubmission(removeTarget.id);
      else await orgArchiveDocument(removeTarget.id);
      if (!isCurrentBoundary(boundary)) return;
      setRemoveTarget(null);
      setPreview(null);
      onToast?.("已停止共享此文档，服务器上的原件仍保留");
      await loadWorkspace(true);
    } catch (reason) { if (isCurrentBoundary(boundary)) setError(String(reason)); } finally { if (isCurrentBoundary(boundary)) setBusy(false); }
  };

  const submitMemoryCandidate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!writeScope || !memoryContent.trim()) return;
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    setError(null);
    try {
      await orgSubmitMemoryCandidate({
        targetScopeId: writeScope,
        kind: memoryKind,
        content: memoryContent.trim(),
        rationale: memoryRationale.trim(),
        outcome: memoryOutcome.trim(),
        workspaceRef: memoryWorkspace.trim(),
        validUntil: memoryValidUntil
          ? new Date(`${memoryValidUntil}T23:59:59`).getTime()
          : undefined,
      });
      if (!isCurrentBoundary(boundary)) return;
      setMemoryContent("");
      setMemoryRationale("");
      setMemoryOutcome("");
      setMemoryWorkspace("");
      setMemoryValidUntil("");
      setShowMemoryForm(false);
      onToast?.("经验已提交，可在“我的提交”中查看检查与发布进度");
      await loadWorkspace(true);
    } catch (reason) {
      if (isCurrentBoundary(boundary)) setError(String(reason));
    } finally {
      if (isCurrentBoundary(boundary)) setBusy(false);
    }
  };

  const pickAndUploadSkill = async () => {
    const { boundary, expectedGeneration } = organizationAccount;
    if (!uploadScope || busyRef.current || !isCurrentBoundary(boundary)) return;
    setBusy(true);
    setError(null);
    let paths: string[];
    try {
      paths = await filesystemPickFiles({
        multiple: true,
        maxFiles: 50,
        title: "选择要提交的 Skill ZIP（可多选）",
        extensions: ["zip"],
      });
    } catch (reason) {
      if (isCurrentBoundary(boundary)) {
        setError(`选择 Skill ZIP 失败：${String(reason).replace(/^Error:\s*/, "")}`);
        setBusy(false);
      }
      return;
    }
    if (!isCurrentBoundary(boundary)) return;
    if (!paths || paths.length === 0) { setBusy(false); return; }
    setUploadProgress({ label: "正在上传 Skill", completed: 0, total: paths.length });
    let batchError: string | null = null;
    try {
      const settled = await settleWithConcurrency(
        paths,
        3,
        (path) => {
          if (!isCurrentBoundary(boundary)) throw new Error("组织账号或权限已改变，已停止后续上传");
          return orgSubmitSkill(path, uploadScope.id, undefined, expectedGeneration);
        },
        (completed) => isCurrentBoundary(boundary) && setUploadProgress({
          label: "正在上传 Skill",
          completed,
          total: paths.length,
        }),
      );
      if (!isCurrentBoundary(boundary)) return;
      const failures: string[] = [];
      let done = 0;
      settled.forEach((result, index) => {
        if (result.status === "fulfilled") done += 1;
        else failures.push(`${paths[index]}: ${String(result.reason).replace(/^Error:\s*/, "")}`);
      });
      batchError = failures.length > 0 ? failures.slice(0, 3).join("\n") : null;
      setError(batchError);
      if (done > 0) {
        onToast?.(
          failures.length > 0
            ? `已上传 ${done} 个 Skill，失败 ${failures.length} 个`
            : "Skill 已提交，可在“我的提交”中查看检查与发布进度",
        );
      } else {
        onToast?.(`技能上传失败：${failures[0] ?? "未知原因"}`);
      }
      setUploadProgress({ label: "正在刷新列表", completed: paths.length, total: paths.length });
      await loadWorkspace(true);
    } catch (reason) {
      const refreshError = `刷新列表失败：${String(reason).replace(/^Error:\s*/, "")}`;
      if (isCurrentBoundary(boundary)) setError(batchError ? `${batchError}\n${refreshError}` : refreshError);
    } finally {
      if (isCurrentBoundary(boundary)) setUploadProgress(null);
      if (isCurrentBoundary(boundary)) setBusy(false);
    }
  };

  const uploadNewVersion = async (document: OrgDocument) => {
    const { boundary, expectedGeneration } = organizationAccount;
    if (!isCurrentBoundary(boundary)) return;
    const extensions = document.sourceType === "image" ? ["png", "jpg", "jpeg"] : [document.sourceType];
    let path: string | undefined;
    try {
      [path] = await filesystemPickFiles({
        multiple: false,
        title: "选择同类型新版本",
        extensions,
      });
    } catch (reason) {
      if (isCurrentBoundary(boundary)) setError(`选择新版本失败：${String(reason).replace(/^Error:\s*/, "")}`);
      return;
    }
    if (!isCurrentBoundary(boundary) || !path) return;
    if (busyRef.current) return;
    setBusy(true);
    try {
      await orgNewDocumentVersion(document.id, path, expectedGeneration);
      if (!isCurrentBoundary(boundary)) return;
      onToast?.("新版本已上传，处理完成后会自动替换旧版本");
      await loadWorkspace(true);
    } catch (reason) { if (isCurrentBoundary(boundary)) setError(String(reason)); } finally { if (isCurrentBoundary(boundary)) setBusy(false); }
  };

  const publishDocument = async (document: OrgDocument) => {
    if (!publishScope) return;
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    try {
      const result = await orgPublishDocument(document.id, publishScope);
      if (!isCurrentBoundary(boundary)) return;
      onToast?.(result.state === "pending" ? "已生成副本，等待安全扫描" : "文档副本已发布");
      setPublishDocumentTarget(null);
      await loadWorkspace(true);
    } catch (reason) { if (isCurrentBoundary(boundary)) setError(String(reason)); } finally { if (isCurrentBoundary(boundary)) setBusy(false); }
  };

  const toggleSkill = async (skill: OrgSkill) => {
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    setError(null);
    try {
      await orgSetSkillPreference(skill.skillId, !skill.enabled);
      if (!isCurrentBoundary(boundary)) return;
      await loadWorkspace(true);
    } catch (reason) {
      if (!isCurrentBoundary(boundary)) return;
      setError(String(reason));
      try {
        // The server preference may have committed before the device failed.
        await loadWorkspace(true);
      } catch (refreshError) {
        if (isCurrentBoundary(boundary)) setError(`${String(reason)}。状态刷新失败：${String(refreshError)}`);
      }
    } finally { if (isCurrentBoundary(boundary)) setBusy(false); }
  };

  const publishSkill = async (skill: OrgSkill) => {
    if (!publishScope) return;
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    try {
      const result = await orgPublishSkill(skill.skillId, publishScope);
      if (!isCurrentBoundary(boundary)) return;
      onToast?.(result.state === "pending" ? "技能副本已提交安全检查" : "技能副本已发布");
      setSkillDialog(null);
      await loadWorkspace(true);
    } catch (reason) { if (isCurrentBoundary(boundary)) setError(String(reason)); } finally { if (isCurrentBoundary(boundary)) setBusy(false); }
  };

  const syncSkills = async () => {
    const boundary = currentBoundary();
    if (busyRef.current) return;
    setBusy(true);
    setError(null);
    try {
      const result = await orgSyncSkills();
      if (!isCurrentBoundary(boundary)) return;
      onToast?.(`已更新 ${result.installed.length} 个技能`);
      await loadWorkspace(true);
    } catch (reason) {
      if (!isCurrentBoundary(boundary)) return;
      setError(String(reason));
      try {
        await loadWorkspace(true);
      } catch (refreshError) {
        if (isCurrentBoundary(boundary)) setError(`${String(reason)}。状态刷新失败：${String(refreshError)}`);
      }
    } finally {
      if (isCurrentBoundary(boundary)) setBusy(false);
    }
  };

  const view = resourceViews[tab] ?? "published";
  const libraryTab = tab !== "overview" && tab !== "experts";
  const activeResource: OrgLibraryResource = tab === "memories" ? (view === "mine" ? "memory-submissions" : "memories")
    : tab === "skills" ? (view === "mine" ? "skill-submissions" : "skills") : (view === "mine" ? "document-submissions" : "documents");
  const activeQuery = queries[activeResource];
  const activePage = pages[activeResource];
  const documentFolders = pages.documents.folders ?? [];
  const documentBreadcrumbs = pages.documents.breadcrumbs ?? [];
  const folderBrowsing = tab === "documents" && view === "published" && pages.documents.supportsFolders === true;
  const openFolder = (id: string, scopeId = queries.documents.scopeId) => {
    scrollPositions.current.documents = 0;
    library.update("documents", { folderId: id, scopeId, query: "" });
  };
  const scrollKey = tab === "overview" ? "overview" : activeResource;
  const updateQuery = (patch: Partial<typeof activeQuery>) => {
    scrollPositions.current[scrollKey] = 0;
    library.update(activeResource, patch);
  };
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = scrollPositions.current[scrollKey] ?? 0;
  }, [scrollKey, activeQuery.page, activeQuery.size, activeQuery.scopeId, activeQuery.folderId, activeQuery.query, activeQuery.filter, workspaceLoaded]);

  const organizationTitle = SIDEBAR_MENU_ITEMS.organization.label;
  if (loading) {
    return (
      <section className="management-workspace organization-loading" aria-label={organizationTitle}>
        <ManagementToolbar title={organizationTitle} />
        <div className="organization-loading__status" role="status">
          <Loader2 className="org-memory__spin" size={20} aria-hidden="true" />
          <span>正在连接组织服务…</span>
        </div>
      </section>
    );
  }

  if (!session?.loggedIn) {
    return (
      <section className="management-workspace" aria-label={organizationTitle}>
        <ManagementToolbar title={organizationTitle} />
        <div className="org-memory org-memory--login">
        <div className="org-login-card">
          <div className="org-login-card__mark"><Building2 size={28} /></div>
          <h2>连接组织</h2>
          <p>连接组织服务后，可在授权范围内共享文档、技能和工作经验，为任务执行提供参考。</p>
          <form onSubmit={handleLogin}>
            {session?.requiresReauthentication && (
              <div className="org-memory__reauth" role="status">
                <AlertTriangle size={15} />
                <span>请重新输入密码。服务器地址和账号已为你保留。</span>
              </div>
            )}
            <label>服务器地址<Input embedded value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} placeholder="https://memory.company.com" required /></label>
            <label>账号<Input embedded value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" required /></label>
            <label>密码<Input embedded value={password} onChange={(event) => setPassword(event.target.value)} type="password" autoComplete="current-password" autoFocus={session?.requiresReauthentication === true} required /></label>
            {error && <OrganizationError reason={error} />}
            <MaiaButton variant="default" type="submit" className="org-memory__primary" disabled={busy || loggingOut}>{(busy || loggingOut) && <Loader2 className="org-memory__spin" size={15} />}安全登录</MaiaButton>
          </form>
          <div className="org-login-card__security"><LockKeyhole size={14} />密码不会保存；自动续期凭据由系统安全存储保护，访问令牌只留在内存中。</div>
        </div>
        </div>
      </section>
    );
  }

  const pendingMemoryCount = librarySummary?.memoryPending ?? 0;
  const pendingDocumentCount = (librarySummary?.documentPending ?? 0) + (librarySummary?.documentProcessing ?? 0);
  const pendingSkillCount = librarySummary?.skillPending ?? 0;
  const pendingCount = pendingMemoryCount + pendingDocumentCount + pendingSkillCount;
  const pageTitle = tab === "overview" ? "组织知识" : organizationTabs.find(([key]) => key === tab)?.[1] ?? "组织";
  const expertScopes = (workspaceLoaded ? scopes : session.bootstrap?.scopes ?? scopes)
    .filter(scope => scope.kind !== "personal");
  const expertsSupported = session.accountGeneration !== undefined && session.bootstrap?.organizationExperts?.version === 2;
  const canPublishExpert = expertScopes.some(scope => scope.canPublishDocuments === true);
  const capability = organizationKnowledgeStatus(session);
  const navigatePending = (next: Tab) => {
    setTab(next);
    setResourceViews(previous => ({ ...previous, [next]: "mine" }));
  };

  return (
    <section className="org-memory org-workspace" aria-label={organizationTitle}>
      <ManagementToolbar title={organizationTitle} className="org-workspace__page-header">
        <div className="org-workspace__page-actions">
          {libraryTab && <OrganizationSearch label={`搜索${pageTitle}`} query={activeQuery.query}
            onChange={query => updateQuery({ query })} mine={view === "mine"} />}
          {tab === "experts" && expertsSupported && <OrganizationSearch label="搜索专家" query={expertQuery.query}
            onChange={query => updateExpertQuery({ query })} mine={expertQuery.mine}
            placeholder={expertQuery.mine ? "搜索我的发布" : "搜索专家名称或描述"} />}
          {tab === "overview" && !workspaceUnavailable && <InlineButton type="button" className="org-icon-button" aria-label="刷新" title="更新组织资料" disabled={busy} onClick={() => void refreshWorkspace()}><RefreshCw size={16} className={busy ? "org-memory__spin" : undefined} /></InlineButton>}
          {tab === "memories" && <ManagementAction add disabled={busy || !writeScope} onClick={() => { setMemoryWorkspace(value => value || cwd || ""); setShowMemoryForm(true); }}>新增经验</ManagementAction>}
          {tab === "documents" && <div className="org-upload-button">
            <ManagementAction onClick={() => openDocumentUpload("files")} disabled={busy || availableDocumentScopes.length === 0}>上传文档</ManagementAction>
            <ActionMenu label="更多上传方式" menuLabel="上传方式" busy={busy || availableDocumentScopes.length === 0} triggerClassName="echo-button echo-button--primary management-toolbar-primary" menuClassName="topbar-actions__menu org-upload-menu" resetKey={`${tab}:${writeScope}`} trigger={<ChevronDown size={15} />}>
              {({ close }) => <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(); openDocumentUpload("folder"); }}><FolderUp size={15} />上传文件夹</ActionMenuItem>}
            </ActionMenu></div>}
          {tab === "skills" && <ManagementAction add onClick={() => { setActionInvoker(null); setSkillDialog({ kind: "upload" }); }} disabled={busy || !uploadScope || !allowSkillSubmission}>新增 Skill</ManagementAction>}
          {tab === "experts" && expertsSupported && <ManagementAction disabled={!canPublishExpert}
            title={canPublishExpert ? undefined : "当前账号没有可发布专家的共享范围"}
            onClick={() => setExpertUploadOpen(true)}>发布专家</ManagementAction>}
        </div>
      </ManagementToolbar>
      <div className="org-workspace__body">
        <main className="org-memory__content">
          <h2 className="sr-only">{pageTitle}</h2>
          <nav className="org-memory__nav" aria-label="组织功能">
            {organizationTabs.map(([key, label]) => <InlineButton type="button" key={key}
              aria-current={tab === key ? "page" : undefined} onClick={() => setTab(key)}>{label}</InlineButton>)}
          </nav>
          {tab === "experts" && (expertsSupported && session.accountGeneration !== undefined
            ? <OrganizationExperts key={sessionBoundary} query={expertQuery} updateQuery={updateExpertQuery}
              generation={session.accountGeneration} boundary={sessionBoundary} scopes={expertScopes} uploadOpen={expertUploadOpen}
              onCloseUpload={() => setExpertUploadOpen(false)} onToast={onToast} onSummon={onStartExpert} />
            : <div className="org-resource-scroll">
              {error ? <OrganizationError reason={error} onRetry={() => void refreshWorkspace()} busy={busy} />
                : <div className="org-resource-empty"><PackageOpen size={28} aria-hidden="true" />
                  <strong>当前组织服务尚未启用专家库</strong>
                  <p>请联系组织管理员确认服务已更新，然后重新检查。</p>
                  <Button onClick={() => void refreshWorkspace()} loading={busy}>重新检查</Button>
                </div>}
            </div>)}
          {libraryTab && <div className="org-resource-toolbar">
            <div className="org-resource-filters">
              <div className="org-resource-select"><Select aria-label="查看范围" value={activeQuery.scopeId} onChange={event => updateQuery({ scopeId: event.target.value })}><option value="">全部授权范围</option>{scopes.map(scope => <option key={scope.id} value={scope.id}>{scopeLabel(scope.kind)} · {scope.name}</option>)}</Select></div>
              <div className="org-resource-select org-resource-select--status"><Select aria-label={view === "mine" ? "提交状态" : tab === "memories" ? "经验类型" : tab === "documents" ? "文档状态" : "同步偏好"} value={activeQuery.filter} onChange={event => updateQuery({ filter: event.target.value })}>
                <option value="">{view === "mine" ? "全部状态" : tab === "memories" ? "全部类型" : tab === "documents" ? "全部状态" : "全部技能"}</option>
                {(view === "mine" ? [["pending", "待处理"], ["approved", "已通过"], ["rejected", "已拒绝"], ...(tab === "skills" ? [["revoked", "已撤销"]] : [["withdrawn", "已撤回"]])] : tab === "memories" ? Object.entries(memoryKindLabel) : tab === "documents" ? [["ready", "可检索"], ["processing", "处理中"], ["failed", "处理失败"], ...((librarySummary?.documentKeywordOnly !== undefined || activeQuery.filter === "keywordOnly") ? [["keywordOnly", librarySummary?.documentSemanticPartial === undefined ? "语义索引待完善" : "关键词检索"]] : []), ...((librarySummary?.documentSemanticPartial !== undefined || activeQuery.filter === "semanticPartial") ? [["semanticPartial", "部分语义可用"]] : [])] : [["installed", "已启用同步"], ["available", "未启用同步"], ["mandatory", "组织必装"]]).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </Select></div>
              <div className="org-resource-list-actions"><span className="org-resource-count" role="status">{workspaceLoading || activePage.loading ? "正在更新…" : activePage.error || workspaceUnavailable && !workspaceLoaded ? "更新失败" : folderBrowsing
                ? `${pages.documents.folderTotal ?? 0} 个文件夹 · ${pages.documents.documentTotal ?? 0} 份文档` : `共 ${activePage.total} 项`}</span>
                {!workspaceUnavailable && <InlineButton type="button" className="org-icon-button" aria-label="刷新" title="刷新当前列表" disabled={busy} onClick={() => void refreshWorkspace()}><RefreshCw size={16} className={busy ? "org-memory__spin" : undefined} /></InlineButton>}
                {tab === "skills" && <InlineButton type="button" className="org-icon-button" aria-label="同步技能" title="同步技能" onClick={() => void syncSkills()} disabled={busy}><Download size={16} /></InlineButton>}
                <div className="org-resource-views" role="group" aria-label="资源视图"><InlineButton type="button" aria-pressed={view === "published"} onClick={() => setResourceViews(previous => ({ ...previous, [tab]: "published" }))}>已发布</InlineButton><InlineButton type="button" aria-pressed={view === "mine"} onClick={() => setResourceViews(previous => ({ ...previous, [tab]: "mine" }))}>我的提交</InlineButton></div>
              </div>
            </div>
          </div>}
          {folderBrowsing && <nav className="org-document-breadcrumbs" aria-label="文档目录">
            <InlineButton type="button" onClick={() => openFolder("root")} disabled={activePage.loading || activeQuery.folderId === "root" && !activeQuery.query}>{scopes.find(scope => scope.id === activeQuery.scopeId)?.name ?? "全部文档"}</InlineButton>
            {documentBreadcrumbs.map((folder, index) => <span key={folder.id}><ChevronRight size={13} aria-hidden="true" /><InlineButton type="button" aria-current={index === documentBreadcrumbs.length - 1 && !activeQuery.query ? "page" : undefined} disabled={activePage.loading} onClick={() => openFolder(folder.id, folder.scopeId)}>{folder.name}</InlineButton></span>)}
            {activeQuery.query && <span className="org-document-search-context">当前授权范围的搜索结果</span>}
          </nav>}
          {tab !== "experts" && <div className="org-resource-scroll" ref={contentRef} tabIndex={0} aria-label={`${pageTitle}资源区域`} onScroll={event => { scrollPositions.current[scrollKey] = event.currentTarget.scrollTop; }}>
            {workspaceFeedback && !showMemoryForm && !skillDialog && !folderBatch && !preview && !skillDetail && <OrganizationError reason={workspaceFeedback} busy={busy} onRetry={workspaceUnavailable ? () => void refreshWorkspace() : undefined} onDismiss={() => {
              if (error) setError(null);
              else setWorkspace(previous => ({ ...previous, error: undefined }));
            }} />}
            {workspaceLoading && <p className="org-workspace-status" role="status">正在读取组织资料…</p>}
            {workspaceUnavailable && workspaceLoaded && <p className="org-workspace-status" role="status">组织资料更新失败，下方保留上次加载的内容。</p>}
            {uploadProgress && <div className="org-memory__upload-progress" role="status"><Loader2 className="org-memory__spin" size={15} /><span>{uploadProgress.label}</span><strong>{uploadProgress.completed}/{uploadProgress.total}</strong></div>}
            {tab !== "overview" && activePage.error && !workspaceLoading && !workspaceUnavailable && <OrganizationError reason={activePage.error} onRetry={() => library.retry(activeResource)} />}
            {workspaceUnavailable && !workspaceLoaded && <p className="org-workspace-status" role="status">组织资料暂不可用，恢复连接后刷新查看。</p>}
            {workspaceLoaded && (tab === "overview" || tab === "documents" && view === "published") && (librarySummary?.documentKeywordOnly ?? 0) > 0 && <p className="org-workspace-status" role="note">{librarySummary!.documentSemanticPartial === undefined ? `${librarySummary!.documentKeywordOnly} 份文档语义索引尚未完整，仍可搜索、查看和下载。` : `${librarySummary!.documentKeywordOnly} 份文档目前使用关键词检索，语义检索暂不可用。仍可搜索、查看和下载这些文档。`}</p>}
            {workspaceLoaded && (tab === "overview" || tab === "documents" && view === "published") && (librarySummary?.documentSemanticPartial ?? 0) > 0 && <p className="org-workspace-status" role="note">{librarySummary!.documentSemanticPartial} 份文档的部分内容支持语义检索，全文仍可通过关键词搜索，也可查看和下载。</p>}
            {tab === "overview" && <section className="org-overview">
              <div className="org-workspace__welcome">
                <div>
                  <h3>在对话中使用组织知识</h3>
                  <p>{capability}</p>
                </div>
                <img src={organizationHeroImg} width={2172} height={724} alt="" draggable={false} />
                <MaiaButton variant="default" className="org-memory__primary" onClick={onStartConversation}
                  disabled={!session.organizationMemoryEnabled || !onStartConversation}>发起对话</MaiaButton>
              </div>
              {workspaceLoaded && librarySummary && <><div className="org-overview__metrics" aria-label="组织知识概况"><InlineButton type="button" onClick={() => setTab("memories")}><span>已发布经验</span><strong>{librarySummary.memories}</strong><small>{pendingMemoryCount} 条待处理</small></InlineButton><InlineButton type="button" onClick={() => setTab("documents")}><span>可检索文档</span><strong>{librarySummary.documentReady}</strong><small>{librarySummary.documentProcessing} 条处理中 · 共 {librarySummary.documents} 份文档</small></InlineButton><InlineButton type="button" onClick={() => setTab("skills")}><span>已启用同步的 Skills</span><strong>{librarySummary.skillInstalled}/{librarySummary.skills}</strong><small>{librarySummary.skillMandatory} 个组织必装</small></InlineButton></div>
                <div className="org-overview__attention"><h3>待处理</h3>{!workspaceLoading && !workspaceUnavailable && pendingCount === 0 && <div className="org-library__empty">暂无待处理事项</div>}{pendingMemoryCount > 0 && <div className="org-overview__attention-row"><AlertTriangle size={17} /><span>{pendingMemoryCount} 条经验待处理</span><InlineButton onClick={() => navigatePending("memories")}>查看经验</InlineButton></div>}{pendingDocumentCount > 0 && <div className="org-overview__attention-row"><AlertTriangle size={17} /><span>{pendingDocumentCount} 项文档正在扫描或建立索引</span><InlineButton onClick={() => { if (librarySummary.documentPending > 0) navigatePending("documents"); else { setTab("documents"); setResourceViews(previous => ({ ...previous, documents: "published" })); library.update("documents", { filter: "processing" }); } }}>查看文档</InlineButton></div>}{pendingSkillCount > 0 && <div className="org-overview__attention-row"><AlertTriangle size={17} /><span>{pendingSkillCount} 个 Skill 待处理</span><InlineButton onClick={() => navigatePending("skills")}>查看 Skills</InlineButton></div>}</div></>}
            </section>}
            {workspaceLoaded && tab !== "overview" && <div className={`org-resource-results${activePage.loading ? " is-loading" : ""}`} aria-busy={activePage.loading}>
              {view === "mine" && activePage.items.some(item => "state" in item && item.state === "pending") && <p className="org-submission-guidance" role="note">安全检查通过后，服务器会按组织策略发布；需要人工审核时，请联系组织管理员。</p>}
              {!workspaceLoading && !workspaceUnavailable && activePage.items.length === 0 && !(folderBrowsing && documentFolders.length > 0) && !activePage.loading && !activePage.error && <div className="org-resource-empty"><PackageOpen size={28} /><strong>{activeQuery.query || activeQuery.scopeId || activeQuery.filter ? "没有找到匹配的内容" : view === "mine" ? "还没有提交记录" : "当前范围暂无已发布内容"}</strong><p>{activeQuery.query || activeQuery.scopeId || activeQuery.filter ? "试试其他关键词，或调整筛选条件。" : view === "mine" ? "提交后的安全检查与发布进度会显示在这里。" : "上传或提交后，通过处理的内容会显示在这里。"}</p>{(activeQuery.query || activeQuery.scopeId || activeQuery.filter) && <InlineButton className="echo-button" onClick={() => updateQuery({ query: "", scopeId: "", filter: "" })}>清空筛选</InlineButton>}</div>}
              {view === "published" && tab === "memories" && <div className="org-resource-grid">{memories.map(memory => <article className="org-library__row org-memory-row" key={memory.id}>
                <InlineButton type="button" className="org-memory-summary org-resource-open" onClick={() => setMemoryDetail(memory)}>
                  <OrganizationResourceIcon kind="memory" name={memory.content} fallback={memoryIcons[memory.kind]} />
                  <span className="org-library__main">
                    <strong className="org-resource-description">{memory.content}</strong>
                    <span>{memoryKindLabel[memory.kind]} · {memory.scopeName} · {memoryTrustLabel(memory)}</span>
                  </span>
                </InlineButton>
                {memory.stale && <span className="org-state org-state--failed">已过期</span>}
              </article>)}</div>}
              {view === "published" && tab === "documents" && <div className="org-resource-grid">
                {documentFolders.map(folder => <InlineButton type="button" className="org-document-folder" key={folder.id} onClick={() => openFolder(folder.id, folder.scopeId)} disabled={activePage.loading}>
                  <Folder size={22} aria-hidden="true" /><span><strong>{folder.name}</strong><small>{folder.scopeName ?? ""} · 文件夹</small></span><ChevronRight size={16} aria-hidden="true" />
                </InlineButton>)}
                {documents.map(document => {
                const mayManage = document.ownerId === session.user?.id || session.user?.role === "curator" || session.user?.role === "admin";
                const retrievalState = documentRetrievalState(document);
                const canPublishCopy = document.scopeKind === "personal" && scopes.some(scope => scope.kind !== "personal" && scope.canPublishDocuments !== false);
                const fileName = document.title.match(/\.[A-Za-z0-9]{1,8}$/) ? document.title : `${document.title}.${document.sourceType === "image" ? "png" : document.sourceType}`;
                return <article className="org-library__row org-document-library__row" key={document.id}><OrganizationResourceIcon kind="document" name={document.title} fallback={documentIcons[document.sourceType.toLowerCase()] ?? 3} /><div className="org-library__main">{document.status === "ready" ? <InlineButton type="button" className="org-resource-title" title={document.title} disabled={previewLoading} onClick={() => void showDocumentPreview(document.id, fileName, document.sourceType, false)}>{document.title}</InlineButton> : <strong title={document.title}>{document.title}</strong>}<span>{document.scopeName} · {document.sourceType.toUpperCase()} · {readableBytes(document.byteSize)}</span>{folderBrowsing && activeQuery.query && <InlineButton type="button" className="org-document-location" onClick={() => openFolder(document.folderId ?? "root", document.scopeId)} aria-label={`打开所在目录：${document.folderPath || "根目录"}`}>{document.folderPath || "根目录"}</InlineButton>}{document.failReason && <em>{document.failReason}</em>}</div><span className={`org-state org-state--${document.status}`} title={retrievalState.title}>{retrievalState.label}</span><div className="org-library__actions">{document.status === "ready" && <><InlineButton onClick={() => void showDocumentPreview(document.id, fileName, document.sourceType, false)} disabled={previewLoading}><Eye size={14} />查看</InlineButton><InlineButton onClick={() => void downloadDocument(document.id, fileName, false)}><Download size={14} />下载</InlineButton></>}{(mayManage || canPublishCopy) && <ActionMenu label={`更多文档操作：${document.title}`} menuLabel="文档操作" resetKey={document.id} busy={busy} triggerClassName="org-icon-button" trigger={<MoreHorizontal size={18} />}>{({ close, triggerRef }) => <>{canPublishCopy && <ActionMenuItem role="menuitem" disabled={document.status !== "ready"} className="topbar-actions__item" onClick={() => { setActionInvoker(triggerRef.current); close(); setPublishDocumentTarget(document); }}>发布副本</ActionMenuItem>}{mayManage && <><ActionMenuItem role="menuitem" className="topbar-actions__item" disabled={document.status !== "ready"} onClick={() => { close(true); void uploadNewVersion(document); }}><History size={15} />新版本</ActionMenuItem><ActionMenuItem role="menuitem" className="topbar-actions__item" disabled={document.status !== "ready"} onClick={() => { setActionInvoker(triggerRef.current); close(); setRemoveTarget({ id: document.id, name: document.title, submission: false }); }}><Archive size={15} />归档</ActionMenuItem></>}</>}</ActionMenu>}</div></article>;
              })}</div>}
              {view === "published" && tab === "skills" && <div className="org-resource-grid org-skill-grid">{skills.map(skill => {
                const installed = skill.deviceInstallation?.state === "installed";
                const needsSync = skill.deviceInstallation?.state === "failed"
                  || (skill.enabled || skill.mandatory) !== installed;
                return <article className="org-skill-card" key={skill.skillId}>
                  <InlineButton type="button" className="org-resource-open" onClick={() => setSkillDetailId(skill.skillId)}>
                    <OrganizationResourceIcon kind="skill" name={skill.name} fallback={1} />
                    <span className="org-library__main">
                      <strong>{skill.name}</strong>
                      <span className="org-resource-description">{skill.description}</span>
                      <span className="org-skill-card__meta"><span>{skill.scopeName} · v{skill.version}</span><SkillInstallation skill={skill} /></span>
                    </span>
                  </InlineButton>
                  {skill.deviceInstallation?.state === "failed" && skill.deviceInstallation.error &&
                    <p className="org-skill-card__error">{skill.deviceInstallation.error}</p>}
                  <footer>
                    {skill.mandatory ? <span className="org-skill-card__managed"><LockKeyhole size={13} />组织必装</span> :
                      <InlineButton className="echo-button" disabled={busy}
                        onClick={() => void toggleSkill(skill)}>{skill.enabled ? (installed ? "卸载" : "停止同步") : "安装"}</InlineButton>}
                    {needsSync && <InlineButton className="echo-button" disabled={busy} onClick={() => void syncSkills()}>重试同步</InlineButton>}
                    {skill.scopeKind === "personal" && scopes.some(scope => scope.kind !== "personal") && <InlineButton className="org-skill-card__publish" disabled={busy} onClick={() => { setActionInvoker(null); setSkillDialog({ kind: "publish", skill }); }}>发布副本</InlineButton>}
                  </footer>
                </article>;
              })}</div>}
              {view === "mine" && tab === "memories" && <MemoryPromotionList promotions={memoryPromotions} />}
              {view === "mine" && tab === "skills" && <SubmissionList title="我的 Skill 提交" submissions={skillSubmissions} />}
              {view === "mine" && tab === "documents" && <div className="org-document-submissions">{documentSubmissions.map(submission => {
                const id = submission.id ?? submission.submissionId ?? "";
                const name = submission.title ?? submission.name ?? "未命名文档";
                const fileName = name.match(/\.[A-Za-z0-9]{1,8}$/) ? name : `${name}.${submission.sourceType === "image" ? "png" : submission.sourceType ?? "txt"}`;
                return <article className="org-document-submissions__row" key={id}><div className="org-document-submissions__main"><strong>{name}</strong><small>{submission.scopeName} · {submission.byteSize ? readableBytes(submission.byteSize) : "文件"}</small>{submission.reviewNote && <em>{submission.reviewNote}</em>}</div><span className={`org-state org-state--${submission.state === "approved" ? "ready" : submission.scanStatus ?? submission.state}`}>{documentSubmissionLabel(submission)}</span><div className="org-document-submissions__actions">{submission.scanStatus === "passed" && <><InlineButton onClick={() => void showDocumentPreview(id, fileName, submission.sourceType ?? "txt", true, submission.resultDocumentId)} disabled={previewLoading}><Eye size={14} />查看</InlineButton><InlineButton onClick={() => void downloadDocument(id, fileName, true)}><Download size={14} />下载</InlineButton></>}<InlineButton onClick={() => { setActionInvoker(null); setRemoveTarget({ id, name, submission: true }); }} disabled={busy || !id}><Trash2 size={14} />删除</InlineButton></div></article>;
              })}</div>}
            </div>}
          </div>}
          {libraryTab && workspaceLoaded && !(activePage.error && activePage.items.length === 0) && <footer className="org-resource-pagination"><span>{activePage.total ? `${(activePage.page - 1) * activePage.size + 1}–${Math.min(activePage.page * activePage.size, activePage.total)} / ${activePage.total} 项` : "0 项"}</span><label>每页<Select aria-label="每页数量" value={activeQuery.size} onChange={event => updateQuery({ size: Number(event.target.value) })}><option value={20}>20</option><option value={50}>50</option></Select></label><div><InlineButton type="button" disabled={activePage.loading || activePage.page <= 1} onClick={() => updateQuery({ page: activePage.page - 1 })}>上一页</InlineButton><span>{activePage.page} / {Math.max(1, Math.ceil(activePage.total / activePage.size))}</span><InlineButton type="button" disabled={activePage.loading || activePage.page * activePage.size >= activePage.total} onClick={() => updateQuery({ page: activePage.page + 1 })}>下一页</InlineButton></div></footer>}
          {createPortal(<div className="org-memory org-dialog-layer">
          {showMemoryForm && <div ref={memoryFormRef} tabIndex={-1} className="org-document-modal" role="dialog" aria-modal="true" aria-label="提交经验">
            <div className="org-editor-dialog"><header><h3>提交经验</h3><InlineButton type="button" aria-label="关闭经验表单" disabled={busy} onClick={() => setShowMemoryForm(false)}><X size={18} /></InlineButton></header>
              <form onSubmit={submitMemoryCandidate}><div className="org-memory-form">
                <label>发布范围<Select disabled={busy} data-modal-initial-focus value={writeScope} onChange={event => setWriteScope(event.target.value)} required>{scopes.map(scope => <option key={scope.id} value={scope.id}>{scopeLabel(scope.kind)} · {scope.name}</option>)}</Select></label>
                <label>类型<Select disabled={busy} value={memoryKind} onChange={event => setMemoryKind(event.target.value as OrgMemoryKind)}>{Object.entries(memoryKindLabel).map(([value,label]) => <option key={value} value={value}>{label}</option>)}</Select></label>
                <label className="org-memory-form__wide">经验内容<Textarea embedded disabled={busy} aria-label="经验内容" required maxLength={2000} rows={4} value={memoryContent} onChange={event => setMemoryContent(event.target.value)} placeholder="写成可直接指导下一次任务的明确结论或步骤" /></label>
                <label className="org-memory-form__wide">为什么有效（可选）<Textarea embedded disabled={busy} maxLength={2000} rows={2} value={memoryRationale} onChange={event => setMemoryRationale(event.target.value)} placeholder="背景、适用条件或决策依据" /></label>
                <label>结果（可选）<Input embedded disabled={busy} maxLength={2000} value={memoryOutcome} onChange={event => setMemoryOutcome(event.target.value)} placeholder="例如：构建时间下降 30%" /></label>
                <label>项目/工作空间（可选）<Input embedded disabled={busy} maxLength={1000} value={memoryWorkspace} onChange={event => setMemoryWorkspace(event.target.value)} placeholder="用于项目定向召回" /></label>
                <label>有效期（可选）<Input embedded disabled={busy} type="date" value={memoryValidUntil} onChange={event => setMemoryValidUntil(event.target.value)} /></label>
                {error && <div className="org-memory-form__wide"><OrganizationError reason={error} /></div>}
              </div><footer><InlineButton type="button" disabled={busy} onClick={() => setShowMemoryForm(false)}>取消</InlineButton><MaiaButton variant="default" type="submit" className="org-memory__primary" disabled={busy || !memoryContent.trim() || !writeScope}>{busy ? "提交中…" : "提交"}</MaiaButton></footer></form>
            </div>
          </div>}
          {memoryDetail && <OrganizationDetailDialog label="经验详情" title={memoryKindLabel[memoryDetail.kind]}
            icon={<OrganizationResourceIcon kind="memory" name={memoryDetail.content} fallback={memoryIcons[memoryDetail.kind]} />}
            footer={<span>{memoryDetail.scopeName} · {memoryTrustLabel(memoryDetail)}</span>} onClose={() => setMemoryDetail(null)}>
            <p className="org-detail-panel__text">{memoryDetail.content}</p>
            {memoryDetail.stale && <span className="org-state org-state--failed">已过期，仅供参考</span>}
            {memoryDetail.rationale && <><h4>适用背景与依据</h4><p className="org-detail-panel__text">{memoryDetail.rationale}</p></>}
            {memoryDetail.outcome && <><h4>结果</h4><p>{memoryDetail.outcome}</p></>}
            {memoryDetail.workspaceRef && <><h4>项目/工作空间</h4><p>{memoryDetail.workspaceRef}</p></>}
            {memoryDetail.validUntil && <><h4>有效期至</h4><p>{new Date(memoryDetail.validUntil).toLocaleDateString()}</p></>}
          </OrganizationDetailDialog>}
          {skillDetail && !skillDialog && <OrganizationDetailDialog label="Skill 详情" title={skillDetail.name}
            icon={<OrganizationResourceIcon kind="skill" name={skillDetail.name} fallback={1} />}
            summary={skillDetail.description} onClose={() => setSkillDetailId(null)}
            footer={<><span>{skillDetail.scopeName} · v{skillDetail.version}</span>
              {!skillDetail.mandatory && <Button variant="primary" disabled={busy} onClick={() => void toggleSkill(skillDetail)}>
                {skillDetail.enabled ? (skillDetail.deviceInstallation?.state === "installed" ? "卸载" : "停止同步") : "安装"}
              </Button>}</>}>
            {error && <OrganizationError reason={error} onDismiss={() => setError(null)} />}
            <h4>本机安装状态</h4><SkillInstallation skill={skillDetail} />
            {skillDetail.mandatory && <p>组织必装</p>}
            {skillDetail.deviceInstallation?.error && <p role="alert">{skillDetail.deviceInstallation.error}</p>}
            {(skillDetail.deviceInstallation?.state === "failed"
              || (skillDetail.enabled || skillDetail.mandatory) !== (skillDetail.deviceInstallation?.state === "installed"))
              && <Button disabled={busy} onClick={() => void syncSkills()}>重试同步</Button>}
          </OrganizationDetailDialog>}
          {skillDialog && <div ref={skillDialogRef} tabIndex={-1} className="org-document-modal" role="dialog" aria-modal="true" aria-label={skillDialog.kind === "upload" ? "提交 Skill" : "发布 Skill 副本"}>
            <div className="org-document-modal__confirm"><h3>{skillDialog.kind === "upload" ? "提交 Skill" : "发布 Skill 副本"}</h3><p>{skillDialog.kind === "upload" ? "选择共享范围后，选择本地 Skill ZIP 技能包。服务器将进行安全检查，并按组织策略发布。技能执行仍受客户端权限控制。" : `将“${skillDialog.skill.name}”发布到共享范围，个人版本保持不变。`}</p><label className="org-document-publish__scope"><span>{skillDialog.kind === "upload" ? "提交到" : "发布到"}</span><Select data-modal-initial-focus aria-label={skillDialog.kind === "upload" ? "Skill 提交范围" : "Skill 副本发布目标"} value={skillDialog.kind === "upload" ? writeScope : publishScope} onChange={event => skillDialog.kind === "upload" ? setWriteScope(event.target.value) : setPublishScope(event.target.value)}><option value="">选择范围</option>{scopes.filter(scope => skillDialog.kind === "upload" || scope.kind !== "personal").map(scope => <option key={scope.id} value={scope.id}>{scopeLabel(scope.kind)} · {scope.name}</option>)}</Select></label>{error && <OrganizationError reason={error} />}<div><InlineButton disabled={busy} onClick={() => setSkillDialog(null)}>取消</InlineButton><MaiaButton variant="default" className="org-memory__primary" disabled={busy || (skillDialog.kind === "upload" ? !writeScope || !allowSkillSubmission : !publishScope)} onClick={() => { if(skillDialog.kind === "publish") void publishSkill(skillDialog.skill); else { setSkillDialog(null); void pickAndUploadSkill(); } }}>{busy ? "处理中…" : skillDialog.kind === "upload" ? "选择文件" : "确认发布"}</MaiaButton></div></div>
          </div>}
          {folderBatch && <div ref={folderBatchRef} tabIndex={-1} className="org-document-modal" role="dialog" aria-modal="true" aria-label="文件夹上传确认"><div className="org-editor-dialog"><header><h3>准备上传 {folderBatch.files.length} 个文档</h3></header><div className="org-document-batch"><p>目标：{folderBatch.scopeName} · 共 {readableBytes(folderBatch.totalBytes)} · 已跳过 {folderBatch.skipped} 项不支持或不符合限制的内容</p><p>保留“{folderBatch.rootName}”及其子目录结构{folderBatch.parentFolderId ? "，上传到当前目录" : "，上传到范围根目录"}。</p><small>{folderBatch.folder}</small><ul>{folderBatch.files.map(file => <li key={file.path}>{file.relativePath}<span>{readableBytes(file.size)}</span></li>)}</ul>{error && <OrganizationError reason={error} />}</div><footer><InlineButton disabled={busy} onClick={() => setFolderBatch(null)}>取消</InlineButton><MaiaButton variant="default" className="org-memory__primary" disabled={busy} onClick={() => void uploadDocumentsInBatch(folderBatch.files.map(file => ({ path:file.path, title:file.relativePath.split("/").pop(), folderPath:[folderBatch.rootName, ...file.relativePath.split("/").slice(0,-1)].join("/") })),folderBatch.scopeId,folderBatch.account,
              { paths:[folderBatch.rootName, ...folderBatch.directories.map(path => `${folderBatch.rootName}/${path}`), ...folderBatch.files.map(file => [folderBatch.rootName, ...file.relativePath.split("/").slice(0,-1)].join("/"))], parentFolderId:folderBatch.parentFolderId, rootName:folderBatch.rootName })}>开始上传</MaiaButton></footer></div></div>}
          {preview && <OrganizationDetailDialog label={`查看文档 ${preview.name}`} title={preview.name} closeLabel="关闭预览"
            icon={<OrganizationResourceIcon kind="document" name={preview.name} fallback={documentIcons[preview.sourceType.toLowerCase()] ?? 3} />}
            summary={preview.parsed ? "内容来自知识索引，原件排版请下载查看" : undefined}
            onClose={closePreview} footer={<>
              {preview.more && <Button onClick={() => void loadMorePreview()} disabled={previewLoading}>{previewLoading ? "加载中…" : "加载后续内容"}</Button>}
              <Button variant="primary" onClick={() => void downloadDocument(preview.resourceId, preview.name, preview.submission, preview.account)}><Download size={15} />下载原件</Button>
            </>}>
            {error && <OrganizationError reason={error} onDismiss={() => setError(null)} />}
            {preview.unavailableReason
              ? <div className="org-parsed-preview__unavailable"><FileText size={28} /><strong>暂时无法在线预览</strong><p>{preview.unavailableReason}</p></div>
              : preview.parsed
                ? <ParsedDocumentPreview name={preview.name} sourceType={preview.sourceType} content={preview.content} />
                : <FilePreview filename={preview.name} content={preview.content} />}
          </OrganizationDetailDialog>}
          {publishDocumentTarget && <div ref={publishDialogRef} tabIndex={-1} onClick={(event) => { if (event.target === event.currentTarget) closePublishDialog(); }} aria-busy={busy} className="org-document-modal" role="dialog" aria-modal="true" aria-label="发布文档副本">
            <div className="org-document-modal__confirm"><h3>发布文档副本</h3><p>将“{publishDocumentTarget.title}”发布到指定共享范围。原文档仍留在我的空间。</p><label className="org-document-publish__scope"><span>发布到</span><Select aria-label="文档副本发布目标" value={publishScope} onChange={(event) => setPublishScope(event.target.value)}><option value="">选择共享范围</option>{scopes.filter((scope) => scope.kind !== "personal").map((scope) => <option key={scope.id} value={scope.id} disabled={scope.canPublishDocuments === false}>{scopeLabel(scope.kind)} · {scope.name}{scope.canPublishDocuments === false ? "（仅管理员可发布）" : ""}</option>)}</Select></label><div><InlineButton data-modal-initial-focus onClick={closePublishDialog} disabled={busy}>取消</InlineButton><MaiaButton variant="default" className="org-memory__primary" onClick={() => void publishDocument(publishDocumentTarget)} disabled={busy || !publishScope || scopes.find((scope) => scope.id === publishScope)?.canPublishDocuments === false}>{busy ? "发布中…" : "确认发布"}</MaiaButton></div></div>
          </div>}
          {uploadIntent && <div ref={uploadDialogRef} className="org-document-modal" role="dialog" aria-modal="true" aria-label="选择上传位置" tabIndex={-1}>
            <div className="org-document-modal__confirm"><h3>{uploadIntent === "folder" ? "上传文件夹" : "上传文档"}</h3><p>选择文档的可访问范围。上传后会自动安全扫描并建立索引。</p><label className="org-document-publish__scope"><span>上传到</span><Select aria-label="文档上传范围" data-modal-initial-focus value={writeScope} onChange={(event) => setWriteScope(event.target.value)}><option value="">选择上传范围</option>{availableDocumentScopes.map((scope) => <option key={scope.id} value={scope.id}>{scopeLabel(scope.kind)} · {scope.name}</option>)}</Select></label>{pages.documents.supportsFolders && <p className="org-document-upload-location">目录：{documentUploadFolder(writeScope) ? (pages.documents.breadcrumbs ?? []).map(folder => folder.name).join(" / ") : "根目录"}</p>}<div><InlineButton onClick={() => setUploadIntent(null)}>取消</InlineButton><MaiaButton variant="default" className="org-memory__primary" onClick={() => void startDocumentUpload()} disabled={!allowDocumentUpload}>{uploadIntent === "folder" ? "选择文件夹" : "选择文件"}</MaiaButton></div></div>
          </div>}
          {removeTarget && <div ref={removeDialogRef} tabIndex={-1} onClick={(event) => { if (event.target === event.currentTarget) closeRemoveDialog(); }} aria-busy={busy} className="org-document-modal" role="alertdialog" aria-modal="true" aria-label="移除文档？">
            <div className="org-document-modal__confirm"><h3>移除文档？</h3><p>“{removeTarget.name}”将不再共享或供助手检索，服务器保留原文件。</p><div><InlineButton data-modal-initial-focus onClick={closeRemoveDialog} disabled={busy}>取消</InlineButton><MaiaButton variant="default" className="org-memory__primary" onClick={() => void removeOwnDocument()} disabled={busy}>{busy ? "处理中…" : "移除"}</MaiaButton></div></div>
          </div>}
          </div>, document.body)}
        </main>
      </div>
    </section>
  );
}

function ParsedDocumentPreview({ name, sourceType, content }: { name: string; sourceType: string; content: string }) {
  const spreadsheet = sourceType.toLowerCase() === "xlsx";
  return <div className="org-parsed-preview">
    <div className="org-parsed-preview__intro"><FileText size={19} /><div><strong>{name}</strong><span>{spreadsheet ? "工作表内容" : "文档内容"} · 来自知识索引</span></div></div>
    <pre className={spreadsheet ? "org-parsed-preview__content org-parsed-preview__content--sheet" : "org-parsed-preview__content"}>{content}</pre>
  </div>;
}

function SubmissionList({ title, submissions }: { title: string; submissions: Submission[] }) {
  if (submissions.length === 0) return null;
  return <div className="org-submissions"><h3>{title}</h3>{submissions.map(submission => {
    const label = submission.state !== "pending" ? stateLabel(submission.state)
      : submission.scanStatus === "queued" ? "等待安全检查"
        : submission.scanStatus === "scanning" ? "安全检查中"
          : submission.scanStatus === "failed" ? "安全检查未通过"
            : submission.scanStatus === "passed" ? "检查通过，待组织处理" : "待组织处理";
    return <div key={submission.id ?? submission.submissionId}>
      <span>{submission.title ?? submission.name}{submission.version ? ` · v${submission.version}` : ""}</span>
      <span className={`org-state org-state--${submission.state}`}>{label}</span>
      <small>{submission.scopeName}</small>
      {submission.reviewNote && <em>{submission.reviewNote}</em>}
      {submission.scanReport?.findings.filter(item => item.severity !== "info").map(item => <em key={`${item.code}-${item.path ?? ""}`}>{item.message}{item.path ? ` (${item.path})` : ""}</em>)}
    </div>;
  })}</div>;
}

function MemoryPromotionList({ promotions }: { promotions: MemoryPromotion[] }) {
  if (promotions.length === 0) return null;
  return <div className="org-submissions"><h3>我的经验提交</h3>{promotions.map(item => <div key={item.id}>
    <details className="org-submission-detail"><summary><span>{item.payload.content ?? "经验候选"}</span><small>查看内容</small></summary>
      {item.payload.rationale && <p>{item.payload.rationale}</p>}{item.payload.outcome && <p>结果：{item.payload.outcome}</p>}
    </details>
    <span className={`org-state org-state--${item.state}`}>{stateLabel(item.state)}</span>
    <small>{item.scopeName} · {item.payload.kind ? memoryKindLabel[item.payload.kind] : "经验"}</small>
    {item.reviewNote && <em>{item.reviewNote}</em>}
  </div>)}</div>;
}
