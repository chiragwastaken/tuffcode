# Subagents

Tuffcode runs typed subagents. Each type has its own prompt, its own model, and its own
fallback, so a cheap explorer does not burn the same model as a worker.

## Types

| Type | Job | Profile | Worktree |
| --- | --- | --- | --- |
| `explorer` | Map the repository for one question, return file:line facts | read, glob, grep, read-only bash | no, read-only |
| `reviewer` | Judge a diff against the brief with the nine-point rubric | read, glob, grep, read-only bash | no, read-only |
| `notetaker` | Extract durable facts and write them to the brain | read, glob, grep, memory | no, read-only |
| `worker` | Implement and verify one task | all six, write confined to the worktree, worktree bash | yes, own branch |
| `planner` | Decompose a goal into a JSON task list | read, glob, grep, read-only bash | no, read-only |

The profile is `ToolProfile` in `packages/contracts`: the tool names the model is offered, the
globs `write` and `edit` may touch, and how `bash` is gated (`read-only`, `worktree` or `none`).
One test holds the three surfaces equal for every role and adapter: the schemas sent to the model,
what the policy will execute, and what the prompt names. A call outside the profile returns an
error that lists the allowed tools, so the model can recover instead of ending the turn.

## Prompts

Prompts live in `packages/prompt/src/subagents.ts`. Each one states the role, the output shape,
the evidence it must return, and what it must not do. They are compact by design; the shared base
prompt carries the engineering rules.

- explorer: return a map of files, symbols and line numbers, no edits, no speculation, and the
  searches that returned nothing so the parent does not repeat them.
- reviewer: nine checks (scope, correctness, evidence, tests, secrets, validation, architecture,
  dead weight, criticality) and one verdict: pass, changes-requested, escalate.
- notetaker: return JSON facts with kind, text, tags, importance; the service writes them.
- worker: implement, run the exact acceptance command, report commands and output tails.
- planner: return tasks with title, files, dependsOn, critical, brief; 1 to 12 tasks, each with
  the command that proves it.
- every type: if blocked, return `BLOCKED: <the one missing input>` and stop instead of guessing.

## Models

Settings, Agents and tools, lists every type with a provider, a model, and a fallback model. The
resolution order is: configured provider and model, then fallback model, then the parent thread's
provider and model. A missing or disabled provider falls back rather than failing the spawn.

One running budget is shared by every parent (`subagentConcurrency`, default 4, max 8); extra
children queue, and a resumed child counts against the same budget, so two parents cannot double
the machine's load.

## Lifecycle

`subagents.spawn` persists a queued row and returns a child id immediately. The service starts
the child when a slot frees, streams `subagent.started`, `subagent.event` and
`subagent.finished` to the parent thread, and writes a summary. `subagents.cancel` stops a queued,
running, or mid-provisioning child, and a cancelled child keeps its reason. `subagents.list`
survives restarts; children that were running are marked failed on startup with the reason
`server restarted before the subagent finished`, and their worktrees are left in place, because
startup recovery does not delete anything.

An open question is written to the mailbox, so it survives a restart, and an answer given after
the restart lands in the transcript. Deleting a parent thread cancels its live children and
removes their rows, so no orphan keeps running with a worktree and no child shows up as a
top-level conversation. A worker checkout with no commits and no uncommitted work is reclaimed
when it finishes. A reply cut by `max_tokens` ends the turn as an error with the reason, rather
than finishing quietly.

The main agent can spawn a child with the `subagent` tool (`{ type, task, model? }`). The tool
returns the child id; the parent polls `subagents.list` or watches `subagent.finished`. Read-only
turns cannot spawn.

## UI

Child threads never list as top-level conversations. The sidebar nests them under the parent row
with a type icon, label, status and elapsed time; clicking one opens the parent thread with the
subagent pane on that child. A child never has its own route.

The dock above the composer is a compact chip row. A running child gets its own chip (four fit;
beyond that, three plus a `+N more` count), a failed or cancelled child keeps its own chip with
its status colour, and children that finished cleanly fold into one `N subagents finished` chip
that opens the last of them. It never shows the task or the prompt. Opening a chip shows the pane
with the type, model and status in its header, the task behind a collapsed `Task brief`
disclosure, the child timeline, and the summary; the pane keeps a tab per child, so a settled
child is still one click away. The right-hand Activity panel lists every child with its state,
and running tool calls expose their output tail.

Council workers and reviewers are child threads too, so they nest under the goal thread.
