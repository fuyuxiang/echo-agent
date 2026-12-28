import { Switch } from "./ui/switch";
import { useRef, useState } from "react";
import { usePromptPredictionStore } from "@/stores/prompt-prediction-store";
import { Button } from "./Button";

export function PromptPredictionSettings() {
  const { enabled, model, save } = usePromptPredictionStore();
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  const update = (nextEnabled: boolean, nextModel: string) => {
    setError("");
    setFeedback("");
    if (!save({ enabled: nextEnabled, model: nextModel })) {
      setError("输入建议设置保存失败，请检查本地存储后重试");
    } else if (model && !nextModel) {
      setFeedback("已恢复自动选择建议模型。");
      toggle.current?.focus({ preventScroll: true });
    }
  };
  return <>
    <div className="settings-row settings-row--comfortable">
      <div className="settings-row__label settings-row__label--stacked">
        <span className="settings-row__name">显示输入建议</span>
        <span className="settings-row__description">回复后建议下一条消息，可能产生额外模型用量。</span>
      </div>
      <Switch ref={toggle} className="sk-toggle" aria-label="显示输入建议" checked={enabled}
        onCheckedChange={checked => update(checked, model)} />
    </div>
    {model && <div className="settings-row settings-row--comfortable" data-setting-id="prompt-prediction-model">
      <div className="settings-row__label settings-row__label--stacked">
        <span className="settings-row__name">已固定建议模型</span>
        <span className="settings-row__description">当前配置为「{model}」。建议停止出现时，可恢复自动选择。</span>
      </div>
      <Button size="compact" onClick={() => update(enabled, "")}>恢复自动选择建议模型</Button>
    </div>}
    {feedback && <p className="settings-msg settings-msg--success" role="status">{feedback}</p>}
    {error && <p className="settings-msg settings-msg--warn" role="alert">{error}</p>}
  </>;
}
