// Organization resource pages use persistent navigation and a compact account bar.
// Keep the existing entry point on the current behavioral and visual checks.
process.argv.push("--extended");
await import("./validate-organization-workspace-ui.mjs");
