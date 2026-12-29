import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { assistantSendArtifact } from "@/lib/assistant-client";
import { MAX_ZIP_INPUT_BYTES } from "@/lib/zip-reader";
import { artifactFileKey, sessionPlanOwner } from "@/lib/artifact-file-key";
/** One session-scoped container for resources, runtime details and tool inspection.
 * Narrow panels show a list or preview; a split requires a measured 360px preview.
 */
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SidebarLayoutContext } from "@/lib/sidebar-layout";
import type { ToolCallView } from "@/stores/session-store";
import type { SessionArtifact } from "@/lib/session-artifacts";
import { ARTIFACT_CATALOG_EVENT, authorizeDocumentArtifact, isTaskArtifact } from "@/lib/artifact-catalog";
import type { SaveProjectArtifact } from "./DeliveryCards";
import type { FileChange } from "@/lib/file-changes";
import { aggregateFileChanges } from "@/lib/file-changes";
import { duplicateFileNames } from "@/lib/file-utils";
import type { ChatMessage } from "@/stores/session-store";
import {
  useUnifiedTabs,
  type UnifiedTab,
  type WorkspaceView,
} from "@/lib/use-unified-tabs";
import { clearWorkspaceWebTabs, getWorkspacePresentation, saveWorkspacePresentation, workspacePresentationKey } from "@/lib/workspace-presentation";
import { ToolCallDetailBody } from "./ToolCallCard";
import { executionToolStates } from "@/lib/tool-execution-state";
import { automationStatusForMessage, computerTaskRunning } from "@/lib/computer-task";
import type { AutomationStatus } from "@/lib/automation-client";
import { openLocalPath } from "@/lib/markdown-host";
import { FilePreview as RichFilePreview } from "./FilePreview";
import { FilePreviewMenu, type FilePreviewAction } from "./FilePreviewMenu";
import { copyShareText } from "@/lib/share";
import { detectPreviewKind, type PreviewKind } from "@/lib/file-kind";
import {
  ARTIFACT_PREVIEWED_EVENT,
  authorizeArtifactFile,
  errorMessage,
  isUnauthorizedPathError,
} from "@/lib/artifact-access";
import { invoke } from "@tauri-apps/api/core";
import { shallow } from "zustand/shallow";
import { ViewSelector } from "./workspace-panel/ViewSelector";
import { ArtifactTabsBar } from "./workspace-panel/ArtifactTabsBar";
import { FileTreeView } from "./workspace-panel/FileTreeView";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { ArrowLeft, ChevronRight, MessageCircle, Settings2, FolderOpen, ExternalLink, Copy, RotateCw, Plus, MessageSquarePlus, MessagesSquare, PanelRightClose, Save, Send, Square, Wrench } from "lucide-react";
import { BrowserPreview, type BrowserArtifactEditContext, type BrowserOpenRequest, type BrowserTabAction, type BrowserTabState } from "./BrowserPreview";
import { WorkspaceStart } from "./workspace-panel/WorkspaceStart";
import { WorkspaceGit } from "./workspace-panel/WorkspaceGit";
import { WorkspaceTerminal, closeWorkspaceTerminal } from "./workspace-panel/WorkspaceTerminal";
import { WorkspaceSideChat } from "./workspace-panel/WorkspaceSideChat";
import { closeWorkspaceSideChat } from "@/lib/side-chat-lifecycle";
import { getOpenSideChatThread, useSessionsStore } from "@/stores/sessions-store";
import { friendlyError } from "@/lib/error-format";
import type { ModelOption } from "./ModelSelector";
import { useAppDialog } from "./AppDialog";
import { normalizeWorkspacePath, relativeToWorkspace } from "@/lib/windows-path";
import { InlineDocumentFeedback, type DocumentEditContext, type OpenDocument } from "@/lib/document-workspace";
import { replaceSlidePreviewText, type FilePreviewEdit } from "@/lib/file-preview-edit";
const DocumentWorkbench = lazy(() => import("./DocumentWorkbench"));
import {
  EchoPinIcon,
  EchoUnpinIcon,
  MaximizeIcon,
  RestoreIcon,
} from "@/foundation/components/Icon/icons";

/** The outer navigation and panel use the same view identifiers. */
export type ToolSidePanelMode = WorkspaceView | "tool";
interface PanelSelection {
  artifact?: string; file?: string; list: boolean; scroll: number;
  listScroll?: Partial<Record<WorkspaceView, number>>;
  bodyScroll?: Partial<Record<WorkspaceView, number>>;
  fileTree?: { root?: string; expandedPaths: string[] };
}
const toolTabs = { terminal: "终端" };
const toolTabsWithChanges = { ...toolTabs, changes: "变更" };
const surfaceLabels: Record<WorkspaceView, string> = {
  start: "新标签页", artifacts: "成果", fileTree: "文件", changes: "变更", browser: "网页",
  plan: "任务", subagents: "任务", git: "变更", sideChat: "侧边聊天", ...toolTabs,
};
const browserTabsBySession = new Map<string, BrowserTabState>();
type SavedPage = { label: string; url?: string; path?: string };
const savedPageKey = (page: SavedPage) => page.path ? `artifact:${page.path}` : `url:${page.url}`;

function recoverablePage(tab: BrowserTabState["tabs"][number]): SavedPage | undefined {
  if (tab.artifactPath) return { label: tab.title || basename(tab.artifactPath), path: tab.artifactPath };
  try {
    const url = new URL(tab.url);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
    const label = tab.title && !/^https?:\/\//i.test(tab.title) ? tab.title : url.hostname;
    url.search = "";
    url.hash = "";
    return { label, url: url.href };
  } catch { return; }
}

// ---------- 持久化常量 ----------
const WIDTH_KEY = "tool-side-panel-width";
const NAV_WIDTH_KEY = "tool-side-panel-nav-width";
const DEFAULT_WIDTH = 420;
const DEFAULT_NAV_WIDTH = 180;
const MIN_WIDTH = 360;
const MAX_WIDTH_RATIO = 0.6; // 占视口 60%
const MIN_NAV_WIDTH = 180;
const MAX_NAV_WIDTH = 220;
const MIN_MAIN_WIDTH = 360;
const NAV_SASH_WIDTH = 5;

interface ToolSidePanelProps {
  open: boolean;
  summary?: {
    triggerRef: (node: HTMLDivElement | null) => void;
    containerRef: (node: HTMLDivElement | null) => void;
    onActiveFileChange: (path?: string) => void;
  };
  sessionTitle?: string;
  onEditDocument?: (context: DocumentEditContext) => void;
  documentAgentDisabled?: boolean;
  approvalPending?: boolean;
  assistantReady?: boolean;
  onStopMainTask?: () => void;
  stopMainTaskDisabled?: boolean;
  modelId?: string;
  models?: ModelOption[];
  onOpenModelSettings?: () => void;
  onUseContext?: (context: string) => void;
  onReferenceReply?: (text: string) => void;
  onOpenWeb?: (url: string) => void;
  mode: ToolSidePanelMode;
  toolCall?: ToolCallView | null;
  artifacts: SessionArtifact[];
  missingArtifactIds?: ReadonlySet<string>;
  suppressedArtifactIds?: ReadonlySet<string>;
  onSaveProjectArtifact?: SaveProjectArtifact;
  shareInProjectGroup?: boolean;
  previewPath?: string | null;
  previewRequestId?: number;
  browserRequest?: BrowserOpenRequest;
  browserPanel?: import("@/lib/automation-client").BrowserPanelCapabilities;
  onBrowserRequestHandled?: (sequence: number) => void;
  onBrowserTakeOver?: () => Promise<boolean | void>;
  onShowBrowserArtifactSource?: (path: string) => void;
  onEditBrowserArtifact?: (context: BrowserArtifactEditContext) => void;
  navigationRequestId?: number;
  cwd?: string;
  workspaceInfo?: ReactNode;
  workspaceStatus?: "checking" | "model-setup" | "ready" | "unavailable";
  /** 会话消息（用于聚合文件变更）。 */
  messages?: ChatMessage[];
  automationStatus?: AutomationStatus | null;
  browserAutomation?: import("@/lib/use-session-automation").AutomationSessionState;
  turnPending?: boolean;
  /** null means idle; undefined preserves standalone panels' message fallback. */
  activeMessageId?: string | null;
  /** 会话 id（用于标签页会话隔离）。 */
  sessionId?: string;
  onToast?: (msg: string) => void;
  onClose: () => void;
  onDeleteSideChat?: (sessionId: string, cwd?: string) => Promise<void>;
  onBack?: () => void;
  onModeChange?: (mode: ToolSidePanelMode) => void;
  onSelectTool: (tc: ToolCallView) => void;
  onSelectArtifact: (a: SessionArtifact) => void;
  onOpenArtifacts?: () => void;
  artifactPreviewOnly?: boolean;
  findToolCall?: (id: string) => ToolCallView | undefined;
  details?: (onUseContext?: (text: string) => void) => ReactNode;
  detailsRef?: React.RefObject<HTMLDivElement>;
}

export function ToolSidePanel({
  open,
  summary,
  sessionTitle = "主会话",
  onEditDocument,
  documentAgentDisabled,
  approvalPending = false,
  assistantReady = false,
  onStopMainTask,
  stopMainTaskDisabled,
  modelId,
  models,
  onOpenModelSettings,
  onUseContext,
  onReferenceReply,
  onOpenWeb,
  workspaceInfo,
  workspaceStatus = "ready",
  mode,
  toolCall,
  artifacts,
  missingArtifactIds,
  suppressedArtifactIds,
  previewPath,
  previewRequestId,
  browserRequest,
  browserPanel,
  onBrowserRequestHandled,
  onBrowserTakeOver,
  onShowBrowserArtifactSource,
  onEditBrowserArtifact,
  navigationRequestId,
  cwd,
  messages,
  automationStatus,
  browserAutomation,
  turnPending,
  activeMessageId,
  sessionId,
  onToast,
  onClose,
  onDeleteSideChat,
  onBack,
  onModeChange,
  onSelectTool,
  onSelectArtifact,
  artifactPreviewOnly = false,
  onSaveProjectArtifact,
  shareInProjectGroup,
  findToolCall,
  details,
  detailsRef,
}: ToolSidePanelProps) {
  const toolMessage = useMemo(() => open && toolCall ? [...(messages ?? [])].reverse().find(message => message.parts.some(
    part => part.kind === "tool_call" && part.toolCall.toolCallId === toolCall?.toolCallId,
  )) : undefined, [open, messages, toolCall?.toolCallId]);
  const toolMessageActive = toolMessage && !toolMessage.complete
    && (activeMessageId === undefined || activeMessageId === toolMessage.id);
  const toolAutomation = toolMessage && automationStatus?.sessionId === sessionId
    ? automationStatusForMessage(toolMessage, messages ?? [], automationStatus, activeMessageId != null) : undefined;
  const toolState = useMemo(() => toolMessage && toolCall ? executionToolStates(toolMessage.parts.flatMap(
    part => part.kind === "tool_call" ? [part.toolCall] : []), !toolMessageActive, toolAutomation).get(toolCall.toolCallId) : undefined,
  [toolMessage, toolCall?.toolCallId, toolMessageActive, toolAutomation]);
  const [legacyView, setView] = useState<WorkspaceView>(mode === "tool" ? "artifacts" : mode);
  const [launcherRevision, setLauncherRevision] = useState(0);
  const view: WorkspaceView = onModeChange && mode !== "tool" ? mode : legacyView;
  const sideChatState = useSessionsStore(state => sessionId ? state.sideChats[sessionId] : undefined);
  const sideChatThreadId = getOpenSideChatThread(sideChatState)?.id;
  const sideChatTitles = useSessionsStore(state => {
    const threads = sessionId ? state.sideChats[sessionId]?.threads : undefined;
    return threads?.map(thread => state.independent.find(item => item.sessionId === thread.childId)?.title) ?? [];
  }, shallow);
  const sideChatTabs: UnifiedTab[] = sideChatState?.threads.flatMap((thread, index) => {
    if (thread.open === false) return [];
    const number = thread.number ?? index + 1;
    const title = sideChatTitles[index]?.trim();
    return [{
      id: `tool:sideChat:${thread.id}`,
      kind: "tool",
      label: title && title !== surfaceLabels.sideChat ? title : number > 1 ? `侧边聊天 ${number}` : surfaceLabels.sideChat,
      viewWhenActive: "sideChat",
      sideChatThreadId: thread.id,
    }];
  }) ?? [];
  useEffect(() => { if (mode !== "tool") setView(mode); }, [mode]);
  useEffect(() => {
    if (!open || view !== "sideChat" || !sessionId) return;
    const state = useSessionsStore.getState();
    if (!getOpenSideChatThread(state.sideChats[sessionId])) state.createSideChatThread(sessionId);
  }, [open, sessionId, view]);
  const browserVisited = useRef(false);
  if (open && view === "browser") browserVisited.current = true;
  const [treeRevision, refreshTree] = useState(0);
  const outputRevision = artifacts.map(a => [a.id, a.producedAt, a.toolCallId].join(":")).join("\n");
  useEffect(() => {
    if (!turnPending || (open && view === "fileTree")) refreshTree(n => n + 1);
  }, [turnPending, open, view, outputRevision]);
  const fileTreeVisit = useRef({ sessionId, visited: false });
  if (fileTreeVisit.current.sessionId !== sessionId) fileTreeVisit.current = { sessionId, visited: false };
  if (open && view === "fileTree") fileTreeVisit.current.visited = true;
  const owner = workspacePresentationKey(sessionId, cwd);
  const workspaceAvailable = workspaceStatus === "ready";
  const workspaceWaitMessage = workspaceStatus === "checking" ? "正在检查工作目录…"
    : workspaceStatus === "model-setup" ? "配置模型后即可连接工作目录。" : undefined;
  const workspaceWaiting = workspaceWaitMessage && <p className="tool-side-panel__empty" role="status">{workspaceWaitMessage}</p>;
  const saved = useMemo(() => {
    const selection = getWorkspacePresentation<PanelSelection>(owner, "selection");
    if (!selection) return;
    const artifact = sessionPlanOwner(selection.artifact ?? "", cwd) ? undefined : selection.artifact;
    const file = sessionPlanOwner(selection.file ?? "", cwd) ? undefined : selection.file;
    return artifact === selection.artifact && file === selection.file ? selection : { ...selection, artifact, file, list: true };
  }, [owner, cwd]);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | undefined>(saved?.artifact);
  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>(saved?.file);
  const [showList, setShowList] = useState(saved?.list ?? true);
  const [selectionOwner, setSelectionOwner] = useState(owner);
  const listRef = useRef<HTMLDivElement>(null);
  const listContentRef = useRef<HTMLDivElement>(null);
  const restoringListRef = useRef(false);
  const selectionSaveTimer = useRef<number>();
  const internalBodyRef = useRef<HTMLDivElement>(null);
  const bodyRef = detailsRef ?? internalBodyRef;
  const panelRef = useRef<HTMLElement>(null);
  const [terminalToolbar, setTerminalToolbar] = useState<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const selectionRef = useRef<{ owner?: string; value: PanelSelection }>({ owner, value: saved ?? { list: true, scroll: 0 } });
  if (selectionOwner !== owner) {
    const previous = selectionRef.current;
    saveWorkspacePresentation(previous.owner, "selection", previous.value);
    selectionRef.current = { owner, value: saved ?? { list: true, scroll: 0 } };
    setSelectionOwner(owner);
    setSelectedArtifactId(saved?.artifact);
    setSelectedFilePath(saved?.file);
    setShowList(saved?.list ?? true);
  } else {
    selectionRef.current = { owner, value: { artifact: selectedArtifactId, file: selectedFilePath,
      list: showList,
      bodyScroll: selectionRef.current.value.bodyScroll ?? saved?.bodyScroll,
      listScroll: selectionRef.current.value.listScroll ?? saved?.listScroll,
      fileTree: selectionRef.current.value.fileTree ?? saved?.fileTree,
      scroll: selectionRef.current.value.scroll } };
  }
  useEffect(() => () => {
    const { owner, value } = selectionRef.current;
    window.clearTimeout(selectionSaveTimer.current);
    saveWorkspacePresentation(owner, "selection", value);
  }, []);
  const saveReadingPosition = () => {
    window.clearTimeout(selectionSaveTimer.current);
    selectionSaveTimer.current = window.setTimeout(() => {
      const { owner, value } = selectionRef.current;
      saveWorkspacePresentation(owner, "selection", value);
    }, 250);
  };
  useEffect(() => {
    if (selectionRef.current.owner === owner) saveWorkspacePresentation(owner, "selection", selectionRef.current.value);
  }, [owner, selectedArtifactId, selectedFilePath, showList]);
  useLayoutEffect(() => {
    if (bodyRef.current && open) bodyRef.current.scrollTop = selectionRef.current.value.bodyScroll?.[view] ?? 0;
  }, [open, showList, view, owner]);
  const handledPreview = useRef<{ path?: string | null; request?: number }>({});
  const handledNavigation = useRef(navigationRequestId);
  useLayoutEffect(() => {
    if (handledNavigation.current === navigationRequestId) return;
    handledNavigation.current = navigationRequestId;
    setShowList(true);
  }, [navigationRequestId]);
  useEffect(() => {
    if (handledPreview.current.path === previewPath && handledPreview.current.request === previewRequestId) return;
    handledPreview.current = { path: previewPath, request: previewRequestId };
    if (!previewPath) return;
    const key = artifactFileKey(previewPath, cwd);
    if (view === "artifacts") setSelectedArtifactId(artifacts.find(item => artifactFileKey(item.path, cwd) === key)?.id ?? key);
    else if (view === "fileTree") setSelectedFilePath(previewPath);
    else return;
    setShowList(false);
  }, [previewPath, previewRequestId, view, cwd, sessionId, artifacts]);

  // 文件变更数据。
  const changes = useMemo<FileChange[]>(
    () => (messages ? aggregateFileChanges(messages).files : []),
    [messages],
  );
  // ---- 视图切换 ----
  const handleViewChange = useCallback((v: WorkspaceView) => {
    if (onModeChange) onModeChange(v);
    else setView(v);
    setShowList(true);
  }, [onModeChange]);
  const selectSideChat = (threadId: string) => {
    if (sessionId) useSessionsStore.getState().setActiveSideChatThread(sessionId, threadId);
    handleViewChange("sideChat");
  };
  const closedTabs = useRef(new Map<string, (() => void) | undefined>());

  const handleArtifactSelect = useCallback(
    (id?: string) => {
      setSelectedArtifactId(id);
      setShowList(!id);
      if (id) {
        const a = artifacts.find((x) => x.id === id);
        if (a) onSelectArtifact(a);
      }
    },
    [artifacts, onSelectArtifact],
  );

  const handleFileSelect = useCallback(
    (path?: string) => {
      setSelectedFilePath(path);
      setShowList(!path);
      if (path) {
        // 复用 onSelectArtifact 把路径包成 SessionArtifact，驱动主列预览。
        onSelectArtifact({
          id: path,
          path,
          kind: "file",
          title: basename(path),
          toolCallId: "",
          status: "completed",
        });
      }
    },
    [onSelectArtifact, cwd],
  );

  // ---- 统一标签页 ----
  const tabsApi = useUnifiedTabs({
    resetKey: owner,
    persist: Boolean(owner),
    tools: details ? toolTabsWithChanges : toolTabs,
    enabled: open,
    currentView: view,
    selectedArtifactId: view === "changes" && details ? undefined : selectedArtifactId,
    selectedFilePath,
    artifacts,
    changes,
    onViewChange: handleViewChange,
    onArtifactSelect: handleArtifactSelect,
    onFileSelect: handleFileSelect,
  });
  const { tabs: workspaceTabs, closeTab: closeWorkspaceTab } = tabsApi;
  const dismissArtifactPreview = useCallback((id?: string) => {
    if (!id) return false;
    // Restored tabs can still carry a native Windows path as their ID.
    if (suppressedArtifactIds?.size && suppressedArtifactIds.has(artifactFileKey(id, cwd))) return true;
    if (!missingArtifactIds?.has(id)) return false;
    // Word and Markdown can still have an editable draft recoverable by the workbench.
    const kind = detectPreviewKind(id);
    return kind !== "docx" && kind !== "markdown";
  }, [cwd, missingArtifactIds, suppressedArtifactIds]);
  useEffect(() => {
    for (const tab of workspaceTabs) {
      if (tab.kind === "artifact" && dismissArtifactPreview(tab.artifactId)) closeWorkspaceTab(tab.id);
    }
    if (view === "artifacts" && dismissArtifactPreview(selectedArtifactId)) {
      handleArtifactSelect();
      if (open && artifactPreviewOnly) handleViewChange("start");
    }
  }, [dismissArtifactPreview, workspaceTabs, closeWorkspaceTab, view, selectedArtifactId, handleArtifactSelect, open, artifactPreviewOnly, handleViewChange]);
  const [browserState, setBrowserState] = useState<BrowserTabState | undefined>(() => owner ? browserTabsBySession.get(owner) : undefined);
  const publishedPageKeys = useRef(new Set<string>());
  const [savedPages, setSavedPages] = useState(() => {
    const pages = getWorkspacePresentation<SavedPage[]>(owner, "browserPages");
    return Array.isArray(pages) ? pages.filter(item => typeof item?.label === "string" && (item.path || item.url)) : [];
  });
  const [selectedPageKey, setSelectedPageKey] = useState(() => getWorkspacePresentation<string>(owner, "browserSelected"));
  const [pendingLocalPage, setPendingLocalPage] = useState<{ owner: typeof owner; page: SavedPage }>();
  const [browserTabActions, setBrowserTabActions] = useState<BrowserTabAction[]>([]);
  const browserActionSequence = useRef(0);
  const handleBrowserTabAction = useCallback((sequence: number) => {
    setBrowserTabActions(actions => actions.filter(action => action.sequence !== sequence));
  }, []);
  const { requestConfirmation, dialog: terminalDialog } = useAppDialog(owner);
  const updateBrowserTabs = useCallback((state: BrowserTabState) => {
    setBrowserState(state);
    const livePages = state.tabs.flatMap(tab => recoverablePage(tab) ?? []);
    const liveKeys = new Set(livePages.map(savedPageKey));
    const previousLive = publishedPageKeys.current;
    publishedPageKeys.current = liveKeys;
    if (livePages.length || previousLive.size) {
      setSavedPages(current => {
        const dormant = current.filter(page => !liveKeys.has(savedPageKey(page)) && !previousLive.has(savedPageKey(page)));
        return [...livePages, ...dormant];
      });
      const active = state.tabs.find(tab => tab.id === state.activeId);
      const selected = active && recoverablePage(active);
      if (selected) setSelectedPageKey(savedPageKey(selected));
      else setSelectedPageKey(key => key && previousLive.has(key) ? undefined : key);
    }
    if (!owner) return;
    browserTabsBySession.delete(owner);
    browserTabsBySession.set(owner, state);
    if (browserTabsBySession.size > 50) browserTabsBySession.delete(browserTabsBySession.keys().next().value!);
  }, [owner]);
  useEffect(() => { saveWorkspacePresentation(owner, "browserPages", savedPages); }, [owner, savedPages]);
  useEffect(() => { saveWorkspacePresentation(owner, "browserSelected", selectedPageKey); }, [owner, selectedPageKey]);
  const browserTabs: UnifiedTab[] = (browserState?.tabs ?? []).map(tab => ({
    id: `browser:${tab.id}`, kind: "browser", label: tab.title || (tab.url === "about:blank" ? "新网页" : tab.url),
    subtitle: tab.artifactPath ?? tab.url, filePath: tab.artifactPath, viewWhenActive: "browser",
  }));
  const livePageKeys = new Set((browserState?.tabs ?? []).flatMap(tab => {
    const page = recoverablePage(tab);
    return page ? [savedPageKey(page)] : [];
  }));
  const dormantPages = savedPages.filter(page => !livePageKeys.has(savedPageKey(page)));
  const dormantTabs: UnifiedTab[] = dormantPages.map(page => ({
    id: `saved-page:${savedPageKey(page)}`, kind: "browser", label: page.label, subtitle: page.path ?? page.url, filePath: page.path, viewWhenActive: "browser",
  }));
  const openSavedLocalPage = useCallback((page: SavedPage, path: string) => {
    const artifact = artifacts.find(item => artifactFileKey(item.path, cwd) === artifactFileKey(path, cwd));
    if (artifact) onSelectArtifact(artifact);
    else if (workspaceAvailable && cwd && relativeToWorkspace(cwd, artifactFileKey(path, cwd))) {
      // The host opens the HTML against its authorized session workspace.
      onSelectArtifact({ id: path, path, kind: "file", title: page.label, toolCallId: "", status: "completed" });
    } else if (workspaceStatus !== "model-setup") onToast?.("网页文件暂不可用，请恢复工作目录后重试");
  }, [artifacts, cwd, onSelectArtifact, onToast, workspaceAvailable, workspaceStatus]);
  const restorePage = (page: SavedPage) => {
    setSelectedPageKey(savedPageKey(page));
    handleViewChange("browser");
    if (page.path && workspaceStatus === "checking") {
      setPendingLocalPage({ owner, page });
      return;
    }
    setPendingLocalPage(undefined);
    if (page.path) openSavedLocalPage(page, page.path);
    else if (page.url) onOpenWeb?.(page.url);
  };
  useEffect(() => {
    if (!pendingLocalPage) return;
    const { page } = pendingLocalPage;
    if (!open || view !== "browser" || pendingLocalPage.owner !== owner || selectedPageKey !== savedPageKey(page)) {
      setPendingLocalPage(undefined);
    } else if (workspaceStatus !== "checking" && page.path) {
      setPendingLocalPage(undefined);
      openSavedLocalPage(page, page.path);
    }
  }, [open, openSavedLocalPage, owner, pendingLocalPage, selectedPageKey, view, workspaceStatus]);
  const [tabOrder, setTabOrder] = useState(() => {
    const savedOrder = getWorkspacePresentation<string[]>(owner, "tabOrder");
    return Array.isArray(savedOrder) ? Array.from(new Set(savedOrder.filter(key => typeof key === "string")
      .map(key => key === "tool:git" ? "tool:changes" : key))) : [];
  });
  const clearWebTabs = useCallback(() => {
    clearWorkspaceWebTabs();
    browserTabsBySession.clear();
    publishedPageKeys.current.clear();
    setSavedPages(pages => pages.filter(page => page.path));
    setSelectedPageKey(key => key?.startsWith("url:") ? undefined : key);
    setTabOrder(order => order.filter(key => !key.startsWith("url:")));
  }, []);
  const tabOrderKey = (tab: UnifiedTab) => {
    if (tab.id.startsWith("saved-page:")) return tab.id.slice(11);
    const live = browserState?.tabs.find(item => `browser:${item.id}` === tab.id);
    const page = live && recoverablePage(live);
    return page ? savedPageKey(page) : tab.id;
  };
  const tabRank = new Map(tabOrder.map((key, index) => [key, index]));
  const contentTabs = [...tabsApi.tabs, ...browserTabs, ...dormantTabs, ...sideChatTabs].sort((left, right) =>
    (tabRank.get(tabOrderKey(left)) ?? tabOrder.length) - (tabRank.get(tabOrderKey(right)) ?? tabOrder.length));
  const reorderTabs = (ids: string[]) => {
    const ordered = ids.flatMap(id => {
      const tab = contentTabs.find(item => item.id === id);
      return tab ? [tabOrderKey(tab)] : [];
    });
    setTabOrder(ordered);
    saveWorkspacePresentation(owner, "tabOrder", ordered);
    tabsApi.reorderTabs(ids);
  };
  const pickTab = (id: string) => {
    setPendingLocalPage(undefined);
    const sideChat = sideChatTabs.find(tab => tab.id === id);
    if (sideChat?.sideChatThreadId) return selectSideChat(sideChat.sideChatThreadId);
    if (id.startsWith("saved-page:")) {
      const page = dormantPages.find(item => savedPageKey(item) === id.slice(11));
      if (page) restorePage(page);
      return;
    }
    if (!id.startsWith("browser:")) return tabsApi.setActiveTab(id);
    handleViewChange("browser");
    const selectedId = Number(id.slice(8));
    if (browserState?.activeId !== selectedId) {
      const action: BrowserTabAction = { kind: "select", id: selectedId, sequence: ++browserActionSequence.current };
      setBrowserTabActions(actions => actions.some(pending => pending.kind === action.kind && pending.id === action.id) ? actions : [...actions, action]);
    }
  };
  const closeTerminalTab = (id: string, afterClose?: () => void) => {
    if (!sessionId) return;
    const close = async () => {
      await closeWorkspaceTerminal(sessionId);
      closedTabs.current.set(id, afterClose);
      tabsApi.closeTab(id);
    };
    const confirmClose = () => requestConfirmation({
      title: "关闭终端标签？", description: "终端会话将结束，正在运行的命令可能中断。", confirmLabel: "关闭", danger: true,
      action: close,
    });
    void closeWorkspaceTerminal(sessionId, true).then(snapshot => {
      if (snapshot) {
        confirmClose();
        return;
      }
      closedTabs.current.set(id, afterClose);
      tabsApi.closeTab(id);
    }).catch(confirmClose);
  };

  const closeTab = (id: string, afterClose?: () => void): void | false => {
    const sideChat = sideChatTabs.find(tab => tab.id === id);
    if (sessionId && sideChat?.sideChatThreadId) {
      void closeWorkspaceSideChat(sessionId, sideChat.sideChatThreadId, cwd, onDeleteSideChat,
        () => closedTabs.current.set(id, afterClose))
        .catch(error => onToast?.(`关闭侧边聊天失败：${friendlyError(error)}`));
      return false;
    }
    if (id.startsWith("saved-page:")) {
      const key = id.slice(11);
      closedTabs.current.set(id, afterClose);
      setSavedPages(pages => pages.filter(page => savedPageKey(page) !== key));
      if (selectedPageKey === key) setSelectedPageKey(undefined);
      return false;
    }
    if (id.startsWith("browser:")) {
      const action: BrowserTabAction = { kind: "close", id: Number(id.slice(8)), sequence: ++browserActionSequence.current,
        onClosed: () => closedTabs.current.set(id, afterClose) };
      browserVisited.current = true;
      setBrowserTabActions(actions => actions.some(pending => pending.kind === action.kind && pending.id === action.id) ? actions : [...actions, action]);
      return false;
    }
    if (id === "tool:terminal" && sessionId) {
      closeTerminalTab(id, afterClose);
      return false;
    }
    closedTabs.current.set(id, afterClose);
    tabsApi.closeTab(id);
    return false;
  };
  const openWorkspaceFile = (path: string) => {
    if (!cwd || !workspaceAvailable) return;
    const root = normalizeWorkspacePath(cwd);
    handleViewChange("fileTree");
    handleFileSelect(`${root.endsWith("/") ? root : root + "/"}${path}`);
  };

  // ---- 面板布局状态 ----
  const shellLayout = useContext(SidebarLayoutContext);
  const [viewportWidth, setViewportWidth] = useState(getViewportWidth);
  const panelMaxWidth = Math.min(getPanelMaxWidth(viewportWidth), shellLayout?.availablePanelWidth ?? shellLayout?.panelMaxWidth ?? (viewportWidth - 480));
  const [width, setWidth] = useState<number>(() => {
    return readStoredDimension(
      WIDTH_KEY,
      DEFAULT_WIDTH,
      MIN_WIDTH,
      getPanelMaxWidth(getViewportWidth()),
    );
  });
  const [navWidth, setNavWidth] = useState<number>(() => {
    return readStoredDimension(
      NAV_WIDTH_KEY,
      DEFAULT_NAV_WIDTH,
      MIN_NAV_WIDTH,
      MAX_NAV_WIDTH,
    );
  });
  const [resizePreview, setResizePreview] = useState<{ kind: "panel" | "nav"; width: number } | null>(null);
  const resizeCleanup = useRef<(() => void) | null>(null);
  const [documentEditing, setDocumentEditing] = useState(false);
  const [maximized, setMaximized] = useState(() => getWorkspacePresentation(owner, "maximized") === true);
  const canSplit = panelMaxWidth >= MIN_WIDTH;
  const expandedView = canSplit && maximized && !approvalPending;
  const fullView = !canSplit || expandedView;
  const viewModeButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { saveWorkspacePresentation(owner, "maximized", maximized); }, [owner, maximized]);
  const [pinned, setPinned] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [gitAvailable, setGitAvailable] = useState(false);
  const [changeScope, setChangeScope] = useState<"task" | "git">(() => {
    const savedScope = getWorkspacePresentation<"task" | "git">(owner, "changeScope");
    return savedScope ?? (getWorkspacePresentation(owner, "view") === "git" ? "git" : "task");
  });
  useEffect(() => { saveWorkspacePresentation(owner, "changeScope", changeScope); }, [owner, changeScope]);
  const updateGitAvailability = useCallback((available: boolean) => {
    setGitAvailable(available);
    if (!available) setChangeScope("task");
  }, []);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    if (!open || !approvalPending) return;
    if (maximized) setMaximized(false);
    if (!canSplit) closeRef.current();
  }, [open, approvalPending, maximized, canSplit]);
  const registerPanel = shellLayout?.registerPanel;
  useLayoutEffect(() => {
    registerPanel?.(open && !fullView ? { minimumWidth: MIN_WIDTH, close: () => closeRef.current() } : null);
    return () => registerPanel?.(null);
  }, [open, fullView, registerPanel]);

  const renderedPanelWidth = clamp(resizePreview?.kind === "panel" ? resizePreview.width : width, MIN_WIDTH, panelMaxWidth);
  const availablePanelWidth = fullView ? measuredWidth || viewportWidth : renderedPanelWidth;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const measure = () => setMeasuredWidth(panel.clientWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(panel);
    return () => observer?.disconnect();
  }, [open, fullView]);
  const navMaxWidth = Math.max(
    MIN_NAV_WIDTH,
    Math.min(MAX_NAV_WIDTH, availablePanelWidth - MIN_MAIN_WIDTH - NAV_SASH_WIDTH),
  );
  const renderedNavWidth = clamp(resizePreview?.kind === "nav" ? resizePreview.width : navWidth, MIN_NAV_WIDTH, navMaxWidth);
  useEffect(() => () => resizeCleanup.current?.(), [open, fullView, view, sessionId, cwd]);
  const beginResize = (event: React.PointerEvent<HTMLDivElement>, kind: "panel" | "nav") => {
    if (resizeCleanup.current) return;
    const panel = kind === "panel";
    resizeCleanup.current = startPanelResize(event, panel ? renderedPanelWidth : renderedNavWidth,
      panel ? MIN_WIDTH : MIN_NAV_WIDTH, panel ? panelMaxWidth : navMaxWidth, panel ? -1 : 1,
      next => setResizePreview({ kind, width: next }), panel ? setWidth : setNavWidth,
      () => { resizeCleanup.current = null; setResizePreview(null); });
  };
  const resizeByKey = (event: React.KeyboardEvent<HTMLDivElement>, kind: "panel" | "nav") => {
    if (resizeCleanup.current) return;
    const panel = kind === "panel", minimum = panel ? MIN_WIDTH : MIN_NAV_WIDTH;
    const maximum = panel ? panelMaxWidth : navMaxWidth;
    const current = panel ? renderedPanelWidth : renderedNavWidth;
    const delta = event.key === "ArrowLeft" ? (panel ? 20 : -20) : (panel ? -20 : 20);
    const next = event.key === "Home" ? (panel ? DEFAULT_WIDTH : DEFAULT_NAV_WIDTH)
      : event.key === "End" ? maximum : current + delta;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    (panel ? setWidth : setNavWidth)(clamp(next, minimum, maximum));
  };

  // 窗口缩放后重新约束面板，避免持久化尺寸在小窗口中挤坏布局。
  useEffect(() => {
    const handleResize = () => setViewportWidth(getViewportWidth());
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(() => {
    // Shell constraints are temporary; closing / resizing the left sidebar
    // should restore the workspace panel's preferred width automatically.
    if (!shellLayout) setWidth((current) => clamp(current, MIN_WIDTH, panelMaxWidth));
  }, [panelMaxWidth, shellLayout]);

  useEffect(() => {
    if (!shellLayout) setNavWidth((current) => clamp(current, MIN_NAV_WIDTH, navMaxWidth));
  }, [navMaxWidth, shellLayout]);

  // 持久化经过校验的宽度；同时兼容无痕模式等 localStorage 不可写场景。
  useEffect(() => {
    writeStoredDimension(WIDTH_KEY, width);
  }, [width]);
  useEffect(() => {
    writeStoredDimension(NAV_WIDTH_KEY, navWidth);
  }, [navWidth]);

  const effectiveNavCollapsed = pinned ? false : navCollapsed;
  const handlePinnedToggle = useCallback(() => {
    // 钉住/取消钉住只改变后续能否收起，不应沿用历史收起状态或改变当前布局。
    setNavCollapsed(false);
    setPinned((current) => !current);
  }, []);

  const showToolDetail = mode === "tool";
  const changesView = !showToolDetail && (view === "git" || view === "changes" && Boolean(details));
  const showGit = workspaceAvailable && gitAvailable && changeScope === "git";
  const runtimeView = Boolean(details) && (view === "plan" || view === "subagents" || view === "changes");
  const listView = !showToolDetail && (view === "fileTree" || view === "artifacts" && !artifactPreviewOnly);
  const split = listView && (view !== "artifacts" || artifacts.length > 0)
    && availablePanelWidth >= MIN_MAIN_WIDTH + renderedNavWidth + NAV_SASH_WIDTH && !effectiveNavCollapsed && !documentEditing;
  useLayoutEffect(() => {
    const viewport = listRef.current;
    if (!viewport || !open || !listView || !split && !showList) return;
    const positions = selectionRef.current.value.listScroll;
    const target = positions ? positions[view] ?? 0 : saved?.scroll ?? 0;
    let active = true;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => restore());
    const cancel = () => { active = false; restoringListRef.current = false; observer?.disconnect(); };
    const restore = () => {
      if (!active) return;
      viewport.scrollTop = target;
      if (Math.abs(viewport.scrollTop - target) < 1) cancel();
    };
    restoringListRef.current = true;
    if (listContentRef.current) observer?.observe(listContentRef.current);
    restore();
    // Directory children can arrive after the panel's first layout. Wait for
    // their actual height, but let any new reading intent take precedence.
    const events = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const event of events) viewport.addEventListener(event, cancel, {capture:true,passive:true});
    return () => {
      cancel();
      for (const event of events) viewport.removeEventListener(event, cancel, true);
    };
  }, [open, listView, split, showList, view, sessionId]);
  const list = <>
    {view !== "fileTree" && (!artifactPreviewOnly || view !== "artifacts") && <NavContent view={view} artifacts={artifacts} changes={changes}
      selectedArtifactId={selectedArtifactId}
      onArtifactSelect={handleArtifactSelect} />}
    {fileTreeVisit.current.visited && <div hidden={view !== "fileTree"} className="task-details__file-tree">
      {workspaceAvailable ? <FileTreeView key={`${sessionId}:${cwd}`} rootPath={cwd} refreshKey={treeRevision} selectedPath={selectedFilePath} showRootInEmptyState={false} viewportRef={listRef}
        onFileSelect={handleFileSelect} onToast={onToast}
        initialExpandedPaths={selectionRef.current.value.fileTree?.root === cwd ? selectionRef.current.value.fileTree?.expandedPaths ?? [] : []}
        onExpandedPathsChange={expandedPaths => {
          selectionRef.current.value.fileTree = { root: cwd, expandedPaths };
          saveWorkspacePresentation(owner, "selection", selectionRef.current.value);
        }} /> : workspaceWaiting || <p className="tool-side-panel__empty">工作目录暂不可用，请先恢复连接</p>}
    </div>}
  </>;
  const showingContent = !showToolDetail && !runtimeView && (!listView || split || !showList);
  const dormantSelection = dormantPages.find(page => savedPageKey(page) === selectedPageKey);
  const activeId = view === "browser"
    ? browserState?.activeId != null ? `browser:${browserState.activeId}` : dormantSelection ? `saved-page:${savedPageKey(dormantSelection)}` : undefined
    : view === "sideChat" ? sideChatTabs.find(tab => tab.sideChatThreadId === sideChatThreadId)?.id : tabsApi.activeTabId;
  const activeContentTab = showingContent || changesView ? contentTabs.find(tab => tab.id === activeId) : undefined;
  const activeFile = activeContentTab?.kind === "artifact" ? activeContentTab.subtitle : activeContentTab?.filePath;
  const onActiveFileChange = summary?.onActiveFileChange;
  useLayoutEffect(() => { onActiveFileChange?.(open ? activeFile : undefined); }, [onActiveFileChange, open, activeFile]);
  const previewOnly = !showToolDetail && view === "artifacts" && artifactPreviewOnly;
  const recoveringDocument = view === "artifacts" && selectedArtifactId
    && missingArtifactIds?.has(selectedArtifactId) && !dismissArtifactPreview(selectedArtifactId);
  const currentSurface: UnifiedTab | undefined = activeContentTab || previewOnly ? undefined : {
    id: showToolDetail ? "surface:detail" : `surface:${view}`, kind: "tool",
    label: showToolDetail ? "操作详情" : surfaceLabels[view], viewWhenActive: view,
  };
  const tabBarTabs = currentSurface?.id === "surface:start" ? [...contentTabs, currentSurface]
    : currentSurface ? [currentSurface, ...contentTabs] : contentTabs;
  const visibleTabs = tabBarTabs.map(tab =>
    tab.viewWhenActive === "terminal" && cwd
      ? { ...tab, label: basename(cwd.replace(/[\\/]+$/, "")) || cwd, subtitle: cwd } : tab);
  const activeTabId = activeContentTab?.id ?? currentSurface?.id;
  const returnToChat = () => {
    const focusBeforeClose = document.activeElement;
    onClose();
    requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel?.hidden) return;
      const focused = document.activeElement;
      // A menu or another control may have taken focus while the panel closed.
      if (focused !== focusBeforeClose && focused !== document.body && !panel.contains(focused)) return;
      const chat = panel.closest(".chatview");
      const input = chat?.querySelector<HTMLElement>(".echo-composer__input");
      input?.focus();
      if (document.activeElement !== input) document.querySelector<HTMLElement>(".session-header__workspace-toggle")?.focus();
    });
  };
  const closeEmptyWorkspace = () => {
    saveWorkspacePresentation(owner, "view", "start");
    if (open) returnToChat();
  };
  const previousTabs = useRef<{ tabs: UnifiedTab[]; activeId?: string }>();
  useLayoutEffect(() => {
    const previous = previousTabs.current;
    previousTabs.current = { tabs: visibleTabs, activeId: activeTabId };
    if (!closedTabs.current.size) return;
    // Native close operations finish asynchronously. Wait for the merged tab list to reflect them.
    const remaining = new Set(contentTabs.map(tab => tab.id));
    const completed = [...closedTabs.current].filter(([id]) => !remaining.has(id));
    for (const [id] of completed) closedTabs.current.delete(id);
    if (!completed.length) return;
    const closedActive = completed.some(([id]) => id === previous?.activeId);
    if (!remaining.size && (closedActive || !open)) {
      closeEmptyWorkspace();
      return;
    }
    if (open && closedActive && previous) {
      const index = previous.tabs.findIndex(tab => tab.id === previous.activeId);
      const next = previous.tabs.slice(index + 1).find(tab => remaining.has(tab.id))
        ?? previous.tabs.slice(0, index).reverse().find(tab => remaining.has(tab.id))
        ?? contentTabs[0];
      if (next && next.id !== activeContentTab?.id) pickTab(next.id);
    }
    completed.forEach(([, afterClose]) => afterClose?.());
  });
  const revealChat = () => {
    if (!fullView) return;
    if (canSplit) setMaximized(false);
    else onClose();
  };
  const useContextInChat = onUseContext ? (value: string) => { revealChat(); onUseContext(value); } : undefined;
  const navigateBack = () => {
    if (onBack) onBack();
    else setShowList(true);
  };
  const backLabel = onBack ? "返回上一视图" : view === "artifacts" ? "返回成果列表" : "返回文件列表";
  const canAdjustFileList = listView && view === "fileTree" && availablePanelWidth >= MIN_MAIN_WIDTH + renderedNavWidth + NAV_SASH_WIDTH;
  const fileListLayout = canAdjustFileList && <ActionMenu label="文件列表布局" menuLabel="文件列表布局" trigger={<Settings2 size={16} />}>
    {({ close }) => <>
      <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { handlePinnedToggle(); close(true); }}>{pinned ? <EchoUnpinIcon size="sm" /> : <EchoPinIcon size="sm" />}{pinned ? "取消钉住" : "钉住列表"}</ActionMenuItem>
      {!pinned && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
        if (!navCollapsed && !selectedFilePath) return;
        setNavCollapsed(value => !value);
        close();
      }} disabled={!navCollapsed && !selectedFilePath}>{navCollapsed ? "展开列表" : "收起列表"}</ActionMenuItem>}
    </>}
  </ActionMenu>;
  const openNewTab = () => {
    setLauncherRevision(revision => revision + 1);
    handleViewChange("start");
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLInputElement>(".workspace-launcher__search input")?.focus());
  };
  const restoreSplitView = () => {
    if (panelRef.current?.contains(document.activeElement)
      && document.activeElement?.closest(".tool-side-panel__conversation")) {
      viewModeButtonRef.current?.focus({ preventScroll: true });
    }
    setMaximized(false);
  };
  return <aside id="session-workspace" hidden={!open} ref={panelRef} className={"tool-side-panel task-details" + (fullView ? " tool-side-panel--maximized" : "") + (resizePreview ? " tool-side-panel--resizing" : "")}
    style={fullView ? undefined : { width: `${renderedPanelWidth}px` }} aria-label="工作区面板"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || !fullView || (event.target as HTMLElement).closest("[role=dialog], [role=alertdialog], .workspace-terminal")) return;
      event.preventDefault();
      if (canSplit) restoreSplitView();
      else returnToChat();
    }}>
    {!fullView && <div className="tool-side-panel__edge-sash" role="separator" tabIndex={0} aria-orientation="vertical"
      aria-label="调整工作面板宽度" aria-valuemin={MIN_WIDTH} aria-valuemax={panelMaxWidth} aria-valuenow={renderedPanelWidth}
      onPointerDown={event => beginResize(event, "panel")} onKeyDown={event => resizeByKey(event, "panel")} />}
    <div className="task-details__shell">
      <header className={"tool-side-panel__header" + (expandedView ? " tool-side-panel__header--expanded" : "")} data-tauri-drag-region={fullView ? "" : undefined}>
        {expandedView && <div className="tool-side-panel__conversation">
          <InlineButton type="button" className="tool-side-panel__conversation-title" aria-label={`${sessionTitle}，返回主会话`}
            data-tip={`${sessionTitle} · 返回主会话`} onClick={returnToChat}>
            <MessageCircle size={16} aria-hidden="true" />
            <span>{sessionTitle}</span>
          </InlineButton>
          <InlineButton type="button" className="tool-side-panel__icon-btn tool-side-panel__restore-split"
            aria-label="恢复分屏视图" data-tip="恢复分屏视图" onClick={restoreSplitView}>
            <ChevronRight size={16} aria-hidden="true" />
          </InlineButton>
        </div>}
        {(onBack || listView && !showList && !split) && <InlineButton type="button" className="tool-side-panel__icon-btn" onClick={navigateBack} aria-label={backLabel} title={backLabel}><ArrowLeft size={16} /></InlineButton>}
        <ArtifactTabsBar tabs={visibleTabs} activeTabId={activeTabId} fixedTabId={currentSurface?.id}
          onCloseFixedTab={currentSurface ? closeEmptyWorkspace : undefined}
          onSelect={pickTab} onClose={closeTab} onReorder={contentTabs.length > 1 ? reorderTabs : undefined} />
        <InlineButton type="button" className="tool-side-panel__icon-btn" aria-label="新标签页" title="新标签页" onClick={openNewTab}><Plus size={17} /></InlineButton>
        <div className="tool-side-panel__actions">
          {view === "terminal" && <div className="workspace-terminal__header-actions" ref={setTerminalToolbar} />}
          {summary && open && fullView && <div className="tool-side-panel__summary-trigger" ref={summary.triggerRef} />}
          {fullView && onStopMainTask && <InlineButton type="button" className="tool-side-panel__icon-btn tool-side-panel__icon-btn--stop"
            disabled={stopMainTaskDisabled} onClick={onStopMainTask} aria-label="停止主任务" title="停止主任务并保留会话记录">
            <Square size={14} fill="currentColor" aria-hidden="true" />
          </InlineButton>}
          {canSplit && <InlineButton type="button" ref={viewModeButtonRef}
            className={"tool-side-panel__icon-btn" + (expandedView ? " tool-side-panel__exit tool-side-panel__exit--expanded" : "")}
            disabled={approvalPending} onClick={expandedView ? restoreSplitView : () => setMaximized(true)}
            aria-label={expandedView ? "退出全屏视图" : "铺满工作区"}
            data-tip={expandedView ? undefined : "铺满工作区"}>
            {expandedView ? <><RestoreIcon size="sm" />退出全屏视图</> : <MaximizeIcon size="sm" />}
          </InlineButton>}
          {!expandedView && <InlineButton type="button" className="tool-side-panel__icon-btn tool-side-panel__exit"
            onClick={returnToChat} aria-label="收起工作区" title="收起工作区"><PanelRightClose size={16} aria-hidden="true" /></InlineButton>}
        </div>
      </header>
      {!showToolDetail && <ViewSelector view={view} onChange={handleViewChange} />}
      <div className="task-details__content">
        {summary && open && fullView && <div className="session-artifacts-slot" ref={summary.containerRef} />}
        <div hidden={!listView || !split && !showList} className={split ? "task-details__list task-details__list--split" : "task-details__list"} style={split ? {width: renderedNavWidth} : undefined} ref={listRef} onScroll={e => {
          if (restoringListRef.current || !listView || !split && !showList) return;
          const value = selectionRef.current.value;
          value.scroll = e.currentTarget.scrollTop;
          value.listScroll = {...value.listScroll, [view]: value.scroll};
          saveReadingPosition();
        }}><div ref={listContentRef}>{view === "fileTree" && <>
          {fileListLayout && <div className="workspace-file-list__actions">{fileListLayout}</div>}
          {workspaceInfo}
        </>}{list}</div></div>
        {split && <div className="tool-side-panel__sash" role="separator" tabIndex={0} aria-orientation="vertical"
          aria-label="调整资源列表宽度" aria-valuemin={MIN_NAV_WIDTH} aria-valuemax={navMaxWidth} aria-valuenow={renderedNavWidth}
          onPointerDown={event => beginResize(event, "nav")} onKeyDown={event => resizeByKey(event, "nav")} />}
        <div hidden={listView && !split && showList} ref={bodyRef} onScroll={e => {
          const value = selectionRef.current.value;
          value.bodyScroll = {...value.bodyScroll, [view]:e.currentTarget.scrollTop};
          saveReadingPosition();
        }} className={"tool-side-panel__body task-details__body" + (view === "browser" && !showToolDetail ? " task-details__body--browser" : "") + (view === "sideChat" && !showToolDetail ? " task-details__body--side-chat" : "") + (view === "terminal" && !showToolDetail ? " task-details__body--terminal" : "")}>
          {navCollapsed && !showList && canAdjustFileList && <MaiaButton variant="ghost" type="button" className="btn btn--ghost"
            onClick={() => setNavCollapsed(false)}>展开文件列表</MaiaButton>}
          {view === "start" && !showToolDetail && <WorkspaceStart key={launcherRevision} cwd={workspaceAvailable ? cwd : undefined}
            onView={next => {
              if (next === "fileTree") setSelectedFilePath(undefined);
              if (next === "sideChat" && sessionId) {
                const state = useSessionsStore.getState();
                if (state.deletingSessionIds.has(sessionId)) return;
                state.createSideChatThread(sessionId);
                requestAnimationFrame(() => panelRef.current?.querySelector<HTMLTextAreaElement>(
                  ".workspace-side-chat .echo-composer__input:not(:disabled)",
                )?.focus({ preventScroll: true }));
              }
              handleViewChange(next);
            }}
            onFile={openWorkspaceFile} onWeb={url => onOpenWeb ? onOpenWeb(url) : handleViewChange("browser")} />}
          {view === "terminal" && !showToolDetail && (workspaceWaiting || <WorkspaceTerminal sessionId={workspaceAvailable ? sessionId : undefined} active={open} toolbarTarget={terminalToolbar} />)}
          {view === "sideChat" && !showToolDetail && <div className="task-details__side-chat">
            {workspaceWaiting || <WorkspaceSideChat key={sideChatThreadId} parentId={sessionId} threadId={sideChatThreadId} cwd={workspaceAvailable ? cwd : undefined} modelId={modelId} models={models}
              ready={assistantReady} onOpenSettings={onOpenModelSettings} onToast={onToast}
              active={open && view === "sideChat" && !showToolDetail}
              onReferenceReply={onReferenceReply && (text => { revealChat(); onReferenceReply(text); })} />}
          </div>}
          {changesView && gitAvailable && workspaceAvailable && <div className="workspace-task-tabs" role="group" aria-label="变更范围">
            <InlineButton type="button" aria-pressed={!showGit} onClick={() => setChangeScope("task")}>本任务</InlineButton>
            <InlineButton type="button" aria-pressed={showGit} onClick={() => setChangeScope("git")}>Git 工作区</InlineButton>
          </div>}
          <div hidden={!runtimeView || showToolDetail || changesView && showGit}>{details?.(useContextInChat)}</div>
          {changesView && workspaceAvailable && cwd && <WorkspaceGit key={owner} sessionId={sessionId} owner={owner}
            active={open} visible={showGit} onRepositoryChange={updateGitAvailability} onOpenFile={openWorkspaceFile} onUseContext={useContextInChat} />}
          {browserVisited.current && <div className="task-details__browser" hidden={view !== "browser" || showToolDetail}><BrowserPreview key={sessionId} sessionId={sessionId} active={open && view === "browser" && !showToolDetail}
            request={browserRequest} panelCapabilities={browserPanel} onRequestHandled={onBrowserRequestHandled} onTakeOver={onBrowserTakeOver}
            onTabsChange={updateBrowserTabs} onClearWebTabs={clearWebTabs} tabAction={browserTabActions[0]} onTabActionHandled={handleBrowserTabAction} onUseContext={useContextInChat}
            automation={browserAutomation} turnPending={turnPending}
            onShowArtifactSource={onShowBrowserArtifactSource}
            onEditArtifact={documentAgentDisabled || !onEditBrowserArtifact ? undefined : context => { revealChat(); onEditBrowserArtifact(context); }}
            taskPage={automationStatus?.sessionId === sessionId && automationStatus?.browserRunning
              ? { url: automationStatus.browserUrl, title: automationStatus.browserTitle,
                shared: automationStatus.execution?.browserSource === "panel" } : undefined}
            agentWorking={automationStatus?.sessionId === sessionId && computerTaskRunning(automationStatus)} />
            {dormantSelection && browserState?.activeId == null && <div className="workspace-browser-restore">
              {dormantSelection.path && workspaceWaiting}
              <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={Boolean(pendingLocalPage)} onClick={() => restorePage(dormantSelection)}>重新打开网页</MaiaButton>
            </div>}
          </div>}
          {showToolDetail && (toolCall ? <ToolCallDetailBody tc={toolCall} executionEnded={toolMessage ? !toolMessageActive : false} executionState={toolState}
            onOpenPath={path => onSelectArtifact({ id: path, path, kind: toolCall.kind, title: toolCall.title, toolCallId: toolCall.toolCallId, status: toolCall.status })} />
            : <p className="tool-side-panel__empty">选择操作查看详情</p>)}
          {!showToolDetail && !runtimeView && (!previewOnly || selectedArtifactId)
            && !(view === "artifacts" && dismissArtifactPreview(selectedArtifactId))
            && (view === "fileTree" || view === "artifacts" || view === "changes")
            && (!listView || split || !showList) && <MainContent key={sessionId}
              onSaveProjectArtifact={onSaveProjectArtifact} shareInProjectGroup={shareInProjectGroup}
              workspaceAvailable={workspaceAvailable}
              onEditDocument={onEditDocument && (context => { revealChat(); onEditDocument(context); })}
              onUseContext={useContextInChat}
              documentAgentDisabled={documentAgentDisabled} onEditModeChange={setDocumentEditing} onOpenArtifact={onSelectArtifact}
              view={view} artifacts={artifacts} sessionId={sessionId} cwd={cwd}
              previewPath={recoveringDocument ? selectedArtifactId : activeContentTab?.kind === "artifact" ? activeContentTab.subtitle : previewPath}
              active={open} selectedArtifactId={selectedArtifactId} selectedFilePath={selectedFilePath}
              onArtifactSelect={a => { const tc = findToolCall?.(a.toolCallId); if (tc) onSelectTool(tc); else onToast?.("关联工具记录已不可用，可继续预览文件内容"); }}
              onOpenOs={path => openLocalPath(path, { cwd, type: "file", onToast, revealFile: false })} onToast={onToast} />}
        </div>
      </div>
    </div>
    {terminalDialog}
  </aside>;
}

// ---------- 左导航内容：按视图渲染列表 ----------

function NavContent({
  view,
  artifacts,
  changes,
  selectedArtifactId,
  onArtifactSelect,
}: {
  view: WorkspaceView;
  artifacts: SessionArtifact[];
  changes: FileChange[];
  selectedArtifactId?: string;
  onArtifactSelect: (id?: string) => void;
}) {
  if (view === "artifacts") {
    return (
      <ArtifactsNavList
        artifacts={artifacts}
        selectedId={selectedArtifactId}
        onSelect={(a) => onArtifactSelect(a.id)}
      />
    );
  }
  if (view === "changes") {
    return (
      <ChangesNavList
        changes={changes}
        selectedPath={selectedArtifactId}
        onSelect={(path) => onArtifactSelect(path)}
      />
    );
  }
  // preview 视图：导航列显示历史/提示。
  return (
    <div className="tool-side-panel__empty">
      输入网址后在右侧预览。
    </div>
  );
}

function ArtifactsNavList({
  artifacts,
  selectedId,
  onSelect,
}: {
  artifacts: SessionArtifact[];
  selectedId?: string;
  onSelect: (a: SessionArtifact) => void;
}) {
  if (artifacts.length === 0) {
    return (
      <p className="tool-side-panel__empty">
        本任务暂无成果
      </p>
    );
  }
  const duplicates = duplicateFileNames(artifacts.map(artifact => basename(artifact.path)));
  return (
    <ul className="artifacts-list">
      {artifacts.map((a) => {
        const name = basename(a.path);
        const duplicate = duplicates.has(name);
        return <li key={a.id} className="artifacts-list__item">
          <InlineButton
            type="button"
            className={
              "artifacts-list__main" +
              (a.id === selectedId ? " artifacts-list__main--active" : "")
            }
            onClick={() => onSelect(a)}
            data-tip={duplicate ? a.path : undefined}
          >
            <span className="artifacts-list__name" data-tip-overflow={duplicate ? undefined : name}>{name}</span>
            {duplicate && <span className="artifacts-list__path">{a.path}</span>}
            {a.status === "failed" && <span className="artifacts-list__meta">生成失败</span>}
          </InlineButton>
        </li>;
      })}
    </ul>
  );
}

function ChangesNavList({
  changes,
  selectedPath,
  onSelect,
}: {
  changes: FileChange[];
  selectedPath?: string;
  onSelect: (path: string) => void;
}) {
  if (changes.length === 0) {
    return <p className="tool-side-panel__empty">本会话暂无文件变更。</p>;
  }
  return (
    <ul className="artifacts-list">
      {changes.map((f) => (
        <li key={f.path} className="artifacts-list__item">
          <InlineButton
            type="button"
            className={
              "artifacts-list__main" +
              (f.path === selectedPath ? " artifacts-list__main--active" : "")
            }
            onClick={() => onSelect(f.path)}
          >
            <span className="artifacts-list__name" data-tip-overflow={f.name}>{f.name}</span>
            <span className="artifacts-list__path" data-tip-overflow={f.path}>{f.path}</span>
            <span className="artifacts-list__meta">
              {f.approximate && "约 "}
              +{f.added} / -{f.removed}
            </span>
          </InlineButton>
        </li>
      ))}
    </ul>
  );
}

// ---------- 主内容：按视图渲染详情 ----------

function MainContent({
  workspaceAvailable,
  onSaveProjectArtifact, shareInProjectGroup,
  active, onEditDocument, documentAgentDisabled, onEditModeChange, onOpenArtifact, onUseContext,
  view,
  artifacts,
  sessionId,
  cwd,
  previewPath,
  selectedArtifactId,
  selectedFilePath,
  onArtifactSelect,
  onOpenOs,
  onToast,
}: {
  workspaceAvailable: boolean;
  onSaveProjectArtifact?: SaveProjectArtifact;
  shareInProjectGroup?: boolean;
  onEditDocument?: (context: DocumentEditContext) => void;
  documentAgentDisabled?: boolean;
  onEditModeChange?: (editing: boolean) => void;
  onOpenArtifact?: (artifact: SessionArtifact) => void;
  onUseContext?: (text: string) => void;
  active: boolean;
  view: WorkspaceView;
  artifacts: SessionArtifact[];
  sessionId?: string;
  cwd?: string;
  previewPath?: string | null;
  selectedArtifactId?: string;
  selectedFilePath?: string;
  onArtifactSelect: (a: SessionArtifact) => void;
  onOpenOs: (path: string) => Promise<boolean>;
  onToast?: (msg: string) => void;
}) {
  if (view === "fileTree") {
    const path = selectedFilePath ?? null;
    if (!path) {
      return <p className="tool-side-panel__empty">选择文件查看内容</p>;
    }
    return (
      <ArtifactFilePreview active={active} key={`${sessionId}:${path}`} workspaceAvailable={workspaceAvailable} onEditDocument={onEditDocument} documentAgentDisabled={documentAgentDisabled} onEditModeChange={onEditModeChange} onOpenArtifact={onOpenArtifact} path={path} cwd={cwd} sessionId={sessionId}
          artifact={artifacts.find(item => artifactFileKey(item.path, cwd) === artifactFileKey(path, cwd))} onUseContext={onUseContext} onToast={onToast} onOpenOs={() => onOpenOs(path)} />
    );
  }
  if (view === "changes") {
    const path = selectedArtifactId;
    if (!path) {
      return <p className="tool-side-panel__empty">在左侧选择文件查看变更</p>;
    }
    return (
      <ArtifactFilePreview active={active} key={`${sessionId}:${path}`} workspaceAvailable={workspaceAvailable} onEditDocument={onEditDocument} documentAgentDisabled={documentAgentDisabled} onEditModeChange={onEditModeChange} onOpenArtifact={onOpenArtifact} path={path} cwd={cwd} sessionId={sessionId}
          artifact={artifacts.find(item => artifactFileKey(item.path, cwd) === artifactFileKey(path, cwd))} onUseContext={onUseContext} onToast={onToast} onOpenOs={() => onOpenOs(path)} />
    );
  }
  // artifacts：选中成果时预览其文件。
  if (view === "artifacts") {
    const id = selectedArtifactId;
    if (!id) {
      return (
        <p className="tool-side-panel__empty">在左侧选择成果查看内容</p>
      );
    }
    const a = artifacts.find((x) => x.id === id);
    const path = a?.path ?? previewPath ?? null;
    if (!path) return <p className="tool-side-panel__empty">无文件路径</p>;
    return (
      <ArtifactFilePreview active={active} key={`${sessionId}:${path}`} workspaceAvailable={workspaceAvailable} onEditDocument={onEditDocument} documentAgentDisabled={documentAgentDisabled}
        onSaveProjectArtifact={onSaveProjectArtifact} shareInProjectGroup={shareInProjectGroup}
        onEditModeChange={onEditModeChange} onOpenArtifact={onOpenArtifact} path={path} cwd={cwd} sessionId={sessionId} artifact={a}
        onUseContext={onUseContext} onInspectTool={a ? () => onArtifactSelect(a) : undefined} onToast={onToast} onOpenOs={() => onOpenOs(path)} />
    );
  }
  return null;
}

// ---------- ArtifactFilePreview ----------

type PreviewState =
  | { type: "loading" }
  | { type: "ready"; content: string }
  | { type: "recovered" }
  | { type: "unauthorized"; message: string }
  | { type: "error"; message: string; canOpen: boolean; unavailable: boolean };

class ArtifactPathUnavailableError extends Error {}

function ArtifactFilePreview({
  workspaceAvailable,
  onSaveProjectArtifact, shareInProjectGroup,
  active, onEditDocument, documentAgentDisabled, onEditModeChange, onOpenArtifact, onUseContext, onInspectTool,
  path,
  cwd,
  sessionId,
  artifact,
  onToast,
  onOpenOs,
}: {
  path: string;
  workspaceAvailable: boolean;
  onSaveProjectArtifact?: SaveProjectArtifact;
  shareInProjectGroup?: boolean;
  onEditDocument?: (context: DocumentEditContext) => void;
  documentAgentDisabled?: boolean;
  onEditModeChange?: (editing: boolean) => void;
  onOpenArtifact?: (artifact: SessionArtifact) => void;
  onUseContext?: (text: string) => void;
  onInspectTool?: () => void;
  active: boolean;
  cwd?: string;
  sessionId?: string;
  artifact?: SessionArtifact;
  onToast?: (msg: string) => void;
  onOpenOs: () => Promise<boolean>;
}) {
  const [state, setState] = useState<PreviewState>({ type: "loading" });
  const [sourceMissing, setSourceMissing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [authorizing, setAuthorizing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [sendingArtifact, setSendingArtifact] = useState(false);
  const inlineFeedback = useContext(InlineDocumentFeedback);
  const kind = detectPreviewKind(path);
  const isDocument = kind === "docx" || kind === "markdown";
  const office = kind === "docx" || kind === "pptx" || kind === "sheet" || kind === "pdf";
  const canOpenOriginal = !sourceMissing && (state.type === "ready" || (state.type === "error" && state.canOpen));
  // A saved draft can be read through history. Opening an editable original
  // requires a live workspace, even if its export receipt allows preview.
  const documentOpen = sessionId && isDocument && (state.type === "recovered" || (state.type === "ready" && workspaceAvailable));

  useEffect(() => {
    let cancelled = false;
    setState({ type: "loading" });
    setSourceMissing(false);
    (async () => {
      let receiptChecked = false;
      try {
        if (artifact) {
          if (!sessionId && artifact.kind === "document_export") throw new Error("会话信息不可用，请重新打开原会话");
          if (sessionId) await authorizeDocumentArtifact(sessionId, artifact);
        }
        receiptChecked = true;
        if (cancelled) return;
        const content = await loadPreviewContent(path, cwd, kind);
        if (cancelled) return;
        setState({ type: "ready", content });
        if (artifact?.previewIssue) {
          window.dispatchEvent(new CustomEvent(ARTIFACT_PREVIEWED_EVENT, { detail: path }));
        }
      } catch (e) {
        if (!cancelled && sessionId && isDocument) {
          try {
            const opened = await invoke<OpenDocument>("document_workspace_open", { sessionId, path, recoverMissingOnly: true });
            if (opened?.sourceMissing === true && opened.document) {
              if (!cancelled) setState({ type: "recovered" });
              return;
            }
          } catch {
            // Keep the original preview error when the host cannot open a saved draft.
          }
        }
        if (cancelled) return;
        let error = e;
        let canOpen = false;
        if (receiptChecked && !isUnauthorizedPathError(error) && !(error instanceof ArtifactPathUnavailableError)) {
          try {
            // A failed read does not establish that an authorized original still exists.
            await resolveAuthorizedPath(path, cwd);
            canOpen = true;
          } catch (statError) {
            if (isUnauthorizedPathError(statError) || statError instanceof ArtifactPathUnavailableError) error = statError;
          }
        }
        if (cancelled) return;
        const message = errorMessage(error);
        setState(receiptChecked && isUnauthorizedPathError(error)
          ? { type: "unauthorized", message }
          : { type: "error", message, canOpen, unavailable: error instanceof ArtifactPathUnavailableError });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, cwd, kind, isDocument, retry, sessionId, sessionId && isDocument ? undefined : artifact?.producedAt, sessionId && isDocument ? undefined : artifact?.kind, sessionId && isDocument ? undefined : artifact?.toolCallId]);

  const authorize = async () => {
    setAuthorizing(true);
    try {
      const result = await authorizeArtifactFile(path, cwd);
      if (result === "authorized") {
        setRetry((value) => value + 1);
      } else if (result === "mismatch") {
        onToast?.("所选文件与当前成果不一致，请选择列表中显示的原文件");
      }
    } catch (error) {
      onToast?.(`授权失败：${errorMessage(error)}`);
    } finally {
      setAuthorizing(false);
    }
  };

  const openWithSystem = async () => {
    setOpening(true);
    try {
      await onOpenOs();
    } finally {
      setOpening(false);
    }
  };

  const originalActions: FilePreviewAction[] = [
    { label: "复制文件路径", icon: Copy, onSelect: () => {
      void copyShareText(path).then(ok => onToast?.(ok ? "已复制文件路径" : "复制失败，请检查剪贴板权限"));
    } },
  ];
  if (artifact && onSaveProjectArtifact && !artifact.removed && isTaskArtifact(artifact, cwd)) {
    originalActions.unshift({ label: "保存到项目", icon: Save, onSelect: () => onSaveProjectArtifact(artifact) });
    if (shareInProjectGroup) originalActions.splice(1, 0, {
      label: "分享到项目群", icon: MessagesSquare, onSelect: () => onSaveProjectArtifact(artifact, true),
    });
  }
  if (canOpenOriginal) originalActions.push(
    { label: "在文件夹中显示", icon: FolderOpen, disabled: opening,
      onSelect: () => void openLocalPath(path, { cwd, type: "file", onToast, revealFile: true, revealOnly: true }) },
    { label: "用系统应用打开", icon: ExternalLink, disabled: opening, onSelect: () => void openWithSystem() },
  );
  if (onUseContext && (state.type === "ready" || state.type === "recovered")) originalActions.unshift({
    label: "引用到主会话", icon: MessageSquarePlus,
    onSelect: () => onUseContext(`请参考文件 ${JSON.stringify(path)}。`),
  });
  if (onInspectTool) originalActions.push({ label: "查看关联工具", icon: Wrench, onSelect: onInspectTool });
  if (onInspectTool && artifact?.status === "completed" && sessionId) originalActions.push({
    label: sendingArtifact ? "正在准备发送…" : "发送到微信", icon: Send, disabled: sendingArtifact,
    onSelect: () => {
      setSendingArtifact(true);
      void assistantSendArtifact(sessionId, path).then(
        parts => onToast?.(parts > 1 ? `文件已拆分为 ${parts} 个附件并加入微信发送队列` : "文件已加入微信发送队列"),
        error => onToast?.(`发送到微信失败：${errorMessage(error)}`),
      ).finally(() => setSendingArtifact(false));
    },
  });
  const reloadPreview = () => { setState({ type: "loading" }); setRetry(value => value + 1); };
  const sendFile = inlineFeedback?.sendFile;
  const editableKind = kind === "markdown" || kind === "text" || kind === "code" || kind === "pptx" || (kind === "sheet" && /\.xlsx$/i.test(path));
  const refreshAfterEdit = async () => {
    try {
      const content = await loadPreviewContent(path, cwd, kind);
      setState(current => current === state ? { type: "ready", content } : current);
      onToast?.("修改已保存");
    } catch {
      onToast?.("修改已保存，读取最新内容失败，请重新读取文件");
    }
  };
  const fileEdit: FilePreviewEdit | undefined = state.type === "ready" && workspaceAvailable && sendFile && editableKind
    && !state.content.endsWith("\n\n…(已截断，仅预览前部分内容)") ? {
      active,
      disabled: Boolean(inlineFeedback?.disabled),
      submit: async (selection, instruction) => {
        await sendFile(path, state.content, selection, instruction);
        await refreshAfterEdit();
      },
      replaceSlideText: kind === "pptx" && sessionId ? async (selection, replacement) => {
        const receipt = await replaceSlidePreviewText(sessionId, path, state.content, selection, replacement);
        if (receipt.export) window.dispatchEvent(new CustomEvent(ARTIFACT_CATALOG_EVENT, { detail: { sessionId, source: "document-export" } }));
        await refreshAfterEdit();
      } : undefined,
    } : undefined;
  return (
    <div className={`artifact-file-preview${office ? " artifact-file-preview--office" : ""}`}>
      {!documentOpen && state.type !== "ready" && <div className="file-preview__bar workspace-file-actions">
        <FilePreviewMenu fileKey={path} actions={state.type === "loading" || state.type === "unauthorized" ? originalActions
          : [...originalActions, { label: "重新读取文件", icon: RotateCw, onSelect: reloadPreview }]} />
      </div>}
      {state.type === "loading" && <p className="tool-side-panel__empty">加载中…</p>}
      {state.type === "unauthorized" && (
        <div className="file-preview__err file-preview__err--authorization" role="alert">
          <p>该成果位于当前工作区之外。为保护本地文件，需要你确认授权后才能预览或打开。</p>
          <p className="file-preview__detail">{state.message}</p>
          <InlineButton
            type="button"
            className="file-preview__open"
            onClick={() => void authorize()}
            disabled={authorizing}
          >
            {authorizing ? "等待选择…" : "选择该文件并授权预览"}
          </InlineButton>
        </div>
      )}
      {state.type === "error" && (
        <div className="file-preview__err" role="alert">
          <p>无法在面板内预览：{state.message}</p>
          {state.canOpen ? (
            <InlineButton type="button" className="file-preview__open" disabled={opening} onClick={() => void openWithSystem()}>
              {opening ? "正在打开…" : "用系统应用打开"}
            </InlineButton>
          ) : state.unavailable && (
            <InlineButton type="button" className="file-preview__open" onClick={reloadPreview}>重新读取文件</InlineButton>
          )}
        </div>
      )}
      {documentOpen && sessionId ? (
        <Suspense fallback={<p className="tool-side-panel__empty">正在打开文档工作区…</p>}>
          <DocumentWorkbench active={active} sourceRevision={artifact?.producedAt} compactHeader key={`${sessionId}:${path}:${retry}`} path={path} sessionId={sessionId} cwd={cwd} content={state.type === "ready" ? state.content : undefined}
            onToast={onToast} onAskAgent={onEditDocument} agentDisabled={documentAgentDisabled} onEditModeChange={onEditModeChange} onOpenArtifact={onOpenArtifact} onSourceMissingChange={setSourceMissing} previewActions={originalActions} onReload={reloadPreview} fileEdit={fileEdit} />
        </Suspense>
      ) : state.type === "ready" && (
        <RichFilePreview
          active={active}
          compactHeader
          filename={basename(path)}
          content={state.content}
          path={path} fileActions={originalActions} onReload={reloadPreview}
          fileEdit={fileEdit}
          onCopyText={(content) => {
            return copyShareText(content).then((ok) => {
              onToast?.(ok ? "已复制文件内容" : "复制失败，请检查剪贴板权限");
              return ok;
            });
          }}
        />
      )}
    </div>
  );
}

async function loadPreviewContent(
  path: string,
  cwd: string | undefined,
  kind: PreviewKind,
): Promise<string> {
  if (kind === "markdown" || kind === "code" || kind === "text") {
    return invoke<string>("read_text_file", {
      path,
      cwd: cwd ?? null,
      maxBytes: 256 * 1024,
    });
  }
  const absolutePath = await resolveAuthorizedPath(path, cwd);
  // Validate existence and native authorization without decoding binary data.
  if (kind === "binary") return "";
  const office = kind === "docx" || kind === "pptx" || (kind === "sheet" && /\.xlsx$/i.test(path));
  const base64 = await invoke<string>("read_file_base64", {
    path: absolutePath,
    // Match the parser budget for OOXML and the native PDF ceiling.
    maxBytes: kind === "pdf" ? 32 * 1024 * 1024 : office ? MAX_ZIP_INPUT_BYTES : 1024 * 1024,
  });
  return `data:${previewMimeType(path, kind)};base64,${base64}`;
}

async function resolveAuthorizedPath(path: string, cwd?: string): Promise<string> {
  const stat = await invoke<{ absolute: string; exists: boolean; kind: string }>("path_stat", {
    path,
    cwd: cwd ?? null,
  });
  if (!stat.exists) throw new ArtifactPathUnavailableError(`路径不存在：${path}`);
  if (stat.kind !== "file") throw new ArtifactPathUnavailableError(`成果路径不是文件：${path}`);
  return stat.absolute;
}

function previewMimeType(path: string, kind: PreviewKind): string {
  const extension = path.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  const byExtension: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
    pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
    flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", mp4: "video/mp4",
    webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xls: "application/vnd.ms-excel",
  };
  return byExtension[extension]
    ?? (kind === "image" ? "image/*" : "application/octet-stream");
}

// ---------- 工具函数 ----------

function basename(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(i + 1) : norm;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function getViewportWidth(): number {
  return typeof window === "undefined"
    ? DEFAULT_WIDTH / MAX_WIDTH_RATIO
    : window.innerWidth;
}

function getPanelMaxWidth(viewportWidth: number): number {
  return Math.max(MIN_WIDTH, viewportWidth * MAX_WIDTH_RATIO);
}

function readStoredDimension(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw == null) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clamp(parsed, min, max) : fallback;
  } catch {
    return fallback;
  }
}

function writeStoredDimension(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // localStorage 被禁用不影响当前会话内的面板使用。
  }
}

/** Preview is transient; only a matching pointer release commits a preference. */
function startPanelResize(
  event: React.PointerEvent<HTMLDivElement>, currentWidth: number,
  minimum: number, maximum: number, direction: number,
  preview: (width: number) => void, commit: (width: number) => void, done: () => void,
): (() => void) | null {
  if (event.button !== 0 || event.isPrimary === false) return null;
  event.preventDefault();
  const handle = event.currentTarget, pointerId = event.pointerId, startX = event.clientX;
  const widthAt = (x: number) => clamp(currentWidth + direction * (x - startX), minimum, maximum);
  let finished = false;
  const finish = (next?: PointerEvent) => {
    if (finished || next && next.pointerId !== pointerId) return;
    finished = true;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("resize", cancel);
    window.removeEventListener("keydown", key, true);
    handle.removeEventListener("lostpointercapture", finish);
    if (next?.type === "pointerup") commit(widthAt(next.clientX));
    done();
    if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
  };
  const cancel = () => finish();
  const move = (next: PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    if (next.buttons === 0) { cancel(); return; }
    preview(widthAt(next.clientX));
  };
  const key = (next: KeyboardEvent) => {
    if (next.key !== "Escape") return;
    next.preventDefault(); next.stopPropagation(); cancel();
  };
  preview(currentWidth);
  handle.focus({ preventScroll: true });
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", finish);
  window.addEventListener("blur", cancel);
  window.addEventListener("resize", cancel);
  window.addEventListener("keydown", key, true);
  handle.addEventListener("lostpointercapture", finish);
  try { handle.setPointerCapture(pointerId); } catch { /* Window listeners support older WebViews. */ }
  return cancel;
}
