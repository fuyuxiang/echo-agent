import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, X } from "lucide-react";
import {
  assistantPreferences, defaultAssistantPreferences, saveAssistantPreferences, type AssistantPreferences,
} from "@/lib/assistant-client";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { Button, IconButton } from "./Button";
import { Select } from "./Select";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import "./AssistantPreferencesDialog.css";

const styles = [["default", "默认"], ["concise", "简洁"], ["detailed", "详细"]] as const;

export function AssistantPreferencesDialog({ onClose, onSaved }: {
  onClose: () => void;
  onSaved: (preferences: AssistantPreferences) => void;
}) {
  const id = useId();
  const [original, setOriginal] = useState<AssistantPreferences>();
  const [draft, setDraft] = useState<AssistantPreferences>();
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { requestClose, closeDialog } = useUnsavedClose({
    dirty: JSON.stringify(draft) !== JSON.stringify(original), busy: saving, onClose,
  });
  const ref = useModalFocus<HTMLFormElement>(true, requestClose);

  useEffect(() => {
    let active = true;
    setError("");
    void assistantPreferences().then(preferences => {
      if (!active) return;
      setOriginal(preferences);
      setDraft(preferences);
    }).catch(cause => {
      if (active) setError(String(cause).replace(/^Error:\s*/, ""));
    });
    return () => { active = false; };
  }, [refresh]);

  const count = Array.from(draft?.instructions ?? "").length;
  const invalid = draft && (Array.from(draft.name).length > 40 || Array.from(draft.nickname).length > 40)
    ? "助手名称和称呼各不能超过 40 个字符。"
    : count > 4000 ? "长期指令不能超过 4000 个字符。" : "";
  const save = async () => {
    if (!original || !draft || invalid || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await saveAssistantPreferences(draft, original);
      if (ref.current) onSaved(saved);
    } catch (cause) {
      setError(String(cause).replace(/^Error:\s*/, ""));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(<>
    <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) requestClose(); }}>
      <form ref={ref} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}
        className="assistant-preferences" onSubmit={e => { e.preventDefault(); void save(); }}>
        <header>
          <h2 id={id}>编辑助手</h2>
          <IconButton label="关闭编辑助手" title="关闭" onClick={requestClose} disabled={saving}><X /></IconButton>
          <p>这些偏好在桌面和微信中共用，也可以直接告诉 Echo。</p>
        </header>
        {!draft ? error ? <div role="alert">{error} <Button onClick={() => setRefresh(n => n + 1)}>重试</Button></div>
          : <div role="status">正在读取助手偏好…</div>
          : <>
            <div className="assistant-preferences__fields">
              <div className="assistant-preferences__names">
                <label>助手名称
                  <Input className="form-control" value={draft.name} placeholder="Echo" disabled={saving}
                    onChange={e => setDraft({ ...draft, name: e.target.value })} />
                </label>
                <label>如何称呼我
                  <Input className="form-control" value={draft.nickname} placeholder="输入称呼" disabled={saving}
                    onChange={e => setDraft({ ...draft, nickname: e.target.value })} />
                </label>
              </div>
              <div className="assistant-preferences__field">
                <span id={id + "-style"}>回复风格</span>
                <div role="radiogroup" aria-labelledby={id + "-style"}>
                  {styles.map(([style, label]) => <label key={style}>
                    <input type="radio" name="style" value={style} checked={draft.style === style} disabled={saving}
                      onChange={() => setDraft({ ...draft, style })} />
                    <span>{label}</span>
                  </label>)}
                </div>
              </div>
              <div className="assistant-preferences__field">
                <label htmlFor={id + "-instructions"}>长期指令</label>
                <div className="assistant-preferences__instructions">
                  <Textarea embedded id={id + "-instructions"} value={draft.instructions} disabled={saving}
                    aria-describedby={id + "-count"} placeholder="例如，先说结论，再补充细节。"
                    onChange={e => setDraft({ ...draft, instructions: e.target.value })} />
                  <span id={id + "-count"}>{count} / 4000</span>
                </div>
              </div>
              <label>主动沟通
                <Select value={draft.proactive} disabled={saving}
                  onChange={e => setDraft({ ...draft, proactive: e.target.value as AssistantPreferences["proactive"] })}>
                  <option value="on">开启主动沟通</option>
                  <option value="followed">仅跟进我关注的事项</option>
                  <option value="off">关闭主动沟通</option>
                </Select>
              </label>
            </div>
            {(invalid || error) && <div role="alert">{invalid || error}</div>}
            <footer>
              <Button variant="ghost" disabled={saving} onClick={() => { setDraft(defaultAssistantPreferences); setError(""); }}>
                <RotateCcw />恢复默认
              </Button>
              <Button disabled={saving} onClick={requestClose}>取消</Button>
              <Button type="submit" variant="primary" loading={saving} disabled={!!invalid}>保存</Button>
            </footer>
          </>}
      </form>
    </div>
    {closeDialog}
  </>, document.body);
}
