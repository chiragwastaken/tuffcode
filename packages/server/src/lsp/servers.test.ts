import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  diagnosticServerDefinitions,
  definitionsFor,
  languageForPath,
  localBin,
} from './servers.js';

const created: string[] = [];

async function tempWorktree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tuffcode-lsp-servers-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('languageForPath', () => {
  it('maps the TypeScript and JavaScript extensions', () => {
    expect(languageForPath('src/a.ts')).toBe('typescript');
    expect(languageForPath('src/a.tsx')).toBe('typescriptreact');
    expect(languageForPath('src/a.mts')).toBe('typescript');
    expect(languageForPath('src/a.cts')).toBe('typescript');
    expect(languageForPath('src/a.js')).toBe('javascript');
    expect(languageForPath('src/a.jsx')).toBe('javascriptreact');
    expect(languageForPath('src/a.mjs')).toBe('javascript');
    expect(languageForPath('src/a.cjs')).toBe('javascript');
  });

  it('returns null for a language this slice does not serve', () => {
    expect(languageForPath('src/a.py')).toBeNull();
    expect(languageForPath('Makefile')).toBeNull();
    expect(languageForPath('src/app.config')).toBeNull();
    expect(languageForPath('src/a.d.ts')).toBe('typescript');
  });
});

describe('definitionsFor', () => {
  it('prefers the language server and falls back to tsc', () => {
    const definitions = definitionsFor('typescript');
    expect(definitions.map((definition) => definition.id)).toEqual([
      'typescript-language-server',
      'tsc',
    ]);
    expect(definitions[0]).toMatchObject({
      kind: 'lsp',
      command: 'typescript-language-server',
      args: ['--stdio'],
    });
    expect(definitions[1]).toMatchObject({
      kind: 'command',
      command: 'tsc',
      args: ['--noEmit', '--pretty', 'false'],
    });
  });

  it('serves the same two definitions for every TypeScript language id', () => {
    for (const language of ['typescript', 'typescriptreact', 'javascript', 'javascriptreact']) {
      expect(definitionsFor(language)).toHaveLength(2);
    }
    expect(definitionsFor('python')).toEqual([]);
    expect(diagnosticServerDefinitions()).toHaveLength(2);
  });
});

describe('localBin', () => {
  it('finds the workspace binary and returns null when it is absent', async () => {
    const root = await tempWorktree();
    expect(localBin(root, 'tsc', 'linux')).toBeNull();
    const bin = join(root, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'tsc'), '');
    const found = localBin(root, 'tsc', 'linux');
    if (found === null) throw new Error('the workspace binary was not found');
    // Windows temp paths come back as short names; compare the resolved forms.
    expect(realpathSync.native(found)).toBe(realpathSync.native(join(bin, 'tsc')));
  });

  it('looks for the .cmd shim on Windows', async () => {
    const root = await tempWorktree();
    const bin = join(root, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'tsc.cmd'), '');
    const found = localBin(root, 'tsc', 'win32');
    if (found === null) throw new Error('the .cmd shim was not found');
    expect(realpathSync.native(found)).toBe(realpathSync.native(join(bin, 'tsc.cmd')));
    expect(localBin(root, 'tsc', 'linux')).toBeNull();
  });
});
