import { fileURLToPath } from "node:url";
import { runNativeTestProcess } from "./lib/native-test-process.mjs";

const [reportFile, ...extra] = process.argv.slice(2);
if (!reportFile || extra.length) throw new Error("Usage: node scripts/test-frontend-ci.mjs <junit-report>");

const root = fileURLToPath(new URL("../", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
process.exitCode = await runNativeTestProcess(process.execPath, [
  vitest, "run", "--reporter=default", "--reporter=github-actions", "--reporter=junit",
  `--outputFile.junit=${reportFile}`,
], { cwd: root, failureTitle: "Frontend and script unit tests failed" });
