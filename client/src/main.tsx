import { isTauri } from "@tauri-apps/api/core";
import ReactDOM from "react-dom/client";
import { restoreUiBeforeBootstrap } from "./lib/backup-client";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { GlobalTooltip } from "./components/GlobalTooltip";
import { initializeTheme } from "./components/ThemeProvider";
import { installDesktopContextMenu } from "./lib/desktop-context-menu";
import { applyFontSize, readFontSize } from "./lib/font-size";
import { startRendererHealth } from "./lib/renderer-recovery";
import { installFocusVisibility } from "./lib/focus-visibility";
import { installReadingSelection } from "./lib/reading-selection";

import "./styles/index.css";

const uninstallFocusVisibility = installFocusVisibility();
import.meta.hot?.dispose(uninstallFocusVisibility);
const uninstallReadingSelection = installReadingSelection();
import.meta.hot?.dispose(uninstallReadingSelection);

if (isTauri()) {
  const uninstall = installDesktopContextMenu();
  import.meta.hot?.dispose(uninstall);
}

async function bootstrap() {
  const restored = await restoreUiBeforeBootstrap();
  initializeTheme();
  applyFontSize(readFontSize());
  const { default: App } = await import("./App");
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <AppErrorBoundary>
      <App uiRestoreDeferred={restored === "deferred"} />
      <GlobalTooltip />
    </AppErrorBoundary>
  );
  const stopHealth = startRendererHealth();
  if (import.meta.hot) import.meta.hot.dispose(stopHealth);
}
void bootstrap().catch((error) => {
  const root = document.getElementById("root")!;
  const panel = document.createElement("main");
  panel.className = "echo-startup-error";
  const heading = document.createElement("h1");
  heading.textContent = "启动未完成";
  heading.tabIndex = -1;
  const detail = document.createElement("p");
  detail.textContent = error instanceof Error ? error.message : String(error);
  const hint = document.createElement("p");
  hint.className = "echo-startup-error__hint";
  hint.textContent = "未完成的数据恢复会在重试后继续。";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "重试";
  retry.className = "echo-button echo-button--primary";
  retry.onclick = () => location.reload();
  panel.append(heading, detail, hint, retry);
  root.replaceChildren(panel);
  heading.focus();
});
