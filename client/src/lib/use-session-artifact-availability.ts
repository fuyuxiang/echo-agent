import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import type { SessionArtifact } from "./session-artifacts";
import { isTauriAvailable } from "./tauri-kb-reader";

function needsPathCheck(artifact: SessionArtifact): boolean {
  return !artifact.restoredCopy && artifact.kind !== "observed_output" && artifact.kind !== "document_export";
}

/** A historical write only proves that the file existed at the time. */
export function useSessionArtifactAvailability(
  artifacts: SessionArtifact[],
  owner: string | undefined,
  cwd: string | undefined,
  settled: boolean,
) {
  const native = Boolean(owner && cwd && isTauriAvailable());
  const pathsKey = useMemo(() => JSON.stringify([...new Set(
    artifacts.filter(needsPathCheck).map(artifact => artifact.path),
  )]), [artifacts]);
  const [result, setResult] = useState<{ owner: string | undefined; paths: Map<string, boolean> }>();

  useEffect(() => {
    if (!native || !settled) return;
    const paths: string[] = JSON.parse(pathsKey);
    if (!paths.length) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      const checked = new Map<string, boolean>();
      for (let start = 0; start < paths.length && request === generation; start += 16) {
        await Promise.all(paths.slice(start, start + 16).map(async path => {
          try {
            const stat = await invoke<{ exists: boolean; kind: string }>("path_stat", { path, cwd });
            checked.set(path, stat?.exists !== false && (stat?.exists !== true || stat.kind === "file"));
          } catch {
            // An authorization failure or an offline workspace does not prove deletion.
            checked.set(path, true);
          }
        }));
      }
      if (request === generation) setResult({ owner, paths: checked });
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { ++generation; window.removeEventListener("focus", refresh); };
  }, [native, settled, pathsKey, owner, cwd]);

  return useMemo(() => {
    const paths = result?.owner === owner ? result?.paths : undefined;
    const missingArtifactIds = new Set<string>();
    const available = native ? artifacts.filter(artifact => {
      if (!needsPathCheck(artifact)) return true;
      const exists = paths?.get(artifact.path);
      if (exists === false) missingArtifactIds.add(artifact.id);
      return exists === true;
    }) : artifacts;
    return { artifacts: available, missingArtifactIds };
  }, [artifacts, native, owner, result]);
}
