import { create } from "zustand";
import {
  checkAppUpdate,
  downloadAppUpdate,
  installAppUpdate,
  friendlyUpdateError,
  appUpdateErrorStage,
  type AppUpdateInfo,
  type AppUpdateErrorStage,
} from "@/lib/app-updater";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";
export type UpdateErrorStage = AppUpdateErrorStage;

interface UpdateStore {
  status: UpdateStatus;
  currentVersion?: string;
  update?: AppUpdateInfo;
  checkedAt?: string;
  downloaded: number;
  total?: number;
  error?: string;
  errorStage?: UpdateErrorStage;
  check: (manual?: boolean) => Promise<void>;
  download: () => Promise<void>;
  cancelDownload: () => void;
  cancelling?: boolean;
  install: () => Promise<void>;
  resetResult: () => void;
}

let inFlight: Promise<void> | null = null;
let manualCheckRequested = false;
let downloadController: AbortController | undefined;
let retryCancellation: (() => void) | undefined;

export const useUpdateStore = create<UpdateStore>((set, get) => ({
  status: "idle",
  downloaded: 0,

  check: async (manual = false) => {
    if (inFlight) {
      if (manual && get().status === "checking") manualCheckRequested = true;
      return inFlight;
    }
    if (!manual && get().status !== "idle") return;
    manualCheckRequested = manual;

    inFlight = (async () => {
      set({ status: "checking", error: undefined, errorStage: undefined, downloaded: 0, total: undefined });
      try {
        const result = await checkAppUpdate();
        set({
          status: result.update ? result.downloaded != null ? "ready" : "available" : "up-to-date",
          downloaded: result.downloaded ?? 0,
          currentVersion: result.currentVersion,
          checkedAt: result.checkedAt,
          update: result.update ?? undefined,
          error: undefined,
          errorStage: undefined,
        });
      } catch (error) {
        const message = friendlyUpdateError(error);
        // A startup check must never interrupt an offline/VPN-less launch.
        // A manual check can join the same request while startup is checking.
        set({ status: manualCheckRequested ? "error" : "idle", error: message, errorStage: "check" });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  },

  cancelDownload: () => {
    if (!downloadController || get().cancelling) return;
    const retry = retryCancellation;
    retryCancellation = undefined;
    set({ cancelling: true });
    if (retry) retry();
    else downloadController.abort();
  },

  download: async () => {
    if (inFlight) return inFlight;
    const { status, update } = get();
    if (!update || status !== "available") return;

    inFlight = (async () => {
      const controller = new AbortController();
      downloadController = controller;
      set({ status: "downloading", downloaded: 0, total: undefined, error: undefined, errorStage: undefined });
      try {
        const size = await downloadAppUpdate(update.version, (progress) => {
          if (downloadController === controller) set({ downloaded: progress.downloaded, total: progress.total ?? undefined });
        }, controller.signal, (message, retry) => {
          if (downloadController !== controller) return;
          retryCancellation = retry;
          set({ error:message, cancelling:false });
        });
        set({ status: "ready", downloaded: size, total: size,
          error:controller.signal.aborted ? "下载在取消前已完成，尚未安装。" : undefined });
      } catch (error) {
        if (controller.signal.aborted && friendlyUpdateError(error) === "已取消下载") {
          set({ status: "available", downloaded: 0, total: undefined, error:undefined });
        } else {
          set({ status: "error", error: friendlyUpdateError(error), errorStage: appUpdateErrorStage(error, "download") });
        }
      } finally {
        downloadController = undefined;
        retryCancellation = undefined;
        set({ cancelling:false });
        inFlight = null;
      }
    })();
    return inFlight;
  },

  install: async () => {
    if (inFlight) return inFlight;
    const { status, update } = get();
    if (!update || status !== "ready") return;

    inFlight = (async () => {
      set({ status: "installing", error: undefined, errorStage: undefined });
      try {
        await installAppUpdate(update.version);
      } catch (error) {
        const stage = appUpdateErrorStage(error, "install");
        set({
          status: stage === "install" ? "ready" : "error",
          error: friendlyUpdateError(error),
          errorStage: stage,
        });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  },

  resetResult: () => {
    const status = get().status;
    if (inFlight || status === "ready" || status === "installing") return;
    set({ status: "idle", error: undefined, errorStage: undefined });
  },
}));
