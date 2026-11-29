import { describe, expect, it } from 'vitest';
import { RpcError } from '../errors.js';
import { rawShellCandidates, shellCandidates, resolveShell, shellFamily } from './shell.js';

function only(...available: string[]): (command: string) => boolean {
  return (command) => available.includes(command);
}

describe('resolveShell', () => {
  it('prefers the configured shell when it exists', () => {
    const shell = resolveShell('C:\\tools\\nu.exe', only('C:\\tools\\nu.exe', 'pwsh.exe'));
    expect(shell).toBe('C:\\tools\\nu.exe');
  });
});

describe.runIf(process.platform === 'win32')('resolveShell (win32)', () => {
  it('falls back in spec order', () => {
    expect(resolveShell(null, only('pwsh.exe', 'powershell.exe', 'cmd.exe'))).toBe('pwsh.exe');
    expect(resolveShell(null, only('powershell.exe', 'cmd.exe'))).toBe('powershell.exe');
    expect(resolveShell(null, only('cmd.exe'))).toBe('cmd.exe');
  });

  it('ignores a configured shell that is not installed', () => {
    expect(resolveShell('missing-shell.exe', only('powershell.exe'))).toBe('powershell.exe');
  });

  it('ignores a blank configured shell', () => {
    expect(resolveShell('   ', only('cmd.exe'))).toBe('cmd.exe');
  });

  it('throws when no shell exists', () => {
    expect(() => resolveShell(null, () => false)).toThrow(RpcError);
    expect(() => resolveShell(null, () => false)).toThrow(/no usable shell/);
    expect(() => resolveShell('C:\\gone\\nu.exe', () => false)).toThrow(
      /C:\\gone\\nu\.exe, pwsh\.exe, powershell\.exe, cmd\.exe/,
    );
  });

  it('keeps the historical duplicated message when the configured shell repeats a fallback', () => {
    expect(() => resolveShell('pwsh.exe', () => false)).toThrow(
      /no usable shell found \(tried pwsh\.exe, pwsh\.exe, powershell\.exe, cmd\.exe\)/,
    );
  });
});

describe.runIf(process.platform !== 'win32')('resolveShell (posix)', () => {
  it('tries settings.shell, then $SHELL, then the POSIX fallbacks', () => {
    expect(
      resolveShell(
        '/usr/local/bin/fish',
        only('/usr/local/bin/fish', '/usr/bin/zsh', '/bin/bash'),
        '/usr/bin/zsh',
      ),
    ).toBe('/usr/local/bin/fish');
    expect(resolveShell(null, only('/usr/bin/zsh', '/bin/bash'), '/usr/bin/zsh')).toBe(
      '/usr/bin/zsh',
    );
    expect(resolveShell(null, only('/bin/bash', '/bin/sh', '/bin/zsh'), '/usr/bin/zsh')).toBe(
      '/bin/bash',
    );
    expect(resolveShell(null, only('/bin/sh', '/bin/zsh'), null)).toBe('/bin/sh');
    expect(resolveShell(null, only('/bin/zsh'), '')).toBe('/bin/zsh');
  });

  it('ignores a configured shell that is not installed', () => {
    expect(resolveShell('/usr/local/bin/fish', only('/bin/bash'), null)).toBe('/bin/bash');
  });

  it('throws naming every candidate it tried', () => {
    expect(() => resolveShell(null, () => false, '/usr/bin/fish')).toThrow(RpcError);
    expect(() => resolveShell(null, () => false, '/usr/bin/fish')).toThrow(
      /no usable shell found \(tried \/usr\/bin\/fish, \/bin\/bash, \/bin\/sh, \/bin\/zsh\)/,
    );
  });
});

describe('shellCandidates', () => {
  it('keeps the Windows fallback order byte for byte and ignores $SHELL', () => {
    expect(shellCandidates(null, '/bin/zsh', 'win32')).toEqual([
      'pwsh.exe',
      'powershell.exe',
      'cmd.exe',
    ]);
    expect(shellCandidates('C:\\tools\\nu.exe', '/bin/zsh', 'win32')).toEqual([
      'C:\\tools\\nu.exe',
      'pwsh.exe',
      'powershell.exe',
      'cmd.exe',
    ]);
  });

  it('lists each POSIX candidate once', () => {
    expect(shellCandidates(null, '/bin/bash', 'linux')).toEqual([
      '/bin/bash',
      '/bin/sh',
      '/bin/zsh',
    ]);
  });

  it('keeps repeats in the raw list that the tried message renders', () => {
    expect(rawShellCandidates('pwsh.exe', null, 'win32')).toEqual([
      'pwsh.exe',
      'pwsh.exe',
      'powershell.exe',
      'cmd.exe',
    ]);
  });

  it('classifies the resolved shell for cd quoting', () => {
    expect(shellFamily('C:\\Windows\\System32\\cmd.exe')).toBe('cmd');
    expect(shellFamily('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('powershell');
    expect(
      shellFamily('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    ).toBe('powershell');
    expect(shellFamily('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('posix');
    expect(shellFamily('/bin/bash')).toBe('posix');
  });
});
