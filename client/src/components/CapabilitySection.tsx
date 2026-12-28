import { InlineButton } from "@/components/Button";
import { useState, type ReactNode } from "react";
import { ChevronLeftIcon } from "@/foundation/components/Icon/icons";
import { ManagementToolbar, NestedPageChrome } from "./PageToolbar";
import { CAPABILITY_NAV_ITEMS, CAPABILITY_SECTION_LABEL, isCapabilityView } from "@/lib/capability-navigation";
import { CapabilityToolbarContext } from "@/lib/capability-toolbar";

export function CapabilitySection({ active, onNavigate, onBack, children, hideNavigation = false }: {
  active: string;
  onNavigate?: (label: string) => void;
  onBack?: () => void;
  children: ReactNode;
  hideNavigation?: boolean;
}) {
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const directoryClass = isCapabilityView(active) ? " panel-navigation--directory" : "";
  return <CapabilityToolbarContext.Provider value={hideNavigation ? null : toolbarHost}><div className="panel-section panel-section--capabilities">
    {!hideNavigation && <ManagementToolbar className={`panel-navigation panel-navigation--capabilities${directoryClass}`}><nav aria-label={`${CAPABILITY_SECTION_LABEL}管理`}>
      <div className="panel-navigation__links">
        {onBack && <InlineButton type="button" autoFocus onClick={onBack}><ChevronLeftIcon size="sm" />返回输入</InlineButton>}
        {CAPABILITY_NAV_ITEMS.map(({ route, title }) => {
          return (
            <InlineButton key={route} type="button" aria-current={route === active ? "page" : undefined}
              onClick={() => onNavigate?.(route)}>{title}</InlineButton>
          );
        })}
      </div>
    </nav><div ref={setToolbarHost} className="capability-toolbar-slot" /></ManagementToolbar>}
    <NestedPageChrome>{children}</NestedPageChrome>
  </div></CapabilityToolbarContext.Provider>;
}
