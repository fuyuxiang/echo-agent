import { AlertTriangle, CheckCircle2, Download, Loader2, X } from "lucide-react";
import { displayAppUpdateNotes } from "@/lib/app-updater";
import { APP_VERSION } from "@/lib/app-version";
import { useUpdateStore } from "@/stores/update-store";
import { useModalFocus } from "@/lib/use-modal-focus";

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 MB";
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function UpdateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const status = useUpdateStore((state) => state.status);
  const currentVersion = useUpdateStore((state) => state.currentVersion);
  const update = useUpdateStore((state) => state.update);
  const downloaded = useUpdateStore((state) => state.downloaded);
  const total = useUpdateStore((state) => state.total);
  const error = useUpdateStore((state) => state.error);
  const errorStage = useUpdateStore((state) => state.errorStage);
  const check = useUpdateStore((state) => state.check);
  const download = useUpdateStore((state) => state.download);
  const install = useUpdateStore((state) => state.install);
  const installing = status === "installing";
  const progress = total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : undefined;
  const dialogRef = useModalFocus<HTMLElement>(open, () => {
    if (!installing) onClose();
  });

  if (!open) return null;

  return (
    <div className="update-dialog__overlay" role="presentation" onClick={() => !installing && onClose()}>
      <section
        ref={dialogRef}
        className="update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <button
          className="update-dialog__close"
          onClick={onClose}
          disabled={installing}
          aria-label="关闭更新窗口"
          data-modal-initial-focus
        >
          <X size={18} />
        </button>

        <header className="update-dialog__header">
          <span className={`update-dialog__icon update-dialog__icon--${status}`}>
            {status === "checking" || status === "downloading" || status === "installing" ? (
              <Loader2 size={24} className="update-dialog__spinner" />
            ) : status === "up-to-date" || status === "ready" ? (
              <CheckCircle2 size={24} />
            ) : status === "error" ? (
              <AlertTriangle size={24} />
            ) : (
              <Download size={24} />
            )}
          </span>
          <div>
            <h2 id="update-dialog-title">
              {status === "checking" && "正在检查更新"}
              {status === "available" && `发现 EchoPilot ${update?.version ?? "新版本"}`}
              {status === "downloading" && `正在下载 ${update?.version ?? "更新"}`}
              {status === "ready" && `EchoPilot ${update?.version ?? "新版本"} 已下载`}
              {status === "installing" && "正在安装更新"}
              {status === "up-to-date" && "已是最新版本"}
              {status === "error" && (errorStage === "install" ? "安装更新失败" : errorStage === "download" ? "下载更新失败" : "检查更新失败")}
              {status === "idle" && "EchoPilot 版本更新"}
            </h2>
            <p>当前版本 v{currentVersion ?? APP_VERSION}</p>
          </div>
        </header>

        {status === "available" && update && (
          <div className="update-dialog__release">
            <div className="update-dialog__version-row">
              <strong>v{update.version}</strong>
              {update.mandatory && <span className="update-dialog__required">重要更新</span>}
              {update.publishedAt && (
                <time dateTime={update.publishedAt}>
                  {new Date(update.publishedAt).toLocaleDateString("zh-CN")}
                </time>
              )}
            </div>
            <div className="update-dialog__notes">
              {displayAppUpdateNotes(update)?.trim() || "此版本包含稳定性和安全性改进。"}
            </div>
          </div>
        )}

        {(status === "downloading" || status === "installing") && (
          <div className="update-dialog__progress-wrap">
            <div className="update-dialog__progress-label">
              <span>{status === "installing" ? "正在准备安装并重启…" : "下载期间可继续使用 EchoPilot。"}</span>
              <span>
                {progress !== undefined ? `${progress}%` : formatBytes(downloaded)}
              </span>
            </div>
            <div
              className={`update-dialog__progress${progress === undefined ? " update-dialog__progress--indeterminate" : ""}`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
            >
              <span style={progress === undefined ? undefined : { width: `${progress}%` }} />
            </div>
            {total && status === "downloading" ? (
              <small>{formatBytes(downloaded)} / {formatBytes(total)}</small>
            ) : null}
          </div>
        )}

        {status === "up-to-date" && (
          <p className="update-dialog__message">EchoPilot v{currentVersion ?? APP_VERSION} 已是服务器上的最新稳定版。</p>
        )}
        {status === "ready" && <p className="update-dialog__message">安装会重启应用。你可以等当前任务完成后再安装。</p>}
        {error && (status === "error" || status === "ready") && <p role="alert" className="update-dialog__error">{error}</p>}
        {status === "idle" && (
          <p className="update-dialog__message">将从内网发布服务检查签名更新。</p>
        )}

        <footer className="update-dialog__actions">
          {!installing && <button className="settings-btn" onClick={onClose}>{status === "downloading" ? "返回工作" : "稍后再说"}</button>}
          {status === "available" && (
            <button className="settings-btn settings-btn--primary" onClick={() => { void download(); onClose(); }}>
              <Download size={15} /> 在后台下载
            </button>
          )}
          {status === "ready" && <button className="settings-btn settings-btn--primary" onClick={() => void install()}>安装并重启</button>}
          {(status === "idle" || status === "error" || status === "up-to-date") && (
            <button className="settings-btn settings-btn--primary" onClick={() => void check(true)}>
              <Download size={15} /> 重新检查
            </button>
          )}
        </footer>
      </section>
    </div>
  );
}
