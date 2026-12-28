/** Current-conversation tools; session management lives in the sidebar menu. */
import { useRef, useState, useLayoutEffect } from "react";
import { Search, History, GitFork, Download } from "lucide-react";
import { MoreDotsIcon } from "@/foundation/components/Icon/icons";
import { useSessionStore } from "@/stores/session-store";
import { formatShortcut, useShortcut } from "@/lib/keyboard-shortcuts";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { ShareMenu } from "./ShareMenu";

export interface TopbarActionsProps {
  sessionId: string;
  title: string;
  onToast?: (msg: string) => void;
  onRewind?: () => void;
  onFork?: () => void;
  onFind?: () => void;
  findOpen?: boolean;
  historyDisabled?: boolean;
}

export function TopbarActions({ sessionId, title, onToast,
  onRewind, onFork, historyDisabled, onFind, findOpen,
}: TopbarActionsProps) {
  const [shareOpen, setShareOpen] = useState(false);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => { setShareOpen(false); }, [sessionId]);
  const messages = useSessionStore(s => s.messages);
  const findShortcut = useShortcut("find");
  const hasContent = messages.some(m => m.parts.length > 0 || m.attachments?.length);
  const hasConversationActions = Boolean(onFind || onRewind || onFork);
  if (!hasConversationActions && !hasContent) return null;

  return <>
    <ActionMenu label="任务操作" menuLabel="当前会话操作" resetKey={sessionId}
      trigger={<MoreDotsIcon size="md" />}>
      {({ close, triggerRef }) => {
        const invoke = (action: () => void, restore = true) => {
          close();
          if (restore) triggerRef.current?.focus();
          action();
        };
        return <>
          {onFind && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" aria-label="查找当前会话" aria-expanded={findOpen} onClick={() => invoke(onFind)}><Search size={15} />查找当前会话{findShortcut && <span className="action-menu__meta">{formatShortcut(findShortcut)}</span>}</ActionMenuItem>}
          {onFind && (onRewind || onFork) && <div role="separator" className="action-menu__separator" />}
          {onRewind && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" disabled={historyDisabled} onClick={() => invoke(onRewind)} title="将文件或对话恢复到历史节点"><History size={15} />回溯…</ActionMenuItem>}
          {onFork && <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" disabled={historyDisabled} onClick={() => invoke(onFork)} title={historyDisabled ? "请等待当前执行和待处理操作结束后再继续" : "保留截至当前进度的上下文，在新对话中继续"}><GitFork size={15} />从这里新建对话</ActionMenuItem>}
          {hasContent && <>
            {hasConversationActions && <div role="separator" className="action-menu__separator" />}
            <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
              returnFocus.current = triggerRef.current;
              invoke(() => setShareOpen(true), false);
            }}><Download size={15} />导出整个会话…</ActionMenuItem>
          </>}
        </>;
      }}
    </ActionMenu>
    <ShareMenu key={sessionId} messages={messages} title={title} onDone={onToast}
      controlledOpen={shareOpen} onClose={() => setShareOpen(false)} returnFocus={returnFocus.current} saveToFile />
  </>;
}
