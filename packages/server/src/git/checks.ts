import { GitError, tryRunExecutable } from './runGit.js';

export interface PrCheck {
  name: string;
  state: string;
  bucket: string;
  link: string;
  description: string;
}

export interface ChecksResult {
  checks: PrCheck[];
  /** One warning for a missing CLI or an auth failure; checks is empty in that case. */
  warning?: string;
}

export interface ReadChecksOptions {
  executable?: string;
  /** Prefix args for a test executable, for example `[scriptPath]` when using node. */
  prefixArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

const CHECK_FIELDS = 'name,state,bucket,link,description';
/** `gh pr checks` exits 8 while checks are still running. */
const GH_PENDING_EXIT = 8;
const GH_AUTH_EXIT = 4;
const AUTH_PATTERN = /auth|logged in|credentials|gh auth login/i;

function lastLine(text: string): string | undefined {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.at(-1);
}

/** Extracts the Actions run id from a check link, or null for a non-Actions URL. */
export function parseRunId(link: string): string | null {
  const match = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(link);
  return match?.[1] ?? null;
}

/** Extracts the pull request number from a `.../pull/<n>` URL. */
export function parsePullRequestNumber(url: string | null): number | null {
  if (url === null) return null;
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
  const raw = match?.[1];
  if (raw === undefined) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function field(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  return typeof value === 'string' ? value : '';
}

/** Parses the JSON array `gh pr checks --json` prints, or null when it is not JSON. */
function parseChecks(stdout: string): PrCheck[] | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.map((entry) => {
    const row =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    return {
      name: field(row, 'name'),
      state: field(row, 'state'),
      bucket: field(row, 'bucket'),
      link: field(row, 'link'),
      description: field(row, 'description'),
    };
  });
}

/**
 * Reads `gh pr checks` for one PR. Exit 8 (pending) and exit 1 (a check failed) still
 * print JSON, so stdout is parsed before the exit code is judged. A missing `gh` or an
 * auth failure is a single warning with no retry; any other failure throws.
 */
export async function readChecks(
  cwd: string,
  prNumber: number,
  options: ReadChecksOptions = {},
): Promise<ChecksResult> {
  const executable = options.executable ?? 'gh';
  const args = [
    ...(options.prefixArgs ?? []),
    'pr',
    'checks',
    String(prNumber),
    '--json',
    CHECK_FIELDS,
  ];
  const result = await tryRunExecutable(
    executable,
    args,
    cwd,
    options.env === undefined ? {} : { env: options.env },
  );

  const parsed = parseChecks(result.stdout);
  if (parsed !== null) return { checks: parsed };

  if (!result.ok) {
    if (result.spawnCode === 'ENOENT') {
      return {
        checks: [],
        warning: 'GitHub CLI (gh) was not found, so pull request checks are unavailable.',
      };
    }
    if (result.exitCode === GH_AUTH_EXIT || AUTH_PATTERN.test(result.stderr)) {
      const detail = lastLine(result.stderr) ?? 'run gh auth login';
      return { checks: [], warning: `GitHub CLI (gh) is not authenticated: ${detail}` };
    }
    if (result.exitCode === GH_PENDING_EXIT) return { checks: [] };
    throw new GitError({
      file: executable,
      args,
      cwd,
      exitCode: result.exitCode,
      spawnCode: result.spawnCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
  }

  return { checks: [] };
}
