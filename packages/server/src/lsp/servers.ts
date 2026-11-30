import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The diagnostics server registry. TypeScript is the first language: the language
 * server is preferred because it answers in milliseconds, and a whole project
 * `tsc --noEmit` run is the fallback when it is not installed.
 */
export type DiagnosticServerKind = 'lsp' | 'command';

export interface DiagnosticServerDefinition {
  readonly id: string;
  readonly kind: DiagnosticServerKind;
  readonly languages: readonly string[];
  readonly command: string;
  readonly args: readonly string[];
}

export const TYPESCRIPT_LANGUAGES: readonly string[] = [
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
];

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
};

/** The LSP language id for a file path, or null when this slice has no server for it. */
export function languageForPath(filePath: string): string | null {
  const separator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const dot = filePath.lastIndexOf('.');
  if (dot === -1 || dot < separator) return null;
  return LANGUAGE_BY_EXTENSION[filePath.slice(dot).toLowerCase()] ?? null;
}

export function diagnosticServerDefinitions(): readonly DiagnosticServerDefinition[] {
  return [
    {
      id: 'typescript-language-server',
      kind: 'lsp',
      languages: TYPESCRIPT_LANGUAGES,
      command: 'typescript-language-server',
      args: ['--stdio'],
    },
    {
      id: 'tsc',
      kind: 'command',
      languages: TYPESCRIPT_LANGUAGES,
      command: 'tsc',
      args: ['--noEmit', '--pretty', 'false'],
    },
  ];
}

/** Definitions for one language, in preference order. */
export function definitionsFor(language: string): DiagnosticServerDefinition[] {
  return diagnosticServerDefinitions().filter((definition) =>
    definition.languages.includes(language),
  );
}

/**
 * The workspace binary wins over PATH: it is the version the project actually
 * compiles with, and on Windows it is the `.cmd` shim that npm and pnpm install.
 */
export function localBin(
  worktree: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const file = join(worktree, 'node_modules', '.bin', platform === 'win32' ? `${name}.cmd` : name);
  return existsSync(file) ? file : null;
}
