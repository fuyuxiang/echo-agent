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
  install: () => Promise<void>;
  resetResult: () => void;
}

let inFlight: Promise<void> | null = null;

export const useUpdateStore = create<UpdateStore>((set, get) => ({
  status: "idle",
  downloaded: 0,

  check: async (manual = false) => {
    if (inFlight) return inFlight;
    if (!manual && get().status !== "idle") return;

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
        // Keep the diagnostic for Help, but only turn it into a visible error
        // state when the user explicitly asked for a check.
        set({ status: manual ? "error" : "idle", error: message, errorStage: "check" });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  },

  download: async () => {
    if (inFlight) return inFlight;
    const { status, update } = get();
    if (!update || status !== "available") return;

    inFlight = (async () => {
      set({ status: "downloading", downloaded: 0, total: undefined, error: undefined, errorStage: undefined });
      try {
        const size = await downloadAppUpdate(update.version, (progress) => {
          set({ downloaded: progress.downloaded, total: progress.total ?? undefined });
        });
        set({ status: "ready", downloaded: size, total: size });
      } catch (error) {
        set({ status: "error", error: friendlyUpdateError(error), errorStage: appUpdateErrorStage(error, "download") });
      } finally {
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
