# Merge order

The order in which the open pull requests should be merged so that each lands on a
green `main`, with no base-inclusive diff and no double merge. Generated from the
GitHub API on 2026-11-30 against `main` at `eda3877`.

Open pull requests: **113**. Stacked on another open PR: **26**. Merge tiers: **3**.

## Rules

1. Merge one PR at a time, top to bottom. Do not batch.
2. Rebase onto `main` before merging. Never force push `main`.
3. Wait for `main` to go green after each merge. If it goes red, stop and fix before the next.
4. A stacked PR merges only after every PR in its Base column. Merging it earlier pulls the
   base's commits into `main` twice.
5. Every PR that appends to `packages/server/src/db/migrations.ts` merges in ascending PR
   number and is rebased onto the previous one, because the file is append-only.

## Hard constraints

**Migrations.** #418, #422, #426, #459, #524 all append to `packages/server/src/db/migrations.ts`. Merge them in that order and rebase
each onto the previous one. The composed tree in `.tuffcode-ops` proves they coexist.

**Stacks.** #380, #396, #407, #411, #425, #430, #431, #433, #437, #443, #446, #450, #451, #457, #463, #464, #471, #474, #503, #504, #506, #515, #516, #518, #524, #527 contain another open PR's commits. Their Base column names it.


## Tier 0

Independent of every other open PR. Any order works within the tier; the groups
below keep related files adjacent so a rebase is small when one lands.


### ci

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #420 | feat: nightly build workflow with checksums and a smoke install | 1f +424/-0 | green | signed off |
| #441 | feat: cross platform release with manifest checksum verification | 1f +297/-42 | green | signed off |

### server

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #371 | bug: HTTPS reverse proxy is refused by the origin and host checks | 4f +249/-14 | green | signed off |
| #372 | bug: terminal cannot open on Linux because the shell fallback list is Windows only | 4f +214/-20 | green | signed off |
| #373 | bug: zip and .skill plugin archives cannot be extracted on Linux | 2f +366/-31 | green | signed off |
| #374 | bug: CLI discovery depends on which(1) and fails silently | 2f +89/-18 | green | signed off |
| #376 | bug: worktree lookup folds case on every platform | 2f +80/-2 | green | signed off |
| #382 | feat: discover and classify bind interfaces for remote access | 8f +375/-4 | green | signed off |
| #383 | bug: HOME loses to USERPROFILE on Linux and longpaths leaks to git | 5f +114/-7 | green | signed off |
| #386 | fix: projects test forces Windows separators and fails on Linux | 1f +8/-3 | green | signed off |
| #405 | feat: attach language server diagnostics to edit and write results | 17f +2871/-6 | green | signed off |
| #410 | feat: parse a patch into hunks with stable ids | 2f +346/-0 | green | signed off |
| #412 | bug: git worktree test flakes with ENOENT .git/objects/maintenance.lock in the test-supp | 2f +114/-7 | green | signed off |
| #413 | feat: ESLint diagnostics through the workspace CLI | 11f +3101/-0 | pending | signed off |
| #416 | feat: web search provider core with a Brave backend | 9f +582/-0 | green | signed off |
| #417 | feat: read pull request checks through gh | 7f +324/-9 | green | signed off |
| #418 | feat: link messages and checkpoints to their turn | 18f +236/-21 | green | signed off |
| #419 | feat: browser request and reply bridge over the desktop port | 7f +760/-2 | green | signed off |
| #422 | feat: persist per turn usage with cache and reasoning counts | 11f +556/-4 | green | signed off |
| #426 | feat: spend and cache savings in the Activity panel with soft warnings | 22f +1421/-7 | green | signed off |
| #428 | feat: expand @ mentions into a bounded prompt section | 11f +760/-0 | green | signed off |
| #429 | feat: send now stops the turn and sends the pending set once | 16f +854/-23 | green | signed off |
| #432 | feat: language server core with TypeScript diagnostics | 9f +2504/-0 | green | signed off |
| #435 | feat: repo map core with a ranked definition tree | 2f +967/-0 | green | signed off |
| #436 | fix: Windows adapter factories resolve vendor CLIs to the extensionless shim | 2f +145/-4 | green | signed off |
| #439 | feat: apply or discard a subset of hunks | 6f +790/-2 | green | signed off |
| #442 | feat: resolve model prices and estimate spend with cache savings | 4f +347/-4 | green | signed off |
| #445 | feat: steer a running turn at the next tool step | 16f +767/-10 | green | signed off |
| #459 | feat(providers): discover models from a saved endpoint and keep manual entries | 18f +659/-59 | green | signed off |
| #462 | fix(remote): accept the published pairing host in the host and origin policy | 4f +131/-8 | green | signed off |
| #473 | fix(server): refuse /clear and /compact on every live thread status | 9f +285/-36 | green | signed off |
| #480 | fix(web): render and replay the compact digest, fold whole turns | 14f +692/-25 | green | signed off |
| #484 | fix: diagnose unavailable secret storage and add an env secrets backend | 30f +1029/-112 | green | signed off |
| #489 | fix(mcp): keep connector credentials and OAuth status honest when a secret write fails | 33f +1402/-145 | green | signed off |
| #494 | feat(remote): expose a stable device id from bootstrap and the claim | 8f +132/-8 | green | signed off |
| #525 | feat(cli): connect and serve from the installed binary | 18f +2333/-35 | green | signed off |

### adapters

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #378 | fix: POSIX timeouts and aborts orphan grandchild processes | 11f +623/-72 | green | signed off |
| #390 | fix: ACP resource links build malformed file URLs for Windows paths | 2f +50/-2 | green | signed off |
| #403 | feat: carry cache and reasoning token fields in usage events | 9f +112/-3 | green | signed off |
| #421 | feat: expose todo and subagent tools to Codex threads | 5f +473/-7 | green | signed off |
| #440 | feat: carry tool result images into vision capable models | 7f +559/-5 | green | signed off |
| #456 | fix(mcp): make server tools callable and surface tool failures | 24f +1346/-163 | green | signed off |
| #492 | fix(codex): gate the CLI on the provider auth, not on a ChatGPT login | 5f +535/-20 | green | signed off |
| #513 | fix(adapters): bound provider request retries with one shared per-turn budget | 18f +1239/-138 | green | signed off |
| #521 | fix: gate the config tool skill on the turn's tools | 48f +2670/-408 | green | signed off |

### desktop

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #379 | feat: build AppImage and deb through build:linux | 10f +41/-0 | green | signed off |
| #384 | bug: inactive updater reports a busy check instead of the reason | 2f +59/-1 | green | signed off |
| #385 | feat: local update feed override for an N to N+1 test | 2f +79/-0 | green | signed off |
| #387 | fix: set autoRunAppAfterInstall before installing an update | 7f +502/-27 | green | signed off |
| #388 | bug: Linux build has no desktop identity or window icon | 2f +18/-0 | green | signed off |
| #389 | bug: updater runs on Linux packages that cannot install an update | 2f +255/-20 | green | signed off |
| #398 | fix(desktop): bound signal shutdown and ignore repeat signals | 6f +657/-18 | green | signed off |
| #399 | bug: Linux window has no reachable application menu or second strip | 2f +33/-1 | green | signed off |
| #402 | bug: Linux secret backend is undetected and the failure has no remedy | 5f +182/-27 | green | signed off |
| #414 | feat: tray icon and keep the server running when the window closes | 11f +659/-12 | green | signed off |
| #424 | bug: notification clicks can be dropped and delivery is not observed | 3f +167/-27 | green | signed off |
| #447 | feat: add a nightly update channel end to end | 5f +309/-22 | green | signed off |
| #452 | bug: OS theme change does not repaint the chrome or the renderer | 8f +221/-19 | green | signed off |

### web

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #393 | bug: frameless Linux window has no in-app window controls | 7f +245/-0 | green | signed off |
| #401 | bug: topbar inset is a win32 constant instead of overlay geometry | 4f +120/-18 | green | signed off |
| #404 | fix: terminal cd target is not quoted per shell | 8f +110/-18 | green | signed off |
| #406 | fix: terminal copy, paste and clear chords are advertised but unbound | 4f +85/-1 | green | signed off |
| #409 | fix: open folder in terminal can hang at Opening terminal | 2f +228/-42 | green | signed off |
| #415 | bug: a revoked phone session retries forever instead of showing signed out | 5f +241/-6 | green | signed off |
| #423 | bug: phone surfaces controls the remote allowlist denies | 8f +285/-23 | green | signed off |
| #444 | feat: composer palette and chips for @ file mentions | 7f +1063/-83 | green | signed off |
| #448 | feat: shared @ mention grammar and path ranker | 5f +380/-0 | green | signed off |
| #467 | feat(remote): show the pairing link as a QR with a countdown | 8f +593/-32 | green | signed off |
| #469 | feat(web): pair by typing the 8 character code when the link cannot be opened | 11f +556/-36 | green | signed off |
| #475 | fix(web): run compact buttons through commands.run | 7f +353/-33 | green | signed off |
| #478 | fix(web): refresh an open model picker on /reload and report skipped sections | 6f +284/-32 | green | signed off |
| #505 | fix(web): bound the event cap for tool-heavy threads | 7f +458/-68 | green | signed off |
| #517 | feat(web): fold running subagents into one timeline row | 11f +958/-7 | green | signed off |

### e2e

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #375 | bug: e2e harness cannot launch on Linux and writes to the real data dir | 1f +51/-5 | green | signed off |
| #395 | bug: git e2e assertions break under a localized locale | 1f +4/-0 | green | signed off |
| #397 | feat: adb device harness for real Android testing | 9f +1792/-81 | green | signed off |
| #400 | bug: workspace e2e compares an 8.3 short TEMP path on Windows | 1f +9/-2 | green | signed off |
| #408 | bug: round3 shots spec hardcodes a 140 px caption inset | 1f +20/-7 | green | signed off |
| #427 | chore: prove the browser pane iframe fallback in a mobile spec | 1f +127/-0 | green | signed off |
| #434 | chore: add 360 and 430 px Chromium mobile projects | 2f +77/-6 | green | signed off |

### scripts

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #391 | bug: bench-memory samples zero processes on Linux | 1f +28/-14 | green | signed off |
| #392 | bug: bench-memory writes into the real data directory on Linux | 1f +6/-0 | green | signed off |
| #394 | feat: make bench-memory a gate with a budget exit code | 2f +51/-8 | green | signed off |

### docs

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #449 | docs: document Linux support, install and contributor specifics | 4f +143/-2 | green | signed off |

### other

| PR | Title | Size | CI | Review |
|---|---|---|---|---|
| #370 | fix: worktree bound can be escaped through a symlink | 2f +123/-8 | green | signed off |
| #377 | chore: capture a failure screenshot and trace from Playwright | 1f +1/-1 | green | signed off |
| #381 | perf: skip the mobile webServer on Electron-only runs | 1f +30/-19 | green | signed off |

## Tier 1

Merge only after every PR in the Base column is on `main`.

| PR | Title | Base | Size | CI | Review |
|---|---|---|---|---|---|
| #380 | chore: degrade instead of failing boot when node-pty cannot load | #372 | 6f +325/-24 | green | signed off |
| #396 | fix: terminal e2e spec hardcodes a PowerShell prompt and cwd probe | #372 | 5f +238/-25 | green | signed off |
| #407 | bug: locked keyring blocks the main thread on secret access | #402 | 7f +531/-72 | green | signed off |
| #411 | feat: on demand diagnostics tool for the model | #405 | 24f +3194/-17 | green | signed off |
| #425 | feat: read-only browser tool for snapshot, console and requests | #419 | 23f +1429/-14 | green | signed off |
| #431 | chore: cover phone approve, expiry, revoke and reconnect throttling | #415 | 8f +505/-20 | green | signed off |
| #433 | feat: show diagnostics in the Activity tab and a file badge in Changes | #405 | 32f +3531/-10 | green | signed off |
| #437 | bug: bind and firewall failures are invisible in the app | #382 | 16f +1282/-30 | green | signed off |
| #443 | feat: host the Browser dock in a WebContentsView instead of an iframe | #419 | 14f +1441/-13 | green | signed off |
| #446 | feat: steer a running Anthropic turn | #445 | 20f +945/-12 | green | signed off |
| #451 | bug: phone widths hide the connection state and Reconnect | #415 | 7f +503/-10 | green | signed off |
| #457 | fix(codex): retry a transient dynamic tool failure | #456 | 28f +2079/-172 | green | signed off |
| #463 | fix: make the root unit suite pass on Linux | #372 | 7f +236/-28 | green | signed off |
| #464 | bug(remote): discover and preflight a LAN pairing link | #382 | 15f +1131/-25 | green | signed off |
| #471 | fix(pty): kill the whole POSIX session when a terminal closes | #372 | 6f +543/-53 | green | signed off |
| #503 | feat: built-in web_search tool with a provider-gated surface | #416 | 42f +1758/-309 | green | signed off |
| #506 | feat(bench): gate memory on private bytes and a per-process JS heap | #391, #394 | 11f +1340/-61 | green | signed off |
| #515 | fix(providers): retry a transient probe failure inside a fixed window | #513 | 24f +1489/-185 | green | signed off |
| #516 | fix(adapters): log every provider attempt with request attribution | #513 | 18f +1595/-141 | green | signed off |
| #518 | feat(web): group sidebar chats by device with a switcher | #494 | 39f +1336/-127 | green | signed off |
| #524 | feat(peers): pair with another server and relay its threads | #494 | 30f +1612/-31 | green | signed off |
| #527 | fix(adapters): detect a dropped stream and restart it | #513 | 29f +2106/-326 | green | signed off |

## Tier 2

Merge only after every PR in the Base column is on `main`.

| PR | Title | Base | Size | CI | Review |
|---|---|---|---|---|---|
| #430 | feat: browser interaction actions and user takeover | #419, #425 | 39f +2642/-20 | green | signed off |
| #450 | feat: browser origin policy, cookie clearing and private host rule | #419, #443 | 36f +3349/-29 | green | signed off |
| #474 | ci: run check, build and the Electron e2e on Linux and Windows | #372, #463 | 12f +606/-56 | green | signed off |
| #504 | feat: web search settings, key storage and an Exa provider | #416, #503 | 56f +2921/-314 | green | signed off |

## Do not merge yet

**Red CI:** none.

**Review not current:** none.

## After each tier

```
pnpm check
pnpm test
```

The composed tree at `.tuffcode-ops/audits` records the last full run: 222 test files,
2603 passed, 12 skipped, `pnpm check` exit 0. If `main` diverges from that, re-run before the
next tier rather than after the last one.


## What this document does not prove

A signed-off review and a green check are per-branch evidence. They do not prove that all
113 merge together, and they do not prove the product works on Windows, on Linux packaging,
or on a real Android phone. The strongest evidence that exists is the composed tree, which
merges every branch from this round into one commit and runs the full suite on it. It is a
snapshot, not a guarantee about branches that land after it.


## How this was produced

Generated from the GitHub API: every open PR's head, checks, changed files and commit list.
A PR is marked stacked when another open PR's head commit appears in its commit list, which
is the same test GitHub uses when it says a branch is behind. Review state is the last review
or comment that names a commit, compared against the current head.
