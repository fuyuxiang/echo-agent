import { InlineButton } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  automationClearBrowserData, automationDisconnectBrowser, automationPairBrowser, automationSetPrivateNetwork,
  automationStatus, automationUseIsolatedBrowser, type AutomationStatus, type TaskBrowserSource,
} from "@/lib/automation-client";
import { friendlyError } from "@/lib/error-format";
import type { AutomationSessionState } from "@/lib/use-session-automation";
import { useAppDialog } from "./AppDialog";
import { AutomationApprovalCard } from "./AutomationControls";

interface BrowserTaskControlsProps {
  sessionId: string;
  active: boolean;
  expanded: boolean;
  turnPending: boolean;
  automation: AutomationSessionState;
  onBrowserChange: () => void;
}

export function BrowserTaskControls({
  sessionId, active, expanded, turnPending, automation, onBrowserChange,
}: BrowserTaskControlsProps) {
  const { status } = automation;
  const taskWorking = turnPending || Boolean(status?.task?.authorized && !status.paused);
  const canMaintain = useRef(false);
  useLayoutEffect(() => {
    canMaintain.current = active && !taskWorking;
    return () => { canMaintain.current = false; };
  }, [active, taskWorking]);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const { requestConfirmation, dialog } = useAppDialog(active ? sessionId : null);
  const browserSource = status?.execution?.browserSource;
  const extensionSource = browserSource === "extension" || status?.extensionConnected;
  const canUsePanel = status?.browserPanel?.web === true;
  const canUseIsolated = status?.isolatedBrowserAvailable === true;
  const approvals = automation.approvals.filter(request => request.tool === "automation_set_private_network");
  const [pairing, setPairing] = useState<{ endpoint: string; extensionPath: string; expiresAt: number; expired: boolean } | null>(null);

  useEffect(() => {
    if (!pairing || pairing.expired) return;
    const timer = window.setTimeout(() => {
      setPairing(current => current === pairing ? { ...pairing, expired: true } : current);
    }, Math.max(0, pairing.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  useEffect(() => {
    if (status?.extensionConnected) setPairing(null);
  }, [status?.extensionConnected]);

  async function run(operation: () => Promise<void>, message?: string) {
    if (pending.current || !automation.isActive()) return;
    pending.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
      if (!automation.isActive()) return;
      onBrowserChange();
      if (message) setFeedback({ error: false, text: message });
    } catch (error) {
      if (automation.isActive()) setFeedback({ error: true, text: friendlyError(error) });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function pairBrowser() {
    if (!canMaintain.current) return;
    return run(async () => {
      const value = await automationPairBrowser(sessionId);
      if (!automation.isActive()) return;
      setPairing({ ...value, expiresAt: Date.now() + value.expiresInSeconds * 1000, expired: false });
      await automation.refresh();
    });
  }

  function updateBrowser(operation: () => Promise<AutomationStatus>, message: string) {
    return run(async () => automation.setStatus(await operation()), message);
  }

  function useTaskBrowser(source?: TaskBrowserSource) {
    if (!canMaintain.current) return;
    return updateBrowser(async () => {
      const next = source ? await automationUseIsolatedBrowser(sessionId, source) : await automationUseIsolatedBrowser(sessionId);
      if (automation.isActive()) setPairing(null);
      return next;
    }, "已切换当前任务的浏览器。");
  }

  async function copyEndpoint() {
    if (!pairing || pairing.expired) return;
    try {
      await navigator.clipboard.writeText(pairing.endpoint);
      if (automation.isActive()) setFeedback({ error: false, text: "连接地址已复制。" });
    } catch {
      if (automation.isActive()) setFeedback({ error: true, text: "复制未成功，请选中连接地址后手动复制。" });
    }
  }

  function confirmClear() {
    requestConfirmation({
      title: "清除该任务的浏览器数据？",
      description: "将关闭网页标签，删除该任务的下载文件和专用浏览器数据。",
      confirmLabel: "清除",
      danger: true,
      action: () => {
        if (!canMaintain.current) throw new Error("请先停止任务再清除浏览器数据。");
        return updateBrowser(() => automationClearBrowserData(sessionId), "该任务的浏览器数据已清除。");
      },
    });
  }

  return <section className="browser-preview__task-controls" aria-label="当前任务的浏览器" hidden={!expanded && !approvals.length}>
    <div hidden={!expanded}>
      {automation.error ? <p role="alert">{automation.error} <InlineButton type="button" onClick={automation.reconnect}>重新读取</InlineButton></p>
        : !status ? <p role="status">正在读取浏览器状态…</p> : <>
          <p role="status">{status.extensionConnected ? "已连接所选浏览器标签页"
            : extensionSource ? pairing && !pairing.expired ? "等待扩展连接" : "浏览器尚未连接，可重新连接或使用任务浏览器"
            : browserSource === "panel" ? "当前使用会话内置浏览器" : browserSource === "isolated" ? "当前使用任务独立浏览器" : "当前使用任务浏览器"}</p>
          <p>扩展连接已登录的 Chrome 或 Edge 标签，并沿用原浏览器的网络权限。</p>
          {taskWorking && <p>请先停止任务再切换浏览器或清除任务数据。</p>}
          <div className="browser-preview__status-actions">
            <InlineButton type="button" disabled={busy || taskWorking} onClick={() => void pairBrowser()}>
              {extensionSource ? "重新生成连接地址" : "连接已登录浏览器"}
            </InlineButton>
            {status.extensionConnected && <InlineButton type="button" disabled={busy || taskWorking}
              onClick={() => void updateBrowser(async () => {
                await automationDisconnectBrowser(sessionId);
                return automationStatus(sessionId);
              }, "浏览器连接已断开。")}>断开浏览器连接</InlineButton>}
            {canUsePanel && browserSource !== "panel" && <InlineButton type="button" disabled={busy || taskWorking}
              onClick={() => void useTaskBrowser("panel")}>使用会话内置浏览器</InlineButton>}
            {canUseIsolated && browserSource !== "isolated" && <InlineButton type="button" disabled={busy || taskWorking}
              onClick={() => void useTaskBrowser("isolated")}>使用任务独立浏览器</InlineButton>}
            {(extensionSource || pairing) && !canUsePanel && !canUseIsolated
              && <InlineButton type="button" disabled={busy || taskWorking} onClick={() => void useTaskBrowser()}>使用任务浏览器</InlineButton>}
          </div>
          {pairing && !status.extensionConnected && <div className="browser-preview__pairing">
            <p>在 Chrome 或 Edge 的扩展管理页开启开发者模式，选择「加载已解压的扩展程序」，使用下方目录。</p>
            <code>{pairing.extensionPath}</code>
            {pairing.expired ? <p role="status">连接地址已过期，请重新生成连接地址，或使用任务浏览器。</p> : <>
              <p>在扩展中勾选允许访问的标签页，粘贴下方地址。地址五分钟内有效，仅用于当前任务。</p>
              <Input embedded className="browser-preview__input" readOnly aria-label="浏览器连接地址" value={pairing.endpoint} onFocus={event => event.currentTarget.select()} />
              <div className="browser-preview__status-actions">
                <InlineButton type="button" disabled={busy} onClick={() => void copyEndpoint()}>复制连接地址</InlineButton>
              </div>
            </>}
          </div>}
          <div className="browser-preview__task-access">
            <label>
              <input type="checkbox" checked={status.allowPrivateNetwork} disabled={busy}
                onChange={event => {
                  const allowed = event.currentTarget.checked;
                  void updateBrowser(() => automationSetPrivateNetwork(sessionId, allowed), "访问范围已更新。");
                }} />
              {extensionSource ? "允许导航到本机与内网页面" : "允许访问本机与内网"}
            </label>
            {extensionSource && <p>仅控制 Agent 主动打开的地址，页面自身的请求不受此开关限制。</p>}
            {browserSource === "panel" && <p>关闭后会断开并关闭本机与内网页面。打开本地预览时也可以只授权指定端口。</p>}
          </div>
          <div className="browser-preview__status-actions">
            <InlineButton type="button" disabled={busy || taskWorking || !status.browserHasData}
              onClick={confirmClear}>清除任务浏览器数据</InlineButton>
          </div>
          {extensionSource && <p>扩展的登录、缓存和下载文件在原浏览器中管理。</p>}
        </>}
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
    </div>
    {active && <AutomationApprovalCard automation={{ ...automation, approvals }} />}
    {dialog}
  </section>;
}
