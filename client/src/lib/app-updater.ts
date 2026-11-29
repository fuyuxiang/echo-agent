import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface AppUpdateInfo {
  version: string;
  notes?: string | null;
  publishedAt?: string | null;
  mandatory: boolean;
}

export interface AppUpdateCheck {
  currentVersion: string;
  checkedAt: string;
  update?: AppUpdateInfo | null;
  downloaded?: number | null;
}

export interface AppUpdateProgress {
  event: "started" | "progress";
  downloaded: number;
  total?: number | null;
}

export type AppUpdateErrorStage = "check" | "download" | "install";

/** Native install errors include a stage even if progress events arrive late. */
export function appUpdateErrorStage(error: unknown, fallback: AppUpdateErrorStage): AppUpdateErrorStage {
  const stage = error && typeof error === "object" && "stage" in error ? error.stage : undefined;
  return stage === "check" || stage === "download" || stage === "install" ? stage : fallback;
}

export function appUpdaterAvailable(): boolean {
  return isTauri();
}

export async function checkAppUpdate(): Promise<AppUpdateCheck> {
  if (!appUpdaterAvailable()) {
    throw new Error("检查更新仅在 EchoAgent 桌面应用中可用");
  }
  return invoke<AppUpdateCheck>("app_update_check");
}

export async function downloadAppUpdate(
  expectedVersion: string,
  onProgress?: (progress: AppUpdateProgress) => void,
): Promise<number> {
  if (!appUpdaterAvailable()) {
    throw new Error("下载更新仅在 EchoAgent 桌面应用中可用");
  }

  const unlisten = await listen<AppUpdateProgress>("app-update-progress", (event) => {
    onProgress?.(event.payload);
  });
  try {
    return await invoke<number>("app_update_download", { expectedVersion });
  } finally {
    unlisten();
  }
}

export async function installAppUpdate(expectedVersion: string): Promise<void> {
  if (!appUpdaterAvailable()) {
    throw new Error("安装更新仅在 EchoAgent 桌面应用中可用");
  }
  await invoke<void>("app_update_install", { expectedVersion });
}

export function friendlyUpdateError(error: unknown): string {
  const raw = error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message : String(error);
  return raw
    .replace(/^Error:\s*/i, "")
    .replace(/^Command app_update_(?:check|download|install) not found$/i, "当前安装包不支持在线更新");
}
