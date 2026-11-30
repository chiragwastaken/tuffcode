import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { runGit } from '../git/runGit.js';

/**
 * The repo map: a ranked, indented tree of the definitions a repository holds, sized to a
 * token budget. The model gets structure without reading files. This module is the pure
 * core: it never writes, never caches, and never touches a prompt.
 *
 * Grammars are hand-written per language and loaded lazily on the first file of that
 * language. A language with no grammar contributes nothing, so a missing parser degrades
 * to no map instead of a failed turn.
 */

export type DefinitionKind = 'class' | 'function' | 'method' | 'interface' | 'type' | 'const';

export interface RepoMapDefinition {
  readonly name: string;
  readonly kind: DefinitionKind;
  /** One line, at most 120 characters, as the tree prints it. */
  readonly signature: string;
  /** Nesting level: 0 at file scope, 1 for a class member. */
  readonly depth: number;
  readonly path: string;
  readonly line: number;
}

export interface RepoMapOptions {
  /** Repository root; `git ls-files` runs here. */
  readonly cwd: string;
  /** Words that boost a matching definition or file path. */
  readonly query?: string;
  readonly budgetTokens?: number;
  readonly maxFiles?: number;
}

export interface RepoMapResult {
  readonly text: string;
  readonly tokens: number;
  readonly definitions: number;
  readonly files: number;
  /** Files this slice read and then dropped: binary, too large, unreadable or unparsable. */
  readonly skipped: number;
}

export const DEFAULT_REPO_MAP_BUDGET = 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 2_000;
const MAX_SIGNATURE = 120;
const INDENT = '  ';

interface ParsedDefinition {
  readonly name: string;
  readonly kind: DefinitionKind;
  readonly signature: string;
  readonly depth: number;
  readonly line: number;
}

interface Grammar {
  readonly language: string;
  parse(text: string): ParsedDefinition[];
}

const GRAMMAR_LOADERS: Record<string, () => Grammar> = {
  '.ts': () => ({ language: 'typescript', parse: scanScript }),
  '.tsx': () => ({ language: 'tsx', parse: scanScript }),
  '.js': () => ({ language: 'javascript', parse: scanScript }),
  '.jsx': () => ({ language: 'javascript', parse: scanScript }),
  '.mjs': () => ({ language: 'javascript', parse: scanScript }),
  '.cjs': () => ({ language: 'javascript', parse: scanScript }),
  '.py': () => ({ language: 'python', parse: scanPython }),
};

const loadedGrammars = new Map<string, Grammar | null>();

/** Lazily builds and caches the grammar for one extension; null means unsupported. */
function loadGrammar(extension: string): Grammar | null {
  const cached = loadedGrammars.get(extension);
  if (cached !== undefined) return cached;
  const create = GRAMMAR_LOADERS[extension];
  const grammar = create === undefined ? null : create();
  loadedGrammars.set(extension, grammar);
  return grammar;
}

interface SourceLine {
  /** The line with strings and regexes blanked and comments removed, for matching. */
  readonly code: string;
  /** The line with literals intact and comments removed, for the printed signature. */
  readonly raw: string;
}

/** Words after which a slash starts a regular expression rather than a division. */
const REGEX_PREFIX_KEYWORDS: Readonly<Record<string, true>> = {
  return: true,
  typeof: true,
  instanceof: true,
  in: true,
  of: true,
  new: true,
  delete: true,
  void: true,
  throw: true,
  case: true,
  do: true,
  else: true,
  yield: true,
  await: true,
};

/** A slash starts a regex only where a value may begin, never after a value. */
function regexAllowed(code: string, afterValue: boolean): boolean {
  if (afterValue) return false;
  const trimmed = code.trimEnd();
  if (trimmed.length === 0) return true;
  const last = trimmed[trimmed.length - 1] ?? '';
  // `<` is deliberately absent: `</div>` in TSX is a closing tag, not a regex.
  if ('([{,;:=!&|?+-*%^~>'.includes(last)) return true;
  if (last === ')' || last === ']' || last === '}') return false;
  const word = /([A-Za-z_$][\w$]*)$/.exec(trimmed)?.[1];
  return word !== undefined && REGEX_PREFIX_KEYWORDS[word] === true;
}

/**
 * Splits source into lines with comments removed, string and regex contents blanked, and
 * template interpolations parsed as code so a backtick inside an interpolation comment
 * does not close the template. Unterminated block comments, strings, regexes and
 * interpolations throw, so the file is counted in `skipped` instead of silently truncated.
 */
function stripComments(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let code = '';
  let raw = '';
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  const interpolations: number[] = [];
  let afterValue = false;

  const pushLine = (): void => {
    lines.push({ code, raw });
    code = '';
    raw = '';
    afterValue = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    const next = text[index + 1];

    if (state === 'code') {
      const insideInterpolation = interpolations.length > 0;
      if (character === '/' && next === '/') {
        state = 'line';
        index += 1;
        continue;
      }
      if (character === '/' && next === '*') {
        state = 'block';
        index += 1;
        continue;
      }
      // Regex detection inside a template interpolation is skipped: its code is blanked,
      // so a division there would look like a regex prefix and swallow the line.
      if (
        !insideInterpolation &&
        character === '/' &&
        next !== undefined &&
        next !== '>' &&
        next !== '\n' &&
        regexAllowed(code, afterValue)
      ) {
        raw += character;
        let inClass = false;
        let closed = false;
        index += 1;
        while (index < text.length) {
          const current = text[index] ?? '';
          if (current === '\n') throw new Error('unterminated regular expression');
          if (current === '\\') {
            raw += current;
            const escaped = text[index + 1];
            if (escaped !== undefined) {
              raw += escaped;
              index += 1;
            }
            index += 1;
            continue;
          }
          raw += current;
          if (current === '[') inClass = true;
          else if (current === ']') inClass = false;
          else if (current === '/' && !inClass) {
            closed = true;
            break;
          }
          index += 1;
        }
        if (!closed) throw new Error('unterminated regular expression');
        while (index + 1 < text.length && /[a-z]/i.test(text[index + 1] ?? '')) {
          index += 1;
          raw += text[index];
        }
        code += insideInterpolation ? ' ' : ')';
        afterValue = true;
        continue;
      }
      if (character === "'" || character === '"' || character === '`') {
        state = character === "'" ? 'single' : character === '"' ? 'double' : 'template';
        code += ' ';
        raw += character;
        continue;
      }
      if (insideInterpolation && (character === '{' || character === '}')) {
        const depth = interpolations[interpolations.length - 1] ?? 0;
        if (character === '}' && depth === 0) {
          interpolations.pop();
          state = 'template';
        } else if (character === '{') {
          interpolations[interpolations.length - 1] = depth + 1;
        } else {
          interpolations[interpolations.length - 1] = depth - 1;
        }
        code += ' ';
        raw += character;
        continue;
      }
      if (character === '\n') {
        pushLine();
        continue;
      }
      code += insideInterpolation ? ' ' : character;
      raw += character;
      if (!/\s/.test(character)) afterValue = false;
      continue;
    }

    if (state === 'line') {
      if (character === '\n') {
        state = 'code';
        pushLine();
      }
      continue;
    }

    if (state === 'block') {
      if (character === '*' && next === '/') {
        state = 'code';
        index += 1;
        continue;
      }
      if (character === '\n') pushLine();
      continue;
    }

    if (state === 'template') {
      raw += character;
      if (character === '\\') {
        const escaped = text[index + 1];
        if (escaped !== undefined) {
          raw += escaped;
          index += 1;
        }
        continue;
      }
      if (character === '`') {
        state = 'code';
        code += ' ';
        afterValue = true;
        continue;
      }
      if (character === '$' && next === '{') {
        raw += next ?? '';
        index += 1;
        interpolations.push(0);
        state = 'code';
        code += ' ';
        continue;
      }
      if (character === '\n') pushLine();
      continue;
    }

    // Single or double quoted string: a newline here means the literal never closed.
    raw += character;
    if (character === '\\') {
      const escaped = text[index + 1];
      if (escaped !== undefined) {
        raw += escaped;
        index += 1;
      }
      continue;
    }
    if (character === '\n') {
      // JSX text can contain an apostrophe (`It's`), so a newline ends the guess rather
      // than failing the file; only a string still open at EOF is counted as skipped.
      state = 'code';
      pushLine();
      continue;
    }
    if (
      (state === 'single' && character === "'") ||
      (state === 'double' && character === '"')
    ) {
      state = 'code';
      afterValue = true;
    }
  }

  if (state === 'block') throw new Error('unterminated block comment');
  if (state === 'single' || state === 'double' || state === 'template') {
    throw new Error('unterminated string');
  }
  if (interpolations.length > 0) throw new Error('unterminated template interpolation');
  pushLine();
  return lines;
}

function braceDelta(code: string): number {
  let delta = 0;
  for (const character of code) {
    if (character === '{') delta += 1;
    else if (character === '}') delta -= 1;
  }
  return delta;
}

/** Collapses whitespace, drops a trailing brace and truncates to 120 characters. */
function signatureOf(line: string): string {
  const flat = line
    .trim()
    .replace(/\s*\{\s*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/;$/, '');
  return flat.length > MAX_SIGNATURE ? `${flat.slice(0, MAX_SIGNATURE - 3)}...` : flat;
}

const RESERVED_METHOD_NAMES: Readonly<Record<string, true>> = {
  if: true,
  for: true,
  while: true,
  switch: true,
  catch: true,
  return: true,
  function: true,
};

interface ScriptMatch {
  readonly name: string;
  readonly kind: DefinitionKind;
}

/** One TypeScript, TSX or JavaScript declaration at the current brace depth. */
function matchScript(line: string, depth: number, classDepth: number | null): ScriptMatch | null {
  const classMatch = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(
    line,
  );
  if (classMatch?.[1] !== undefined) return { name: classMatch[1], kind: 'class' };
  const interfaceMatch = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(line);
  if (interfaceMatch?.[1] !== undefined) return { name: interfaceMatch[1], kind: 'interface' };
  const typeMatch =
    /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/.exec(line);
  if (typeMatch?.[1] !== undefined) return { name: typeMatch[1], kind: 'type' };
  const functionMatch =
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line);
  if (functionMatch?.[1] !== undefined) return { name: functionMatch[1], kind: 'function' };
  if (depth === 0) {
    const variableMatch = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (variableMatch?.[1] !== undefined) return { name: variableMatch[1], kind: 'const' };
  }
  if (classDepth !== null && depth === classDepth + 1) {
    const methodMatch =
      /^(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(
        line,
      );
    const name = methodMatch?.[1];
    if (name !== undefined && RESERVED_METHOD_NAMES[name] !== true) return { name, kind: 'method' };
  }
  return null;
}

/**
 * TypeScript, TSX and JavaScript scanner. It tracks brace depth and the innermost class,
 * ignores comments and strings, and throws on a closing brace with no opener so a
 * malformed file is skipped rather than poisoning the map.
 */
function scanScript(text: string): ParsedDefinition[] {
  const definitions: ParsedDefinition[] = [];
  const classes: number[] = [];
  let depth = 0;

  for (const [index, entry] of stripComments(text).entries()) {
    const line = entry.code.trim();
    if (line.length > 0 && !line.startsWith('@')) {
      const classDepth = classes.at(-1) ?? null;
      const match = matchScript(line, depth, classDepth);
      if (match !== null) {
        definitions.push({
          name: match.name,
          kind: match.kind,
          signature: signatureOf(entry.raw),
          depth: match.kind === 'method' ? (classDepth ?? 0) + 1 : depth,
          line: index + 1,
        });
        if (match.kind === 'class') classes.push(depth);
      }
    }

    depth += braceDelta(entry.code);
    if (depth < 0) throw new Error('unbalanced braces');
    while (classes.length > 0 && depth <= (classes.at(-1) ?? 0)) classes.pop();
  }

  return definitions;
}

/** Python scanner: indentation defines nesting; comments and blanks are ignored. */
function scanPython(text: string): ParsedDefinition[] {
  const definitions: ParsedDefinition[] = [];
  const classes: number[] = [];

  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const indentLevel = Math.floor((raw.length - raw.trimStart().length) / 4);
    while (classes.length > 0 && indentLevel <= (classes.at(-1) ?? 0)) classes.pop();

    const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(line);
    if (classMatch?.[1] !== undefined) {
      definitions.push({
        name: classMatch[1],
        kind: 'class',
        signature: signatureOf(line),
        depth: indentLevel,
        line: index + 1,
      });
      classes.push(indentLevel);
      continue;
    }
    const functionMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
    if (functionMatch?.[1] !== undefined) {
      const method = classes.length > 0;
      definitions.push({
        name: functionMatch[1],
        kind: method ? 'method' : 'function',
        signature: signatureOf(line),
        depth: indentLevel,
        line: index + 1,
      });
    }
  }

  return definitions;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

function countIdentifiers(text: string, counts: Map<string, number>): void {
  for (const match of text.matchAll(IDENTIFIER)) {
    const name = match[0];
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
}

function queryRank(definition: RepoMapDefinition, words: readonly string[]): number {
  if (words.length === 0) return 0;
  const name = definition.name.toLowerCase();
  const path = definition.path.toLowerCase();
  let rank = 0;
  for (const word of words) {
    if (name === word) rank = Math.max(rank, 3);
    else if (name.startsWith(word)) rank = Math.max(rank, 2);
    if (path.includes(word)) rank = Math.max(rank, 1);
  }
  return rank;
}

/** Query matches first, then references, then shallower paths; ties are deterministic. */
function compareDefinitions(
  left: RepoMapDefinition,
  right: RepoMapDefinition,
  words: readonly string[],
  counts: ReadonlyMap<string, number>,
): number {
  const rank = queryRank(right, words) - queryRank(left, words);
  if (rank !== 0) return rank;
  const references = (definition: RepoMapDefinition): number =>
    Math.max(0, (counts.get(definition.name) ?? 0) - 1);
  const refs = references(right) - references(left);
  if (refs !== 0) return refs;
  const leftDepth = left.path.split('/').length;
  const rightDepth = right.path.split('/').length;
  if (leftDepth !== rightDepth) return leftDepth - rightDepth;
  if (left.depth !== right.depth) return left.depth - right.depth;
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.line !== right.line) return left.line - right.line;
  if (left.name === right.name) return 0;
  return left.name < right.name ? -1 : 1;
}

function renderDefinitions(definitions: readonly RepoMapDefinition[]): string {
  // Group by file after the ranked prefix is chosen, so a file keeps one header even
  // when its definitions are interleaved with another file's in the ranking.
  const byFile = new Map<string, RepoMapDefinition[]>();
  for (const definition of definitions) {
    const list = byFile.get(definition.path);
    if (list === undefined) byFile.set(definition.path, [definition]);
    else list.push(definition);
  }
  const lines: string[] = [];
  for (const [path, list] of byFile) {
    // Selection keeps the ranking; presentation keeps source order, so a class sits
    // above its members instead of a method floating near the top of the file.
    list.sort(
      (left, right) =>
        left.line - right.line ||
        left.depth - right.depth ||
        (left.name === right.name ? 0 : left.name < right.name ? -1 : 1),
    );
    lines.push(`${path}:`);
    for (const definition of list) {
      lines.push(`${INDENT.repeat(definition.depth + 1)}${definition.signature}`);
    }
  }
  return lines.join('\n');
}

/** The repo's token estimate: one token per four characters, the same rule prompts use. */
export function estimateRepoTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Largest prefix of the ranked list that fits the budget, found by binary search rather
 * than a fixed cut, so a budget change only changes how deep the tree goes.
 */
function fitToBudget(
  definitions: readonly RepoMapDefinition[],
  budgetTokens: number,
): { text: string; tokens: number; count: number } {
  let low = 0;
  let high = definitions.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const text = renderDefinitions(definitions.slice(0, middle));
    if (estimateRepoTokens(text) <= budgetTokens) low = middle;
    else high = middle - 1;
  }
  const text = renderDefinitions(definitions.slice(0, low));
  return { text, tokens: estimateRepoTokens(text), count: low };
}

/**
 * Builds the ranked definition tree for a repository. Only `git ls-files` is read, so
 * build output and ignored files never enter the map. Binary files, files above 256 KB
 * and files whose grammar fails are skipped; one bad file never fails the map.
 */
export async function buildRepoMap(options: RepoMapOptions): Promise<RepoMapResult> {
  const budgetTokens = Math.max(1, options.budgetTokens ?? DEFAULT_REPO_MAP_BUDGET);
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_FILES);
  const listed = (await runGit(['ls-files', '-z'], options.cwd))
    .split('\0')
    .filter((path) => path.length > 0);
  const words = (options.query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0);

  const counts = new Map<string, number>();
  const parsed: { path: string; definitions: RepoMapDefinition[] }[] = [];
  let considered = 0;
  let skipped = 0;

  for (const path of listed) {
    const grammar = loadGrammar(extname(path).toLowerCase());
    if (grammar === null) continue;
    if (considered >= maxFiles) {
      skipped += 1;
      continue;
    }
    considered += 1;

    let text: string;
    try {
      const info = statSync(join(options.cwd, path));
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        skipped += 1;
        continue;
      }
      const buffer = readFileSync(join(options.cwd, path));
      if (buffer.includes(0)) {
        skipped += 1;
        continue;
      }
      text = buffer.toString('utf8');
    } catch {
      skipped += 1;
      continue;
    }

    countIdentifiers(text, counts);
    try {
      const definitions = grammar
        .parse(text)
        .map((definition) => ({ ...definition, path }));
      if (definitions.length > 0) parsed.push({ path, definitions });
    } catch {
      skipped += 1;
    }
  }

  const ranked = parsed.flatMap((file) => file.definitions);
  ranked.sort((left, right) => compareDefinitions(left, right, words, counts));
  const fitted = fitToBudget(ranked, budgetTokens);
  const selected = ranked.slice(0, fitted.count);
  return {
    text: fitted.text,
    tokens: fitted.tokens,
    definitions: fitted.count,
    files: new Set(selected.map((definition) => definition.path)).size,
    skipped,
  };
}
