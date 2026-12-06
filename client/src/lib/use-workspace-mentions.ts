import { useEffect, useState } from "react";

import { buildFileIndex } from "@/lib/file-index";
import { isTauriAvailable } from "@/lib/tauri-kb-reader";

export interface WorkspaceMentions {
  filePaths: string[];
  loading: boolean;
}

const EMPTY_MENTIONS: WorkspaceMentions = { filePaths: [], loading: false };
const LOADING_MENTIONS: WorkspaceMentions = { filePaths: [], loading: true };

/**
 * Load the bounded workspace candidates shared by every Composer surface.
 * Results are abandoned on cwd changes so a slow repository never leaks its
 * paths into the next workspace.
 */
export function useWorkspaceMentions(cwd?: string, enabled = true): WorkspaceMentions {
  const root = enabled && isTauriAvailable() ? cwd?.trim() : undefined;
  const [index, setIndex] = useState<{ root: string; mentions: WorkspaceMentions }>();

  useEffect(() => {
    if (!root) {
      setIndex(undefined);
      return;
    }
    const signal = { aborted: false };
    setIndex({ root, mentions: LOADING_MENTIONS });

    void buildFileIndex(root, {
      signal,
      onProgress: (filePaths) => {
        if (!signal.aborted) setIndex({ root, mentions: { filePaths, loading: true } });
      },
    }).then(({ paths: filePaths }) => {
      if (!signal.aborted) setIndex({ root, mentions: { filePaths, loading: false } });
    }).catch(() => {
      if (!signal.aborted) {
        setIndex((current) => ({
          root,
          mentions: { filePaths: current?.mentions.filePaths ?? [], loading: false },
        }));
      }
    });

    return () => { signal.aborted = true; };
  }, [root]);

  if (!root) return EMPTY_MENTIONS;
  return index?.root === root ? index.mentions : LOADING_MENTIONS;
}
