import { runNativeTestProcess } from "./lib/native-test-process.mjs";

// Forward Cargo arguments so developers can run individual tests.
process.exitCode = await runNativeTestProcess("cargo", ["test", "--locked",
  "--manifest-path", "scripts/stability-check/Cargo.toml", ...process.argv.slice(2)]);
