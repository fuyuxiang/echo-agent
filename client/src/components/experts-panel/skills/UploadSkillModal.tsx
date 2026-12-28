import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { Select } from "@/components/Select";
import { useEffect, useMemo, useState } from "react";
import { Upload } from "lucide-react";
import { XCloseIcon } from "@/foundation/components/Icon/icons";
import {
  orgListScopes,
  orgSession,
  orgSubmitSkill,
  type OrgScope,
} from "@/lib/org-client";
import type { SkillInfo } from "@/lib/types";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useOrgSessionStore } from "@/stores/org-session-store";

const accountChangedMessage = "组织账号或权限已改变，请重新打开上传窗口";

function scopeLabel(scope: OrgScope): string {
  return scope.kind === "team" ? `团队 · ${scope.name}` : `全组织 · ${scope.name}`;
}

/** Upload one discovered local Skill to an organization sharing scope. */
export function UploadSkillModal({
  skill,
  onClose,
  onToast,
}: {
  skill: SkillInfo;
  onClose: () => void;
  onToast?: (message: string) => void;
}) {
  const [account] = useState(() => {
    const { session, boundaryRevision } = useOrgSessionStore.getState();
    return {
      boundary: boundaryRevision,
      generation: session?.accountGeneration,
      isCurrent: () => useOrgSessionStore.getState().boundaryRevision === boundaryRevision,
    };
  });
  const accountChanged = useOrgSessionStore(state => state.boundaryRevision !== account.boundary);
  const [expectedGeneration, setExpectedGeneration] = useState<number>();
  const [scopes, setScopes] = useState<OrgScope[]>([]);
  const [scopeId, setScopeId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = skill.displayName || skill.name;
  const dialogRef = useModalFocus<HTMLDivElement>(true, () => {
    if (!busy) onClose();
  });

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const session = await orgSession();
        if (!alive || !account.isCurrent()) return;
        if (account.generation !== undefined && session.accountGeneration !== undefined
            && account.generation !== session.accountGeneration) throw new Error(accountChangedMessage);
        if (!session.loggedIn) throw new Error("请先在「组织」中登录组织账号");
        if (session.bootstrap?.policy.allowSkillSubmission === false) {
          throw new Error("当前组织策略不允许上传 Skill");
        }
        const available = (await orgListScopes()).filter((scope) => scope.kind !== "personal");
        if (!alive || !account.isCurrent()) return;
        setExpectedGeneration(account.generation ?? session.accountGeneration);
        setScopes(available);
        setScopeId(available.find((scope) => scope.kind === "team")?.id ?? available[0]?.id ?? "");
        if (available.length === 0) setError("当前账号没有可用的团队或组织共享范围");
      } catch (reason) {
        if (alive && account.isCurrent()) setError(String(reason).replace(/^Error:\s*/, ""));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [account]);

  const selectedScope = useMemo(
    () => scopes.find((scope) => scope.id === scopeId),
    [scopeId, scopes],
  );

  const submit = async () => {
    if (!skill.path || !scopeId || !account.isCurrent()) return;
    setBusy(true);
    setError("");
    try {
      const result = await orgSubmitSkill(skill.path, scopeId, undefined, expectedGeneration);
      if (!account.isCurrent()) return;
      onToast?.(result.state === "pending"
        ? `技能“${name}”已提交，可在组织的“我的提交”中查看处理进度`
        : `技能“${name}”已上传到${selectedScope?.name ?? "组织"}`);
      onClose();
    } catch (reason) {
      if (account.isCurrent()) setError(String(reason).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay sk-import-overlay" onClick={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div ref={dialogRef} className="sk-import sk-upload" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true" aria-label={`上传技能「${name}」`} tabIndex={-1}>
        <div className="sk-import-head">
          <div>
            <h3>上传到组织</h3>
            <p>将本地 Skill「{name}」打包后提交给服务器，服务器检查并按组织策略发布后，其他成员可安装。</p>
          </div>
          <InlineButton type="button" className="sk-import-close" onClick={onClose} disabled={busy} aria-label="关闭" data-modal-initial-focus>
            <XCloseIcon size="md" />
          </InlineButton>
        </div>
        <div className="sk-import-body">
          <div className="sk-upload-source">
            <strong>{name}</strong>
            <span data-tip-overflow={skill.path}>{skill.path}</span>
          </div>

          {!accountChanged && (loading ? (
            <div className="ec-loading">正在读取组织共享范围…</div>
          ) : scopes.length > 0 ? (
            <label className="sk-upload-field">
              <span>共享范围</span>
              <Select value={scopeId} onChange={(event) => setScopeId(event.target.value)} disabled={busy}>
                {scopes.map((scope) => <option key={scope.id} value={scope.id}>{scopeLabel(scope)}</option>)}
              </Select>
            </label>
          ) : null)}

          {(accountChanged || error) && <div className="sk-install-error" role="alert">{accountChanged ? accountChangedMessage : error}</div>}

          <div className="sk-upload-note">
            上传内容会经过服务器安全检查，并按组织策略发布到所选范围。执行技能仍受客户端权限控制。
          </div>
        </div>
        <div className="sk-upload-footer">
          <MaiaButton variant="default"
            type="button"
            className="um-btn um-btn--primary sk-install-submit"
            disabled={accountChanged || loading || busy || !skill.path || !scopeId}
            onClick={() => void submit()}
          >
            <Upload size={15} />{busy ? "正在上传…" : "提交分享"}
          </MaiaButton>
        </div>
      </div>
    </div>
  );
}
