import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MENTION_FILE_MAX_BYTES,
  MENTION_TOKEN_BUDGET,
  expandMentionFiles,
  isSecretShaped,
} from './expand.js';

let root = '';
let outside = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mention-root-'));
  outside = mkdtempSync(join(tmpdir(), 'mention-outside-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function write(name: string, content: string | Buffer): string {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

describe('mention expansion', () => {
  it('renders numbered lines with the default first 400 line range', () => {
    const lines = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`);
    write('notes.txt', lines.join('\n'));
    const expansion = expandMentionFiles({ root, message: 'please read @notes.txt' });
    expect(expansion.text).toContain('## Mentioned files');
    expect(expansion.text).toContain('### notes.txt:1-400');
    expect(expansion.text).toContain('1 | line 1');
    expect(expansion.text).toContain('400 | line 400');
    expect(expansion.text).not.toContain('401 | line 401');
    expect(expansion.included).toEqual(['notes.txt']);
  });

  it('takes the requested range instead of the default', () => {
    write('range.txt', ['a', 'b', 'c', 'd', 'e'].join('\n'));
    const expansion = expandMentionFiles({ root, message: 'see @range.txt:2-4' });
    expect(expansion.text).toContain('### range.txt:2-4');
    expect(expansion.text).toContain('2 | b');
    expect(expansion.text).toContain('4 | d');
    expect(expansion.text).not.toContain('1 | a');
    expect(expansion.text).not.toContain('5 | e');
  });

  it('refuses an innocent symlink that resolves to a secret-shaped file', () => {
    write('.env', 'TOKEN=hidden');
    symlinkSync(join(root, '.env'), join(root, 'notes.md'));
    const expansion = expandMentionFiles({ root, message: 'read @notes.md' });
    expect(expansion.text).not.toContain('TOKEN=hidden');
    expect(expansion.refused[0]?.reason).toContain('secret-shaped');
    expect(expansion.included).toEqual([]);
  });

  it('refuses a symlink that escapes the worktree', () => {
    const secret = join(outside, 'secret.txt');
    writeFileSync(secret, 'top secret contents');
    symlinkSync(secret, join(root, 'link.txt'));
    const expansion = expandMentionFiles({ root, message: 'read @link.txt' });
    expect(expansion.text).not.toContain('top secret contents');
    expect(expansion.refused.map((entry) => entry.path)).toEqual(['link.txt']);
    expect(expansion.text).toContain('Refused');
  });

  it('refuses secret-shaped files unless the path is confirmed', () => {
    write('.env', 'TOKEN=super-secret');
    const refused = expandMentionFiles({ root, message: 'use @.env' });
    expect(refused.text).not.toContain('super-secret');
    expect(refused.refused[0]?.reason).toContain('secret-shaped');

    const confirmed = expandMentionFiles({
      root,
      message: 'use @.env',
      confirmedSecrets: ['.env'],
    });
    expect(confirmed.text).toContain('TOKEN=super-secret');
    expect(confirmed.included).toEqual(['.env']);
  });

  it('matches every secret-shaped pattern and nothing else', () => {
    for (const name of ['.env', '.env.local', 'server.pem', 'private.key', 'id_rsa', 'secrets.bin']) {
      expect(isSecretShaped(name), name).toBe(true);
    }
    for (const name of ['src/app.ts', 'environment.md', 'monkey.txt', 'secrets.txt']) {
      expect(isSecretShaped(name), name).toBe(false);
    }
  });

  it('refuses a file with a NUL byte', () => {
    write('binary.bin', Buffer.from([0x61, 0x00, 0x62]));
    const expansion = expandMentionFiles({ root, message: 'open @binary.bin' });
    expect(expansion.text).not.toContain('a b');
    expect(expansion.refused[0]?.reason).toContain('NUL');
  });

  it('refuses a file larger than 256 KB', () => {
    write('big.txt', 'x'.repeat(MENTION_FILE_MAX_BYTES + 1));
    const expansion = expandMentionFiles({ root, message: 'open @big.txt' });
    expect(expansion.refused[0]?.reason).toContain('256 KB');
    expect(expansion.text).not.toContain('x'.repeat(100));
  });

  it('lists the path with open with read once the token budget is spent', () => {
    write('budget.txt', Array.from({ length: 200 }, (_, index) => `row ${index}`).join('\n'));
    const expansion = expandMentionFiles({
      root,
      message: 'open @budget.txt',
      budgetTokens: 20,
    });
    expect(expansion.included).toEqual([]);
    expect(expansion.deferred).toEqual(['budget.txt']);
    expect(expansion.text).toContain('### budget.txt:1-200');
    expect(expansion.text).toContain('Open with read');
    expect(expansion.text).not.toContain('1 | row 0');
    expect(MENTION_TOKEN_BUDGET).toBe(2000);
  });

  it('ignores a mention that escapes lexically', () => {
    const expansion = expandMentionFiles({ root, message: 'read @../outside.txt' });
    expect(expansion.text).toBe('');
    expect(expansion.refused).toEqual([]);
  });
});
