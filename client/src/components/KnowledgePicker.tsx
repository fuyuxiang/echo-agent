import { InlineButton } from "@/components/Button";
import { Select } from "@/components/Select";
import { useEffect, useMemo, useRef, useState } from "react";
import { Building2, Check, FolderOpen } from "lucide-react";
import { agentSetKnowledgeSources } from "@/lib/agent-client";
import { listKbProviders } from "@/lib/knowledge-base";
import { useKnowledgeStore, type KnowledgeSource } from "@/stores/knowledge-store";
import {
  organizationKnowledgeAvailability,
  useOrgSessionStore,
} from "@/stores/org-session-store";

interface InFlightKnowledgeSync {
  latestToken: symbol;
  latestFailed: boolean;
  requestSequence: number;
  confirmedSequence: number;
  confirmedSources: KnowledgeSource[];
  confirmedOrganizationScopeIds: string[];
  pendingRequests: number;
}

// Ownership and the confirmed rollback baseline outlive picker instances.
// Native transactions run in order, but an optimistic selection is not a
// successful transaction. Keep one constant-size record per in-flight session
// and remove it after all its requests settle; no completed history accumulates.
const inFlightSessionSyncs = new Map<string, InFlightKnowledgeSync>();

function restoreConfirmedSelection(sessionId: string, sync: InFlightKnowledgeSync) {
  const state = useKnowledgeStore.getState();
  state.setSessionSources(sessionId, [...sync.confirmedSources]);
  state.setSessionOrganizationScopeIds(sessionId, [...sync.confirmedOrganizationScopeIds]);
}

export interface KnowledgePickerOptions {
  sessionId?: string;
  /** Group members attach the selected sources when their queued turn starts. */
  deferRuntimeSync?: boolean;
  disabled?: boolean;
  onManage?: () => void;
  onOpenOrganization?: () => void;
  onToast?: (message: string) => void;
}

export function useKnowledgeSourceOptions({
  sessionId,
  deferRuntimeSync = false,
  onManage,
  onOpenOrganization,
  onToast,
}: KnowledgePickerOptions = {}) {
  const [syncing, setSyncing] = useState(false);
  const syncingRef = useRef(false);
  const syncGenerationRef = useRef(0);
  const sourceCount = useKnowledgeStore((state) => state.sourceCount);
  const defaultSources = useKnowledgeStore((state) => state.defaultSources);
  const sessionSources = useKnowledgeStore((state) => sessionId ? state.sessionSources[sessionId] : undefined);
  const defaultOrganizationScopeIds = useKnowledgeStore((state) => state.defaultOrganizationScopeIds);
  const sessionOrganizationScopeIds = useKnowledgeStore((state) => sessionId
    ? state.sessionOrganizationScopeIds[sessionId]
    : undefined);
  const selected = sessionId ? sessionSources ?? [] : defaultSources;
  const organizationScopeIds = sessionId
    ? sessionOrganizationScopeIds ?? []
    : defaultOrganizationScopeIds;
  const providers = useMemo(() => listKbProviders(), [sourceCount]);
  const orgSession = useOrgSessionStore((state) => state.session);
  const orgHydrated = useOrgSessionStore((state) => state.hydrated);
  const organizationAvailability = organizationKnowledgeAvailability({
    session: orgSession,
    hydrated: orgHydrated,
  });
  const organizationAvailable = organizationAvailability.available;
  const organizationReason = organizationAvailability.reason;

  useEffect(() => {
    syncGenerationRef.current += 1;
    syncingRef.current = false;
    setSyncing(false);
    return () => { syncGenerationRef.current += 1; };
  }, [sessionId]);

  const applySelection = (next: KnowledgeSource[], nextOrganizationScopeIds = organizationScopeIds) => {
    if (syncingRef.current) return;
    const appliedOrganizationScopeIds = next.includes("organization")
      ? nextOrganizationScopeIds
      : [];
    const state = useKnowledgeStore.getState();
    if (sessionId && deferRuntimeSync) {
      state.setSessionSources(sessionId, next);
      state.setSessionOrganizationScopeIds(sessionId, appliedOrganizationScopeIds);
      return;
    }
    if (sessionId) {
      const previous = [...selected];
      state.setSessionSources(sessionId, next);
      syncingRef.current = true;
      setSyncing(true);
      const generation = ++syncGenerationRef.current;
      const sessionToken = Symbol(sessionId);
      const previousOrganizationScopeIds = [...organizationScopeIds];
      const sync = inFlightSessionSyncs.get(sessionId) ?? {
        latestToken: sessionToken,
        latestFailed: false,
        requestSequence: 0,
        confirmedSequence: 0,
        confirmedSources: previous,
        confirmedOrganizationScopeIds: previousOrganizationScopeIds,
        pendingRequests: 0,
      };
      sync.latestToken = sessionToken;
      sync.latestFailed = false;
      const sequence = ++sync.requestSequence;
      sync.pendingRequests += 1;
      inFlightSessionSyncs.set(sessionId, sync);
      state.setSessionOrganizationScopeIds(sessionId, appliedOrganizationScopeIds);
      void agentSetKnowledgeSources(sessionId, next, appliedOrganizationScopeIds)
        .then(() => {
          if (sequence > sync.confirmedSequence) {
            sync.confirmedSequence = sequence;
            sync.confirmedSources = [...next];
            sync.confirmedOrganizationScopeIds = [...appliedOrganizationScopeIds];
          }
          // A delayed earlier ACK can establish the valid rollback baseline
          // after the latest failure was delivered. Reflect that confirmation.
          if (sync.latestFailed) restoreConfirmedSelection(sessionId, sync);
        })
        .catch((error) => {
          // A task may be revisited and edited while its earlier request is
          // still pending. Only the latest request for that task owns rollback.
          if (sync.latestToken !== sessionToken) return;
          // Native reconciliation is transactional; mirror that behaviour in
          // the picker so the checkmarks always describe the capabilities the
          // Runtime actually owns.
          sync.latestFailed = true;
          restoreConfirmedSelection(sessionId, sync);
          onToast?.(`知识来源同步失败，已恢复上一选择：${String(error).replace(/^Error:\s*/, "")}`);
        })
        .finally(() => {
          sync.pendingRequests -= 1;
          if (sync.pendingRequests === 0 && inFlightSessionSyncs.get(sessionId) === sync) {
            inFlightSessionSyncs.delete(sessionId);
          }
          if (syncGenerationRef.current !== generation) return;
          syncingRef.current = false;
          setSyncing(false);
        });
    } else {
      state.setDefaultSources(next);
      state.setDefaultOrganizationScopeIds(appliedOrganizationScopeIds);
    }
  };

  const toggle = (source: KnowledgeSource, close: () => void) => {
    const active = selected.includes(source);
    if (!active && source === "personal" && sourceCount === 0) {
      close();
      onManage?.();
      return;
    }
    if (!active && source === "organization" && !organizationAvailable) {
      return;
    }
    applySelection(active
      ? selected.filter((item) => item !== source)
      : [...selected, source]);
  };

  const personalSelected = selected.includes("personal");
  const organizationSelected = selected.includes("organization");
  const selectedOrganizationScope = organizationScopeIds.length === 1
    ? orgSession?.bootstrap?.scopes.find((scope) => scope.id === organizationScopeIds[0])
    : undefined;
  const organizationScopeInvalid = organizationSelected
    && organizationAvailable
    && organizationScopeIds.length > 0
    && !selectedOrganizationScope;
  const renderOptions = (close: () => void) => (
    <>
      <div className="knowledge-picker__hint">
        可多选，仅本任务生效。留空时不检索。
      </div>

      <InlineButton
        type="button"
        role="menuitemcheckbox"
        aria-checked={personalSelected}
        aria-disabled={!personalSelected && sourceCount === 0}
        disabled={syncing}
        className={`knowledge-picker__source-option${personalSelected ? " is-selected" : ""}${sourceCount === 0 ? " is-unavailable" : ""}`}
        onClick={() => toggle("personal", close)}
      >
        <span className="knowledge-picker__source-icon"><FolderOpen size={16} /></span>
        <span className="knowledge-picker__source-copy">
          <span className="knowledge-picker__source-title">
            <strong>个人知识库</strong>
            <span className="knowledge-picker__availability">
              {sourceCount > 0 ? `${sourceCount} 个来源` : "未配置"}
            </span>
          </span>
          <small>{sourceCount > 0 ? "来自「更多 → 个人知识库」中的本地文件夹" : "先添加本地文件夹后即可选择"}</small>
        </span>
        <span className="knowledge-picker__checkbox" aria-hidden="true">
          {personalSelected && <Check size={13} />}
        </span>
      </InlineButton>

      <InlineButton
        type="button"
        role="menuitemcheckbox"
        aria-checked={organizationSelected}
        aria-disabled={!organizationSelected && !organizationAvailable}
        disabled={syncing}
        className={`knowledge-picker__source-option${organizationSelected ? " is-selected" : ""}${!organizationAvailable ? " is-unavailable" : ""}`}
        onClick={() => toggle("organization", close)}
      >
        <span className="knowledge-picker__source-icon"><Building2 size={16} /></span>
        <span className="knowledge-picker__source-copy">
          <span className="knowledge-picker__source-title">
            <strong>组织知识库</strong>
            <span className={`knowledge-picker__availability${organizationAvailable ? " is-ready" : ""}`}>
              {organizationAvailable ? "可用" : "不可用"}
            </span>
          </span>
          <small>{organizationReason}</small>
        </span>
        <span className="knowledge-picker__checkbox" aria-hidden="true">
          {organizationSelected && <Check size={13} />}
        </span>
      </InlineButton>

      {organizationSelected && organizationAvailable && (
        <label className="knowledge-picker__scope-field">
          <span>组织知识范围</span>
          <Select
            aria-label="组织知识范围"
            value={organizationScopeInvalid ? "__invalid__" : organizationScopeIds[0] ?? ""}
            disabled={syncing}
            onChange={(event) => applySelection(
              selected,
              event.target.value ? [event.target.value] : [],
            )}
          >
            {organizationScopeInvalid && <option value="__invalid__" disabled>原选范围已失效</option>}
            <option value="">全部有权限的范围</option>
            {orgSession?.bootstrap?.scopes.map((scope) => (
              <option key={scope.id} value={scope.id}>
                {scope.kind === "personal" ? "仅自己" : scope.kind === "team" ? "团队" : "全组织"} · {scope.name}
              </option>
            ))}
          </Select>
          <small>
            {selectedOrganizationScope
              ? `本任务只检索“${selectedOrganizationScope.name}”`
              : organizationScopeInvalid
                ? "为避免越界检索，请明确选择新范围"
                : "默认检索当前账号有权访问的全部组织范围"}
          </small>
        </label>
      )}

      {organizationScopeInvalid && (
        <div className="knowledge-picker__source-warning" role="alert">
          <strong>原组织范围已不可用</strong>
          <span>请重新选择。系统不会自动扩大检索范围。</span>
        </div>
      )}

      {organizationSelected && !organizationAvailable && (
        <div className="knowledge-picker__source-warning" role="alert">
          <strong>当前任务仍依赖组织知识</strong>
          <span>{organizationReason}。重新登录，或明确移除组织知识后继续。</span>
          <div>
            {onOpenOrganization && (
              <InlineButton type="button" disabled={syncing} onClick={() => { close(); onOpenOrganization(); }}>
                重新登录
              </InlineButton>
            )}
            <InlineButton type="button" disabled={syncing} onClick={() => toggle("organization", close)}>
              移除组织知识
            </InlineButton>
          </div>
        </div>
      )}

      {syncing && (
        <div className="knowledge-picker__connected" role="status" aria-live="polite">
          正在为当前任务同步知识来源…
        </div>
      )}

      {providers.length > 0 && (
        <div className="knowledge-picker__connected" title={providers.map((source) => source.label).join("\n")}>
          个人知识已连接：{providers.map((source) => source.label).join("、")}
        </div>
      )}

      <div className="knowledge-picker__actions">
        {onManage && (
          <InlineButton type="button" disabled={syncing} onClick={() => { close(); onManage(); }}>
            管理个人知识库
          </InlineButton>
        )}
        {!organizationAvailable && !organizationSelected && onOpenOrganization && (
          <InlineButton type="button" disabled={syncing} onClick={() => { close(); onOpenOrganization(); }}>
            {orgSession?.loggedIn ? "查看组织连接" : "登录组织"}
          </InlineButton>
        )}
      </div>
    </>
  );

  return { selected, syncing, renderOptions };
}
