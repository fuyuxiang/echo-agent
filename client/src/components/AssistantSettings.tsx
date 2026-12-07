import { useEffect, useState } from "react";
import { Button } from "./Button";
import { Select } from "./Select";
import { SettingsGroup } from "./SettingsSections";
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
      {form ? (
        <form className="assistant-settings" onSubmit={event => {
          event.preventDefault();
          void save(form);
        }}>
          <SettingsGroup title="对话偏好">
            <label className="settings-row settings-row--comfortable">
              <span className="settings-row__name">助理怎么称呼你</span>
              <input className="form-control assistant-settings__field" value={form.nickname} placeholder="你"
                data-settings-focus maxLength={40} disabled={saving} onChange={event => set("nickname", event.target.value)} />
            </label>
            <label className="settings-row settings-row--comfortable">
              <span className="settings-row__name">助理名称</span>
              <input className="form-control assistant-settings__field" value={form.name} placeholder="我的助理"
                maxLength={40} disabled={saving} onChange={event => set("name", event.target.value)} />
            </label>
            <label className="settings-row settings-row--comfortable">
              <span className="settings-row__name">回复风格</span>
              <Select className="form-control assistant-settings__field" value={form.style} disabled={saving}
                onChange={event => set("style", event.target.value as AssistantPreferences["style"])}>
                <option value="default">默认</option>
                <option value="concise">简洁</option>
                <option value="detailed">详细</option>
              </Select>
            </label>
            <label className="settings-row settings-row--comfortable">
              <span className="settings-row__name">长期指令</span>
              <textarea className="form-control assistant-settings__field" value={form.instructions}
                maxLength={4000} rows={3} disabled={saving} placeholder="例如，汇报进度时提供任务名称和更新时间"
                onChange={event => set("instructions", event.target.value)} />
            </label>
          </SettingsGroup>

          <SettingsGroup title="关注任务时的提醒">
            {([["desktopReminders", "桌面提醒"], ["weixinReminders", "微信提醒"]] as const).map(([key, label]) => (
              <label className="settings-row settings-row--comfortable" key={key}>
                <span className="settings-row__name">{label}</span>
                <span className="sk-toggle">
                  <input type="checkbox" role="switch" checked={form[key]} disabled={saving}
                    onChange={event => set(key, event.target.checked)} />
                  <span className="sk-toggle-track" aria-hidden="true"><span className="sk-toggle-thumb" /></span>
                </span>
              </label>
            ))}
            <div className="settings-row settings-row--comfortable">
              <div className="settings-row__label settings-row__label--stacked">
                <span className="settings-row__name">免打扰时段</span>
                <span className="settings-row__description">同时填写开始和结束时间，在这段时间暂停提醒。</span>
              </div>
              <div className="assistant-settings__field assistant-settings__hours">
                <label>开始<input className="form-control" type="time" aria-label="免打扰开始" value={form.quietStart}
                  disabled={saving} onChange={event => set("quietStart", event.target.value)} /></label>
                <label>结束<input className="form-control" type="time" aria-label="免打扰结束" value={form.quietEnd}
                  disabled={saving} onChange={event => set("quietEnd", event.target.value)} /></label>
              </div>
            </div>
          </SettingsGroup>

          <div>
            {error && <p className="settings-msg settings-msg--warn" role="alert">{error}</p>}
            {!firstUse && savedFeedback && <p className="settings-msg settings-msg--success" role="status">偏好已保存</p>}
            <div className="settings-group__footer">
              <Button disabled={saving} onClick={() => {
                if (firstUse) void save(defaultAssistantPreferences);
                else { setSavedFeedback(false); setForm({ ...defaultAssistantPreferences, configured: true }); }
              }}>{firstUse ? "使用默认设置" : "恢复默认值"}</Button>
              <Button type="submit" variant="primary" loading={saving}>{firstUse ? "保存并进入会话" : "保存"}</Button>
            </div>
          </div>
        </form>
      ) : error ? (
        <div className="settings-msg settings-msg--warn" role="alert">{error}{" "}
          <Button onClick={() => {
            setError("");
            setLoadAttempt(attempt => attempt + 1);
          }}>重试</Button>
        </div>
      ) : <p className="settings-empty-inline" role="status">正在读取助理设置…</p>}
    </div>
  );
}
