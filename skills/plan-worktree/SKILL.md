---
name: plan-worktree
description: Author, approve, and execute validated Marionette workflows in isolated git worktrees. Use when a task needs durable phases, branches, loops, human gates, long-running state, or delegated coordination.
---

# Marionette Plan Worktree

Use Marionette for stateful workflows. Simple one-off requests need no plan; flat independent multi-task requests may use `todo_list`.

## Flow

1. `/plan <task>` forces Marionette draft mode. Ordinary prompts are routed automatically when they contain durable workflow state.
2. Inspect only and ask at most one round of questions that changes the graph shape.
3. Follow the loaded `marionette-authoring` skill and call `marionette_draft`; invalid plans are not written.
4. Review the summary, Mermaid graph, warnings, loops, and `@human` checkpoints.
5. Wait for explicit approval. `/approve-plan` defaults to a repo-local worktree; `/approve-plan active` is the explicit active-checkout override.
6. During execution, call `marionette_walk(next)` for the authoritative phase packet. The parent session alone records choices/advances.
7. Give subagents only the current phase body, refs, delivery policy, and execution root. They return evidence; they never advance the run.
8. At `awaiting-human`, use `/marionette-decide`. At timeouts, park rather than poll.

## Commands

- `/plan [--project] <task>` — force a local workflow draft; `--project` stores it under `plans/`.
- `/simple <request>` — bypass automatic routing once.
- `/plan-show` or `/marionette-show` — show the draft or current projection and recent events.
- `/refine-plan <feedback>` — replace a pending draft only after revalidation.
- `/approve-plan [active|worktree <name>]` — approve and bind the run.
- `/execute-plan ...` — compatibility alias for approval/execution.

Legacy `pibarm-plan` entries are display-only and are never auto-converted.
