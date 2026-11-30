import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cliInvocation, requiresNodeReExec, resolveCliEntry, shouldRunCliInProcess } from './cli';

describe('desktop cli entry', () => {
  it('switches to CLI mode only when the first argument names a command', () => {
    expect(
      cliInvocation(['/opt/tuffcode/Tuffcode', 'connect', '--host', 'http://peer:4310'], true),
    ).toEqual(['connect', '--host', 'http://peer:4310']);
    expect(cliInvocation(['/opt/tuffcode/Tuffcode', 'serve', '--port', '4310'], true)).toEqual([
      'serve',
      '--port',
      '4310',
    ]);
  });

  it('ignores Electron switches, the app path, and a normal launch', () => {
    expect(cliInvocation(['/opt/tuffcode/Tuffcode', '--no-sandbox'], true)).toBeUndefined();
    expect(cliInvocation(['/opt/tuffcode/Tuffcode'], true)).toBeUndefined();
    expect(cliInvocation(['/usr/bin/electron', '.', '--inspect=9229'], false)).toBeUndefined();
    expect(
      cliInvocation(['/usr/bin/electron', '/repo/out/main/main.js', 'connect'], false),
    ).toEqual(['connect']);
    expect(
      cliInvocation(['/usr/bin/electron', '--no-sandbox', '.', 'serve', '--port', '4310'], false),
    ).toEqual(['serve', '--port', '4310']);
    expect(cliInvocation(['/opt/tuffcode/Tuffcode', '--no-sandbox', 'connect'], true)).toEqual([
      'connect',
    ]);
  });

  it('resolves the CLI bundle next to the packaged server bundle', () => {
    const resourcesPath = join('C:', 'resources');
    const appPath = join('C:', 'repo', 'apps', 'desktop');

    expect(resolveCliEntry({ packaged: true, resourcesPath, appPath })).toBe(
      join(resourcesPath, 'server', 'cli.js'),
    );
    expect(resolveCliEntry({ packaged: false, resourcesPath: join('C:', 'unused'), appPath })).toBe(
      resolve(appPath, '../../packages/server/dist/cli.js'),
    );
    expect(
      resolveCliEntry({
        envEntry: ' /tmp/cli.js ',
        packaged: true,
        resourcesPath,
        appPath,
      }),
    ).toBe(resolve('/tmp/cli.js'));
  });

  it('keeps serve out of Electron and connect out of a displayless Linux process', () => {
    expect(shouldRunCliInProcess('serve', 'win32', {})).toBe(false);
    expect(shouldRunCliInProcess('serve', 'linux', { DISPLAY: ':0' })).toBe(false);
    expect(shouldRunCliInProcess('connect', 'win32', {})).toBe(true);
    expect(shouldRunCliInProcess('connect', 'darwin', {})).toBe(true);
    expect(shouldRunCliInProcess('connect', 'linux', { DISPLAY: ':0' })).toBe(true);
    expect(shouldRunCliInProcess('connect', 'linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(shouldRunCliInProcess('connect', 'linux', {})).toBe(false);
    expect(shouldRunCliInProcess('connect', 'linux', { DISPLAY: '' })).toBe(false);
    expect(shouldRunCliInProcess(undefined, 'linux', {})).toBe(false);
  });

  it('re-execs as Node only on a displayless Linux host', () => {
    expect(requiresNodeReExec('linux', {})).toBe(true);
    expect(requiresNodeReExec('linux', { DISPLAY: '' })).toBe(true);
    expect(requiresNodeReExec('linux', { DISPLAY: ':0' })).toBe(false);
    expect(requiresNodeReExec('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(requiresNodeReExec('win32', {})).toBe(false);
    expect(requiresNodeReExec('darwin', {})).toBe(false);
  });
});
