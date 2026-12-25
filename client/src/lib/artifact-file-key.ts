const WINDOWS_ROOT = /^(?:[a-z]:[/\\]|\\\\[^\\/]+[/\\]|\/\/\?\/)/i;
const EXTENDED_FILE_ROOT = /^[/\\]{2}\?[/\\](?:[a-z]:[/\\]|UNC[/\\][^/\\]+[/\\][^/\\]+)/i;

export function isWindowsArtifactPath(path: string): boolean {
  return WINDOWS_ROOT.test(path) || /^\/\/[^/\\]+[/\\][^/\\]+/.test(path);
}

/** Preserve filesystem semantics; a lexical key must never resolve parent segments. */
export function artifactFilePath(path: string, cwd?: string): string {
  if (/^(?:[/\\]|[A-Za-z]:|~\/)/.test(path) || !cwd) {
    return EXTENDED_FILE_ROOT.test(path) ? path.replaceAll("/", "\\") : path;
  }
  if (WINDOWS_ROOT.test(cwd)) {
    const root = cwd.replaceAll("/", "\\").replace(/\\$/, "");
    return `${root}\\${path.replaceAll("/", "\\").replace(/^\.\\/, "")}`;
  }
  return `${cwd.replace(/[/\\]$/, "")}/${path.replace(/^\.\//, "")}`;
}

/** Lexical identity only. This never resolves symlinks, reads files or grants access. */
export function artifactFileKey(path: string, cwd?: string): string {
  let value = path.replace(/\\/g, "/");
  const absolute = (input: string) => /^(?:\/|[A-Za-z]:\/|~\/)/.test(input);
  // Drive-relative paths depend on a drive's own working directory. Do not guess it.
  if (/^[A-Za-z]:[^/]/.test(value)) return value;
  if (!absolute(value) && cwd && absolute(cwd.replace(/\\/g, "/"))) {
    value = artifactFilePath(path, cwd).replace(/\\/g, "/");
  }
  // Ordinary Win32 paths trim trailing spaces and dots and recognize DOS
  // devices. Only deduplicate extended aliases where those rules agree.
  const extendedDisk = /^\/\/\?\/([a-z]:\/)(.*)$/i.exec(value);
  const extendedUnc = /^\/\/\?\/UNC\/([^/]+\/[^/]+)(?:\/(.*))?$/i.exec(value);
  if (extendedDisk || extendedUnc) {
    const ordinaryPath = extendedDisk ? extendedDisk[1] + extendedDisk[2] : `//${[extendedUnc![1], extendedUnc![2]].filter(Boolean).join("/")}`;
    const tail = ordinaryPath.slice(extendedDisk ? 3 : 2);
    const safe = !tail || tail.split("/").every(segment => segment && !/[. ]$|[:<>"|?*\x00-\x1f]/.test(segment)
      && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?: *\.|$)/i.test(segment));
    if (safe) value = ordinaryPath;
  }
  const prefix = value.startsWith("//") ? "//"
    : value.match(/^[A-Za-z]:\//)?.[0].toUpperCase()
      ?? (value.startsWith("/") ? "/" : value.startsWith("~/") ? "~/" : "");
  const segments: string[] = [];
  for (const segment of value.slice(prefix.length).split("/")) {
    if (!segment || segment === ".") continue;
    // link/../file may name a different file from file. Only native identity
    // resolution can establish that two paths containing .. are equivalent.
    segments.push(segment);
  }
  return prefix + segments.join("/") || ".";
}

/** Identify Runtime's sessions/<encoded-cwd>/<session-id>/plan.md storage layout. */
export function sessionPlanOwner(path: string, cwd?: string): string | undefined {
  if (!/[/\\]plan\.md$/i.test(path)) return;
  const key = artifactFileKey(path, cwd);
  if (!/^(?:\/|[a-z]:\/|~\/)/i.test(key)) return;
  const normalized = isWindowsArtifactPath(key) ? key.toLowerCase() : key;
  const match = normalized.match(/\/sessions\/([^/]+)\/([a-fA-F\d]{8}(?:-[a-fA-F\d]{4}){3}-[a-fA-F\d]{12})\/plan\.md$/);
  if (!match) return;
  // The workspace directory is URL-encoded on disk, or slugged with a hash
  // for long paths. The app's data home can be relocated.
  if (/^(?:%2f|%5c|[a-z]%3a(?:%5c|%2f))/i.test(match[1]) || /^[a-z0-9-]{1,40}-[a-f\d]{16}$/i.test(match[1])) {
    return match[2].toLowerCase();
  }
}
