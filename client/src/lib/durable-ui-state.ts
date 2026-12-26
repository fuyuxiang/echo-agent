import { create } from "zustand";

interface StorageHealth { errors: Record<string, string> }
export const useStorageHealth = create<StorageHealth>(() => ({ errors: {} }));
const unreadable = new Set<string>();

function problem(key: string, error: unknown) {
  useStorageHealth.setState((state) => ({ errors: { ...state.errors, [key]: String(error) } }));
}

function clearProblem(key: string) {
  if (!useStorageHealth.getState().errors[key]) return;
  useStorageHealth.setState((state) => {
    const errors = { ...state.errors };
    delete errors[key];
    return { errors };
  });
}

/** Invalid data is retained for recovery; a failed read never authorizes overwrite. */
export function readDurable<T>(
  key: string, fallback: T, validate: (value: unknown) => value is T, unavailable = fallback,
): T {
  try {
    if (typeof localStorage === "undefined") return unavailable;
    const raw = localStorage.getItem(key);
    let data = fallback;
    if (raw !== null) {
      const envelope = JSON.parse(raw);
      if (envelope.version !== 1 || !validate(envelope.data)) throw new Error("保存的数据格式无法读取，请先导出备份");
      data = envelope.data;
    }
    if (unreadable.delete(key)) clearProblem(key);
    return data;
  } catch (error) {
    unreadable.add(key);
    problem(key, error);
    return unavailable;
  }
}

export function writeDurable(key: string, data: unknown): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    if (unreadable.has(key)) throw new Error("原有数据不可读，已保留原始内容；请先备份并恢复数据");
    localStorage.setItem(key, JSON.stringify({ version: 1, data }));
    clearProblem(key);
    return true;
  } catch (error) { problem(key, error); return false; }
}

export function isStringMap(value: unknown): value is Record<string, string> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((item) => typeof item === "string");
}
