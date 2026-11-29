import { describe, expect, it, vi } from 'vitest';
import {
  requestTerminalAt,
  subscribeTerminalRequests,
  takeTerminalRequest,
  terminalCdCommand,
  type TerminalShellFamily,
} from './terminal-requests';

describe('terminal request hand-off', () => {
  it('keeps one pending request and delivers it once', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTerminalRequests(listener);

    requestTerminalAt('src/a.ts');
    expect(listener).toHaveBeenCalledOnce();
    expect(takeTerminalRequest()).toBe('src/a.ts');
    expect(takeTerminalRequest()).toBeNull();

    unsubscribe();
    requestTerminalAt('src/b.ts');
    expect(listener).toHaveBeenCalledOnce();
    expect(takeTerminalRequest()).toBe('src/b.ts');
  });
});

describe('terminalCdCommand', () => {
  it.each([
    ['posix', 'src/components/app.tsx', "cd 'src/components'\r"],
    ['posix', 'e2e-added.txt', "cd '.'\r"],
    ['posix', 'src\\windows\\path.ts', "cd 'src/windows'\r"],
    ['posix', 'src/a$b/file.ts', "cd 'src/a$b'\r"],
    ['posix', 'src/`tick`/file.ts', "cd 'src/`tick`'\r"],
    ['posix', 'src/bang!/file.ts', "cd 'src/bang!'\r"],
    ['posix', 'src/quo"te/file.ts', "cd 'src/quo\"te'\r"],
    ['posix', "src/it's here/file.ts", "cd 'src/it'\\''s here'\r"],
    ['powershell', 'C:\\work\\app.ts', "cd 'C:/work'\r"],
    ['powershell', 'C:\\work dir\\a$b\\file.ts', "cd 'C:/work dir/a$b'\r"],
    ['powershell', 'C:\\it\'s\\a`b\\file.ts', "cd 'C:/it''s/a`b'\r"],
    ['powershell', 'C:\\bang!\\q"uote\\file.ts', "cd 'C:/bang!/q\"uote'\r"],
  ] as [TerminalShellFamily, string, string][])(
    'quotes a %s path: %s',
    (family, path, expected) => {
      expect(terminalCdCommand(path, family)).toBe(expected);
    },
  );

  it.each([
    ['posix', "src/it's $a`b!c d/f.ts", "cd 'src/it'\\''s $a`b!c d'\r"],
    ['powershell', "src/it's $a`b!c d/f.ts", "cd 'src/it''s $a`b!c d'\r"],
    ['cmd', "src/it's $a`b!c d/f.ts", 'cd "src/it\'s $a`b!c d"\r'],
  ] as [TerminalShellFamily, string, string][])(
    'quotes the same special directory for %s',
    (family, path, expected) => {
      expect(terminalCdCommand(path, family)).toBe(expected);
    },
  );
});
