import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface RunOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type TryResult =
  | { ok: true; stdout: string }
  | {
      ok: false;
      exitCode: number | null;
      spawnCode: string | null;
      stdout: string;
      stderr: string;
    };

/**
 * A failed `git` (or `gh`) invocation. Carries the argv, stdout and stderr for logs;
 * handlers translate it into a contract error before anything reaches the renderer.
 */
export class GitError extends Error {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly spawnCode: string | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(input: {
    file: string;
    args: readonly string[];
    cwd: string;
    exitCode: number | null;
    spawnCode: string | null;
    stdout: string;
    stderr: string;
  }) {
    const status = input.exitCode === null ? 'no exit code' : `exit ${input.exitCode}`;
    super(`${input.file} ${input.args.join(' ')} failed (${status}): ${input.stderr.trim()}`);
    this.name = 'GitError';
    this.file = input.file;
    this.args = input.args;
    this.cwd = input.cwd;
    this.exitCode = input.exitCode;
    this.spawnCode = input.spawnCode;
    this.stdout = input.stdout;
    this.stderr = input.stderr;
  }
}

/** Copy of the environment with Tuffcode's bearer token removed (spec section 10). */
export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  delete env.TUFFCODE_TOKEN;
  return env;
}

export function runExecutable(
  file: string,
  args: readonly string[],
  cwd: string,
  options: RunOptions = {},
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        cwd,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: options.env ?? scrubbedEnv(),
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const code = (error as NodeJS.ErrnoException).code;
          reject(
            new GitError({
              file,
              args,
              cwd,
              exitCode: typeof code === 'number' ? code : null,
              spawnCode: typeof code === 'string' ? code : null,
              stdout,
              stderr,
            }),
          );
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/**
 * Runs `git <args>` in `cwd`, with `-c core.longpaths=true` added on Windows only.
 * Timeouts and buffer caps are fixed.
 */
export async function runGit(
  args: readonly string[],
  cwd: string,
  options: RunOptions = {},
): Promise<string> {
  const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  const result = await runExecutable('git', [...longPaths, ...args], cwd, options);
  return result.stdout;
}

/** Same as `runExecutable` but returns a discriminated failure instead of throwing. */
export async function tryRunExecutable(
  file: string,
  args: readonly string[],
  cwd: string,
  options: RunOptions = {},
): Promise<TryResult> {
  try {
    const result = await runExecutable(file, args, cwd, options);
    return { ok: true, stdout: result.stdout };
  } catch (error) {
    if (error instanceof GitError) {
      return {
        ok: false,
        exitCode: error.exitCode,
        spawnCode: error.spawnCode,
        stdout: error.stdout,
        stderr: error.stderr,
      };
    }
    throw error;
  }
}

/** Same as `runGit` but returns a discriminated failure instead of throwing. */
export async function tryRunGit(
  args: readonly string[],
  cwd: string,
  options: RunOptions = {},
): Promise<TryResult> {
  const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  return tryRunExecutable('git', [...longPaths, ...args], cwd, options);
}
