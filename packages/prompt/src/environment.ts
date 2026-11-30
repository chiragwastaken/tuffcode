/**
 * Runtime environment guidance, generated from the host the server runs on.
 *
 * The core prompt carries no OS text: every platform-specific instruction lives here,
 * so a Linux or macOS turn is never told about pwsh, taskkill or drive letters. The
 * shell line describes the shell the bash tool actually spawns, not the terminal's
 * configured shell, which can differ and is not what agent commands run under.
 */
export type PromptPlatform = 'win32' | 'linux' | 'darwin';

/** Node reports more platforms than this package branches on; anything else is Unix-like. */
export function promptPlatform(platform: string): PromptPlatform {
  if (platform === 'win32') return 'win32';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

const PATH_RULE =
  'Quote paths that contain spaces, and prefer absolute paths because the working directory can change.';

export function buildEnvironmentSection(platform: PromptPlatform): string {
  if (platform === 'win32') {
    return `# Environment
Platform: Windows.
Shell: pwsh, then powershell, then cmd, each run non-interactively. Do not assume bash, sed, grep, or find exist. Locate a program with where, not which. ${PATH_RULE}
Kill a process tree with taskkill /T /F, not a bare kill. Interactive programs need a pseudo terminal (ConPTY); avoid them in one-shot commands.
Paths longer than 248 characters fail in many APIs; use a short path or the \\\\?\\ prefix. Preserve existing line endings: Windows sources are often CRLF, and new files use LF unless the repository says otherwise.`;
  }
  if (platform === 'darwin') {
    return `# Environment
Platform: macOS.
Shell: bash -lc, falling back to /bin/sh. Locate a program with command -v. ${PATH_RULE}
Kill the process group, not just the parent process. Preserve existing line endings; new files use LF.`;
  }
  return `# Environment
Platform: Linux.
Shell: bash -lc, falling back to /bin/sh. Locate a program with command -v. ${PATH_RULE}
Kill the process group, not just the parent process. Preserve existing line endings; new files use LF.`;
}
