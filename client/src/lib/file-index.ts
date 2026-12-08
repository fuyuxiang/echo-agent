/**
 * Bounded recursive file index for file mentions.
 *
 * `list_dir` is non-recursive, so the mention picker builds its own index. The walk is
 * breadth-first and capped on both entries and depth: a large workspace must not stall
 * the mention picker, and a partial index that appears immediately is more useful than
 * a complete one that arrives late.
 */

import { listDirForIndex } from "@/lib/agent-client";
import { relativeToWorkspace } from "./windows-path";

const MAX_FILES = 20_000;
const MAX_DEPTH = 12;
const IGNORED = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".venv",
  "venv",
  "__pycache__",
  ".gradle",
  ".idea",
  ".vscode",
  "vendor",
]);

export interface FileIndexResult {
  /** Workspace-relative, forward-slashed paths. */
  paths: string[];
  /** True when a cap stopped the walk before it finished. */
  truncated: boolean;
  /** True when a directory or directory entry could not be read. */
  unreadable: boolean;
}

export function fileIndexNotice({ truncated, unreadable }: Pick<FileIndexResult, "truncated" | "unreadable">): string | undefined {
  if (truncated && unreadable) return "部分目录或文件无法读取，且已达到搜索上限。";
  if (unreadable) return "部分目录或文件无法读取。";
  if (truncated) return "已达到搜索上限，部分目录或文件未搜索。";
}

/**
 * Walk the workspace and collect file paths.
 *
 * `onProgress` is called as batches arrive so the mention picker can render a usable
 * list while the rest of the tree is still being read. `signal` lets a workspace
 * switch abandon an in-flight walk.
 */
export async function buildFileIndex(
  root: string,
  options: {
    onProgress?: (paths: string[]) => void;
    signal?: { aborted: boolean };
  } = {},
): Promise<FileIndexResult> {
  if (!root) return { paths: [], truncated: false, unreadable: false };

  const paths: string[] = [];
  let truncated = false;
  let unreadable = false;
  let queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];

  while (queue.length > 0) {
    if (options.signal?.aborted) break;
    if (paths.length >= MAX_FILES) {
      truncated = true;
      break;
    }

    const next: Array<{ path: string; depth: number }> = [];
    // Read one depth level per round so progress arrives in useful chunks.
    for (const entry of queue) {
      if (options.signal?.aborted) break;
      if (paths.length >= MAX_FILES) {
        truncated = true;
        break;
      }
      let listing;
      try {
        listing = await listDirForIndex(entry.path, root);
      } catch (error) {
        // Allow a partial index when only a nested directory is unreadable.
        if (options.signal?.aborted) break;
        if (entry.depth === 0) throw error;
        unreadable = true;
        continue;
      }
      if (options.signal?.aborted) break;
      truncated ||= listing.truncated;
      unreadable ||= listing.unreadable;
      for (const child of listing.entries) {
        const relativePath = relativeToWorkspace(root, child.path);
        if (!relativePath) continue;
        if (child.kind === "directory") {
          if (IGNORED.has(child.name) || child.name.startsWith(".")) continue;
          if (entry.depth < MAX_DEPTH) next.push({ path: child.path, depth: entry.depth + 1 });
          else truncated = true;
          continue;
        }
        if (child.kind !== "file") continue;
        if (paths.length >= MAX_FILES) {
          truncated = true;
          break;
        }
        paths.push(relativePath);
      }
    }

    if (paths.length > 0) options.onProgress?.([...paths]);
    queue = next;
  }

  paths.sort();
  return { paths, truncated, unreadable };
}
