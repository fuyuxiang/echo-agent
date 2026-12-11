import { createContext, forwardRef, useContext, type ReactNode } from "react";
import { SidebarLayoutContext } from "@/lib/sidebar-layout";
import { AddIcon } from "@/foundation/components/Icon/icons";
import { Button, type ButtonProps } from "./Button";
import {
  SessionNavigation,
  type SessionNavigationProps,
} from "./SessionHeader";

const PageChromeContext = createContext<
  SessionNavigationProps & { macOS?: boolean; nested?: boolean }
>({});

/** Page headers own window navigation once, including when the sidebar is hidden. */
export function PageChromeProvider({
  children,
  ...value
}: SessionNavigationProps & { macOS?: boolean; children: ReactNode }) {
  return (
    <PageChromeContext.Provider value={value}>
      {children}
    </PageChromeContext.Provider>
  );
}

/** A section navigation already supplies the window controls for its child pages. */
export function NestedPageChrome({ children }: { children: ReactNode }) {
  const value = useContext(PageChromeContext);
  return (
    <PageChromeContext.Provider value={{ ...value, nested: true }}>
      {children}
    </PageChromeContext.Provider>
  );
}

export function PageToolbar({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const { nested, macOS, ...navigation } = useContext(PageChromeContext);
  const layout = useContext(SidebarLayoutContext);
  const windowNavigation = !nested && layout?.windowNavigationMounted;
  const hasNavigation = !nested && navigation.sidebarCollapsed && !windowNavigation;
  return (
    <header
      className={`page-toolbar ${className}${hasNavigation && macOS ? " page-toolbar--native-controls" : ""}${windowNavigation ? " page-toolbar--window-navigation" : ""}`}
      data-tauri-drag-region
    >
      {hasNavigation && (
        <div className="page-toolbar__navigation">
          <SessionNavigation {...navigation} />
        </div>
      )}
      {children}
    </header>
  );
}

export function ManagementToolbar({ title, className = "", children }: {
  title?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return <PageToolbar className={`management-toolbar ${className}`}>
    {title && <h1 className="management-toolbar__title">{title}</h1>}
    {children}
  </PageToolbar>;
}

export const ManagementAction = forwardRef<HTMLButtonElement, Omit<ButtonProps, "variant" | "size"> & {
  add?: boolean;
}>(function ManagementAction({ add, className = "", children, ...props }, ref) {
  return <Button {...props} ref={ref} variant="primary" className={`management-toolbar-primary ${className}`}>
    {add && <AddIcon size="md" aria-hidden="true" />}
    {children}
  </Button>;
});
