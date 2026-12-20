import { MessageCircle, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { Button, IconButton } from "./Button";
import { WeixinChannelPanel } from "./WeixinChannelPanel";

export function AssistantWelcome({ name, connected, onConnect }: {
  name: string;
  connected: boolean;
  onConnect?: () => void;
}) {
  return (
    <section className="assistant-introduction" aria-label="Echo 欢迎消息">
      <p>嗨，我是{name === "Echo" ? " Echo" : name}。{name === "Echo" ? "想给我取个名字吗？你也可以直接告诉我，今天想做什么。" : "今天想做什么？"}</p>
      {connected ? <p role="status">微信已连接</p> : onConnect ? <Button variant="ghost" size="compact" onClick={onConnect}>
        <MessageCircle size={16} aria-hidden="true" />连接微信，离开电脑也能接着聊
      </Button> : <p>连接微信，离开电脑也能接着聊</p>}
    </section>
  );
}

export function AssistantWeixinDialog({ mode, onClose, onConnected }: {
  mode: "bind" | "rebind";
  onClose: () => void;
  onConnected: () => void;
}) {
  const focus = useModalFocus<HTMLDivElement>(true, onClose, undefined, () =>
    document.querySelector<HTMLElement>(".assistant-chat .echo-composer__input"));
  return (
    <div className="assistant-weixin-overlay" onClick={onClose}>
      <div ref={focus} role="dialog" aria-modal="true" aria-labelledby="assistant-weixin-title"
        tabIndex={-1} className="assistant-weixin-dialog" onClick={event => event.stopPropagation()}>
        <div className="assistant-weixin-dialog__header">
          <h2 id="assistant-weixin-title">{mode === "rebind" ? "重新绑定微信" : "在微信继续 Echo 对话"}</h2>
          <IconButton label="关闭微信连接" onClick={onClose} data-modal-initial-focus><X size={18} /></IconButton>
        </div>
        <WeixinChannelPanel initialMode={mode} onConnected={onConnected} />
      </div>
    </div>
  );
}
