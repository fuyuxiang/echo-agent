import { Button as MaiaButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { useRef, useState } from "react";
import { Keyboard, RotateCcw, Search, Trash2 } from "lucide-react";
import {
  captureKey, changeShortcut, formatShortcut, isSoloAlt, resetShortcuts,
  SHORTCUT_GROUPS, useKeyboardShortcuts, useShortcut, type ShortcutAction,
} from "@/lib/keyboard-shortcuts";
import { Button, IconButton } from "./Button";
import { SettingsSection } from "./SettingsSections";
import "@/styles/keyboard-shortcuts.css";

type Feedback = { text: string; error?: boolean };

function ShortcutRow({ action, label, recording, setRecording, report }: {
  action: ShortcutAction;
  label: string;
  recording: boolean;
  setRecording: (value: boolean) => void;
  report: (value: Feedback) => void;
}) {
  const binding = useShortcut(action);
  const heldAlt = useRef(false);
  const bindingRef = useRef<HTMLButtonElement>(null);
  const save = (next: string | null) => {
    const error = changeShortcut(action, next);
    report(error ? { text: error, error: true } : { text: `已${next ? "更新" : "清除"}「${label}」的快捷键。` });
    if (!error) setRecording(false);
    return !error;
  };
  const stop = () => { heldAlt.current = false; setRecording(false); };
  return (
    <li className="shortcut-editor__row">
      <span className="shortcut-editor__label">{label}</span>
      <MaiaButton variant="secondary" ref={bindingRef} type="button" className="settings-btn shortcut-editor__binding"
        aria-label={`设置${label}快捷键`} aria-pressed={recording}
        aria-describedby={recording ? "shortcut-capture-hint" : undefined}
        data-modal-transient={recording || undefined}
        onClick={() => { if (recording) stop(); else setRecording(true); }}
        onBlur={stop}
        onKeyDown={event => {
          if (!recording || event.key === "Tab") return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") { stop(); return; }
          const key = event.nativeEvent;
          if (key.repeat || key.isComposing || key.keyCode === 229) return;
          if (["Alt", "Control", "Meta", "Shift", "AltGraph"].includes(key.key)) {
            heldAlt.current = action === "voice" && isSoloAlt(key);
            return;
          }
          heldAlt.current = false;
          if (!key.getModifierState("AltGraph")) save(captureKey(key));
        }}
        onKeyUp={event => {
          if (!recording || !heldAlt.current || !isSoloAlt(event.nativeEvent)) return;
          heldAlt.current = false;
          event.preventDefault();
          event.stopPropagation();
          save("Alt");
        }}>
        {recording ? "请按快捷键…" : binding
          ? <>{binding === "Alt" && <span>长按</span>}<Kbd>{formatShortcut(binding)}</Kbd></>
          : "未设置"}
      </MaiaButton>
      <IconButton label={`清除${label}快捷键`} disabled={binding === null}
        onClick={() => { if (save(null)) bindingRef.current?.focus(); }}><Trash2 size={15} aria-hidden="true" /></IconButton>
    </li>
  );
}

export function KeyboardShortcutsPanel() {
  const shortcuts = useKeyboardShortcuts(state => state.shortcuts);
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const searchRef = useRef<HTMLInputElement>(null);
  const handleReset = () => {
    const error = resetShortcuts();
    setFeedback(error ? { text: error, error: true } : { text: "已恢复全部默认快捷键。" });
    if (!error) searchRef.current?.focus();
  };
  const term = query.trim().toLocaleLowerCase();
  const groups = SHORTCUT_GROUPS.map(group => ({
    title: group.title,
    actions: group.actions.filter(action => !term || action.label.toLocaleLowerCase().includes(term)),
  })).filter(group => group.actions.length > 0);
  return (
    <SettingsSection title="快捷键" desc="点击按键即可改绑，修改会自动保存在此设备。"
      actions={<Button size="compact" disabled={!Object.keys(shortcuts).length} onClick={handleReset}><RotateCcw size={15} aria-hidden="true" />全部恢复默认</Button>}>
      <div className="shortcut-editor" data-setting-id="shortcuts">
        <label className="shortcut-editor__search"><Search size={15} aria-hidden="true" />
          <Input ref={searchRef} type="search" className="form-control" aria-label="搜索快捷键" placeholder="按命令名称搜索"
            value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        {recording && <p id="shortcut-capture-hint" className="settings-hint" role="status">
          {recording === "voice" ? `可按组合键，或单按 ${formatShortcut("Alt")} 后松开。Esc 取消。` : "按要使用的组合键。Esc 取消。"}
        </p>}
        {feedback && <p className={`settings-msg settings-msg--${feedback.error ? "error" : "success"}`}
          role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
        {groups.map(group => (
          <section className="shortcut-editor__group" key={group.title}>
            <h3 className="settings-group__title"><Keyboard size={15} aria-hidden="true" />{group.title}</h3>
            <ul className="shortcut-editor__list">
              {group.actions.map(action => (
                <ShortcutRow key={action.id} action={action.id} label={action.label}
                  recording={recording === action.id}
                  setRecording={active => {
                    setRecording(active ? action.id : null);
                    if (active) setFeedback(undefined);
                  }} report={setFeedback} />
              ))}
            </ul>
          </section>
        ))}
        {!groups.length && <p role="status" className="settings-hint">没有找到匹配的命令。</p>}
      </div>
    </SettingsSection>
  );
}
