---
name: plan-worktree
description: Author, approve, and execute validated managed workflows in isolated git worktrees. Use when a task needs durable phases, branches, loops, human gates, long-running state, or delegated coordination.
---

# Managed Plan Worktree

Use the host-managed workflow for stateful work. Treat its engine as an implementation detail. Simple one-off requests need no plan; flat independent multi-task requests may use `todo_list`.

## Flow

1. `/plan <task>` forces validated draft mode. Ordinary prompts are routed automatically when they contain durable workflow state.
2. Inspect only and ask at most one round of questions that changes the graph shape.
3. Follow the loaded authoring guidance and use the active validated-draft tool; invalid plans are not written.
4. Review the summary, Mermaid graph, warnings, loops, and high-risk checkpoints.
5. Wait for explicit approval. `/approve-plan` defaults to a repo-local worktree; `/approve-plan active` is the explicit active-checkout override.
6. For GitHub repositories, worktree creation asks once per session whether to enable GitHub's public-preview stacked PR flow. Yes initializes the worktree with the official `gh-stack` extension; no or failed setup keeps a normal worktree.
7. During execution, read the current task with `work_packet(status)` and return one named outcome with `work_packet(complete)` plus evidence. Internal ids are never needed.
8. Give subagents only the current task, named outcomes, refs, and execution root. They return evidence; they never advance managed state.
9. Human choices and text requests open automatically in native Pi dialogs. Durable evidence is reserved for explicitly high-risk checkpoints. At timeouts, park rather than poll.
10. Generated worktree names come from the plan's short project name and stay within four words.

## Commands

- `/plan [--project] <task>` — force a local workflow draft; `--project` stores it under `plans/`.
- `/simple <request>` — bypass automatic routing once.
- `/plan-show` or `/marionette-show` — show the draft or current projection and recent events.
- `/refine-plan <feedback>` — replace a pending draft only after revalidation.
- `/approve-plan [active|worktree <name>]` — approve and bind the run.
- `/execute-plan ...` — compatibility alias for approval/execution.

Legacy `pibarm-plan` entries are display-only and are never auto-converted.
