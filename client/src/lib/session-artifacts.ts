import type { ChatMessage, ToolCallView } from "@/stores/session-store";
import type { DiffContent } from "@/lib/types";
import { isOfficeCreateTool, officeReceiptFromToolCall } from "@/lib/document-export";
import { artifactFileKey, artifactFilePath, isWindowsArtifactPath, sessionPlanOwner } from "./artifact-file-key";
import { relativeToWorkspace } from "./windows-path";

/** A file produced by a successful tool call in the current transcript. */
export interface SessionArtifact {
  id: string;
  path: string;
  /** Tool kind that last produced this path (edit / export / …). */
  kind: string;
  /** Last tool call title. */
  title: string;
  toolCallId: string;
  status: ToolCallView["status"];
  /** Set only by the output-aware collector; absent on legacy catalog rows. */
  verifiedOutput?: true;
  /** A declared or linked output. Display intent only, never a filesystem grant. */
  explicitOutput?: true;
  previewIssue?: "unauthorized" | "unknown";
  /** Native provenance, independent from a file's current existence. */
  outputSource?: "receipt" | "observation";
  /** Display-only observation or a changed/deleted file. */
  pendingVerification?: true;
  /** A user-selected backup copy that can be opened independently of the original workspace. */
  restoredCopy?: true;
  /** Exact native receipt path; lexical display identity is never an authority. */
  authorizationPath?: string;
  /** Native export time or tool completion time, in Unix milliseconds. */
  producedAt?: number;
  promptId?: string;
  size?: number;
  removed?: boolean;
}

/** Use only the part below the project root when the project itself lives in TEMP. */
export function isTemporaryWorkFile(item: SessionArtifact, cwd?: string): boolean {
  if (item.explicitOutput || item.restoredCopy || item.kind === "document_export" || item.kind === "observed_output") return false;
  const path = artifactFileKey(item.path, cwd);
  const relative = cwd ? relativeToWorkspace(artifactFileKey(cwd), path) : null;
  return /(?:^|\/)\.?(?:tmp|temp)\//i.test(relative ?? path)
    || (relative === null && /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\//.test(path));
}

/** File types eligible for the automatic delivery cards in completed replies. */
export function listSessionDeliverables(artifacts: readonly SessionArtifact[], explicitOutputs: ReadonlySet<string>, cwd?: string): SessionArtifact[] {
  const root = cwd?.replace(/\\/g, "/").replace(/\/$/, "");
  return artifacts.filter(item => {
    if (item.pendingVerification || item.status !== "completed" || sessionPlanOwner(item.path, cwd)) return false;
    if (item.restoredCopy || explicitOutputs.has(item.id)) return true;
    const path = item.path.replace(/\\/g, "/");
    const localPath = root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path.split("/").pop() ?? path;
    return !/(?:^|\/)(?:\.git|\.echoagent|\.codex|\.cache|node_modules|logs?|tmp|temp)(?:\/|$)/i.test(localPath)
      && /\.(?:docx?|odt|xlsx?|ods|pptx?|odp|pdf|md|txt|rtf|csv|tsv|html?|png|jpe?g|webp|gif|svg|zip|mp[34]|wav)$/i.test(path);
  });
}

export function linkedArtifactKeys(reply: ChatMessage, cwd?: string): Set<string> {
  const keys = new Set<string>();
  for (const part of reply.parts) {
    if (part.kind !== "text") continue;
    for (const match of part.text.matchAll(/\]\(<?([^)>\n]+)>?\)/g)) {
      try {
        // file:///C:/... and a native C:\... write have the same display key.
        const target = decodeURIComponent(match[1].replace(/^file:\/\//i, "")).replace(/^\/(?=[a-z]:[/\\])/i, "");
        keys.add(artifactFileKey(target, cwd));
      } catch { /* Ignore malformed link destinations. */ }
    }
  }
  return keys;
}

function explicitOutputKeys(messages: readonly ChatMessage[], cwd?: string): Set<string> {
  const declarations = new Map<string, string[]>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.kind !== "tool_call") continue;
      const tool = part.toolCall;
      const input = tool.rawInput;
      if (tool.status !== "completed" || tool.mcpError || tool.failureCode
        || !["todo_write", "plan"].includes(tool.toolName ?? tool.kind)
        || !input || typeof input !== "object" || !("expectedOutputs" in input)) continue;
      if (Array.isArray(input.expectedOutputs)) {
        declarations.set(message.promptId ?? message.id, input.expectedOutputs.filter((path): path is string => typeof path === "string"));
      }
    }
  }

  const declared = new Set([...declarations.values()].flat().map(path => artifactFileKey(path, cwd)));
  // Older turns may share files in the reply without a structured delivery list.
  for (const message of messages) {
    if (message.role !== "assistant" || !message.complete || declarations.has(message.promptId ?? message.id)) continue;
    for (const key of linkedArtifactKeys(message, cwd)) declared.add(key);
  }
  return declared;
}

/** Only promote an available output when the task identifies it as a handoff. */
export function listSessionSummaryDeliverables(artifacts: readonly SessionArtifact[], messages?: readonly ChatMessage[], cwd?: string): SessionArtifact[] {
  const explicit = messages && explicitOutputKeys(messages, cwd);
  return artifacts.filter(item => item.status === "completed" && !item.pendingVerification && !item.removed && (
    item.restoredCopy || item.kind === "document_export" || item.kind === "observed_output"
    || item.explicitOutput || explicit?.has(item.id)
  )).sort((a, b) => (b.producedAt ?? 0) - (a.producedAt ?? 0));
}

export function collectSessionArtifacts(messages: ChatMessage[], cwd?: string, catalog: SessionArtifact[] = []): SessionArtifact[] {
  return collectSessionOutputs(messages, cwd, catalog).artifacts;
}

/**
 * Collect unique output files from completed tool calls in the transcript.
 *
 * A path merely appearing in a Read/Open/Search input is not proof that the
 * task produced it. Treating every path-shaped argument as an output was the
 * source of configuration files and source inputs leaking into “Artifacts”.
 * We therefore trust structured diffs first, and only inspect path arguments
 * for tools whose kind/title explicitly describes a write-like operation.
 */
export function collectSessionOutputs(messages: ChatMessage[], cwd?: string, catalog: SessionArtifact[] = [], sessionId?: string) {
  const byPath = new Map(mergeSessionArtifacts(catalog, cwd).map(item => [item.id, item]));

  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const part of msg.parts) {
      if (part.kind !== "tool_call") continue;
      const tc = part.toolCall;
      if (tc.status !== "completed" || tc.mcpError || tc.failureCode) continue;
      const producedAt = tc.completedAt ?? (msg.replayed ? undefined : msg.completedAt ?? msg.startedAt);
      // Replayed legacy tools can lack timestamps. They must not erase a
      // durable manual export whose later position cannot be disproved.
      const supersedes = (key: string) => {
        const previous = byPath.get(key);
        return !previous?.producedAt || (producedAt !== undefined && producedAt >= previous.producedAt);
      };
      if (isDeletionTool(tc)) {
        for (const path of extractSourcePaths(tc, cwd, ["Delete", "Remove", "Unlink"])) {
          const key = artifactFileKey(path, cwd);
          if (supersedes(key)) byPath.delete(key);
        }
        continue;
      }
      if (isMoveTool(tc)) {
        for (const path of extractSourcePaths(tc, cwd)) {
          const key = artifactFileKey(path, cwd);
          if (supersedes(key)) byPath.delete(key);
        }
      }
      for (const path of extractPathsFromToolCall(tc, cwd)) {
        const key = artifactFileKey(path, cwd);
        if (!supersedes(key)) continue;
        const previous = byPath.get(key);
        const receipt = tc.officeReceipt && officeReceiptFromToolCall(tc);
        // Office completion can follow the native export by a few milliseconds.
        // Keep its exact authorization path only for the very same file version.
        if (receipt && previous?.kind === "document_export" && previous.toolCallId === "document-export:" + receipt.sha256) {
          byPath.set(key, { ...previous, promptId: msg.promptId ?? previous.promptId, size: receipt.byteSize });
          continue;
        }
        byPath.set(key, {
          ...(previous?.restoredCopy ? { restoredCopy: true } : {}),
          id: key,
          path: artifactFilePath(path, cwd),
          kind: tc.kind,
          title: tc.title,
          toolCallId: tc.toolCallId,
          promptId: msg.promptId,
          ...(receipt && { size: receipt.byteSize, explicitOutput: true }),
          status: tc.status,
          verifiedOutput: true,
          producedAt,
        });
      }
    }
  }

  for (const item of catalog) {
    if (item.kind !== "observed_output" || (item.pendingVerification && !(item.outputSource === "receipt" && item.removed))) continue;
    const key = artifactFileKey(item.path, cwd);
    const old = byPath.get(key);
    if (old?.restoredCopy) continue;
    if (item.removed) {
      // A deleted file invalidates the previous receipt too. A later manual
      // export can replace an obsolete observation of the same path.
      if (!item.size || old?.kind !== "document_export" || (old.producedAt ?? 0) < (item.producedAt ?? 0)) {
        byPath.delete(key);
      }
    } else if (old?.kind === "document_export" && old.path === item.path) {
      byPath.set(key, { ...old, promptId: item.promptId, size: item.size });
    } else {
      byPath.set(key, { ...item, id: key });
    }
  }
  const artifacts: SessionArtifact[] = [];
  const hiddenArtifactIds = new Set<string>();
  const explicit = byPath.size ? explicitOutputKeys(messages, cwd) : undefined;
  let hasSessionPlan = false;
  for (const item of byPath.values()) {
    const planOwner = sessionPlanOwner(item.path, cwd);
    if (planOwner) {
      if (planOwner === sessionId?.toLowerCase()) hasSessionPlan = true;
      continue;
    }
    const output = explicit?.has(item.id) ? { ...item, explicitOutput: true as const } : item;
    if (isTemporaryWorkFile(output, cwd)) hiddenArtifactIds.add(item.id);
    else artifacts.push(output);
  }
  return { artifacts, hasSessionPlan, hiddenArtifactIds };
}

function extractPathsFromToolCall(tc: ToolCallView, cwd?: string): string[] {
  const out = new Map<string, string>();
  const add = (path: string) => {
    const key = artifactFileKey(path, cwd);
    if (!out.has(key)) out.set(key, path);
  };

  // The bundled Office tool returns a structured receipt after the native
  // worker has validated and committed the file. Its input has no path.
  if (isOfficeCreateTool(tc)) {
    const receipt = officeReceiptFromToolCall(tc);
    if (receipt && looksLikePath(receipt.path, cwd)) add(receipt.path);
    return [...out.values()];
  }

  // A declared read/delete operation is never a viewable output, even if a
  // buggy provider happens to attach diff-shaped diagnostic content.
  if (isNonArtifactTool(tc)) return [];

  for (const c of tc.content) {
    if (c.type === "diff") {
      const d = c as DiffContent;
      if (d.diff?.path && looksLikePath(d.diff.path, cwd)) add(d.diff.path);
    }
  }

  // Diffs are semantic proof of a write. For all other fields, be
  // conservative: shell/read/search tools often carry paths but do not expose
  // a reliable machine-readable output manifest.
  if (isCommandTool(tc.kind)) return [...out.values()];
  if (!isOutputProducingTool(tc)) return [...out.values()];

  // Write-like tool inputs may carry their destination in one of these fields.
  if (tc.rawInput && typeof tc.rawInput === "object") {
    const o = tc.rawInput as Record<string, unknown>;
    const destinationKeys = isTransferTool(tc)
      ? ["target", "destination", "dest", "to", "new_path", "newPath", "output", "output_path", "outputPath"]
      : [
        "path", "file", "file_path", "filepath", "target", "filename",
        "destination", "dest", "to", "output", "output_path", "outputPath",
      ];
    for (const key of destinationKeys) {
      const v = o[key];
      if (typeof v === "string" && looksLikePath(v, cwd)) add(v);
    }
    // Explicit output arrays are safe; generic `files`/`paths` arrays are
    // commonly source inputs and must not be promoted to artifacts.
    for (const key of ["outputs", "output_paths", "generated_files"]) {
      const v = o[key];
      if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === "string" && looksLikePath(item, cwd)) add(item);
        }
      }
    }
  }

  // Last-resort compatibility for runtimes that put a write destination only
  // in the human title (for example: Write `C:\work\report.md`).
  if (out.size === 0) {
    const m = extractTitlePath(tc.title, [
      "Write", "Edit", "Create", "Save", "Export", "Generate", "Download", "Apply[_ -]?Patch",
    ]);
    if (m?.[1]) {
      const candidate = cleanTitlePath(m[1]);
      if (looksLikePath(candidate, cwd)) add(candidate);
    }
  }

  return [...out.values()];
}

const READ_ONLY_TOOL = /(?:^|[_\s-])(read|open|view|list|search|find|grep|glob|stat|inspect|browse)(?:$|[_\s-])/i;
const DELETE_TOOL = /(?:^|[_\s-])(delete|remove|unlink)(?:$|[_\s-])/i;
const OUTPUT_TOOL = /(?:^|[_\s-])(write|edit|create|save|export|generate|copy|move|rename|download|apply[_\s-]?patch)(?:$|[_\s-])/i;
const COMMAND_TOOL = /(?:^|[_\s-])(run[_\s-]?terminal[_\s-]?command|terminal|shell|bash|exec|command)(?:$|[_\s-])/i;
const DIRECTORY_TOOL = /(?:^|[_\s-])(mkdir|make[_\s-]?dir|create[_\s-]?(?:dir|directory|folder))(?:$|[_\s-])/i;

/** Whether non-diff path arguments are destinations rather than inputs. */
function isOutputProducingTool(tc: ToolCallView): boolean {
  const kind = tc.kind.trim();
  const titleAction = tc.title.trim().split(/\s+/, 1)[0] ?? "";
  return OUTPUT_TOOL.test(kind) || OUTPUT_TOOL.test(titleAction);
}

function isNonArtifactTool(tc: ToolCallView): boolean {
  const kind = tc.kind.trim();
  const titleAction = tc.title.trim().split(/\s+/, 1)[0] ?? "";
  return READ_ONLY_TOOL.test(kind)
    || READ_ONLY_TOOL.test(titleAction)
    || DELETE_TOOL.test(kind)
    || DELETE_TOOL.test(titleAction)
    || DIRECTORY_TOOL.test(kind)
    || /^(?:create|make)\s+(?:directory|folder)\b/i.test(tc.title.trim());
}

function isCommandTool(kind: string): boolean {
  return COMMAND_TOOL.test(kind.trim());
}

function isDeletionTool(tc: ToolCallView): boolean {
  const kind = tc.kind.trim();
  const titleAction = tc.title.trim().split(/\s+/, 1)[0] ?? "";
  return DELETE_TOOL.test(kind) || DELETE_TOOL.test(titleAction);
}

function isMoveTool(tc: ToolCallView): boolean {
  return /(?:^|[_\s-])(move|rename)(?:$|[_\s-])/i.test(tc.kind)
    || /^(?:move|rename)$/i.test(tc.title.trim().split(/\s+/, 1)[0] ?? "");
}

function isTransferTool(tc: ToolCallView): boolean {
  return /(?:^|[_\s-])(copy|move|rename)(?:$|[_\s-])/i.test(tc.kind)
    || /^(?:copy|move|rename)$/i.test(tc.title.trim().split(/\s+/, 1)[0] ?? "");
}

function extractSourcePaths(tc: ToolCallView, cwd?: string, titleActions: string[] = []): string[] {
  const paths = new Set<string>();
  if (tc.rawInput && typeof tc.rawInput === "object") {
    const input = tc.rawInput as Record<string, unknown>;
    for (const key of ["path", "file", "file_path", "filepath", "source", "src", "from"]) {
      const value = input[key];
      if (typeof value === "string" && looksLikePath(value, cwd)) paths.add(value);
    }
    for (const key of ["paths", "files", "sources"]) {
      const value = input[key];
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (typeof item === "string" && looksLikePath(item, cwd)) paths.add(item);
      }
    }
  }
  const titlePath = extractTitlePath(tc.title, titleActions);
  if (titlePath?.[1]) {
    const candidate = cleanTitlePath(titlePath[1]);
    if (looksLikePath(candidate, cwd)) paths.add(candidate);
  }
  return [...paths];
}

function extractTitlePath(title: string, actions: string[]): RegExpMatchArray | null {
  if (actions.length === 0) return null;
  const action = `(?:${actions.join("|")})`;
  const quote = "[`'\"]";
  const quotedValue = "([^`'\"]+)";
  return title.match(new RegExp(`${action}\\s+${quote}${quotedValue}${quote}`, "i"))
    ?? title.match(new RegExp(`${action}\\s+([A-Za-z]:\\\\\\S+|/\\S+|~/\\S+|\\S+\\.[A-Za-z0-9]{1,16})(?:\\s|$)`, "i"));
}

function cleanTitlePath(path: string): string {
  return path.trim().replace(/[),.;:]+$/, "");
}

/** Catalog and transcript outputs share the same identity, including tab IDs. */
export function mergeSessionArtifacts(items: SessionArtifact[], cwd?: string): SessionArtifact[] {
  const byPath = new Map<string, SessionArtifact>();
  for (const item of items) {
    if (item.pendingVerification) continue;
    const key = artifactFileKey(item.path, cwd);
    const previous = byPath.get(key);
    const latest = previous && (previous.producedAt ?? 0) > (item.producedAt ?? 0) ? previous : item;
    byPath.set(key, { ...latest, id: key, path: artifactFilePath(latest.path, cwd),
      ...(item.restoredCopy || previous?.restoredCopy ? { restoredCopy: true } : {}),
      ...(latest.kind === "document_export" ? { authorizationPath: latest.authorizationPath ?? latest.path } : {}) });
  }
  return [...byPath.values()];
}

function looksLikePath(s: string, cwd?: string): boolean {
  if (!s || s.length < 2 || s.length > 32_767 || s.includes("\n")) return false;
  const resolved = artifactFilePath(s, cwd);
  if (isWindowsArtifactPath(resolved) ? resolved.length > 32_767 : s.length > 512) return false;
  // Windows drive, UNC, unix absolute, home, or relative with extension/slash
  return (
    /^[A-Za-z]:[\\/]/.test(s) ||
    s.startsWith("\\\\") ||
    s.startsWith("/") ||
    s.startsWith("~/") ||
    /[\\/]/.test(s) ||
    /\.[A-Za-z0-9]{1,8}$/.test(s)
  );
}

/** Find a tool call by id across the transcript. */
export function findToolCall(
  messages: ChatMessage[],
  toolCallId: string,
): ToolCallView | undefined {
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.kind === "tool_call" && part.toolCall.toolCallId === toolCallId) {
        return part.toolCall;
      }
    }
  }
  return undefined;
}
