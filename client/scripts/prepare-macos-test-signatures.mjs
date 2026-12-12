// macOS Cargo test executables can be very large and unsigned. Retain all
// test assertions/deadlines; sign only this workspace's own compiled harnesses.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export function ownedTestExecutables(messages, workspace, targetDirectory, expectedTargets) {
  const inside = (root, file) => {
    const rel = relative(root, file);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  const paths = new Set();
  const targetKey = target => JSON.stringify([target.name, target.src_path]);
  const expected = expectedTargets && new Map(expectedTargets.map(target => [targetKey(target), target.name]));
  const discovered = new Set();
  for (const message of messages) {
    if (message.reason !== 'compiler-artifact' || !message.executable) continue;
    // Cargo also emits the ordinary application needed by integration tests.
    // It is not a test harness and must never be signed by this helper.
    if (message.profile?.test !== true) continue;
    assert(inside(workspace, message.target?.src_path ?? ''), 'Refuse another workspace');
    assert(inside(targetDirectory, message.executable), 'Refuse output outside Cargo target');
    const executableName = basename(message.executable);
    const testHash = /^echoagent-([a-f0-9]{16})(?:\.exe)?$/.exec(executableName)?.[1];
    const outputDirectory = dirname(message.executable);
    const hashDirectory = dirname(outputDirectory);
    const crateDirectory = dirname(hashDirectory);
    // Cargo's newer layout places harnesses beside their build output rather
    // than deps/. Require the exact crate and matching hash in both positions.
    const harnessDirectory = basename(outputDirectory) === 'deps'
      || (basename(outputDirectory) === 'out'
        && basename(hashDirectory) === testHash
        && basename(crateDirectory) === 'echoagent'
        && basename(dirname(crateDirectory)) === 'build');
    const binaryTest = message.target.kind?.includes('bin')
      && message.target.name === 'echoagent'
      && message.target.src_path === resolve(workspace, 'src/main.rs')
      && harnessDirectory && Boolean(testHash);
    assert(message.target.kind?.some(kind => ['lib', 'rlib', 'staticlib', 'cdylib', 'test'].includes(kind)) || binaryTest,
      `Refuse application binary: ${JSON.stringify({ name: message.target.name, kind: message.target.kind, src: message.target.src_path, executable: message.executable })}`);
    if (expected) {
      const key = targetKey(message.target);
      assert(expected.has(key), `Unexpected Cargo test target: ${message.target.name}`);
      discovered.add(key);
    }
    paths.add(message.executable);
  }
  if (expected) {
    const missing = [...expected].filter(([key]) => !discovered.has(key)).map(([, name]) => name);
    assert(missing.length === 0, `Missing Cargo test target(s): ${missing.join(', ')}`);
  }
  assert(paths.size > 0, 'Cargo emitted no test executables');
  return [...paths];
}

export function compileDesktopTestHarnesses(env = process.env) {
  const workspace = realpathSync(resolve('src-tauri'));
  const metadata = spawnSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1',
    '--manifest-path', 'src-tauri/Cargo.toml'], { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(metadata.status, 0, metadata.stderr || 'Cargo metadata failed');
  const { packages, target_directory: targetPath } = JSON.parse(metadata.stdout);
  const host = packages.find(pkg => pkg.manifest_path === resolve(workspace, 'Cargo.toml'));
  assert(host, 'Desktop package absent from Cargo metadata');
  const defaultFeatures = new Set(host.features.default ? ['default'] : []);
  for (const feature of defaultFeatures) {
    for (const dependency of host.features[feature] ?? []) defaultFeatures.add(dependency);
  }
  const expected = host.targets.filter(target => target.test
    && target.kind.some(kind => ['lib', 'rlib', 'staticlib', 'cdylib', 'bin', 'test'].includes(kind))
    && (target['required-features'] ?? []).every(feature => defaultFeatures.has(feature)));
  assert(expected.some(target => target.name === 'echoagent_lib'), 'Missing desktop library test target');
  const build = spawnSync('cargo', ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
    '--lib', '--tests', '-j', '2', '--no-run', '--message-format=json'],
  // Keep artifact JSON private to this parser while showing compilation and
  // lock-wait progress immediately, including during long cold builds.
  { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  const diagnostics = [];
  if (build.status !== 0) {
    for (const line of (build.stdout ?? '').split('\n').filter(Boolean)) {
      try {
        const message = JSON.parse(line);
        if (message.reason === 'compiler-message' && message.message?.rendered) {
          process.stderr.write(message.message.rendered);
          diagnostics.push(message.message.rendered);
        }
      } catch { /* Cargo may emit an unstructured diagnostic on failure. */ }
    }
  }
  assert.equal(build.status, 0, `Test compilation failed\n${build.error?.message ?? diagnostics.join('\n').slice(-2400)}`);
  // A fresh checkout has no target directory until Cargo creates it.
  const target = realpathSync(targetPath);
  const messages = build.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
  return ownedTestExecutables(messages, workspace, target, expected);
}

export function prepareMacosTestSignatures(env = process.env) {
  if (process.platform !== 'darwin') return { signed: [], platform: process.platform };
  const artifacts = compileDesktopTestHarnesses(env);
  // Validate every path before mutating any artifact. Cargo supplies the paths;
  // neither caller arguments nor a directory glob can select another binary.
  for (const path of artifacts) {
    const stat = lstatSync(path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid(), 'Unowned or symbolic artifact');
    assert.equal(realpathSync(path), path, 'Noncanonical artifact');
  }
  for (const path of artifacts) {
    const signed = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', path],
      { env, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    assert.equal(signed.status, 0, signed.stderr || 'Local test signing failed');
    const verified = spawnSync('/usr/bin/codesign', ['--verify', path], { env, encoding: 'utf8' });
    assert.equal(verified.status, 0, verified.stderr || 'Local test signature invalid');
  }
  return { signed: artifacts, platform: process.platform, localAdHocOnly: true };
}
if (import.meta.main) {
  assert.equal(process.argv.length, 2, 'No arbitrary signing paths are accepted');
  console.log(JSON.stringify(prepareMacosTestSignatures()));
}
