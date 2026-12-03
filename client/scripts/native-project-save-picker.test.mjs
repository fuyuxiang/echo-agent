import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmNativeProjectSave } from './lib/native-project-save-picker.mjs';

describe.skipIf(process.platform !== 'darwin')('native project download save scope', () => {
  let scope, run;
  beforeEach(() => {
    const home = mkdtempSync('/private/tmp/echo-native-review-project-save-');
    const cwd = join(home, 'workspaces/default');
    mkdirSync(join(home, 'workspaces'), { mode: 0o700 });
    mkdirSync(cwd, { mode: 0o700 });
    scope = { pid: 24680, home, cwd, filename: 'project-result.md' };
    run = vi.fn(() => JSON.stringify({ selected: true, pid: scope.pid, destination: join(cwd, scope.filename) }));
  });
  afterEach(() => rmSync(scope.home, { recursive: true, force: true }));

  it('binds the native Save result to the launched reviewer and the synthetic file path', () => {
    expect(confirmNativeProjectSave(scope, run)).toBe(true);
    expect(run.mock.calls[0][1].at(-1)).toContain('保存组织文档');
    expect(run.mock.calls[0][1].at(-1)).toContain(scope.cwd);
    run.mockReturnValueOnce(JSON.stringify({ selected: true, pid: scope.pid, destination: '/tmp/project-result.md' }));
    expect(() => confirmNativeProjectSave(scope, run)).toThrow('Unbound native Save result');
    run.mockReturnValueOnce(JSON.stringify({ selected: true, pid: scope.pid + 1, destination: join(scope.cwd, scope.filename) }));
    expect(() => confirmNativeProjectSave(scope, run)).toThrow('Unbound native Save result');
    run.mockReturnValueOnce(JSON.stringify({ waiting: true }));
    expect(confirmNativeProjectSave(scope, run)).toBe(false);
  });

  it('refuses a wrong directory, traversal names, symlinked workspaces and existing files before GUI actions', () => {
    for (const input of [{ ...scope, cwd: scope.home }, { ...scope, filename: '../report.md' }, { ...scope, pid: 0 }]) {
      expect(() => confirmNativeProjectSave(input, run)).toThrow();
    }
    writeFileSync(join(scope.cwd, scope.filename), 'previous content');
    expect(() => confirmNativeProjectSave(scope, run)).toThrow('Refusing to overwrite');
    rmSync(join(scope.cwd, scope.filename));
    symlinkSync(join(scope.home, 'outside-workspace.md'), join(scope.cwd, scope.filename));
    expect(() => confirmNativeProjectSave(scope, run)).toThrow('Refusing to overwrite');
    rmSync(scope.cwd, { recursive: true });
    symlinkSync(scope.home, scope.cwd);
    expect(() => confirmNativeProjectSave(scope, run)).toThrow('ordinary, private, and owned');
    expect(run).not.toHaveBeenCalled();
  });
});
