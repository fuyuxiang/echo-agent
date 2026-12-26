import { readDurable, writeDurable, useStorageHealth } from "./durable-ui-state";
import { touchDraft } from "./draft-lifecycle";
const KEY = "echoagent.draft-attachments.v1";
type Drafts = Record<string, string[]>;
interface AttachmentEdit {
  visible: string[];
  added: Set<string>;
  removed: Set<string>;
}

// Retry edits against the latest readable storage, which may contain restored
// attachments from a different window or a different draft scope.
const unsaved = new Map<string, AttachmentEdit>();
function read(): Drafts | null {
  return readDurable<Drafts | null>(KEY, {}, (value): value is Drafts => !!value && typeof value === "object"
    && !Array.isArray(value) && Object.values(value).every((paths) => Array.isArray(paths)
      && paths.every((path) => typeof path === "string")), null);
}

function applyEdit(stored: string[], edit: AttachmentEdit): string[] {
  const merged = new Set(stored.filter((path) => !edit.removed.has(path)));
  for (const path of edit.added) merged.add(path);

  // Reorder the paths from this editor while retaining the position of paths
  // it never displayed.
  const ordered = [...new Set(edit.visible.filter((path) => merged.has(path)))];
  const visible = new Set(ordered);
  let index = 0;
  return [...merged].map((path) => visible.has(path) ? ordered[index++] : path);
}

export function draftAttachments(key: string): string[] {
  const data = read();
  const edit = unsaved.get(key);
  if (!data) return edit?.visible ?? [];
  const stored = data[key] ?? [];
  return edit ? applyEdit(stored, edit) : stored;
}

export function saveDraftAttachments(key: string, paths: string[], visibleBefore?: readonly string[]): boolean {
  const data = read();
  const pending = unsaved.get(key);
  const previous = visibleBefore ?? pending?.visible ?? data?.[key] ?? [];
  if (!unsaved.size && previous.length === paths.length && previous.every((path, index) => path === paths[index])) {
    return data !== null && !useStorageHealth.getState().errors[KEY];
  }

  const edit: AttachmentEdit = {
    visible: [...paths], added: new Set(pending?.added), removed: new Set(pending?.removed),
  };
  const oldPaths = new Set(previous);
  const nextPaths = new Set(paths);
  for (const path of previous) {
    if (nextPaths.has(path)) continue;
    edit.added.delete(path);
    edit.removed.add(path);
  }
  for (const path of paths) {
    if (oldPaths.has(path)) continue;
    edit.removed.delete(path);
    edit.added.add(path);
  }
  unsaved.set(key, edit);

  let saved = false;
  if (data) {
    for (const [scope, edit] of unsaved) {
      const merged = applyEdit(data[scope] ?? [], edit);
      if (merged.length) data[scope] = merged; else delete data[scope];
    }
    saved = writeDurable(KEY, data);
    if (saved) unsaved.clear();
  }
  touchDraft(key);
  return saved;
}
