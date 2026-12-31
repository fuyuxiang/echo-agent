import { execFileSync } from "node:child_process";
import { assertSupportedNodeVersion } from "./node-runtime-version.mjs";
import { projectRoot, verifyOfficeResources } from "./lib/office-resources.mjs";

assertSupportedNodeVersion();
const run = (...args) => execFileSync(process.execPath, args, { cwd: projectRoot, stdio: "inherit" });
try {
  verifyOfficeResources();
} catch (error) {
  console.log(`Preparing Office test prerequisites for Node ${process.versions.node} / ${process.arch}: ${error.message}`);
  run("scripts/stage-office-node.mjs");
  run("scripts/build-office-worker.mjs");
}
run("scripts/stage-office-node.mjs", "--check");
