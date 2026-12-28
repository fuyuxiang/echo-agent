import { InlineButton } from "@/components/Button";
import { useRef } from "react";
import { Building2, ChevronDown, LogOut } from "lucide-react";
import { organizationKnowledgeStatus, useOrgSessionStore } from "@/stores/org-session-store";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";

interface SidebarAccountProps {
  onOpenOrganization: () => void;
  onToast?: (message: string) => void;
}

/** The same account control remains available in both sidebar widths. */
export function SidebarAccount({ onOpenOrganization, onToast }: SidebarAccountProps) {
  const session = useOrgSessionStore(state => state.session);
  const logout = useOrgSessionStore(state => state.logout);
  const focusAfterLogout = useRef(false);

  if (!session?.loggedIn) {
    return (
      <div className="sidebar__account">
        <InlineButton
          ref={node => {
            if (!node || !focusAfterLogout.current) return;
            focusAfterLogout.current = false;
            node.focus({ preventScroll: true });
          }}
          type="button"
          className="sidebar__user"
          aria-label="连接组织"
          data-tip="连接组织"
          onClick={onOpenOrganization}
        >
          <span className="sidebar__account-avatar"><Building2 size={16} aria-hidden="true" /></span>
          <span className="sidebar__user-label">连接组织</span>
        </InlineButton>
      </div>
    );
  }

  const user = session.user ?? session.bootstrap?.user;
  const identity = user?.displayName?.trim() || user?.username?.trim() || session.username?.trim() || "组织账号";
  const role = user && { member: "成员", curator: "审核员", admin: "管理员" }[user.role];
  const status = organizationKnowledgeStatus(session);
  const initials = Array.from(identity)[0];
  const statusClass = session.organizationMemoryEnabled ? " sidebar__account-status--active" : "";

  const signOut = async () => {
    focusAfterLogout.current = true;
    const pending = logout();
    const boundary = useOrgSessionStore.getState().boundaryRevision;
    try {
      await pending;
    } catch (error) {
      if (useOrgSessionStore.getState().boundaryRevision === boundary) {
        onToast?.(`退出登录失败：${String(error).replace(/^Error:\s*/, "")}`);
      }
    }
  };

  return (
    <div className="sidebar__account">
      <ActionMenu
        label={`组织账号：${identity}`}
        menuLabel="组织账号"
        resetKey={session.accountId ?? JSON.stringify([session.serverUrl, user?.id, session.accountGeneration])}
        triggerClassName="sidebar__user"
        menuClassName="topbar-actions__menu sidebar-account-menu"
        trigger={<>
          <span className="sidebar__account-avatar">
            <span aria-hidden="true">{initials}</span>
            <span className={`sidebar__account-status${statusClass}`} role="img" aria-label={status} />
          </span>
          <span className="sidebar__user-label">{identity}</span>
          <ChevronDown className="sidebar__user-chevron" size={12} aria-hidden="true" />
        </>}
      >
        {({ close }) => <>
          <div className="sidebar-account-menu__identity">
            <span className="sidebar__account-avatar" aria-hidden="true">{initials}</span>
            <span>
              <strong>{identity}</strong>
              <small>{role ? `组织角色 · ${role}` : "组织角色暂不可用"}</small>
            </span>
          </div>
          <div className="sidebar-account-menu__connection">
            <span>组织服务器</span>
            <strong>{session.serverUrl || "服务器地址暂不可用"}</strong>
            <span className="sidebar-account-menu__status">
              <i className={`sidebar__account-status${statusClass}`} aria-hidden="true" />
              {status}
            </span>
          </div>
          <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(true); onOpenOrganization(); }}>
            <Building2 size={15} aria-hidden="true" />打开组织
          </ActionMenuItem>
          <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item sidebar-account-menu__logout" onClick={() => { close(); void signOut(); }}>
            <LogOut size={15} aria-hidden="true" />退出登录
          </ActionMenuItem>
        </>}
      </ActionMenu>
    </div>
  );
}
