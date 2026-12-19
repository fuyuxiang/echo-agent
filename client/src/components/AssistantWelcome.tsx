import { MessageCircle, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { Button, IconButton } from "./Button";
import { WeixinChannelPanel } from "./WeixinChannelPanel";

export function AssistantWelcome({ name, connected, onConnect }: {
  name: string;
  connected: boolean;
  onConnect: () => void;
}) {
  return (
    <section className="assistant-introduction" aria-label="Echo 欢迎消息">
      <p>嗨，我是{name === "Echo" ? " Echo" : name}。{name === "Echo" ? "想给我取个名字吗？你也可以直接告诉我，今天想做什么。" : "今天想做什么？"}</p>
      {!connected && <Button variant="ghost" size="compact" onClick={onConnect}>
        <MessageCircle size={16} aria-hidden="true" />连接微信，离开电脑也能接着聊
      </Button>}
    </section>
  );
}

export function AssistantWeixinDialog({ mode, onClose }: {
  mode: "manage" | "bind" | "rebind" | "disconnect";
  onClose: () => void;
}) {
  const focus = useModalFocus<HTMLDivElement>(true, onClose);
  return (
    <div className="assistant-weixin-overlay" onClick={onClose}>
      <div ref={focus} role="dialog" aria-modal="true" aria-labelledby="assistant-weixin-title"
        tabIndex={-1} className="assistant-weixin-dialog" onClick={event => event.stopPropagation()}>
        <div className="assistant-weixin-dialog__header">
          <h2 id="assistant-weixin-title">在微信继续 Echo 对话</h2>
          <IconButton label="关闭微信连接" onClick={onClose} data-modal-initial-focus><X size={18} /></IconButton>
        </div>
        <p className="assistant-weixin-dialog__description">
          离开 Echo 聊天窗口后，新消息可以发到微信。微信里的对话也会保存在 Echo 中。收发时 Echo 需在电脑上运行。
        </p>
        <WeixinChannelPanel initialMode={mode} />
      </div>
    </div>
  );
}
