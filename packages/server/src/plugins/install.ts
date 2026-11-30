import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, copyFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { isInside } from '@tuffcode/shared';
import type { RawEntry } from './catalog.js';

const execFileAsync = promisify(execFile);

/**
 * Getting plugin files onto disk. Sources come from a catalog entry (a path inside the
 * marketplace repo, a git subdirectory, or a whole git repo) and are fetched with a
 * shallow, sparse git clone; uploads are zip archives listed and extracted by the best
 * tool the host offers (bsdtar on Windows, then bsdtar, unzip, or a built-in reader on
 * posix). Both paths copy into the install dir with the same guards: no symlinks,
 * nothing outside the tree, and a size and file-count cap.
 */
export const INSTALL_LIMITS = { bytes: 50 * 1024 * 1024, files: 5000 } as const;
export const GIT_TIMEOUT_MS = 120_000;

const ALLOWED_GIT_HOSTS = new Set(['github.com', 'gitlab.com']);
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export interface ResolvedSource {
  /** https clone URL on an allowed host. */
  repoUrl: string;
  /** Directory inside the repo holding the plugin; '' for the repo root. */
  subdir: string;
  /** Commit, tag or branch to check out; null for the default branch. */
  ref: string | null;
  /** For skill bundles: only these repo paths are copied, each into skills/<name>. */
  skillPaths: string[] | null;
}

function cleanSubdir(path: string | undefined): string {
  const normalized = (path ?? '').replace(/\\/g, '/').replace(/^\.\/?/, '').replace(/\/+$/, '');
  if (normalized.split('/').some((part) => part === '..')) {
    throw new Error('the plugin path leaves its repository');
  }
  return normalized;
}

export function validateGitUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('the plugin source is not a valid URL');
  }
  if (url.protocol !== 'https:' || !ALLOWED_GIT_HOSTS.has(url.hostname)) {
    throw new Error('plugins install only from https GitHub or GitLab repositories');
  }
  if (url.username.length > 0 || url.password.length > 0) throw new Error('the plugin source has credentials');
  return url.toString().replace(/\/+$/, '');
}

function cleanRef(ref: string | undefined): string | null {
  if (ref === undefined || ref.trim().length === 0) return null;
  if (!SAFE_REF.test(ref) || ref.includes('..')) throw new Error('the plugin source names an unsafe ref');
  return ref;
}

/** Turns a catalog entry's source into something git can fetch, or explains why not. */
export function resolveSource(entry: RawEntry, marketplaceRepo: string | null): ResolvedSource {
  const source = entry.source;
  const bundle = entry.skills !== undefined && entry.skills.length > 0 ? entry.skills.map(cleanSubdir) : null;
  if (typeof source === 'string') {
    if (marketplaceRepo === null) throw new Error('this marketplace does not name its repository');
    const subdir = cleanSubdir(source);
    return {
      repoUrl: validateGitUrl(`https://github.com/${marketplaceRepo}.git`),
      subdir,
      ref: null,
      skillPaths: bundle?.map((path) => (subdir.length === 0 ? path : `${subdir}/${path}`)) ?? null,
    };
  }
  const ref = cleanRef(source.sha ?? source.ref);
  switch (source.source) {
    case 'git-subdir':
      if (source.url === undefined) throw new Error('the plugin source has no url');
      return { repoUrl: validateGitUrl(source.url), subdir: cleanSubdir(source.path), ref, skillPaths: null };
    case 'url':
    case 'git':
      if (source.url === undefined) throw new Error('the plugin source has no url');
      return { repoUrl: validateGitUrl(source.url), subdir: cleanSubdir(source.path), ref, skillPaths: null };
    case 'github':
      if (source.repo === undefined || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.repo)) {
        throw new Error('the plugin source names no repository');
      }
      return {
        repoUrl: validateGitUrl(`https://github.com/${source.repo}.git`),
        subdir: cleanSubdir(source.path),
        ref,
        skillPaths: null,
      };
    default:
      throw new Error(`plugin sources of type "${source.source}" are not supported yet`);
  }
}

export type GitRunner = (args: readonly string[], cwd: string) => Promise<string>;

export function defaultGit(): GitRunner {
  return async (args, cwd) => {
    const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
    const { stdout } = await execFileAsync('git', [...longPaths, ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
    });
    return stdout;
  };
}

/**
 * Shallow, sparse clone of only the paths the plugin needs into `workDir/repo`.
 * `cloneUrl` lets tests point the validated URL at a local fixture repository.
 */
export async function fetchSource(
  source: ResolvedSource,
  workDir: string,
  git: GitRunner,
  cloneUrl: (repoUrl: string) => string = (url) => url,
): Promise<string> {
  const repo = join(workDir, 'repo');
  const paths = source.skillPaths ?? (source.subdir.length > 0 ? [source.subdir] : []);
  const sparse = paths.length > 0;
  await git(
    ['clone', '--depth', '1', '--filter=blob:none', '--no-checkout', ...(sparse ? ['--sparse'] : []), cloneUrl(source.repoUrl), repo],
    workDir,
  );
  if (sparse) await git(['sparse-checkout', 'set', '--no-cone', ...paths.map((path) => `/${path}/`)], repo);
  if (source.ref !== null) {
    await git(['fetch', '--depth', '1', '--filter=blob:none', 'origin', source.ref], repo);
    await git(['checkout', '--quiet', 'FETCH_HEAD'], repo);
  } else {
    await git(['checkout', '--quiet'], repo);
  }
  return repo;
}

interface CopyBudget {
  bytes: number;
  files: number;
}

/** Copies a tree, refusing symlinks and anything that would exceed the install limits. */
export async function copyTree(from: string, to: string, budget: CopyBudget = { bytes: 0, files: 0 }): Promise<CopyBudget> {
  const root = await realpath(from);
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    const info = await lstat(source);
    if (info.isSymbolicLink()) throw new Error(`plugins may not contain symlinks (${entry.name})`);
    if (!isInside(root, await realpath(source))) throw new Error('a plugin file escapes its directory');
    if (info.isDirectory()) {
      await copyTree(source, target, budget);
    } else if (info.isFile()) {
      budget.bytes += info.size;
      budget.files += 1;
      if (budget.bytes > INSTALL_LIMITS.bytes) throw new Error('the plugin is larger than 50 MB');
      if (budget.files > INSTALL_LIMITS.files) throw new Error('the plugin has more than 5000 files');
      await copyFile(source, target);
    }
  }
  return budget;
}

/** Installs fetched files: a whole plugin directory, or each bundled skill into skills/<name>. */
export async function placeSource(repo: string, source: ResolvedSource, installDir: string): Promise<void> {
  if (source.skillPaths !== null) {
    const budget = { bytes: 0, files: 0 };
    for (const path of source.skillPaths) {
      const from = resolve(repo, path);
      if (!isInside(repo, from)) throw new Error('a skill path leaves the repository');
      await copyTree(from, join(installDir, 'skills', basename(path)), budget);
    }
    return;
  }
  const from = resolve(repo, source.subdir);
  if (!isInside(repo, from)) throw new Error('the plugin path leaves the repository');
  await copyTree(from, installDir);
}

/**
 * Archive entry names must be relative and stay inside the target; checked from the
 * listing before anything is written, so a zip-slip archive never touches disk.
 */
export function unsafeArchiveEntry(name: string): boolean {
  const normalized = name.replace(/\\/g, '/');
  return (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').some((part) => part === '..')
  );
}

/** Runs a command and resolves its stdout. Injected in tests to fake tool availability. */
export type ArchiveRunner = (command: string, args: readonly string[], cwd: string) => Promise<string>;

export interface ArchiveTool {
  /** The backend that lists and extracts; resolves from the tool candidates on first use. */
  readonly name: string;
  list(archive: string, cwd: string): Promise<string>;
  extract(archive: string, cwd: string, target: string): Promise<void>;
}

export interface ArchiveToolOptions {
  run?: ArchiveRunner;
  /** Test seam: build the Windows or the posix tool on any host. */
  platform?: NodeJS.Platform;
}

const runCommand: ArchiveRunner = async (command, args, cwd) => {
  const { stdout } = await execFileAsync(command, [...args], {
    cwd,
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};

type PosixBackend = 'bsdtar' | 'unzip' | 'node-zip';

const POSIX_CANDIDATES: readonly PosixBackend[] = ['bsdtar', 'unzip'];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Windows keeps the System32 bsdtar path it has always used. On posix GNU tar cannot
 * read zip, so listing probes bsdtar, then unzip, then a built-in reader, and extraction
 * reuses whichever backend listed the archive. The resolved backend is exposed as
 * `name` for diagnostics.
 */
export function defaultTar(options: ArchiveToolOptions = {}): ArchiveTool {
  const run = options.run ?? runCommand;
  if ((options.platform ?? process.platform) === 'win32') {
    const command = win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
    return {
      name: 'tar.exe',
      list: (archive, cwd) => run(command, ['-tf', archive], cwd),
      extract: async (archive, cwd, target) => {
        await run(command, ['-xf', archive, '-C', target], cwd);
      },
    };
  }

  let backend: PosixBackend | null = null;

  const listWith = async (choice: PosixBackend, archive: string, cwd: string): Promise<string> => {
    switch (choice) {
      case 'bsdtar':
        return run('bsdtar', ['-tf', archive], cwd);
      case 'unzip':
        return run('unzip', ['-Z1', archive], cwd);
      case 'node-zip':
        return (await readZipEntries(archive)).map((entry) => entry.name).join('\n');
    }
  };

  const list = async (archive: string, cwd: string): Promise<string> => {
    if (backend !== null) return listWith(backend, archive, cwd);
    const failures: string[] = [];
    for (const candidate of POSIX_CANDIDATES) {
      try {
        const listing = await listWith(candidate, archive, cwd);
        backend = candidate;
        return listing;
      } catch (error) {
        failures.push(`${candidate}: ${errorText(error)}`);
      }
    }
    backend = 'node-zip';
    try {
      return await listWith('node-zip', archive, cwd);
    } catch (error) {
      throw new Error(`could not list the archive (${failures.join('; ')}; node-zip: ${errorText(error)})`, {
        cause: error,
      });
    }
  };

  return {
    get name() {
      return backend ?? 'auto';
    },
    list,
    extract: async (archive, cwd, target) => {
      if (backend === null) await list(archive, cwd);
      switch (backend) {
        case 'bsdtar':
          await run('bsdtar', ['-xf', archive, '-C', target], cwd);
          return;
        case 'unzip':
          await run('unzip', ['-q', archive, '-d', target], cwd);
          return;
        default:
          await extractZip(archive, target);
      }
    },
  };
}

interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const ZIP_EOCD = 0x06054b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_LOCAL = 0x04034b50;

/** Central directory of a zip archive, read without any external tool. */
async function readZipEntries(archive: string): Promise<ZipEntry[]> {
  const data = await readFile(archive);
  let eocd = -1;
  const floor = Math.max(0, data.length - 22 - 0xffff);
  for (let offset = data.length - 22; offset >= floor; offset -= 1) {
    if (data.readUInt32LE(offset) === ZIP_EOCD && data.readUInt16LE(offset + 20) === data.length - offset - 22) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = data.readUInt16LE(eocd + 10);
  const size = data.readUInt32LE(eocd + 12);
  let offset = data.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    throw new Error('zip64 archives are not supported');
  }
  const entries: ZipEntry[] = [];
  const end = offset + size;
  while (offset + 46 <= end && data.readUInt32LE(offset) === ZIP_CENTRAL) {
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    entries.push({
      flags: data.readUInt16LE(offset + 8),
      method: data.readUInt16LE(offset + 10),
      compressedSize: data.readUInt32LE(offset + 20),
      uncompressedSize: data.readUInt32LE(offset + 24),
      localOffset: data.readUInt32LE(offset + 42),
      name: data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Fallback extraction for hosts with neither bsdtar nor unzip. */
async function extractZip(archive: string, target: string): Promise<void> {
  const data = await readFile(archive);
  for (const entry of await readZipEntries(archive)) {
    const name = entry.name.replace(/\\/g, '/');
    if (name.length === 0) continue;
    const destination = resolve(target, name);
    if (!isInside(target, destination)) throw new Error(`the archive has an unsafe path: ${entry.name}`);
    if (name.endsWith('/')) {
      await mkdir(destination, { recursive: true });
      continue;
    }
    if ((entry.flags & 1) !== 0) throw new Error(`the archive entry is encrypted: ${entry.name}`);
    if (data.readUInt32LE(entry.localOffset) !== ZIP_LOCAL) throw new Error(`the archive entry is broken: ${entry.name}`);
    const nameLength = data.readUInt16LE(entry.localOffset + 26);
    const extraLength = data.readUInt16LE(entry.localOffset + 28);
    const start = entry.localOffset + 30 + nameLength + extraLength;
    const raw = data.subarray(start, start + entry.compressedSize);
    const content = entry.method === 0 ? raw : entry.method === 8 ? inflateRawSync(raw) : null;
    if (content === null) throw new Error(`the archive entry uses unsupported compression: ${entry.name}`);
    if (content.length !== entry.uncompressedSize) throw new Error(`the archive entry has a bad size: ${entry.name}`);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content);
  }
}

/** Lists, checks, then extracts an archive into a fresh directory under `workDir`. */
export async function extractArchive(archive: string, workDir: string, tool: ArchiveTool): Promise<string> {
  const listing = await tool.list(archive, workDir);
  const names = listing.split(/\r?\n/).filter((line) => line.length > 0);
  if (names.length === 0) throw new Error('the archive is empty');
  if (names.length > INSTALL_LIMITS.files) throw new Error('the archive has more than 5000 files');
  const bad = names.find(unsafeArchiveEntry);
  if (bad !== undefined) throw new Error(`the archive has an unsafe path: ${bad}`);
  const target = join(workDir, 'extracted');
  await mkdir(target, { recursive: true });
  try {
    await tool.extract(archive, workDir, target);
  } catch (error) {
    throw new Error(`could not extract the archive with ${tool.name}: ${errorText(error)}`, { cause: error });
  }
  return target;
}

/** The single top-level directory of an extracted archive, or the extraction root. */
export async function archiveRoot(extracted: string): Promise<string> {
  const entries = (await readdir(extracted, { withFileTypes: true })).filter((entry) => entry.name !== '__MACOSX');
  if (entries.length === 1 && entries[0]?.isDirectory() === true) return join(extracted, entries[0].name);
  return extracted;
}

export async function makeWorkDir(parent: string): Promise<string> {
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, 'tmp-'));
}

/** Removes a directory only when it sits strictly inside `root`. */
export async function removeInside(root: string, target: string): Promise<void> {
  const rel = relative(resolve(root), resolve(target));
  if (rel.length === 0 || rel.startsWith('..') || rel.startsWith(sep) || resolve(target) === dirname(resolve(root))) {
    throw new Error('refusing to delete outside the plugins directory');
  }
  await rm(target, { recursive: true, force: true, maxRetries: 3 });
}
