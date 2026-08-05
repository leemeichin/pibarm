---
name: agent-orchestration
description: Plan and execute work with dedicated planner, executor, and subagent flows in pi. Use for multi-step tasks, delegation, verification, or when switching models/tools by role.
---

# Agent Orchestration

Use this skill for complex work that benefits from explicit roles. If a named orchestration tool is inactive, call `search_tools` with the needed capability before continuing.

## Roles

- Planner: read-only except for the validated draft tool; authors a compiler-checked workflow and avoids project changes.
- Elicitor: asks at most one round of questions that materially changes the workflow graph.
- Executor: follows the current `work_packet` task in an isolated git worktree, runs checks, and returns one named outcome with evidence.
- Subagent: isolated research, verification, comparison, or implementation via `run_subagent`, `run_subagents`, or `run_worktree_agent`.
- Todo tracker: use `todo_list` only for flat independent multi-task prompts. Stateful workflows, branches, loops, gates, long-running work, and delegated coordination use the host-managed workflow.
- Watcher: use `watch_agent` when the user wants a sibling task to monitor a PR, review comments, checks, or external state while the parent Pi session continues. Watcher changes wake the parent model automatically. Start one without asking after opening or updating any draft/non-draft PR. Prefer Claude Code-style `goal` + `loop` fields; `task` remains accepted for simple cases.
- Agent sidebar: active subagent/worktree tools appear vertically inside Pi; toggle it with `Ctrl+Shift+A` or `/agent-sidebar`. Optional tmux/Zellij panes remain available when configured.

## Commands

- `/preset` lists presets from `.pi/agent-presets.json`.
- `/preset planner` switches to the planner model/tools.
- `/preset executor` switches to the executor model/tools.
- `/plan <task>` forces validated draft mode; `/simple <request>` bypasses automatic routing once.
- `/approve-plan [active|worktree <name>]` approves a validated draft and defaults to a worktree.
- `/refine-plan <feedback>` rewrites and revalidates the pending draft.
- `/marionette-show` is a compatibility/debug view of managed progress.
- Human choices and text requests open automatically in native Pi dialogs.
- `/agent-sidebar` toggles the in-Pi active-agent list.
- `/agents`, `/agents-attach`, and `/agents-kill` inspect, focus, or stop optional managed agent panes.

## Delegation Guidance

Use `run_worktree_agent` when the subtask may modify files or should not affect the active checkout. Use `run_subagent` for one self-contained read-only subtask. Use `run_subagents` when comparing or delegating several read-only subtasks, especially across models. Delegated agents run headlessly and appear in Pi's sidebar by default; `pibarm.agentPanes.enabled` opts into tmux or Zellij. Watchers remain background task pills. Examples:

- inspect unfamiliar docs and summarize them
- compare alternatives across models
- run planner/reviewer/verifier subagents in parallel
- produce a focused checklist

Subagent and watcher prompts must include all necessary context. When managed work is bound, pibarm appends only the current task, named outcomes, and execution root. Children return evidence and must not bind or advance managed state. Subagents default to the current active model unless a `model` is set explicitly; simple-scope tasks may be downgraded to a lighter authenticated model by the parent-side heuristic. For PR follow-up, prefer `watch_agent` with a PR number/URL, a concise `goal`, and a `loop` that states when it may comment or push changes.

For agent rendering:

- use worktrees for separate branch work and the current checkout for same-branch distributed work
- standard delegation tools wait for completion and return captured logs exactly as in headless mode
- the in-Pi sidebar lists active agents vertically and removes completed agents automatically
- external panes are opt-in with `pibarm.agentPanes.enabled`; the active tmux or Zellij session is then preferred
- `pibarm.agentPanes.multiplexer` can force tmux or Zellij when auto-detection is not desired
- use `/agents-kill all` for forced pane cleanup; never kill a parent multiplexer session
