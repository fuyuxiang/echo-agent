import { MessageCircle, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { Button, IconButton } from "./Button";
import { WeixinChannelPanel } from "./WeixinChannelPanel";

export function AssistantWelcome({ name, status, onConnect }: {
  name: string;
  status?: string;
  onConnect?: () => void;
}) {
  return (
    <section className="assistant-introduction" aria-label="Echo 欢迎消息">
      <p>嗨，我是{name === "Echo" ? " Echo" : name}。{name === "Echo" ? "想给我取个名字吗？你也可以直接告诉我，今天想做什么。" : "今天想做什么？"}</p>
      {status ? <p role="status">{status}</p> : onConnect && <Button variant="ghost" size="compact" onClick={onConnect}>
        <MessageCircle size={16} aria-hidden="true" />连接微信，离开电脑也能接着聊
      </Button>}
    </section>
  );
}

const titles = {
  bind: "绑定微信",
  rebind: "重新绑定微信",
  activation: "微信已绑定",
  permissions: "微信设置",
};
export type AssistantWeixinMode = keyof typeof titles;

export function AssistantWeixinDialog({ mode, onClose, onConnected }: {
  mode: AssistantWeixinMode;
  onClose: () => void;
  onConnected: () => void;
}) {
  const focus = useModalFocus<HTMLDivElement>(true, onClose, undefined, () =>
    document.querySelector<HTMLElement>(".assistant-chat .echo-composer__input"));
  return (
    <div className="assistant-weixin-overlay" onClick={onClose}>
      <div ref={focus} role="dialog" aria-modal="true" aria-labelledby="assistant-weixin-title"
        tabIndex={-1} className={`assistant-weixin-dialog assistant-weixin-dialog--${mode}`} onClick={event => event.stopPropagation()}>
        <div className="assistant-weixin-dialog__header">
          <h2 id="assistant-weixin-title">{titles[mode]}</h2>
          <IconButton label="关闭微信连接" onClick={onClose} data-modal-initial-focus><X size={18} /></IconButton>
        </div>
        {mode === "activation" ? <>
          <div className="assistant-weixin-activation">
            <MessageCircle size={28} aria-hidden="true" />
            <strong>在微信给 ClawBot 发一条消息</strong>
            <p>试试问「我现在有哪些项目？」收到消息后，Echo 会自动更新连接状态。</p>
          </div>
          <div className="assistant-weixin-wait">
            <span role="status"><i className="assistant-weixin-dot" />等待首条微信消息</span>
            <Button variant="primary" onClick={onClose}>知道了</Button>
          </div>
        </> : mode === "permissions"
          ? <WeixinChannelPanel initialMode="permissions" onClose={onClose} />
          : <WeixinChannelPanel initialMode={mode} onConnected={onConnected} />}
      </div>
    </div>
  );
}
