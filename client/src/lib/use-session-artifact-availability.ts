import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { ARTIFACT_PREVIEWED_EVENT, isUnauthorizedPathError } from "./artifact-access";
import type { SessionArtifact } from "./session-artifacts";
import { isTauriAvailable } from "./tauri-kb-reader";

function needsPathCheck(artifact: SessionArtifact): boolean {
  return !artifact.restoredCopy && artifact.kind !== "observed_output" && artifact.kind !== "document_export";
}

type Availability = "available" | "missing" | "unauthorized" | "unknown";

async function checkPath(path: string, cwd?: string): Promise<Availability> {
  try {
    const stat = await invoke<{ exists: boolean; kind: string }>("path_stat", { path, cwd });
    if (stat?.exists === false || stat?.kind === "directory" || stat?.kind === "other") return "missing";
    return stat?.exists === true && stat.kind === "file" ? "available" : "unknown";
  } catch (error) {
    return isUnauthorizedPathError(error) ? "unauthorized" : "unknown";
  }
}

/** A historical write only proves that the file existed at the time. */
export function useSessionArtifactAvailability(
  artifacts: SessionArtifact[],
  owner: string | undefined,
  cwd: string | undefined,
  ready: boolean,
  settled: boolean,
  hiddenArtifactIds: ReadonlySet<string>,
) {
  const native = Boolean(owner && cwd && isTauriAvailable());
  // Recheck a previously missing path when a completed tool writes it again.
  const pathsKey = useMemo(() => JSON.stringify([...new Map(
    artifacts.filter(needsPathCheck).map(artifact => [artifact.path, artifact.producedAt]),
  )]), [artifacts]);
  const [result, setResult] = useState<{ owner: string | undefined; paths: Map<string, Availability> }>();

  useEffect(() => {
    if (!native || !ready) return;
    const paths = (JSON.parse(pathsKey) as [string, number | null][]).map(([path]) => path);
    if (!paths.length) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      const checked = new Map<string, Availability>();
      for (let start = 0; start < paths.length && request === generation; start += 16) {
        await Promise.all(paths.slice(start, start + 16).map(async path => {
          checked.set(path, await checkPath(path, cwd));
        }));
      }
      if (request === generation) setResult({ owner, paths: checked });
    };
    void refresh();
    // The picker can return after the window focus event. Recheck the actual
    // native state after a successful retry instead of trusting an event path.
    const onPreview = (event: Event) => {
      if (paths.includes((event as CustomEvent<string>).detail)) void refresh();
    };
    window.addEventListener(ARTIFACT_PREVIEWED_EVENT, onPreview);
    if (settled) window.addEventListener("focus", refresh);
    return () => {
      ++generation;
      window.removeEventListener("focus", refresh);
      window.removeEventListener(ARTIFACT_PREVIEWED_EVENT, onPreview);
    };
  }, [native, ready, settled, pathsKey, owner, cwd]);

  return useMemo(() => {
    const paths = result?.owner === owner ? result?.paths : undefined;
    const missingArtifactIds = new Set<string>();
    const suppressedArtifactIds = new Set(hiddenArtifactIds);
    const available: SessionArtifact[] = [];
    for (const artifact of artifacts) {
      const state = native && needsPathCheck(artifact) ? paths?.get(artifact.path) : "available";
      if (state === "available") available.push(artifact);
      else if (state === "missing") missingArtifactIds.add(artifact.id);
      else if (state === "unauthorized" || state === "unknown") {
        // An explicit handoff still needs an entry point for the native picker
        // or a retry. A transient failure must never delete a saved tab.
        if (artifact.explicitOutput) available.push({ ...artifact, previewIssue: state });
        else if (state === "unauthorized") suppressedArtifactIds.add(artifact.id);
      }
    }
    return { artifacts: available, missingArtifactIds, suppressedArtifactIds };
  }, [artifacts, native, owner, result, hiddenArtifactIds]);
}
