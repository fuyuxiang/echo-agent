import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { Download, Loader2, RefreshCw, X } from "lucide-react";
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
  const cancelDownload = useUpdateStore((state) => state.cancelDownload);
  const cancelling = useUpdateStore((state) => state.cancelling);
  const install = useUpdateStore((state) => state.install);
  const installing = status === "installing";
  const progress = status === "downloading" && total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : undefined;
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
        <InlineButton
          className="update-dialog__close"
          onClick={onClose}
          disabled={installing}
          aria-label="关闭更新窗口"
          data-modal-initial-focus
        >
          <X size={18} />
        </InlineButton>

        <h2 id="update-dialog-title" className="update-dialog__title">软件更新</h2>
        <div className="update-dialog__header">
          <img className="update-dialog__logo" src="/app-icon.png" width={48} height={48} alt="" draggable={false} />
          <div>
            <h3 aria-live="polite">
              {status === "checking" && "正在检查更新"}
              {status === "available" && `发现 EchoPilot ${update?.version ?? "新版本"}`}
              {status === "downloading" && `正在下载 ${update?.version ?? "更新"}`}
              {status === "ready" && `EchoPilot ${update?.version ?? "新版本"} 已下载`}
              {status === "installing" && "正在安装更新"}
              {status === "up-to-date" && `EchoPilot v${currentVersion ?? APP_VERSION} 已是最新版本`}
              {status === "error" && (errorStage === "install" ? "安装更新失败" : errorStage === "download" ? "下载更新失败" : "检查更新失败")}
              {status === "idle" && "检查 EchoPilot 更新"}
              {status === "checking" && <Loader2 size={16} className="update-dialog__spinner" aria-hidden="true" />}
            </h3>
            {status !== "up-to-date" && <p>当前版本 v{currentVersion ?? APP_VERSION}</p>}
          </div>
        </div>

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
              {!installing && <span>{progress !== undefined ? `${progress}%` : formatBytes(downloaded)}</span>}
            </div>
            <div
              className={`update-dialog__progress${progress === undefined ? " update-dialog__progress--indeterminate" : ""}`}
              role="progressbar"
              aria-label="更新进度"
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

        {status === "ready" && <p className="update-dialog__message">安装会重启应用。你可以等当前任务完成后再安装。</p>}
        {error && (status === "error" || status === "ready" || status === "downloading") && <p role="alert" className="update-dialog__error">{error}</p>}
        {status === "idle" && (
          <p className="update-dialog__message">将从内网发布服务检查签名更新。</p>
        )}

        {!installing && <footer className="update-dialog__actions">
          {status === "up-to-date" ? (
            <MaiaButton variant="default" className="settings-btn settings-btn--primary" onClick={onClose}>知道了</MaiaButton>
          ) : (
            <MaiaButton variant="secondary" className="settings-btn" onClick={onClose}>{status === "downloading" ? "返回工作" : status === "checking" ? "关闭" : "稍后再说"}</MaiaButton>
          )}
          {status === "downloading" && (
            <MaiaButton variant="secondary" className="settings-btn" disabled={cancelling} onClick={cancelDownload}>
              {cancelling ? "正在取消…" : error ? "重试取消" : "取消下载"}
            </MaiaButton>
          )}
          {status === "available" && (
            <MaiaButton variant="default" className="settings-btn settings-btn--primary" onClick={() => { void download(); onClose(); }}>
              <Download size={15} /> 在后台下载
            </MaiaButton>
          )}
          {status === "ready" && <MaiaButton variant="default" className="settings-btn settings-btn--primary" onClick={() => void install()}>安装并重启</MaiaButton>}
          {(status === "idle" || status === "error") && (
            <MaiaButton variant="default" className="settings-btn settings-btn--primary" onClick={() => void check(true)}>
              <RefreshCw size={15} aria-hidden="true" /> {status === "error" ? "重新检查" : "检查更新"}
            </MaiaButton>
          )}
        </footer>}
      </section>
    </div>
  );
}
