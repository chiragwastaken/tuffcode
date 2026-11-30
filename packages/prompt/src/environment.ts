/**
 * Runtime environment guidance, generated from the host the server runs on.
 *
 * The core prompt carries no OS text: every platform-specific instruction lives here,
 * so a Linux or macOS turn is never told about pwsh, taskkill or drive letters.
 */
export type PromptPlatform = 'win32' | 'linux' | 'darwin';

/** Node reports more platforms than this package branches on; anything else is Unix-like. */
export function promptPlatform(platform: string): PromptPlatform {
  if (platform === 'win32') return 'win32';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

/** The user's shell first, then the fallbacks, with duplicates removed. */
function shellChain(first: string, rest: readonly string[]): string {
  const chain: string[] = [];
  for (const shell of [first, ...rest]) {
    const name = shell.trim();
    if (name.length > 0 && !chain.includes(name)) chain.push(name);
  }
  return chain.join(', then ');
}

const PATH_RULE =
  'Quote paths that contain spaces, and prefer absolute paths because the working directory can change.';

export function buildEnvironmentSection(platform: PromptPlatform, shell?: string | null): string {
  const chosen = shell?.trim() ?? '';
  if (platform === 'win32') {
    return `# Environment
Platform: Windows.
Shell: ${shellChain(chosen.length > 0 ? chosen : 'pwsh', ['pwsh', 'powershell', 'cmd'])}. Do not assume bash, sed, grep, or find exist. Locate a program with where, not which. ${PATH_RULE}
Kill a process tree with taskkill /T /F, not a bare kill. Interactive programs need a pseudo terminal (ConPTY); avoid them in one-shot commands.
Paths longer than 248 characters fail in many APIs; use a short path or the \\\\?\\ prefix. Preserve existing line endings: Windows sources are often CRLF, and new files use LF unless the repository says otherwise.`;
  }
  if (platform === 'darwin') {
    return `# Environment
Platform: macOS.
Shell: ${shellChain(chosen.length > 0 ? chosen : 'zsh', ['zsh', 'bash', 'sh'])}. Locate a program with command -v. ${PATH_RULE}
Kill the process group, not just the parent process. Preserve existing line endings; new files use LF.`;
  }
  return `# Environment
Platform: Linux.
Shell: ${shellChain(chosen.length > 0 ? chosen : 'bash', ['bash', 'zsh', 'sh'])}. Locate a program with command -v. ${PATH_RULE}
Kill the process group, not just the parent process. Preserve existing line endings; new files use LF.`;
}
