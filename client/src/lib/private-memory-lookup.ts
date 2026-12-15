import { invoke } from "@tauri-apps/api/core";

export const privateMemoryInSharedProject = "共享项目会话无法查询私人记忆。请在个人会话中查询，或从记忆管理查看原文。";

export async function isPrivateMemoryLookup(text: string): Promise<boolean> {
  const candidate = /^\s*\/memory-get(?:\s|$)/u.test(text);
  return candidate && await invoke<boolean>("agent_is_private_memory_query", { text }) === true;
}
