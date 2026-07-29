---
name: agent-orchestration
description: Plan and execute work with dedicated planner, executor, and subagent flows in pi. Use for multi-step tasks, delegation, verification, or when switching models/tools by role.
---

# Agent Orchestration

Use this skill for complex work that benefits from explicit roles. If a named orchestration tool is inactive, call `search_tools` with the needed capability before continuing.

## Roles

- Planner: read-only except for `marionette_draft`; authors a compiler-checked workflow and avoids project changes.
- Elicitor: asks at most one round of questions that materially changes the workflow graph.
- Executor: follows the bound `marionette_walk` projection in an isolated git worktree, runs checks, and records one evidence-based transition per phase.
- Subagent: isolated research, verification, comparison, or implementation via `run_subagent`, `run_subagents`, or `run_worktree_agent`.
- Todo tracker: use `todo_list` only for flat independent multi-task prompts. Stateful workflows, branches, loops, gates, long-running work, and delegated coordination use Marionette.
- Watcher: use `watch_agent` when the user wants a sibling task to monitor a PR, review comments, checks, or external state while the parent Pi session continues. Watcher changes wake the parent model automatically. Start one without asking after opening or updating any draft/non-draft PR. Prefer Claude Code-style `goal` + `loop` fields; `task` remains accepted for simple cases.
- Agent panes: standard subagent/worktree tools render in tmux or Zellij automatically when configured and available; no separate delegation API is needed.

## Commands

- `/preset` lists presets from `.pi/agent-presets.json`.
- `/preset planner` switches to the planner model/tools.
- `/preset executor` switches to the executor model/tools.
- `/plan <task>` forces Marionette draft mode; `/simple <request>` bypasses automatic routing once.
- `/approve-plan [active|worktree <name>]` approves a validated draft and defaults to a worktree.
- `/refine-plan <feedback>` rewrites and revalidates the pending draft.
- `/marionette-show` shows the phase, frontier, progress, and recent runtime events.
- `/marionette-decide` records a trusted human choice at an `@human` checkpoint.
- `/agents`, `/agents-attach`, and `/agents-kill` inspect, focus, or stop managed agent panes.

## Delegation Guidance

Use `run_worktree_agent` when the subtask may modify files or should not affect the active checkout. Use `run_subagent` for one self-contained read-only subtask. Use `run_subagents` when comparing or delegating several read-only subtasks, especially across models. `pibarm.agentPanes` decides whether those same tools render in tmux, Zellij, or run headlessly; watchers remain background task pills. Examples:

- inspect unfamiliar docs and summarize them
- compare alternatives across models
- run planner/reviewer/verifier subagents in parallel
- produce a focused checklist

Subagent and watcher prompts must include all necessary context. When a Marionette run is bound, pibarm appends only the current phase packet and execution root. Children return evidence and must not bind or advance the run. Subagents default to the current active model unless a `model` is set explicitly; simple-scope tasks may be downgraded to a lighter authenticated model by the parent-side heuristic. For PR follow-up, prefer `watch_agent` with a PR number/URL, a concise `goal`, and a `loop` that states when it may comment or push changes.

For pane rendering:

- use worktrees for separate branch work and the current checkout for same-branch distributed work
- standard delegation tools wait for completion and return captured logs exactly as in headless mode
- the active tmux or Zellij session is preferred; outside one, pibarm creates a detached session with an attach command
- `pibarm.agentPanes.multiplexer` can force tmux or Zellij when auto-detection is not desired
- use `/agents-kill all` for forced cleanup; never kill a parent multiplexer session
