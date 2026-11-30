# Tuffcode

Local-first desktop app for agentic coding on Windows and Linux. One window, many agents, your
machine.

Tuffcode runs coding agents against your real repositories in isolated git worktrees. It uses
the provider CLIs already installed on your machine or any OpenAI-compatible endpoint, and
keeps projects, threads, diffs, memory, and terminals in one Electron window.

## Features

- **Projects and threads.** Add any git repository, then run several threads per project side
  by side.
- **Git worktrees.** Every thread gets its own worktree on a `tuffcode/<threadId>` branch, so
  agents never collide with your checkout or with each other.
- **Providers.** Claude subscription through the installed CLI, ChatGPT subscription through
  Codex, Anthropic API keys, OpenAI-compatible endpoints (OpenRouter, DeepSeek, Kimi, Groq,
  Mistral, xAI, Together, Gemini), local models (Ollama, LM Studio, vLLM), and ACP agents.
  Keys stay in the desktop process and are sealed with Electron `safeStorage`, with no plaintext
  fallback. A secrets status in Settings reports the backend and encryption availability, and a
  read-only `TUFFCODE_SECRETS_BACKEND=env` backend reads keys from the environment.
- **Model discovery.** Every provider lists its real models, including context window, max
  output, vision and reasoning metadata when the endpoint reports it. Pick one from the composer
  popup or settings; refresh on demand; type a model id when a gateway returns nothing. The
  provider form has an Advanced section for the same values.
- **Modes.** Work, Plan, and Council, plus read-only, ask, accept-edits, and full-auto
  permissions. Work and Council switch from the centered app topbar.
- **Subagents.** Explorer, reviewer, notetaker, worker, and planner types, each with its own
  prompt, model, and fallback model, and each held to one tool profile so it is never offered a
  tool it cannot use. Child threads nest under their parent in the sidebar and stream into a side
  pane; workers get isolated worktrees. Every stop leaves a status and a reason, children share
  one running budget, an open question survives a restart, and the dock keeps a failed or
  cancelled child visible instead of folding it into "finished". Timeline rows show each settled
  child after the turn that spawned it.
- **Activity.** A top-right button opens the running tool calls, subagents, finished commands
  and waiting items, with output tails and a click through to each child.
- **Council.** A planner splits a goal into tasks, workers run in parallel child threads, and a
  reviewer from another model family checks each change before a pull request opens.
- **Brain.** Typed memory entries selected per turn, a kill switch, standing-rule capture, typed
  links, a live prompt preview with injected entry ids, an interactive node graph, and memory
  search and add tools for the agent.
- **MCP.** Local stdio and remote HTTP MCP servers are managed in Settings > MCP. Connectors
  support three auth modes: none, a bearer token or API key with a custom header, and browser
  OAuth 2.1 with PKCE, discovery, dynamic client registration, a loopback callback and automatic
  refresh. Tokens live in the OS keychain. The built-in harness reaches them through one `mcp`
  tool, and Claude subscription threads receive the same servers through the Agent SDK. Codex
  keeps its own MCP configuration. Pagination of `tools/list`, server-side tool failures surfaced
  as failed results, transport retries, and credential-first connector saves are included.
- **Self-configuration.** A built-in `edit-tuffcode` skill loads automatically when you ask
  Tuffcode to change itself. The agent can add a provider or model, add an MCP server and change
  an allowlisted setting through a `config` tool, and a credential you give it in chat is written
  to the OS keychain and redacted from tool events. `/reload` refreshes providers, models,
  connectors, skills, commands and settings without a restart.
- **Diff review.** Changed files grouped by directory, real file line numbers, inline review
  comments, checkpoint comparison, and a collapsible file tree. Unresolved comments are carried
  into the next turn once, so the agent answers them without repeating them forever.
- **Timeline.** Reasoning, prose, grouped tool calls with results and diffs, and a final answer,
  with copy, retry, edit, and right-click actions. A finished turn folds its pre-answer work into
  one `Ran N tools and thought for Xs` row that expands to the exact original order. History is
  lossless in SQLite: every event page replays and deltas coalesce. The renderer keeps a 5000 row
  window that trims rows when the cap is reached and replaces the dropped range with one summary
  notice, while the full transcript stays on disk.
- **Search.** `Ctrl+F` searches the active conversation, including text inside collapsed steps and
  tool groups, expands what it needs, scrolls the virtualized timeline and highlights matches. The
  agent's `grep` tool prefers ripgrep with a fast parallel fallback and can list files or counts.
- **Stop and send.** Stop settles the turn once with a visible boundary, and an immediate Send
  starts a clean new turn instead of merging or colliding. The Thinking spinner always clears.
- **Panes.** Up to four nested tiles, side by side or stacked, created by dragging a tab, a pane or
  a sidebar chat onto an edge drop zone. Dividers resize, double-click resets, and every tile is a
  full session surface with its own thread, composer, model and permission controls.
- **Terminal.** ConPTY terminals through `node-pty` on Windows and a POSIX pty on Linux, with tabs
  and the host shell. Scrollback, font size and cursor style apply live.
- **Approvals and checkpoints.** Tool calls that need consent render as approval cards. A
  checkpoint snapshots the worktree including untracked files without moving the thread branch,
  the Changes panel can save one on demand, and a revert restores the staged and unstaged state
  of that moment.
- **Editor themes.** Fifteen themes with a one-click preview gallery. Dark and Light match the
  shipped design exactly, text tokens meet 4.5:1 in every palette, and code blocks, the diff
  viewer and the terminal follow the palette.
- **Remote access.** Pair a phone with a one-time code and drive the app from it: read threads,
  send, watch the reply stream, stop, and answer approvals. A paired device gets a default-deny
  allowlist, so it has no terminal, no settings writes, no provider or MCP changes and no git
  push; revoking it, or switching the feature off, cuts it immediately. The listener stays on
  loopback until you enable it, and plain HTTP off loopback needs an explicit opt-in. The desktop
  shows the pairing link as a QR with a countdown, the phone can claim by typing the code, a
  wildcard bind discovers and preflights a LAN address, and the sidebar groups chats by device with
  a switcher.
- **Settings.** Providers, models, subagent models, custom instructions, appearance, agents and
  tools, permissions, terminal, brain, updates, diagnostics, capabilities, notifications,
  keybindings, and remote access with its paired and connected devices. Notifications has a test
  trigger that reports whether the OS showed the banner.
- **Installer.** A per-user NSIS installer for Windows x64, and AppImage and deb packages for
  Linux x64. Packaged builds check for updates on launch, download in the background, and ask you
  to restart when it is ready, on the stable, beta and nightly channels. Nightly is one pinned
  release whose assets are replaced on every merge. On Linux, updates require an AppImage or a deb,
  and Restart now releases the AppImage single instance lock.

Since v0.3.2, `main` adds remote access for a paired phone with a per-method allowlist, fifteen
editor themes, checkpoints that include untracked files, review comments carried into the next
turn once, one tool profile per subagent role with a reason for every stop, and a minified,
split renderer and server bundle. It also adds QR and typed-code pairing, LAN address discovery
behind a preflight, a device-grouped sidebar with a switcher, timeline rows for subagents, MCP
pagination with honest tool failures and credential-first connector saves, a pinned nightly
update channel, the Linux updater gate, AppImage lock release, a single shutdown controller, and a
private-byte memory gate that retires the 450 MB working-set target. All of it ships in v0.3.3.

v0.3.3 rewrote the prompt as a 480 token core, down from 1933, with a generated environment
section, eleven capability-gated sections, per-model variants and one assembly path shared by the
runner and the preview. The child core fell from 1465 to 318 tokens and plan mode from 371 to 234.
It also ships the Linux AppImage and deb build and the pinned nightly channel. v0.3.2 repairs
existing model capability rows so the Vision toggle applies, raises and exposes the bash idle
window, falls back to the project folder when a folder thread path is missing, and makes the
release workflow publish reliably. v0.3.1 fixes explorer tools, provider token compatibility,
council models and failure text, terminal truth, and makes new chats open in the project folder
with an optional worktree; it adds the Needs you inbox and project rules discovery. v0.3.0 added
lossless history, reliable Stop, folded steps, Ctrl+F, fast grep, no iteration cap, the
edit-tuffcode skill, /reload, MCP OAuth and nested tiles. v0.2.0 added the Claude Desktop parity
workspace, the plugins hub, image attachments, nested subagents, the Activity panel, model
metadata, MCP, self-configuration, brain links and a rewritten prompt set.

The full shipped, next and deferred feature list is in [docs/features.md](./docs/features.md).

## Requirements

- Windows 10 1809 or newer (x64), or Ubuntu 24.04 (x64)
- Node.js 24 or newer
- pnpm 11 (`corepack enable` then `pnpm install`)

Node and pnpm are needed to build from source. The installer is self-contained.

## Install

Download `Tuffcode-Setup-<version>.exe` from the
[latest release](https://github.com/tuffcode-net/tuffcode/releases/latest) and run it. The
installer is per-user and does not require elevation. Unsigned builds can trigger SmartScreen;
see [docs/install.md](./docs/install.md) for silent install, code signing, and troubleshooting.

On Ubuntu, download `Tuffcode_<version>_amd64.deb` and install it with
`sudo apt install ./Tuffcode_<version>_amd64.deb`, or run
`Tuffcode-<version>-x86_64.AppImage` directly. The deb installs a desktop entry and an AppArmor
profile so the sandbox works without setuid. See [docs/install.md](./docs/install.md) for the
AppImage runtime, state paths, and uninstall.

## Build from source

```powershell
pnpm install
pnpm build:server   # bundle the server to packages/server/dist/server.js
pnpm build:win      # Electron bundles and the NSIS installer
```

`pnpm build:win` runs `build:server` first, so the bundle is current. The installer lands in
`apps/desktop/dist/Tuffcode-Setup-<version>.exe`. For development, `pnpm dev` runs the Electron app
with hot reload and uses the TypeScript sources directly.

On Linux, `pnpm build:linux` runs `build:server` first and produces
`Tuffcode-<version>-x86_64.AppImage`, `Tuffcode_<version>_amd64.deb` and `latest-linux.yml` in the
same directory.

## Test

```powershell
pnpm test       # Vitest unit and integration tests
pnpm test:e2e   # Playwright Electron suite, builds both artifacts first
pnpm check      # typecheck, lint, and emdash scan
```

## Architecture

- `apps/desktop`: Electron main and preload. Starts the server in `utilityProcess.fork()`,
  seals secrets with `safeStorage`, and exposes a narrow IPC bridge. A single shutdown controller
  drains the server on window close, a POSIX signal, a logind shutdown or a Windows session end.
- `packages/server`: all Node-side logic: WebSocket server, SQLite, runner, git, PTY, brain,
  council, providers, commands, and skills. It also serves the built web app to a paired phone
  when remote access is enabled, through a second listener that is off by default, and installs
  process guards so a rejected promise outside a turn cannot take it down.
- `apps/web`: React renderer. It has no Node builtins and reaches the server only over one
  loopback WebSocket carrying a typed JSON envelope: requests are `{ id, method, params }`,
  responses are `{ id, ok, result }` or `{ id, ok: false, error }`, and server pushes are
  `{ kind: 'event', type, ... }` frames. Zod validates every frame. The renderer is minified and
  split, so markdown, diff, terminal, the inspector and pane panels load on demand.
See [docs/architecture.md](./docs/architecture.md) for the process model, wire protocol, prompt
assembly, subagents and testing.

- `packages/contracts` (Zod schemas and wire types), `packages/adapters` (Claude, Codex, ACP,
  OpenAI-compatible), `packages/prompt` (core system prompt, generated environment,
  capability-gated sections, per-model variants, assembly, tools, council and subagent prompts),
  `packages/ui` (design system), `packages/shared` (paths, ids, logger, Windows helpers).

The server listens on `127.0.0.1` with an OS-assigned port and writes the port plus a bearer
token to `~/.tuffcode/server.json`. A second listener for a paired phone exists only while remote
access is enabled, on the configured interface and port. Data lives in the platform data directory
(`%LOCALAPPDATA%\Tuffcode` on Windows, the XDG data directory on Linux) and holds `tuffcode.db`,
logs and worktrees. See [AGENTS.md](./AGENTS.md) for contribution rules.

## License

MIT. See [LICENSE](./LICENSE).
