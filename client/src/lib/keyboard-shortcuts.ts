import { create } from "zustand";
import { readDurable, writeDurable } from "./durable-ui-state";
import { IS_MACOS, IS_WINDOWS } from "./platform";

export const SHORTCUT_GROUPS = [
  { title: "应用导航", actions: [
    { id: "newTask", label: "新建任务", key: "KeyN" },
    { id: "search", label: "搜索全部任务", key: "KeyK" },
    { id: "settings", label: "打开设置", key: "Comma" },
    { id: "sidebar", label: "切换侧栏", key: "KeyB" },
    { id: "find", label: "查找当前会话", key: "KeyF" },
  ] },
  { title: "消息输入", actions: [
    { id: "send", label: "发送消息", key: "Enter" },
    { id: "newline", label: "输入时换行", key: "Shift+Enter" },
    { id: "voice", label: "语音输入", key: "Alt" },
  ] },
] as const;

const [navigation, composer] = SHORTCUT_GROUPS;
const actions = [...navigation.actions, ...composer.actions];
export type ShortcutAction = typeof actions[number]["id"];
type Shortcuts = Partial<Record<ShortcutAction, string | null>>;
type Platform = "mac" | "windows" | "other";

const STORAGE_KEY = "echoagent.keyboardShortcuts";
const platform: Platform = IS_MACOS ? "mac" : IS_WINDOWS ? "windows" : "other";
const modifiers = ["Ctrl", "Alt", "Shift", "Meta"] as const;
const punctuation: Record<string, string> = {
  Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", Backquote: "`",
  BracketLeft: "[", BracketRight: "]", Backslash: "\\", Minus: "-", Equal: "=",
};
const navigationKeys = new Set<ShortcutAction>(navigation.actions.map(action => action.id));

function defaultShortcut(action: ShortcutAction, primary = platform === "mac" ? "Meta" : "Ctrl") {
  const key = actions.find(item => item.id === action)!.key;
  return navigationKeys.has(action) ? `${primary}+${key}` : key;
}

function validKey(code: string) {
  return /^(?:Key[A-Z]|Digit[0-9]|F(?:[2-9]|1[0-2])|Enter)$/.test(code)
    || Object.prototype.hasOwnProperty.call(punctuation, code);
}

function bindingProblem(action: ShortcutAction, value: string): string | undefined {
  if (value === "Alt") return action === "voice" ? undefined : "只有语音输入支持长按单独的 Option 或 Alt 键。";
  const parts = value.split("+");
  const key = parts.pop() ?? "";
  const canonical = modifiers.filter(modifier => parts.includes(modifier));
  if (!validKey(key) || canonical.join("+") !== parts.join("+")) return "请使用字母、数字、功能键或 Enter 等常用键。";
  const ctrl = parts.includes("Ctrl");
  const alt = parts.includes("Alt");
  const meta = parts.includes("Meta");
  if (!IS_MACOS && ctrl && alt) return "Ctrl + Alt 组合会与部分键盘的 AltGr 冲突，请用其他组合键。";
  const textEntry = !navigationKeys.has(action);
  if (!ctrl && !alt && !meta && !key.startsWith("F") && !(textEntry && key === "Enter")) {
    return "请加上 Ctrl、Command 或 Alt 等修饰键，以免影响正常输入。";
  }
  const reserved = ((ctrl || meta) && /^Key[ACVXYZ]$/.test(key))
    || (alt && key === "F4") || (meta && /^Key[HQMW]$/.test(key))
    || (IS_WINDOWS && meta);
  if (reserved) return "这个组合键用于系统或文本编辑，请选择其他快捷键。";
}

function optionsFor(shortcuts: Shortcuts, action: ShortcutAction) {
  const value = shortcuts[action];
  if (value === null) return [];
  if (value !== undefined) return [value];
  // Keep both historical modifiers for untouched application shortcuts.
  return navigationKeys.has(action) ? [defaultShortcut(action, "Meta"), defaultShortcut(action, "Ctrl")] : [defaultShortcut(action)];
}

function validShortcuts(value: unknown): value is Shortcuts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.some(([action, binding]) => !actions.some(item => item.id === action)
    || (binding !== null && (typeof binding !== "string" || binding.length > 48 || bindingProblem(action as ShortcutAction, binding))))) return false;
  const keys = actions.flatMap(action => optionsFor(value as Shortcuts, action.id));
  return new Set(keys).size === keys.length;
}

function save(shortcuts: Shortcuts) {
  if (!writeDurable(STORAGE_KEY, shortcuts)) return "保存失败，原有快捷键仍可使用。";
  useKeyboardShortcuts.setState({ shortcuts });
}

// Shift+F10 opens the text context menu, including in the native Windows editor.
const isTextMenuShortcut = (binding: string) => /(?:^|\+)Shift\+(?:Meta\+)?F10$/.test(binding);

function loadShortcuts(): Shortcuts {
  const saved = readDurable<Shortcuts>(STORAGE_KEY, {}, validShortcuts);
  // Restore only inaccessible bindings to their defaults. Retain other customizations.
  return Object.fromEntries(Object.entries(saved).filter(([, binding]) => !binding || !isTextMenuShortcut(binding)));
}

export const useKeyboardShortcuts = create<{ shortcuts: Shortcuts }>(() => ({
  shortcuts: loadShortcuts(),
}));

if (typeof window !== "undefined") window.addEventListener("storage", event => {
  if (event.key === STORAGE_KEY || event.key === null) {
    useKeyboardShortcuts.setState({ shortcuts: loadShortcuts() });
  }
});

export function changeShortcut(action: ShortcutAction, binding: string | null) {
  const { shortcuts } = useKeyboardShortcuts.getState();
  if (binding !== null) {
    const error = bindingProblem(action, binding);
    if (error) return error;
    if (isTextMenuShortcut(binding)) return "这个组合键用于打开文本编辑菜单，请选择其他快捷键。";
    const conflict = actions.find(item => item.id !== action && optionsFor(shortcuts, item.id).includes(binding));
    if (conflict) return `已用于「${conflict.label}」，请先清除或更改该快捷键。`;
  }
  return save({ ...shortcuts, [action]: binding });
}

export function resetShortcuts() {
  return save({});
}

export function useShortcut(action: ShortcutAction): string | null {
  return useKeyboardShortcuts(state => {
    const binding = state.shortcuts[action];
    return binding === undefined ? defaultShortcut(action) : binding;
  });
}

export function captureKey(event: KeyboardEvent): string {
  let code = event.code;
  if (!code || code === "Unidentified") {
    if (/^[a-z]$/i.test(event.key)) code = `Key${event.key.toUpperCase()}`;
    else if (/^[0-9]$/.test(event.key)) code = `Digit${event.key}`;
    else code = Object.keys(punctuation).find(key => punctuation[key] === event.key) ?? event.key;
  }
  if (code === "NumpadEnter") code = "Enter";
  const held = [event.ctrlKey, event.altKey, event.shiftKey, event.metaKey];
  return [...modifiers.filter((_, index) => held[index]), code].join("+");
}

export function isSoloAlt(event: KeyboardEvent): boolean {
  return (event.key === "Alt" || event.code === "AltLeft" || event.code === "AltRight")
    && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.getModifierState?.("AltGraph")
    && !(IS_WINDOWS && event.code === "AltRight");
}

export function matchesShortcut(action: ShortcutAction, event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState?.("AltGraph")) return false;
  const matches = optionsFor(useKeyboardShortcuts.getState().shortcuts, action);
  return matches.includes(captureKey(event));
}

function keyName(code: string, target: Platform) {
  if (target === "mac") {
    const symbols: Record<string, string> = { Meta: "⌘", Alt: "⌥", Ctrl: "⌃", Shift: "⇧", Enter: "↩" };
    if (Object.prototype.hasOwnProperty.call(symbols, code)) return symbols[code];
  }
  if (code === "Meta" && target === "windows") return "Win";
  return punctuation[code] ?? code.replace(/^(?:Key|Digit)/, "");
}

export function formatShortcut(binding: string, target = platform) {
  return binding.split("+").map(code => keyName(code, target)).join(target === "mac" ? "" : "+");
}

export function ariaShortcut(binding: string) {
  return binding.split("+").map(code => code === "Ctrl" ? "Control" : keyName(code, "other")).join("+");
}

export function shortcutHint(label: string, binding: string | null) {
  return binding ? `${label}（${formatShortcut(binding)}）` : label;
}
