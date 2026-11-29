import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRepoMap, estimateRepoTokens } from './repomap.js';

const roots: string[] = [];

/** A temporary git repository whose tracked files are exactly `files`. */
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'tuffcode-repomap-'));
  roots.push(root);
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('buildRepoMap', () => {
  it('parses definitions from TypeScript, TSX, JavaScript and Python', async () => {
    const root = repo({
      'src/app.ts': [
        "import { b } from './b';",
        'export interface Shape {',
        '  area(): number;',
        '}',
        'export type Id = string;',
        "export const VERSION = '1';",
        'export class Box {',
        '  constructor(public size: number) {}',
        '  area(): number {',
        '    return 1;',
        '  }',
        '}',
        'export function make(size: number): Box {',
        '  return new Box(size);',
        '}',
      ].join('\n'),
      'src/view.tsx': 'export function View() {\n  return null;\n}\n',
      'src/legacy.js': 'function old() {}\n',
      'py/tool.py': [
        'class Runner:',
        '    def run(self, task):',
        '        pass',
        '',
        'def main(argv):',
        '    pass',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('src/app.ts:');
    expect(map.text).toContain('interface Shape');
    expect(map.text).toContain('type Id');
    expect(map.text).toContain('const VERSION');
    expect(map.text).toContain('class Box');
    expect(map.text).toContain('constructor(');
    expect(map.text).toContain('area(');
    expect(map.text).toContain('function make');
    expect(map.text).toContain('View');
    expect(map.text).toContain('function old');
    expect(map.text).toContain('py/tool.py:');
    expect(map.text).toContain('class Runner');
    expect(map.text).toContain('def run');
    expect(map.text).toContain('def main');
    expect(map.files).toBeGreaterThanOrEqual(4);
    expect(map.tokens).toBe(estimateRepoTokens(map.text));
  });

  it('ranks query matches, then references, then path depth', async () => {
    const root = repo({
      'src/alpha.ts': 'export function alpha() {}\n',
      'src/beta.ts': 'export function beta() {}\n',
      'deep/nested/gamma.ts': 'export function gamma() {}\n',
      'src/calls.ts': 'alpha();\nalpha();\nalpha();\n',
    });

    const map = await buildRepoMap({ cwd: root, query: 'beta' });
    const order = ['beta', 'alpha', 'gamma'].map((name) => map.text.indexOf(name));

    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order[0]).toBeLessThan(order[1] ?? -1);
    expect(order[1]).toBeLessThan(order[2] ?? -1);
  });

  it('sizes the tree to the token budget by binary search', async () => {
    const lines = Array.from({ length: 30 }, (_unused, index) => `export function f${index}() {}`);
    const root = repo({ 'src/many.ts': `${lines.join('\n')}\n` });

    const small = await buildRepoMap({ cwd: root, budgetTokens: 60 });
    expect(small.tokens).toBeLessThanOrEqual(60);
    expect(small.definitions).toBeGreaterThan(0);
    expect(small.definitions).toBeLessThan(30);
    expect(small.text.length).toBeLessThan(60 * 4 + 4);

    const large = await buildRepoMap({ cwd: root, budgetTokens: 5_000 });
    expect(large.definitions).toBe(30);
    expect(large.tokens).toBeLessThanOrEqual(5_000);

    const medium = await buildRepoMap({ cwd: root, budgetTokens: 200 });
    expect(medium.definitions).toBeGreaterThanOrEqual(small.definitions);
    expect(medium.definitions).toBeLessThanOrEqual(large.definitions);
  });

  it('skips a file that fails to parse instead of failing the map', async () => {
    const root = repo({
      'src/bad.ts': '}\n',
      'src/good.ts': 'export function fine() {}\n',
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('function fine');
    expect(map.text).not.toContain('src/bad.ts');
    expect(map.skipped).toBe(1);
  });

  it('ignores binary files, files above 256 KB and untracked build output', async () => {
    const root = repo({
      'src/bin.ts': 'const x = 1;\0\n',
      'src/huge.ts': `export const big = 1;\n${'x'.repeat(300 * 1024)}`,
      'src/kept.ts': 'export function kept() {}\n',
    });
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'build.js'), 'function built() {}\n');

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('function kept');
    expect(map.text).not.toContain('bin.ts');
    expect(map.text).not.toContain('huge.ts');
    expect(map.text).not.toContain('dist/build.js');
    expect(map.text).not.toContain('function built');
    expect(map.skipped).toBe(2);
  });

  it('truncates a long signature at 120 characters on one line', async () => {
    const parameters = Array.from({ length: 30 }, (_unused, index) => `argument${index}: string`);
    const root = repo({
      'src/long.ts': `export function veryLong(${parameters.join(', ')}): void {}\n`,
    });

    const map = await buildRepoMap({ cwd: root });
    const signatureLine = map.text
      .split('\n')
      .find((line) => line.includes('veryLong') && !line.endsWith(':'));

    expect(signatureLine).toBeDefined();
    const signature = (signatureLine ?? '').trim();
    expect(signature.length).toBeLessThanOrEqual(120);
    expect(signature.endsWith('...')).toBe(true);
  });

  it('is deterministic for the same repository and query', async () => {
    const root = repo({
      'src/a.ts': 'export function one() {}\nexport function two() {}\n',
      'src/b.ts': 'one();\ntwo();\n',
    });

    const first = await buildRepoMap({ cwd: root, query: 'one two' });
    const second = await buildRepoMap({ cwd: root, query: 'one two' });
    expect(second.text).toBe(first.text);
  });

  it('does not treat a comment marker inside a string as a comment', async () => {
    const root = repo({
      'src/glob.ts': [
        "export const GLOB_HELP = 'Restrict files by glob, such as **/*.ts.';",
        'export function afterGlob() {}',
        'export class Later {',
        '  run(): void {}',
        '}',
      ].join('\n'),
      'src/url.ts': [
        'export class Service {',
        '  enabled = true;',
        '  run(): void {',
        '    if (this.enabled) { console.log("http://example.com"); }',
        '  }',
        '  later(): void {}',
        '}',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('const GLOB_HELP');
    expect(map.text).toContain('function afterGlob');
    expect(map.text).toContain('class Later');
    expect(map.text).toContain('later(');
    expect(map.skipped).toBe(0);
  });

  it('skips a file whose block comment never closes', async () => {
    const root = repo({
      'src/open.ts': 'export function fine() {}\n/* never closed\n',
      'src/ok.ts': 'export function ok() {}\n',
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('function ok');
    expect(map.text).not.toContain('open.ts');
    expect(map.skipped).toBe(1);
  });

  it('does not read a type-only import as a type alias', async () => {
    const root = repo({
      'src/imports.ts': [
        'import {',
        '  type ToolName,',
        "} from './tools';",
        'export type Real = string;',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('type Real');
    expect(map.text).not.toContain('type ToolName');
  });

  it('prints one header per file even when ranking interleaves definitions', async () => {
    const root = repo({
      'src/mixed.ts': [
        'export function target() {}',
        'export function tail() {}',
      ].join('\n'),
      'src/other.ts': 'export function middle() {}\n',
    });

    const map = await buildRepoMap({ cwd: root, query: 'middle tail' });

    const headers = map.text.split('\n').filter((line) => line.endsWith(':'));
    expect(new Set(headers).size).toBe(headers.length);
    expect(map.text.match(/^src\/mixed\.ts:$/gm)).toHaveLength(1);
  });

  it('parses a template interpolation with a backtick inside its comment', async () => {
    const root = repo({
      'src/template.ts': [
        'const label = `a ${1 /* ` */} b`;',
        'export function afterTemplate() {}',
        'export class Templated {',
        '  render(): void {}',
        '}',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('function afterTemplate');
    expect(map.text).toContain('class Templated');
    expect(map.text).toContain('render(');
    expect(map.skipped).toBe(0);
  });

  it('does not start a comment at a slash inside a regex literal', async () => {
    const root = repo({
      'src/regex.ts': [
        'export class Guard {',
        '  on = true;',
        "  text = 'x';",
        '  check(): boolean {',
        '    if (this.on) { return /\\/\\//.test(this.text); }',
        '  }',
        '  next(): void {}',
        '}',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('next(');
    expect(map.skipped).toBe(0);
  });

  it('prints a class before its members when ranking puts members first', async () => {
    const root = repo({
      'src/client.ts': [
        'export class Client {',
        '  headers: Record<string, string> = {};',
        '  constructor() {}',
        '  stream(): void {}',
        '}',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root, query: 'stream headers constructor' });
    const classIndex = map.text.indexOf('class Client');
    const constructorIndex = map.text.indexOf('constructor(');
    const streamIndex = map.text.indexOf('stream(');

    expect(classIndex).toBeGreaterThanOrEqual(0);
    expect(classIndex).toBeLessThan(constructorIndex);
    expect(constructorIndex).toBeLessThan(streamIndex);
    const lines = map.text.split('\n');
    expect(lines.find((line) => line.includes('class Client'))?.startsWith('  ')).toBe(true);
    expect(lines.find((line) => line.trimStart().startsWith('stream('))?.startsWith('    ')).toBe(
      true,
    );
  });

  it('skips a file whose string never closes before EOF', async () => {
    const root = repo({
      'src/broken.ts': "export function broken() {}\nconst text = 'never closes",
      'src/ok.ts': 'export function ok() {}\n',
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('function ok');
    expect(map.text).not.toContain('broken.ts');
    expect(map.skipped).toBe(1);
  });

  it('parses TSX with closing tags and JSX text', async () => {
    const root = repo({
      'src/view.tsx': [
        'export class View {',
        '  render(): JSX.Element {',
        "    return <div className=\"box\">It's fine</div>;",
        '  }',
        '  after(): void {}',
        '}',
      ].join('\n'),
    });

    const map = await buildRepoMap({ cwd: root });

    expect(map.text).toContain('class View');
    expect(map.text).toContain('after(');
    expect(map.skipped).toBe(0);
  });
});
