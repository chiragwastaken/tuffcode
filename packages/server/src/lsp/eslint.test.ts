import { mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createEslintProvider, type EslintRunner } from './eslint.js';

/** The real ESLint 9 JSON shape for `debugger;` under `no-debugger: error`. */
const REAL_OUTPUT = JSON.stringify([
  {
    filePath: 'a.js',
    messages: [
      {
        ruleId: 'no-debugger',
        severity: 2,
        message: "Unexpected 'debugger' statement.",
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: 10,
      },
    ],
    errorCount: 1,
    warningCount: 0,
  },
]);

const CLEAN_OUTPUT = JSON.stringify([
  { filePath: 'a.js', messages: [], errorCount: 0, warningCount: 0 },
]);

async function fixture(): Promise<{ root: string; filePath: string; text: string }> {
  const root = await mkdtemp(join(tmpdir(), 'tuffcode-eslint-'));
  await writeFile(
    join(root, 'eslint.config.mjs'),
    'export default [{ rules: { "no-debugger": "error" } }];\n',
  );
  const text = 'debugger;\n';
  const filePath = join(root, 'a.js');
  await writeFile(filePath, text);
  return { root, filePath, text };
}

describe('createEslintProvider', () => {
  it('maps a real ESLint error to the shared diagnostic shape', async () => {
    const { root, filePath, text } = await fixture();
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const provider = createEslintProvider({
        resolveCommand: async (name) => (name === 'eslint' ? '/usr/bin/eslint' : null),
        runCommand,
        platform: 'linux',
      });

      const diagnostics = await provider.diagnosticsFor({ worktree: root, filePath, text });

      expect(diagnostics).toEqual([
        {
          severity: 1,
          line: 1,
          column: 1,
          message: "Unexpected 'debugger' statement.",
          source: 'eslint',
          code: 'no-debugger',
        },
      ]);
      expect(runCommand).toHaveBeenCalledWith({
        command: '/usr/bin/eslint',
        args: ['--format', 'json', '--stdin', '--stdin-filename', 'a.js'],
        cwd: root,
        text,
        timeoutMs: 1_500,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns no diagnostics for a clean file', async () => {
    const { root, filePath, text } = await fixture();
    try {
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand: async () => CLEAN_OUTPUT,
        platform: 'linux',
      });
      expect(await provider.diagnosticsFor({ worktree: root, filePath, text })).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is a quiet absence when ESLint is missing', async () => {
    const { root, filePath, text } = await fixture();
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const logger = { debug: vi.fn() };
      const provider = createEslintProvider({
        resolveCommand: async () => null,
        runCommand,
        platform: 'linux',
        logger,
      });

      expect(await provider.diagnosticsFor({ worktree: root, filePath, text })).toBeNull();
      expect(await provider.diagnosticsFor({ worktree: root, filePath, text })).toBeNull();
      expect(runCommand).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lints an unchanged file once', async () => {
    const { root, filePath, text } = await fixture();
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand,
        platform: 'linux',
      });

      await provider.diagnosticsFor({ worktree: root, filePath, text });
      await provider.diagnosticsFor({ worktree: root, filePath, text });
      expect(runCommand).toHaveBeenCalledTimes(1);

      await provider.diagnosticsFor({ worktree: root, filePath, text: 'debugger;\n// edit\n' });
      expect(runCommand).toHaveBeenCalledTimes(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('gives up quietly inside the 1500 ms budget', async () => {
    const { root, filePath, text } = await fixture();
    try {
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand: () => Promise.withResolvers<string>().promise,
        platform: 'linux',
        timeoutMs: 20,
      });
      const started = Date.now();
      expect(await provider.diagnosticsFor({ worktree: root, filePath, text })).toBeNull();
      expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ignores files ESLint does not serve', async () => {
    const { root, text } = await fixture();
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand,
        platform: 'linux',
      });
      expect(
        await provider.diagnosticsFor({ worktree: root, filePath: join(root, 'a.py'), text }),
      ).toBeNull();
      expect(runCommand).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lints when the worktree and the file path are spelled differently', async () => {
    const { root, text } = await fixture();
    const linked = `${root}-link`;
    // A junction needs no privilege on Windows, so this also covers the 8.3 short
    // spelling of the temp directory there.
    await symlink(root, linked, process.platform === 'win32' ? 'junction' : 'dir');
    // The editor resolved the file path while the worktree kept its linked spelling.
    const filePath = join(await realpath(root), 'a.js');
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand,
        platform: 'linux',
      });

      const diagnostics = await provider.diagnosticsFor({
        worktree: linked,
        filePath,
        text,
      });

      expect(diagnostics?.[0]?.code).toBe('no-debugger');
      // The CLI runs in the worktree as its owner named it, with the relative path
      // taken from the spelling that matched.
      expect(runCommand).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: linked, args: expect.arrayContaining(['a.js']) }),
      );
    } finally {
      // Unlink the link itself; a recursive remove must never walk into the target.
      await unlink(linked);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lints when the worktree is already real and the file path keeps the link', async () => {
    const { root, text } = await fixture();
    const linked = `${root}-link`;
    await symlink(root, linked, process.platform === 'win32' ? 'junction' : 'dir');
    // The mirror of the case above: the worktree arrives resolved while the editor
    // kept the linked spelling of the file path, so the file side must resolve too.
    const worktree = await realpath(root);
    const filePath = join(linked, 'a.js');
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand,
        platform: 'linux',
      });

      const diagnostics = await provider.diagnosticsFor({ worktree, filePath, text });

      expect(diagnostics?.[0]?.code).toBe('no-debugger');
      expect(runCommand).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: worktree, args: expect.arrayContaining(['a.js']) }),
      );
    } finally {
      // Unlink the link itself; a recursive remove must never walk into the target.
      await unlink(linked);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still ignores a file genuinely outside the worktree', async () => {
    const { root, text } = await fixture();
    try {
      const runCommand = vi.fn<EslintRunner>(async () => REAL_OUTPUT);
      const provider = createEslintProvider({
        resolveCommand: async () => '/usr/bin/eslint',
        runCommand,
        platform: 'linux',
      });

      const outside = await mkdtemp(join(tmpdir(), 'tuffcode-outside-'));
      try {
        const filePath = join(outside, 'a.js');
        expect(await provider.diagnosticsFor({ worktree: root, filePath, text })).toBeNull();
        expect(runCommand).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
