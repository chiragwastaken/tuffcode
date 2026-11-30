# Changelog

All notable changes to Tuffcode are documented here. The format follows Keep a Changelog, and
the project uses semantic versioning.

## [0.3.3] - 2026-11-30

### Prompt
- The base prompt is a 480 token core, down from 1933. It carries identity, doing the work, truth,
  verification, one precedence order, reporting, the four craft rules and three reasoning rules,
  and it names no operating system and no tool, so one core serves every host and adapter.
- The child core fell from 1465 to 318 tokens, and plan mode from 371 to 234. The child keeps the
  working method, evidence and reporting rules and drops skills, the todo list, delegation and
  approvals, so it never promises a tool its profile did not offer.
- A generated environment section describes the host platform and the shell the bash tool actually
  spawns, so a Linux turn is never told about pwsh, taskkill or drive letters.
- Eleven capability-gated sections (investigation, editing, shell, tracking, delegation, memory,
  skills, web, browser, diagnostics and frontend) are emitted only when the turn offers the tools
  they describe. Plan mode is a turn mode, not a capability, and is placed by the turn's mode.
- Per-model variants add at most three lines for Claude, GPT, Gemini and terser models, with a
  default that batches independent tool calls.
- One assembly path builds the core, environment, variant, capability sections, plan mode, custom
  instructions, project rules, skills, brain block, retrieved memory, turn context and user
  message. `prompt.preview` returns the same sections with token counts, and the static prefix
  stays cache-friendly.

### Linux support
- Linux is a first class target alongside Windows. `pnpm build:linux` produces
  `Tuffcode-<version>-x86_64.AppImage`, `Tuffcode_<version>_amd64.deb` and `latest-linux.yml`, with
  a desktop entry, a PNG icon set, `tuffcode` as the package and executable name, and an AppArmor
  userns profile installed by the deb so the sandbox works without setuid. The AppImage uses the
  static runtime and runs without libfuse2.
- The terminal resolves a POSIX shell from `$SHELL`, then bash, sh and zsh, and the pty backend
  loads lazily so a missing native module degrades to a warning instead of failing boot.
- Plugin `.zip` and `.skill` archives list and extract through `unzip` when `bsdtar` is absent.
- POSIX timeouts, aborts and ACP, MCP and provider login termination kill the whole process group,
  so no grandchild survives a stop.
- Path containment resolves symlinks before comparing, so a link inside a worktree cannot reach
  outside it; the worktree lookup folds case only on Windows.
- `HOME` wins over `USERPROFILE` on Linux, and `core.longpaths` is passed to git only on Windows.
- The desktop sets a name and window icon that match the packaged desktop entry, measures the
  window controls overlay inset instead of assuming 140 px, pops the application menu with Alt in a
  frameless window, and stops cleanly on SIGTERM, SIGINT, SIGHUP and logind shutdown.
- Secrets detect the storage backend and fail with a remedy when no keyring is available, and the
  encryption calls are async so a locked keyring does not freeze the window.
- Notifications are retained until they are clicked, report real delivery, and a click focuses the
  window and opens the target thread.
- The tray keeps the server running when the window closes, and an explicit Quit stops it.
- A system theme change repaints the window chrome.
- The Playwright harness runs on Linux with an isolated XDG data directory, and `bench-memory`
  samples the real process tree there.

### Remote access
- The server can serve the built web app to a paired phone: SPA fallback, a per-request content
  security policy, and a service worker with an offline shell. The desktop policy keeps its
  loopback `connect-src`; only the served page gets the wider one.
- Pairing uses an 8 character code from a 32 symbol alphabet, valid for 5 minutes, rate limited,
  stored as an HMAC of the code under a server secret, and replaced by a hashed session row behind
  an `HttpOnly; SameSite=Strict` cookie valid for 30 days.
- A paired device is authorized by a default-deny allowlist per method and per event. It can list
  projects and threads, read and add review comments, send, stream, interrupt, approve, answer a
  subagent question, and read diffs and checkpoints. It is refused the terminal, settings writes,
  provider and MCP changes, permission-mode changes, plugins, diagnostics and git push.
- Revoke, session expiry, bearer-token rotation and disabling the feature cut live sockets. The
  remote listener is separate from the loopback one and closes when the feature is off, so nothing
  beyond loopback is reachable until it is enabled.
- Pairing links are built from the configured public URL, a concrete non-loopback bind address or
  a non-loopback request origin, and refused with `no-public-url` when none exists. Plain HTTP off
  loopback carries the cookie only with an explicit opt-in (`allowInsecureLan`, off by default).
- Settings shows paired and connected devices with a revoke action. The phone layout uses a
  drawer, hides the terminal, and keeps the page interactive while the drawer is closed.
- The served shell rewrites root-relative `./` asset URLs to `/`, so a deep link such as
  `/project/p/thread/t` loads its modules instead of a 404.
- The desktop renders the pairing URL as an inline SVG QR from `uqr`, with a live countdown and a
  Refresh action, and an expired code leaves the page.
- A served page with no session shows one code field and claims through `/pair/claim`, and the
  desktop loopback listener answers 403 `session-auth-unsupported`.
- A wildcard bind picks a deterministic RFC1918 IPv4 address and publishes no candidate until the
  transport and host preflight pass.
- One `dev_<16 hex>` id per database is returned by `GET /bootstrap` and `POST /pair/claim`, and
  the sidebar groups projects and threads by device with a footer switcher.

### Subagents and council
- Every way a child or a council task can stop now leaves a terminal status and a reason the
  parent shows. Deleting a parent thread cancels its live children and removes their rows, a
  cancelled child keeps its reason, and a reply cut by `max_tokens` ends as an error instead of
  finishing quietly.
- One tool profile per role decides what the model is offered, what the policy executes and what
  the prompt names. A parity test holds those three surfaces equal for every role and adapter, and
  a refused call returns a recoverable error that lists the allowed tools.
- Children share one running budget across parents (`subagentConcurrency`, default 4, max 8),
  resumed children count against it, open questions survive a restart, and a worker checkout with
  no commits and no uncommitted work is reclaimed when it finishes.
- The dock shows running children and keeps a failed or cancelled child as its own chip with its
  status dot, instead of folding it into "finished". The pane keeps a tab per child.
- Read-only, plan mode and explorer children judge a command by the shell that will run it
  (POSIX, PowerShell or cmd). Quoted content is allowed when inert and refused only when it hides
  an operator or a denied flag; backslash escapes, command substitution and shell variable
  expansion are refused.
- Council recovery keeps any checkout that holds uncommitted or untracked work, a captain
  escalation no longer strands a plan with a fan-in task, and the runner reserves the turn slot so
  a queued send cannot start a second concurrent turn.
- The timeline shows one row per settled child after the turn that spawned it, and one expandable
  `N subagents` row for live children.

### Checkpoints and git
- A checkpoint includes untracked files, keeps the thread branch where it is, and restores what was
  staged as well as what was modified. A tracked file that `.gitignore` also matches is no longer
  dropped, a clean-tree checkpoint can remove files created after it, and pathspec matching is
  literal.
- The Changes panel can save a checkpoint, and a checkpoint selected as the diff base reports an
  empty diff right after it was taken.
- Commit and push from the thread shows the first `fatal:`, `error:` or `! [rejected]` line, checks
  `gh` before pushing, and lists the files a one-click commit will stage.

### Prompt and providers
- Unresolved review comments are carried into the next turn, newest first, capped at 100 comments
  and 500 characters each under a 2000 token budget, with an omitted count. `delivered_at`
  (migration 17) records the first turn that carried a comment, so it stops repeating without
  being marked resolved.
- The Anthropic adapter sends `thinking: { type: 'adaptive' }` with `output_config.effort` to
  Claude 4.6 and later, and the manual token budget to 4.5 and earlier, and no longer inflates
  `max_tokens` for adaptive turns.
- The composer warns before send about images the attachment budget will drop, using the caps the
  server enforces (`MAX_ATTACHMENT_BASE64_CHARS`, `MAX_SEND_BASE64_CHARS` in contracts).

### MCP and secrets
- The OAuth callback persists the token bundle before it updates its cache, so a failed exchange
  leaves the previous bundle in place.
- `tools/list` follows pagination up to 20 pages, a server resolves by exact id or unique label,
  `isError` results arrive as failures, and a transient spawn, timeout or transport failure retries
  with capped backoff up to ten attempts.
- A connector writes the credential before the row, so a rejected keyring write leaves no row and a
  failed update leaves the previous row and credential intact.
- `TUFFCODE_SECRETS_BACKEND=env` selects a read-only backend, bootstrap and diagnostics expose
  `secretBackend`, and the failure copy names the backend, cause and fix.

### Appearance
- Fifteen editor themes with a one-click preview gallery. The built-in Dark and Light palettes are
  copied from `tokens.css` and a test fails when they drift; text tokens meet 4.5:1 in every
  palette, and Plan has its own foreground token distinct from Running.
- Code blocks highlight again: the content security policy allows `'wasm-unsafe-eval'`, which
  Shiki's WebAssembly needs.
- The theme picker is one Tab stop with arrow keys.

### Performance
- The renderer is minified and split, with `@tuffcode/ui` subpaths for markdown, diff and terminal
  plus lazy inspector and pane panels. The largest initial chunk fell from 2,381 kB to 968.7 kB.
- Vendor adapters load on first use: the server entry went from 3.39 MB to 0.73 MB and reaches
  `/health` in a median 176 ms, from 266 ms.
- `pnpm bench:memory` gates summed private bytes at 300 MB and a 64 MB JS heap, and reports working
  set without gating it. The retired 450 MB working-set target was below the measured floor.
- The 5000 row cap bounds every row type, drops tool calls and turns, and replaces the dropped
  range with one summary notice that carries the counts.

### Reliability and tests
- Process guards log a promise rejected outside a turn instead of taking the server down, and log
  an uncaught exception before exiting, so startup recovery marks the turns that were running.
- The test fixture builds one git repository template instead of spawning seven git processes per
  hook: the suite went from 1065 git spawns to 222 and no longer flakes under load. The pty round
  trip tests use a measured 60 second budget.
- Playwright covers the mobile flow (pairing, service worker, offline shell, two devices with one
  revoked, disable), the proof that every subagent stop has a reason, and the theme palette
  assertions.
- One shutdown controller drains the server on window close, SIGTERM, SIGINT, SIGHUP, a logind
  `powerMonitor` shutdown, and on Windows the window's `query-session-end` and `session-end`, with
  a SIGKILL at `SHUTDOWN_TIMEOUT_MS`.

### Updates
- Linux updater gate: updates require an AppImage or a deb, and every other package reports
  `unavailable` before any feed call.
- The updater has `stable`, `beta` and `nightly` channels. Nightly is one pinned semver prerelease
  per base version, `v0.3.3-nightly`, whose assets are replaced on every merge; the provider reads
  the version from `nightly.yml` inside that release. Stable refuses a downgrade through
  `isUpdateAvailable`.
- AppImage lock release: Restart now releases the single instance lock in `will-quit`, registers
  `before-quit-for-update`, and retries a busy lock using `APPIMAGE_SILENT_INSTALL`.

### Release
- The release workflow builds Windows and Linux artifacts without electron-builder publish, creates
  or reuses the GitHub release, publishes it, and fails verification if the release is still a
  draft.
- v0.3.3 is published from the release commit `38f99e9`.

## [0.3.2] - 2026-11-26

### Fixes
- The provider Vision toggle now applies to existing model rows written before the capability fix.
  On startup, rows with no provenance whose capabilities exactly match the old default shape are
  reset to unknown, so the provider toggle takes effect without re-saving the provider. Discovery
  now records provenance on every row so the repair runs once.
- The bash idle-output window is 60 seconds by default and is exposed to the model as
  `idle_timeout_ms`, so a legitimately silent build can ask for more time instead of being stopped
  at 30 seconds.
- A folder-backed thread whose stored path is temporarily missing opens its terminal at the
  project path instead of failing. Worktree threads keep the clear missing-worktree error.

### Release
- The release workflow builds without electron-builder publish, creates or reuses the GitHub
  release, publishes it, and fails verification if the release is still a draft.

## [0.3.1] - 2026-11-26

### Reliability
- Read-only and plan mode can run read-only commands (`ls`, `git log`, `git status`, `rg`, and
  similar) through a hardened allowlist; writes, redirects, command substitution and known
  executing flags are denied. Explorer subagents can now investigate with the shell, and reading
  a directory lists its entries instead of failing.
- A command that produces no output for 30 seconds is stopped and reported as not run, with its
  partial output and an explicit warning not to claim it passed.
- OpenAI-compatible providers that require `max_completion_tokens` now work; the client picks the
  field per model and retries once when a provider names the other one. The provider Vision toggle
  is honored when discovery reported no hints.

### Council
- The planner, worker and reviewer use the models configured in Settings, with fallbacks, and the
  board and report show the provider error text instead of a bare Failed.
- Council has a Playwright spec covering the planner, task nodes, worker child and failure text.

### Workspace
- New chat opens a workspace dialog and defaults to the project folder, with no implicit project
  or worktree creation. An isolated worktree is an explicit option.
- Deleting a folder-backed thread or its project never removes the checkout; worktree removal
  refuses the repository path and any path outside the worktrees root.
- Worktree provisioning is serialized so two new chats cannot race `git worktree add`.

### Inbox and rules
- A Needs you view lists pending approvals, stalled runs, failures and ready-to-review threads
  across every project, with Allow and Deny inline and a sidebar count badge.
- The prompt loads the project AGENTS.md, CLAUDE.md and .tuffcode/rules/*.md with optional glob
  scoping under a token budget; prompt preview lists the files.
- The dock terminal has a permanent Playwright spec proving a real shell, the thread cwd, and a
  clean reopen.

### Known issues
- Create PR is disabled for a thread that runs in the project folder; open a worktree thread for
  PR work. Folder threads still support diff, checkpoint and commit.
- Read-only bash can read any file the OS user can read; writes, exec and network are blocked.
- Remote OAuth is proven against a local mock authorization server.
- Plugin hooks and agents are listed but never run.
- Codex threads do not get the todo and subagent tools.
- web_fetch does not guard against DNS rebinding.

## [0.3.0] - 2026-11-26

### Reliability
- Thread history is lossless: replay loads every page of events, not the first 200, and replays
  again after a reconnect. Stream deltas coalesce per contiguous segment, and the server batches
  delta writes, so tool calls, approvals, errors and turn boundaries are never evicted from a
  long thread.
- Stop settles the turn exactly once, persists a boundary even when nothing streamed, and an
  immediate Send starts a clean new turn and session instead of merging or conflicting.
- The timeline orders user and assistant rows by turn identity instead of the client clock, and
  the Thinking spinner always clears on finish, error, interrupt or a stacked send.
- A completed turn folds its reasoning, prose and tool calls into one collapsed
  `Ran N tools and thought for Xs` row above the answer; expanding restores the exact order.

### Search
- `Ctrl+F` opens an in-chat find bar with `match X of Y`, Enter and Shift+Enter navigation, and
  Esc to close. It searches every turn, including text inside collapsed steps and tool groups,
  auto-expands the containing disclosure, scrolls the virtualized timeline and highlights matches.
- The `grep` tool prefers ripgrep with Windows-safe spawning and ignore-file respect, and falls
  back to a bounded parallel Node scan. New modes list files or counts instead of full lines.
- The base prompt prefers `grep` and `glob` over shell search.

### Agents
- The Max iterations setting and every loop cap are removed. Long productive runs continue until
  the model stops, the user stops it, context compaction applies, or the same tool call repeats
  three times in a row with no new text.
- Read-only tools in one assistant step run in parallel, while writes, bash, MCP calls and
  anything needing approval stay serial in call order.
- A built-in `edit-tuffcode` skill loads automatically when you ask Tuffcode to change itself or
  its configuration, and routes provider, model, connector and setting changes through the config
  tool.
- The config tool accepts user-supplied provider keys and connector tokens, stores them in the OS
  keychain, and redacts them from emitted tool events. Claude subscription threads get the same
  `config` and `mcp` tools.
- `/reload` refreshes settings, providers, models, connectors, skills, commands and plugins and
  broadcasts the changes, so new configuration appears without a restart.

### Connectors and workspace
- MCP connectors support three auth modes: none, bearer or API key with a custom header, and
  browser OAuth 2.1 with PKCE, discovery, dynamic client registration, a loopback callback,
  automatic refresh, and keychain storage.
- The workspace splits into up to four nested tiles, horizontally or vertically, by dragging a
  tab, a pane or a sidebar chat onto an edge drop zone. Dividers resize, double-click resets, each
  tile keeps its own thread, composer, model and permission controls, and the layout persists.
- Terminal scrollback, font size and cursor style apply live to open terminals, and the update
  channel now selects stable or beta.
- Settings > Notifications has a Send test notification button that reports whether the OS
  supports and showed the notification, with a Focus Assist note.

### Known issues
- Remote OAuth is proven against a local mock authorization server; a live third-party connector
  still needs a manual check.
- Plugin hooks and agents are listed but never run.
- Codex threads do not get the todo and subagent tools.
- web_fetch does not guard against DNS rebinding between its address check and the connection.
- The installer artifact reports `0.0.0` until the release workflow stamps the tag.

## [0.2.0] - 2026-11-26

### Workspace and layout
- The left sidebar opens with New chat, Search and Plugins. Search is a dialog (`/` or
  Ctrl+Shift+F) over chat titles, projects and message text; the inline filter is gone.
- New chats name themselves from the first message with a one-line title; renames are kept, and
  older id-style titles are repaired on startup.
- The right panel is a dock that only appears when a panel is open: Activity, Terminal, Changes,
  Browser and Files toggles plus a `+` menu (terminal, browser tab, side chat, split view). It
  never overlays the chat, resizes by dragging, and the terminal starts only when asked for.
- Other chats can open as side-by-side tiles, up to four panes with draggable dividers.
- The Activity panel merges the old Context tab: environment, colored context usage, prompt
  sections, the todo list, tool calls and subagents with tool counts, tokens and live activity.
- A Files explorer with a filter (`?` for fuzzy matching) and a read-only preview, and a
  sandboxed browser tab for previews and docs.
- A card after a turn shows files changed with line counts, Review changes and Create PR.

### Plugins, skills and connectors
- A Plugins page with search, All, Connectors and Skills tabs, a Verified or Community filter and
  an Add menu (upload a .zip, .skill or SKILL.md; add a remote MCP connector by URL; create a skill
  with AI; add a marketplace). Catalogs come from anthropics/claude-plugins-official,
  knowledge-work-plugins, skills and claude-plugins-community, cached for a day.
- Installing a plugin fetches only its files with a shallow sparse git clone, refuses symlinks and
  paths that escape, and registers its skills, commands and MCP servers; toggling and removing
  apply on the next turn.
- `$name` loads a skill into the message, and agents load other skills on demand with a
  `skill` tool. Project `.claude/skills` and plugin skills are discovered too.
- MCP servers can be remote (Streamable HTTP) with a bearer token kept in the OS keychain. The
  Connectors tab searches the official MCP registry.

### Agents
- A `todo` tool keeps a phased task list per thread, shown live above the composer.
- Subagents can be waited for, messaged, stopped and asked for status; children report back and
  accept follow-ups after they finish. Subagents cannot spawn their own subagents.
- Council threads get every tool regardless of capability switches.
- Claude subscription threads get the todo, subagent, memory, skill and web fetch tools through an
  in-process MCP server.
- A `web_fetch` tool reads public pages; private, loopback and LAN addresses are refused at
  every hop.
- Reasoning effort (off to extra high, plus custom levels) reaches OpenAI-compatible, OpenRouter,
  Anthropic, Claude and Codex providers.
- Switching provider or model mid-chat replays a short digest of the conversation.

### Settings
- Providers and Models are one Models page; large model lists are searchable, and missing context
  and capability data is filled from Ollama, LM Studio and models.dev on refresh.
- Reasoning levels are pills instead of a comma-separated field.
- Your Tuffcode replaces Instructions: name, role, about you, response style, instructions up to
  2000 tokens, and memory on, pause and reset.
- Capabilities are real switches; a new Notifications section adds desktop notifications and
  keeping the computer awake while agents run.
- The composer model menu lists every enabled provider, reasoning levels and per-subagent models.

### Known issues
- Remote connectors cannot sign in with OAuth yet; use a bearer token.
- Plugin hooks and agents are listed but never run.
- Codex threads do not get the todo and subagent tools.
- The browser tab cannot show sites that forbid embedding; open them externally.
- web_fetch does not guard against DNS rebinding between its address check and the connection.
- The installer artifact reports `0.0.0` until the release workflow stamps the tag.
- Codex remains fixture-tested only; its CLI is not installed on this host.


### Sidebar and navigation
- Thread rows are 48px with a title and a meta line; project headers are 32px.
- Subagent and council child threads nest under their parent instead of listing as top-level
  conversations, and open the parent surface.

### Subagents and activity
- The dock above the composer is a compact chip row; the task and prompt are no longer shown.
- The thread header carries a centered Work/Council switch and an Activity button.
- The Activity panel lists running commands with their output tail, subagents and waiting items.

### Council
- The board wraps columns and fits up to 12 tasks, with a state legend.
- A council thread renders its board in the thread body.
- Planner, worker and reviewer run with full tool access, and approval requests are answered
  instead of hanging.

### Models and context
- Provider models store max output tokens, capabilities and reasoning effort.
- Discovery reads nested context windows, max output and modality data from model lists.
- The context limit reports its source, and the 200k fallback is labeled instead of assumed.
- The provider form has an Advanced section for context, output, capabilities and reasoning.

### MCP and self-configuration
- Local stdio MCP servers can be added, tested and removed in Settings > MCP.
- The built-in harness can list and call MCP tools, search and add memory, and change providers,
  models, MCP servers and allowlisted settings through tools.
- Claude subscription threads receive the enabled MCP servers through the Agent SDK. Codex uses
  its own MCP configuration. The memory and config tools are harness-only.

### Updates
- Packaged builds check for updates on launch, download in the background, and ask to restart
  when the update is ready. Settings > Updates now runs the same check through the desktop bridge.

### Brain and prompts
- Brain injection has a real kill switch, standing-rule capture, typed edges and preview ids.
- The base prompt, subagent prompts and council prompts were rewritten from the reference agents,
  thinking.md, APPEND_SYSTEM.md, Chief and Noticing.

## [0.1.2] - 2026-11-25

### Models and providers
- Model discovery for every provider kind: Claude subscription through the Agent SDK, Codex
  through app-server, Anthropic and OpenAI-compatible through their models endpoints, ACP
  through session config options.
- Searchable model popup in the composer and settings, with refresh and manual entry.

### Subagents and council
- Subagent types: explorer, reviewer, notetaker, worker, planner, each with its own prompt.
- Per-type model and fallback model in settings, concurrency cap, isolated worktrees for workers.
- Work and Council switch in the thread topbar; Council starts from one goal box.
- The inspector council tab follows that goal: board, status, cancel and details, plus a single
  switch button in work mode instead of a second goal form.

### Slash commands
- Composer slash commands execute real services through one `commands.run` RPC: the model
  picker, plan and council modes, typed subagents, custom instructions, the prompt budget,
  transcript clear and compact, and a command and skill listing.
- The palette shows argument hints, and unknown slash names fall through as normal messages.

### Composer and timeline
- Composer controls split left (mode, model) and right (attach, permission, send).
- The composer execution switch reads Build and Plan, so it cannot be confused with the topbar's
  Work and Council switch.
- The thread header gives the title the full row: the branch label hides under 1500px and the mode
  switch keeps an icon and a 12px label.
- Timeline renders reasoning, prose, grouped tool calls and the final answer, with copy, retry,
  edit and right-click actions.
- Split panes with draggable splitters and persisted layout.

### Memory and settings
- Context meter, per-model context window and max output tokens, warning threshold,
  auto-compaction, and GitHub Copilot and Azure OpenAI presets.
- Council node board with planner, task, reviewer and report nodes.
- Custom instructions injected per turn within budget, with a prompt preview.
- Interactive brain graph and a memory search tool.
- Light mode caption buttons and window chrome follow the theme.
- Sidebar lists projects and threads only.
- Slash commands now execute real services: /model, /plan, /council, /subagent, /prompt,
  /context, /agents, /clear, /compact, /help.
- Subagent pane with cards, connector line, tabs and cancel; strip when closed.
- Council node board with dependency edges and click-through, restored after reload via council.latest.
- Split panes: two or three resizable panes per thread with draggable splitters, tab drag between panes, keyboard shortcuts and persisted layout.

### Known issues

- Diff pane is narrow with the file tree expanded; collapse the tree for wide lines.
- Council board lives in the inspector; the thread shows status and the goal box.
- Codex adapter and model list are fixture-tested only because the CLI was not installed on the
  release host.
- Compaction trims harness history only, not vendor CLI sessions.
- Idle RAM is above the original target and the renderer bundle is a single chunk (issue #30).
- GitHub Actions intermittently did not fire for new pull request pushes during this round; those
  PRs were verified locally with recorded counts.

## [0.1.1] - 2026-11-24

### Shell and settings

- Redesigned shell with a caption-safe titlebar and a connection popover that shows status,
  port, and version.
- Full-width settings with 12 sections: Appearance, Providers, Models, Agents and tools,
  Permissions, Terminal, Brain, Updates, Diagnostics, Keybindings, Capabilities, and About.
- Capabilities matrix in settings, comparing this build with the tools it replaces.
- Tool settings persist, including enabled tools, the maximum tool iterations, and the shell.

### Providers and sign-in

- Provider gallery with one-click Claude and ChatGPT sign-in.
- Preset API providers: Anthropic API, OpenAI, OpenRouter, DeepSeek, Kimi, Groq, Mistral, xAI,
  Together, and Gemini.
- Local providers for Ollama, LM Studio, and vLLM.
- Native Anthropic Messages adapter.
- Provider login runs in a PTY with live output.

### Review and threads

- Review comments save, list, and resolve from the diff panel.
- Reopened threads show persisted user and assistant messages.
- Diff gutters show real file line numbers, and the file tree collapses.

### Fixes

- Unwrapped Electron `MessageEvent` payloads on `parentPort`, which unblocked keyed provider
  saves and graceful shutdown.

## [0.1.0] - 2026-11-24

First release.

### Desktop

- Electron 44 application for Windows x64 with a per-user NSIS installer, desktop and Start menu
  shortcuts, and an optional `electron-updater` check gated by `TUFFCODE_ENABLE_UPDATES=1`.
- Node server runs in an Electron utility process, listens on `127.0.0.1` with an OS-assigned
  port, and publishes the port plus a bearer token to `~/.tuffcode/server.json`.
- Provider API keys are sealed with Electron `safeStorage` in the main process and never cross
  the IPC bridge to the renderer or reach logs.
- Settings for providers, models, general preferences, keybindings, and an About section with a
  redacted diagnostics export.

### Projects and threads

- Add any git repository as a project and keep multiple projects open in one window.
- Every thread runs in its own git worktree on a `tuffcode/<threadId>` branch, created from the
  project default branch and removed with the thread when requested.
- Thread status, approvals, interruption, and recovery after an interrupted turn.
- Checkpoints snapshot the worktree through `git stash create` and keep the commit reachable
  under `refs/tuffcode/<threadId>/<id>`.

### Providers

- Claude through the Claude Agent SDK.
- Codex through the Codex app-server JSONL protocol.
- ACP agents, including opencode, through the Agent Client Protocol.
- OpenAI-compatible chat completions with streaming, tool calls, and an SSE harness.
- Provider CRUD, connection tests, and model listing from the settings UI.

### Modes and council

- Plan, Work, and Council execution modes.
- Read-only, ask, accept-edits, and full-auto permission modes, mapped onto each adapter.
- Council goals: a planner decomposes the goal, parallel workers run in child threads, and a
  reviewer from another model family checks each change before a pull request opens.
- Council limits: 8 concurrent workers, 12 tasks per goal, 3 review rounds, and 2 goals per
  thread.

### Brain

- Typed memory entries: identity, preference, rule, project, memory, and working note.
- Per-turn selection with a bounded context slice and a live preview of what the next message
  will inject.
- Retrieval kill switch that still keeps the always block.

### Review and terminal

- Diff panel with changed files grouped by directory, inline review comments with resolve,
  and a checkpoint selector.
- ConPTY terminals through `node-pty`, with tabs, resize, and `pwsh.exe`, `powershell.exe`, or
  `cmd.exe` shell detection.

### Under the hood

- One WebSocket carrying a typed JSON envelope validated by Zod, with `PROTOCOL_VERSION` 1.
- SQLite storage with ordered migrations for projects, threads, turns, events, approvals,
  checkpoints, providers, settings, brain entries, and council state.
- Slash commands and skills discovered from `<project>/.tuffcode/commands` and skill files.
- esbuild server bundle, Vitest unit and integration suites, and a Playwright Electron suite.

### Known limitations

- Idle memory is about 510 MB for the 5-process tree, above the 350 MB target.
- First launch after install takes about 3.0 s; warm starts are under 400 ms.
- The Codex adapter is fixture-tested only because the codex CLI was not installed on the release
  host.
- Updates are full downloads; no blockmap is published.
- Release page notes live in this changelog because GitHub rejected the release body edit.

