// Entry files hidden by the macOS fallback review and required by every bundle.
export function runtimePathFor(platform = process.platform) {
  return platform === "win32" ? "node/node.exe" : "node/bin/node";
}

export function officeEntries(platform = process.platform) {
  return [
    runtimePathFor(platform),
    "node/LICENSE", "worker.mjs", "reader.mjs", "fonts/NotoSansCJKsc-Regular.otf",
  ];
}
