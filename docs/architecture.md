# Architecture

Tuffcode is one Electron window over a local server process. The renderer never touches the
filesystem, git, PTY, or provider CLIs; everything goes through one authenticated WebSocket.

## Processes

```
Electron main
  BrowserWindow (renderer, contextIsolation, sandbox, no Node)
  utilityProcess.fork(server.js)     Node 24 ABI
    process guards                   unhandled rejection logged, uncaught exception exits
    node:http on 127.0.0.1:random    /health, SPA assets in production
    WebSocket /ws                     one connection, bearer token
    remote listener, off by default  built web app, pairing, cookie sessions, allowlist
    node:sqlite                      %LOCALAPPDATA%/Tuffcode/tuffcode.db
    node-pty                         one session per terminal tab
    adapter subprocesses             claude, codex app-server, ACP agents
    git and gh                       worktrees, diffs, draft PRs
  safeStorage                        provider keys, never sent to the renderer
```

Startup: main acquires the single-instance lock, spawns the server, waits for
`{ type: 'ready', port }`, then loads the renderer with the port. The server writes
`server.json` with the port and a bearer token to `~/.tuffcode`. Shutdown sends
`{ type: 'shutdown' }`; one bounded controller covers window close, POSIX signals, a logind
shutdown and a Windows session end, the server disposes terminals, subagents, sessions and the
database, and the utility process is killed at `SHUTDOWN_TIMEOUT_MS` if it does not exit.

The server installs process guards before it opens the database. A promise rejected outside a turn
is logged and the server keeps serving, because Node's default would kill every running turn
without a status. An uncaught exception is logged and the process exits, and startup recovery then
marks the turns that were running.

## Packages

| Package | Responsibility |
| --- | --- |
| `apps/desktop` | Electron main and preload, window chrome, secrets, updater, server lifecycle |
| `apps/web` | React renderer: router, store, RPC client, sidebar, timeline, composer, inspector |
| `packages/contracts` | Zod schemas for entities, RPC methods, adapter and server events, settings |
| `packages/server` | SQLite and migrations, WS transport, remote access policy and sessions, projects, threads, runner, subagents, brain, council, providers, model catalog, git, PTY, commands, skills |
| `packages/adapters` | Claude Agent SDK, Codex app-server, ACP, OpenCode, OpenAI-compatible, Anthropic Messages |
| `packages/prompt` | Core system prompt, generated environment, capability-gated sections, per-model variants, assembly, tool schemas, council and subagent prompts, turn context |
| `packages/ui` | Design tokens and primitives, themes, markdown, diff, terminal. The last three are subpath exports, so the renderer loads them on demand |
| `packages/shared` | Paths, Windows path helpers, logger with rotation and redaction, ids, EOL |

Dependency rule: the renderer imports `contracts` and `ui` only. The server imports
`contracts`, `adapters`, `prompt`, and `shared`. Nothing imports `apps/web` from the server.

## Wire protocol

Requests: `{ id, method, params }`. Responses: `{ id, ok: true, result }` or
`{ id, ok: false, error: { code, message } }`. Server pushes:
`{ kind: 'event', type, threadId?, seq?, payload }`. Every frame is validated with Zod on both
sides. `PROTOCOL_VERSION` is 1.

Thread events are durable: each event is written to `events` with a per-thread `seq` before it is
broadcast, so a reconnect replays from `sinceSeq`. The renderer keeps at most 5000 events per
thread in memory and loads older pages on demand. At the cap it drops tool calls and turns and
replaces the dropped range with one summary notice that carries the counts. SQLite keeps every
event; only the in-memory view is trimmed.

## Threads and worktrees

A thread is the unit of work: project, provider and model, execution mode, permission mode, a git
worktree on branch `tuffcode/<threadId>`, checkpoints, diff, and PR. Creating a thread provisions
the worktree under `%LOCALAPPDATA%/Tuffcode/worktrees/<projectId>/<threadId>`.

A checkpoint is a commit tree built in a throwaway index seeded from the real index, so it
includes untracked files and files that `.gitignore` also matches, and it records the index tree
as a second parent so a revert restores what was staged as well as what was modified. The thread
branch never moves: the snapshot lives in `refs/tuffcode/<threadId>/<id>` and the working tree is
rewritten from it. A clean worktree stores HEAD itself, since its tree is already the snapshot, and
a revert compares trees rather than commits, so files created after a clean checkpoint are still
removed. Pathspecs are literal, so a name with `[` or `*` is matched as written. The
Changes panel can save a checkpoint on demand, and a checkpoint selected as the diff base is read
through its own index, so the diff right after it was taken is empty.

## Providers and models

Every provider is an adapter behind one session interface and one event union. Provider kinds:
`claude` (subscription CLI), `codex` (subscription CLI), `anthropic` (API key, native Messages
API), `openai-compatible` (API key or local endpoint), `acp`, and `opencode`.

Models are discovered: Claude through the Agent SDK, Codex through app-server, Anthropic through
`/v1/models`, OpenAI-compatible through `/models`, ACP through session config options. Results are
cached per provider; manual entry remains available when a gateway returns nothing.

Secrets live in the desktop process, sealed with `safeStorage`. The server asks for a secret over
the utilityProcess message port with a request id; replies never contain the value for writes.
The parentPort delivers `MessageEvent` objects, so the server unwraps `.data`.

## Prompt assembly

The core is 480 tokens, model-agnostic and platform-agnostic. A generated environment section
carries the host platform and the shell the bash tool actually spawns, and a per-model variant adds
at most three lines for Claude, GPT, Gemini and terser models. Eleven capability-gated sections
(investigation, editing, shell, tracking, delegation, memory, skills, web, browser, diagnostics and
frontend) are emitted only when the turn offers the tools they describe; plan mode is a turn mode
and is placed by the turn's mode. The child core is 318 tokens and plan mode is 234.

One assembly path builds the core, environment, variant, capability sections, plan mode, custom
instructions (max 4000 tokens), project rules, skills, the brain always block (400), retrieved
memory (400, at most 8 entries), turn context (date, mode, cwd, project) and the user message. The
static prefix stays cache-friendly, and `prompt.preview` returns the same sections with token
counts. Raw planning documents are never injected.

## Brain

SQLite tables hold identity, preference, rule, project, memory, working note, and edges. FTS5
provides search with sync triggers. The selector scores by BM25, importance, recency, and use
count, dedupes, and caps the slice. The renderer draws the graph from `brain.graph`; the agent can
call `memory.search` with the same budget rules.

## Subagents

Types: explorer (read-only mapping), reviewer (nine-point rubric), notetaker (writes memory),
worker (implements in its own worktree), planner (decomposes goals). Each type has a model and a
fallback in settings, and one tool profile (`ToolProfile` in contracts) that decides what the
model is offered, what the policy executes and what the prompt names. A parity test holds those
three surfaces equal for every role and adapter. A refused call returns a recoverable error that
lists what the profile allows, so a child cannot burn a turn on a tool it never had.

Children stream events to the parent thread with a child id and can be cancelled individually.
One running budget is shared by every parent (`subagentConcurrency`, default 4, max 8), and a
resumed child counts against it. An open question is written to the mailbox, so it survives a
restart and an answer after the restart lands in the transcript. Every way a child can stop leaves
a terminal status and a reason: a parent's deletion cancels its live children and removes their
rows, a cancelled child keeps its reason, and a reply cut by `max_tokens` ends as an error. A
worker checkout with no commits and no uncommitted work is reclaimed when it finishes. Child
threads nest under the parent in the sidebar and open in a pane, never as their own conversation,
and the dock keeps a failed or cancelled child as its own chip.

## MCP and extra tools

Local stdio MCP servers live in `mcp_servers` and are managed from Settings > MCP. A small JSON-RPC
client speaks initialize, tools/list and tools/call with a 10s timeout, a 60s tool cache, and a
64 KiB result cap. The harness offers one `mcp` tool with list and call actions, plus `memory`
(search, add) and `config` (provider.add, provider.model.add, mcp.add, settings.set with an
allowlist). They are outside `enabledTools`, classified by permission mode, and reach the server
through one extra-tool port injected into the adapter dependencies. Tool input is redacted before
it is persisted or broadcast. The port exists only in the two harness adapters
(openai-compatible and anthropic), so the `mcp`, `memory` and `config` tools are harness-only. The
Claude subscription adapter instead receives the enabled stdio servers through the Agent SDK
`mcpServers` option, so Claude threads get native MCP tools. Codex keeps its own MCP config.

A call resolves a server by id or unique label, and a server-side result is flattened into text.
`tools/list` follows pagination up to 20 pages, `isError` results are preserved, and a transient
spawn, timeout or transport failure retries with capped backoff up to ten attempts. A connector
writes the credential before the row, so a rejected keyring write leaves no row and a failed update
leaves the previous row and credential intact. A failed OAuth or refresh is reported through
`mcp.test` with a `detail` sentence, and a failed refresh sets `needsAuth` on `mcp.oauth.status`;
the stored bundle is left untouched, so the status never says connected while nothing is stored.

## Council

Council is a thread execution mode. The planner returns a JSON task list, the server provisions a
child thread per task, workers implement, a reviewer from a different model family gates each
task, and the result is reported in the parent thread. Caps: 8 concurrent workers, 12 tasks, 3
review rounds.

## Remote access

The app is desktop only by default: the server binds `127.0.0.1` and the renderer connects over
that socket. Remote access adds a second listener, created only while `remote.enabled` is set, on
`remote.bindHost` and `remote.port` (defaults `127.0.0.1` and 4310). Switching the feature off
closes it and cuts every paired socket, so nothing beyond loopback is reachable until it is on.

That listener serves the built web app with an SPA fallback and a per-request content security
policy, and rewrites root-relative `./assets/...` references in the shell to `/assets/...`, so a
deep link such as `/project/p/thread/t` loads its modules. The desktop window keeps its own
policy, which stays loopback-only for `connect-src`.

Pairing: `POST /pair/create` returns a link and a code of 8 characters from a 32 symbol alphabet,
valid for 5 minutes, rate limited per source, and stored as an HMAC of the code under a server
secret (`packages/server/src/auth.ts`). `POST /pair/claim` consumes the code and writes a session
row whose cookie value is stored only as a SHA-256 hash. The cookie is `HttpOnly; SameSite=Strict`
and lasts 30 days; it is marked `Secure` only when a public URL is configured and the request
arrived over loopback with `x-forwarded-proto: https`. A pairing link is built from
`remote.publicUrl`, else from a concrete non-loopback bind address, else from a non-loopback
request origin, and refused with `no-public-url` when no candidate passes. Plain HTTP off loopback
carries the cookie only with `remote.allowInsecureLan`, off by default.

The desktop shows the pairing code and URL as text with a Copy link and a static expiry time, and
renders the link as an inline SVG QR from `uqr` with a live countdown and Refresh. A served page
with no session shows one code field that claims through `/pair/claim`; the loopback listener
answers 403 `session-auth-unsupported` because a loopback page cannot hold a remote session.

A wildcard bind picks a deterministic RFC1918 IPv4 address and publishes no candidate until the
transport and host preflight pass. A concrete non-loopback bind, a non-loopback request origin or a
configured `publicUrl` supplies the base, and the claim endpoint still enforces the transport.

One `remote_state['device_id']` value (`dev_<16 hex>`) is written on first use and returned by
`GET /bootstrap` and the claim result, and a renderer registry groups projects and threads by
device with a footer switcher.

Authorization is default deny, enforced on the server for every frame
(`packages/server/src/remote-policy.ts`): a method or event not on the allowlist is refused, and
parameter guards refuse a permission-mode change, a council start and a thread created above the
desktop default. A paired device can read projects, threads, diffs, checkpoints, comments and
subagents, send, interrupt, approve, answer a subagent question and resolve a comment. It has no
terminal, no settings write, no provider, MCP or plugin change, no diagnostics export and no git
push. `dispatch` receives a principal, so a method added later is closed to remote sessions until
someone lists it.

Sockets are registered per session (`packages/server/src/remote-sockets.ts`), each frame re-verifies
its session, and a sweep covers expiry. Revoke, expiry, bearer-token rotation and disabling the
feature therefore cut a live connection in the same request that changes the state.

The phone layout uses a drawer, hides the terminal, and installs a service worker with an offline
shell. Settings shows paired and connected devices and can revoke each one.

## Security

Loopback-only server by default, with the remote listener off until it is enabled and a default-deny
method and event allowlist on it. The bearer token is compared with `timingSafeEqual`, every frame
is validated with Zod, file tools are confined to the worktree with realpath checks, `bash` has a
timeout and a process-tree kill, there is no telemetry, and the logger redacts five secret patterns
before writing. The config tool never accepts a credential, MCP env keys that look like secrets are
rejected, and tool input is redacted before persistence and broadcast.

`safeStorage` is the only writable secret backend, with no plaintext fallback. A read-only
`TUFFCODE_SECRETS_BACKEND=env` backend reads keys from the environment, and a secrets status (mode,
backend, encryption availability, detail) is exposed in bootstrap and diagnostics. The failure copy
names the backend, cause and remedy, and a connector writes its credential before its row.

The renderer policy allows `'wasm-unsafe-eval'` in `script-src`, which the syntax highlighter needs
to compile its WebAssembly, and nothing else beyond `'self'`. The served phone page gets its own
policy per request, with the loopback `connect-src` replaced by the address the phone connected to.

## Updates

The updater runs only in a packaged build, and `TUFFCODE_DISABLE_UPDATES=1` disables it everywhere.
On Linux, updates require an AppImage or a deb, and every other package reports `unavailable`
before any feed call.

The channel is `stable`, `beta` or `nightly`. Beta and nightly allow prereleases, and stable
refuses a downgrade through `isUpdateAvailable`. Nightly is one pinned semver prerelease per base
version, `v0.3.3-nightly`, whose assets are replaced on every merge; electron-updater reads the
version from `nightly.yml` inside that release rather than from the tag.

An AppImage Restart now releases the single instance lock in `will-quit`, registers
`before-quit-for-update`, and retries a busy lock through `APPIMAGE_SILENT_INSTALL`.

## Testing

Vitest covers contracts, shared, server (real SQLite and real git repositories), adapters
(fixtures, no vendor CLIs), prompt budgets, brain selection, and renderer logic. The git fixture
builds one repository template per run and copies it into each test, so the suite does not spawn
seven git processes per hook. The pty round-trip tests use a measured 60 second budget, because
`node-pty` spawns the shell synchronously and an interactive PowerShell loads its profile first.

Playwright launches the built Electron app against a mock OpenAI-compatible server for boot,
streaming, approvals, diff, restart, settings, provider gallery, persisted user messages, the
subagent stop proof, and the mobile flow. The mock branches on a marker in the last user message,
so a spec can ask for a slow stream, a failure, a cancelled child or a reply cut mid-stream. The
mobile specs run in mobile browser projects against a server started from the built bundle, with
the pairing link, the service worker and the offline shell. `pnpm bench:memory` prints chunk sizes
and start medians, gates summed private bytes at 300 MB and a 64 MB JS heap, and reports working
set without gating it.
