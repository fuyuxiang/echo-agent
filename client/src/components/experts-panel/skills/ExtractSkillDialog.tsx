import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { InlineButton, Button } from "@/components/Button";
import { useModalFocus } from "@/lib/use-modal-focus";
import { extractSkill, saveExtractedSkill, type ExtractedSkillDraft, type SkillExtractionSource } from "@/lib/skill-extraction";

const emptyDraft: ExtractedSkillDraft = { title: "", description: "", instructions: "" };
const errorMessage = (error: unknown) => String(error).replace(/^Error:\s*/, "");

export function ExtractSkillDialog({ source, modelId, onClose, onToast }: {
  source: SkillExtractionSource;
  modelId?: string;
  onClose: () => void;
  onToast?: (message: string) => void;
}) {
  const [draft, setDraft] = useState(emptyDraft);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<ReturnType<typeof extractSkill>>();
  const active = useRef(true);
  const saveInFlight = useRef(false);
  const dialog = useModalFocus<HTMLFormElement>(true, () => { if (!saving) onClose(); });

  useEffect(() => {
    let current = true;
    active.current = true;
    request.current ??= extractSkill(source, modelId);
    void request.current.then(result => {
      if (!current) return;
      if (result) setDraft(result);
      else setError("这次任务还没有足够的信息可提炼，可以手动填写技能。");
    }).catch(cause => {
      if (current) setError(`提炼失败：${errorMessage(cause)}`);
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; active.current = false; };
  }, [source, modelId]);

  const save = async () => {
    if (saveInFlight.current || loading || !draft.title.trim() || !draft.description.trim() || !draft.instructions.trim()) return;
    saveInFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const warning = await saveExtractedSkill(draft);
      if (!active.current) return;
      onToast?.(warning ? `已保存到「我的技能」。${warning}` : "已保存到「我的技能」");
      onClose();
    } catch (cause) {
      if (active.current) setError(errorMessage(cause));
    } finally {
      saveInFlight.current = false;
      if (active.current) setSaving(false);
    }
  };

  return createPortal(
    <div className="modal-overlay skill-extraction-overlay" onClick={event => {
      if (event.target === event.currentTarget && !saving) onClose();
    }}>
      <form className="sk-import skill-extraction" ref={dialog} tabIndex={-1}
        role="dialog" aria-modal="true" aria-labelledby="skill-extraction-title"
        onSubmit={event => { event.preventDefault(); void save(); }}>
        <header className="sk-import-head">
          <h2 id="skill-extraction-title">从任务提炼技能</h2>
          <InlineButton type="button" className="sk-import-close" disabled={saving} onClick={onClose} aria-label="关闭"><X size={18} /></InlineButton>
        </header>
        <div className="skill-extraction__body">
          {loading ? <p role="status">正在整理这次任务的做法…</p> : <>
            <label>技能名称
              <Input className="form-control" value={draft.title} required disabled={saving}
                onChange={event => setDraft({ ...draft, title: event.target.value })} />
            </label>
            <label>适用场景
              <Input className="form-control" value={draft.description} required disabled={saving}
                onChange={event => setDraft({ ...draft, description: event.target.value })} />
            </label>
            <label>技能指令
              <Textarea className="form-control" value={draft.instructions} required disabled={saving}
                rows={9} onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
            </label>
            {error && <p role="alert" className="skill-extraction__error">{error}</p>}
          </>}
        </div>
        <footer className="skill-extraction__footer">
          <Button disabled={saving} onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" loading={saving}
            disabled={loading || !draft.title.trim() || !draft.description.trim() || !draft.instructions.trim()}>保存到我的技能</Button>
        </footer>
      </form>
    </div>, document.body,
  );
}
