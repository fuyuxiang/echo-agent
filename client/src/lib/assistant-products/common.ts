import type { SettingsDirectTarget, SettingsSectionId } from "@/components/SettingsPanel";
import type catalog from "./catalog.json";

export interface Request {
  operation: keyof typeof catalog;
  projectId?: string;
  target?: string;
  resourceId?: string;
  memberId?: string;
  scopeId?: string;
  name?: string;
  text?: string;
  value?: string;
  day?: string;
  time?: string;
}
export interface Preview { title: string; detail: string; revision: string }
export interface ProductTicket {
  id: string;
  generation: number;
  request: Request;
  approved?: Preview;
  project?: {id: string; name: string};
  remote?: boolean;
  team?: boolean;
}
export interface Navigation {
  settings: (section: SettingsSectionId, target?: SettingsDirectTarget) => void;
  connect?: () => Promise<void>;
  deleteSession?: (sessionId: string, cwd: string) => Promise<void>;
  navigate: (label: string) => void;
}
export interface Outcome { result?: object; preview?: Preview }
export interface Change {
  title: string;
  detail: string;
  version: unknown;
  apply: () => Promise<{ message: string } & Record<string, unknown>>;
}
export type Plan = Change | {result: object};
export function check(value: unknown, message = "目标或权限已变化，请刷新后重新核对。"): asserts value {
  if (!value) throw Object.assign(new Error(message), { name: "AssistantError" });
}
export function need(value?: string): string {
  check(value?.trim(), "缺少必要参数，请先查询目标编号并核对内容。");
  return value!.trim();
}
export function choose<T extends string>(value: string | undefined, values: readonly T[]): T {
  check(value && values.some(v => v === value), "该操作的选项无效。");
  return value as T;
}
export async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}
