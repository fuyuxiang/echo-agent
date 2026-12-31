import { atTokenAtCursor } from "./at-commands";
import type { ProjectChatAuthor, ProjectChatComposition, ProjectChatDraft } from "./project-conversation";

type SelectedMention = ProjectChatComposition["mentions"][number];
const prefix = /[\s([{，。？！、:：,；;]/u;

export function projectAtToken(text: string, cursor: number) {
  const start = text.lastIndexOf("@", cursor - 1);
  if (start === -1 || (start > 0 && !prefix.test(text[start - 1]))) return null;
  const token = atTokenAtCursor(text.slice(start), cursor - start);
  return token && { ...token, start, end: cursor };
}

export function moveMentions(mentions: SelectedMention[], before: string, after: string) {
  if (!mentions.length || before === after) return mentions;
  let start = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  let end = before.length;
  let afterEnd = after.length;
  while (start < end && start < afterEnd && before[end - 1] === after[afterEnd - 1]) {
    end--;
    afterEnd--;
  }
  const delta = after.length - before.length;
  return mentions.flatMap(mention => {
    if (mention.end <= start) return [mention];
    if (mention.start >= end) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
    return [];
  });
}

/** A chosen identity must never be silently replaced by a namesake after a roster change. */
export function resolveProjectMentions(text: string, members: ProjectChatAuthor[], selected: SelectedMention[]) {
  const ranges: SelectedMention[] = [];
  if (!text.includes("@")) return { ids: [], ranges };
  const groups = new Map<string, ProjectChatAuthor[]>();
  for (const member of members) {
    if (!member.name.trim()) continue;
    const name = member.name.toLocaleLowerCase();
    const group = groups.get(name) ?? [];
    group.push(member);
    groups.set(name, group);
  }
  for (const mention of selected) {
    const name = text.slice(mention.start + 1, mention.end).toLocaleLowerCase();
    if (!groups.get(name)?.some(member => member.id === mention.id)) {
      throw new Error("已提及的成员或专家已不可用，请移除标记后重新选择。");
    }
  }
  // Match complete display names, including spaces, without compiling a regex
  // with the entire team directory on every keystroke.
  for (const match of text.matchAll(/@/gu)) {
    const start = match.index!;
    if (start > 0 && !prefix.test(text[start - 1])) continue;
    const chosen = selected.find(mention => mention.start === start);
    if (chosen) {
      ranges.push(chosen);
      continue;
    }
    const body = text.slice(start + 1).toLocaleLowerCase();
    let longest = "";
    for (const name of groups.keys()) {
      if (name.length <= longest.length || !body.startsWith(name)) continue;
      const rest = body.slice(name.length);
      if (!rest || /^[\s)\]}.!?，。？！、:：,；;]/u.test(rest)
          || (name === "echo" && /^\p{Script=Han}/u.test(rest))) longest = name;
    }
    if (!longest) continue;
    const candidates = groups.get(longest)!;
    if (candidates.length > 1) throw new Error("「" + candidates[0].name + "」有重名，请用提及菜单选择具体成员。");
    ranges.push({ id: candidates[0].id, start, end: start + 1 + longest.length });
  }
  return { ids: [...new Set(ranges.map(mention => mention.id))], ranges };
}

/** Only the user's own explicit planning request can open a proposal. */
export function isProjectPlanningRequest({ text, mentionIds, collaborate }: ProjectChatDraft) {
  if (collaborate || /(?:不要|不用|无需|别|暂不|不必|是否|如何|怎么|能否).{0,16}(?:任务|计划|待办|分工)/u.test(text)) return false;
  if (!mentionIds.includes("echo")) {
    return !mentionIds.length && /(?:^|[。！？\s])请(?:帮我|帮我们)?(?:整理|提取|生成|安排)(?:一下)?(?:任务分工|执行计划|会议待办)[。！\s]*$/u.test(text);
  }
  return /(?:提取|列出|整理|拆解|生成|拆分|分配|分解|安排|创建|分派|制定|规划|分成|转成|转为|梳理|拟定).{0,18}(?:待办|任务|工作计划|执行计划|分工)|(?:任务|工作)(?:怎么分配|分工|分配给)/u.test(text);
}
