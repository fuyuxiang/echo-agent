import { useEffect, useState } from "react";
import { Button } from "./Button";
import {
  assistantPreferences, assistantSavePreferences, defaultAssistantPreferences,
  type AssistantPreferences,
} from "@/lib/assistant-client";
import { useSettingsDraft } from "@/lib/settings-drafts";
import { friendlyError } from "@/lib/error-format";

export function AssistantSettings({ onSaved, firstUse = false }: {
  onSaved?: (preferences: AssistantPreferences) => void;
  firstUse?: boolean;
}) {
  const [form, setForm] = useState<AssistantPreferences | null>(null);
  const [saved, setSaved] = useState<AssistantPreferences | null>(null);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [saving, setSaving] = useState(false);
  useSettingsDraft({ dirty: JSON.stringify(form) !== JSON.stringify(saved), busy: saving, label: "助理设置" });

  useEffect(() => {
    let alive = true;
    void assistantPreferences().then(value => {
      if (alive) { setSaved(value); setForm(value); }
    }).catch(error => {
      if (alive) setError(friendlyError(error));
    });
    return () => { alive = false; };
  }, [loadAttempt]);

  function set<K extends keyof AssistantPreferences>(key: K, value: AssistantPreferences[K]) {
    setSavedFeedback(false);
    setForm(previous => previous && { ...previous, [key]: value });
  }

  async function save(value: AssistantPreferences) {
    setSaving(true);
    setError("");
    try {
      const preferences = await assistantSavePreferences(value);
      setSaved(preferences);
      setForm(preferences);
      setSavedFeedback(true);
      onSaved?.(preferences);
    } catch (error) {
      setError(friendlyError(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div data-setting-id="assistant-personalization" tabIndex={-1}>
    {!form ? (error ? <div role="alert">{error} <Button type="button" onClick={() => {
      setError("");
      setLoadAttempt(attempt => attempt + 1);
    }}>重试</Button></div> : <p role="status">正在读取助理设置…</p>) : (
    <form className="assistant-settings" onSubmit={event => {
      event.preventDefault();
      void save(form);
    }}>
      <label>助理怎么称呼你<input value={form.nickname} placeholder="你"
        maxLength={40} onChange={event => set("nickname", event.target.value)} /></label>
      <label>助理名称<input value={form.name} placeholder="我的助理"
        maxLength={40} onChange={event => set("name", event.target.value)} /></label>
      <label>回复风格<select value={form.style} onChange={event => set("style", event.target.value as AssistantPreferences["style"])}>
        <option value="default">默认</option><option value="concise">简洁</option><option value="detailed">详细</option>
      </select></label>
      <label>长期指令<textarea value={form.instructions} onChange={event => set("instructions", event.target.value)}
        maxLength={4000} rows={4} placeholder="例如，汇报进度时提供任务名称和更新时间" /></label>
      <fieldset>
        <legend>关注任务时的提醒</legend>
        <label><input type="checkbox" checked={form.desktopReminders}
          onChange={event => set("desktopReminders", event.target.checked)} />桌面提醒</label>
        <label><input type="checkbox" checked={form.weixinReminders}
          onChange={event => set("weixinReminders", event.target.checked)} />微信提醒</label>
        <div className="assistant-settings__hours">
          <label>免打扰开始<input type="time" value={form.quietStart}
            onChange={event => set("quietStart", event.target.value)} /></label>
          <label>免打扰结束<input type="time" value={form.quietEnd}
            onChange={event => set("quietEnd", event.target.value)} /></label>
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {!firstUse && savedFeedback && <p role="status">偏好已保存</p>}
      <div className="assistant-settings__actions">
        <Button type="submit" disabled={saving}>{firstUse ? "保存并开始" : "保存"}</Button>
        <Button type="button" disabled={saving} onClick={() => {
          if (firstUse) void save(defaultAssistantPreferences);
          else { setSavedFeedback(false); setForm({ ...defaultAssistantPreferences, configured: true }); }
        }}>{firstUse ? "使用默认设置" : "恢复默认值"}</Button>
      </div>
    </form>
    )}
    </div>
  );
}
