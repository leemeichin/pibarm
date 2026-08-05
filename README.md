![pibarm banner](assets/readme-banner.png)

# pibarm

TL;DR pi extensions + skills for safer agent workflows:

- compiler-check stateful workflows with Marionette before editing
- route simple requests and flat todo lists without workflow ceremony
- notify locally for questions, human gates, observations, timeouts, failures, and completion
- run risky/parallel work in git worktrees instead of the active repo
- optionally turn GitHub worktree branches into stacked pull requests after explicit opt-in
- use MCP tools through `mcporter`
- switch model/tool/thinking presets by role
- spawn isolated subagents, including parallel multi-model runs, when useful
- query managed semantic code intelligence without modifying project dependencies

## Quick start

Use from another project:

```bash
pi install git@github.com:leemeichin/pibarm.git
```

Marionette is an opinionated companion package, not a pibarm dependency. Like Ponytail, it is declared through Pi's package settings and loaded independently. Marionette owns planning, review, approval, and traversal; pibarm detects its stable extension API and adds automatic routing, task pills, notifications, and delegation context.

For local development or to customize config, clone this repo and run setup:

```bash
git clone git@github.com:leemeichin/pibarm.git
cd pibarm
bun install
bun run setup
pi
```

`bun run setup` copies missing local config examples and runs the setup doctor. Use `bun run doctor` later to re-check your environment.

For development, Pi is pinned exactly so CI is reproducible. The weekly compatibility job tests npm `latest` separately:

```bash
bun run audit:prompt       # prompt/tool context without a model request
bun run eval:agent --model=<provider/model> --variant=baseline
bun run check:pi-latest    # compare the development pin with npm latest
```

Architecture findings and measurement rules live in [`docs/agent-efficacy.md`](docs/agent-efficacy.md).

## Runtime host (M1)

Start the headless host during development with:

```bash
bun run host
```

`pibarmd` embeds one Pi `AgentSessionRuntime` per session and listens on `~/.pi/pibarm/pibarm.sock` plus `ws://127.0.0.1:43121/ws`. The Unix socket is `0600`; WebSocket clients authenticate through `host.hello` using the generated `~/.pi/pibarm/host-token`, also `0600`. Set `PIBARM_HOME`, `PIBARM_HOST`, `PIBARM_PORT`, `PIBARM_SOCKET`, or comma-separated `PIBARM_ALLOWED_ORIGINS` to override defaults.

The [pibarm host protocol](docs/runtime/host%20protocol.md) is intentionally small and follows Pi RPC semantics where useful. It adds authenticated client identity, multi-session adoption, and Pi-entry plus operational-journal replay. ACP is deferred until a concrete generic client needs an adapter. Cloudflare Tunnel, Tailscale Serve, and SSH remain user-managed proxies; the host token is still required behind them.

Obsidian remains an optional Pi extension and is not part of `pibarmd`.

## External pi packages

This project asks Pi to load Ponytail and Marionette from `.pi/settings.json`. Marionette is deliberately **not** a pibarm dependency: Pi installs it as an independent package so there is one extension implementation and one update stream.

- `git:github.com/DietrichGebert/ponytail`
- `git:github.com/leemeichin/marionette`

pibarm's thin adapter is inert when Marionette is absent and discovers it at runtime when installed. Pi installs missing project packages automatically on startup after the project is trusted. To reconcile/update packages later:

```bash
pi update --extensions
```

## Setup doctor and external tools

`pibarm` itself is a Pi package, but some features shell out to local CLIs. Run:

```bash
bun run doctor
```

Required for core usage:

- `pi` — loads this package and runs subagents
- `git` — repo status and worktrees
- `bash` — watcher scripts and subagent wrappers

Feature-specific tools:

| Tool                | Enables                                              | Install/auth hint                                           |
| ------------------- | ---------------------------------------------------- | ----------------------------------------------------------- |
| `bun`               | local development checks                             | `curl -fsSL https://bun.sh/install \| bash`                 |
| `gh`                | GitHub forge, PR stack, checks, and statusline tools | `brew install gh && gh auth login`                          |
| `hut`               | SourceHut-backed `forge_*` tools                     | `brew install hut && hut init`                              |
| `mcporter`          | MCP bridge tools and managed code intelligence       | install/configure `mcporter`, then edit `.pi/mcporter.json` |
| `uv` or `mise`      | isolated Serena language-server runtime              | `brew install uv` or use an existing `mise` installation    |
| `tmux` or `zellij`  | terminal-independent visible agent panes             | `brew install tmux` / `brew install zellij`                 |
| `terminal-notifier` | optional native macOS notifications                  | `brew install terminal-notifier`                            |

The TUI uses Nerd Font glyphs for the statusline, task widget, and rich planning questions; install a Nerd Font if icons render as boxes.

## pibarm settings and commit attribution

Use `/pibarm-settings` to edit global or project-scoped pibarm settings with Pi's native settings list. Project writes require a trusted project. The menu covers Git attribution, managed-workflow identity, code intelligence, Obsidian export, and optional external agent panes; selecting **Save and close** atomically updates only changed values and preserves unknown settings.

Agent-created commits include this default-on, versioned trailer instruction. pibarm does not install Git hooks or rewrite commit messages:

```text
Co-authored-by: 🥧 pibarm v0.1.0
```

Disable it globally or in a trusted project:

```json
{
  "pibarm": {
    "git": {
      "commitTrailer": false
    }
  }
}
```

## Obsidian export

Configure Obsidian export in Pi settings. Global settings live at `~/.pi/agent/settings.json`; project overrides live at `.pi/settings.json`. Pi merges nested settings, so projects can override only `basePath` while using the global vault.

```json
{
  "pibarm": {
    "obsidian": {
      "vault": "path/to/obsidian/vault",
      "basePath": "Pi",
      "autoSync": true,
      "debounceMs": 2000,
      "includeAttachments": true
    }
  }
}
```

Use `/obsidian-status` to verify the resolved config and `/obsidian-export` to write the current session note. When `autoSync` is true, pibarm debounces session exports after turns and compaction. The vault path is local user config; do not commit vault folders or private `.pi/forge.json`/settings overrides to this repo.

Notes are organised as `<vault>/<basePath>/<forge org or user>/<repo>/<session>.md`, derived from the `origin` git remote (for example `Pi/example/project/fix-the-bug.md`); repos without a usable remote fall under `local/<directory name>`. Note names prefer the Pi session name, then a structured Jira key and title found in session context, then the current non-generic Git branch; `main`, `master`, `trunk`, and `develop` are skipped. Sessions without any name use their session id and are renamed once when the first name arrives. The selected note path then stays fixed, and a `.pibarm-sessions.json` index at the base path records which note belongs to which session. Tool calls and results are exported as compact, bounded rows instead of raw payloads.

## Main workflow

```text
stateful prompt (or /plan <task>)
  ↓
pi inspects read-only and marionette_draft compiler-checks a .mar workflow
  ↓
you approve/refine the graph
  ↓
/approve-plan
  ↓
the parent session binds the run and executes in a repo-local worktree
```

Simple requests run directly. Flat independent multi-task prompts keep the tiny `todo_list` fallback. Use `/simple <request>` to bypass automatic routing once, and `/approve-plan active` only when you explicitly want active-checkout execution.

Agent command execution is shell-first and fail-fast: prefer direct Unix tools, use `set -euo pipefail` for multi-step mutations, and reserve small Python snippets for cases where shell would be brittle or unsafe.

## Commands

| Command                                   | What it does                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------- |
| `/plan [--project] <task>`                | Force a compiler-checked Marionette draft; `--project` keeps it in `plans/`. |
| `/simple <request>`                       | Bypass automatic Marionette routing once.                                    |
| `/plan-mode`                              | Toggle read-only Marionette draft mode manually.                             |
| `/plan-show`                              | Show the pending draft or bound run.                                         |
| `/marionette-show`                        | Show phase, frontier, progress, blockers, and recent events.                 |
| `/approve-plan [active\|worktree <name>]` | Approve and bind the draft; defaults to an isolated worktree.                |
| `/refine-plan <feedback>`                 | Rewrite and revalidate the pending draft.                                    |
| `/execute-plan ...`                       | Compatibility alias for approval/execution.                                  |
| `/marionette-decide`                      | Compatibility fallback; interventions normally open as native dialogs.       |
| `/worktrees`                              | List git worktrees for this repo.                                            |
| `/worktree-diff <path>`                   | Show status + diff stat for a worktree.                                      |
| `/worktree-remove [--force] <path>`       | Remove a worktree after review/merge/abandoning it.                          |
| `/tasks`                                  | Show all todo, workflow, and delegated-agent tasks.                          |
| `/agent-sidebar`                          | Toggle the active-agent sidebar (`Ctrl+Shift+A`).                            |
| `/watchers`                               | List active watcher sibling agents.                                          |
| `/watcher-stop [name]`                    | Stop watcher sibling agents.                                                 |
| `/preset`                                 | List configured role presets.                                                |
| `/preset planner`                         | Apply planner model/tool/thinking preset.                                    |
| `/preset executor`                        | Apply executor model/tool/thinking preset.                                   |
| `/mcporter`                               | Show configured mcporter command templates.                                  |
| `/mcporter <args...>`                     | Run raw mcporter args from inside pi.                                        |
| `/repo-status`                            | Show git/forge/CI status and update pi statusline.                           |
| `/forge [github\|sourcehut\|auto]`        | Show, set, or reset the remembered forge for this repo.                      |
| `/forge-prs`                              | List PRs/patches using the detected/configured forge.                        |
| `/forge-ci`                               | List CI/builds using the detected/configured forge.                          |
| `/forge-tickets`                          | List issues/tickets using the detected/configured forge.                     |
| `/github-stack`                           | Show the current GitHub stacked pull request chain.                          |
| `/review [#number\|url\|branch]`          | Start a PR/patch review; GitHub findings are posted inline when possible.    |
| `/pibarm-settings`                        | Edit global or trusted-project pibarm settings.                              |
| `/obsidian-status`                        | Show Obsidian export settings resolved from Pi settings.                     |
| `/obsidian-export`                        | Export the current session to the configured Obsidian vault.                 |
| `/agents [name]`                          | List managed agents or capture one agent's log.                              |
| `/agents-attach`                          | Focus a managed pane or show its native attach command.                      |
| `/agents-kill [name\|all]`                | Stop managed agent panes without touching the parent session.                |

## Tools exposed to the agent

Most custom tools are registered but deferred. `search_tools`, `question`, `elicit_plan_questions`, and the flat `todo_list` fallback start active. The separately installed workflow package activates its validated-draft tool only in draft mode and the generic `work_packet` tool only while managed work is bound. `search_tools` enables matching code-intelligence, forge, MCP, delegation, worktree, watcher, or repository groups additively.

| Tool                      | Purpose                                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_tools`            | Find and enable registered pibarm tools for a task.                                                                                                               |
| `elicit_plan_questions`   | Ask several planning questions before finalizing/executing a plan, with rich TUI inputs for free text, select, multi-select, confirm/boolean, and number answers. |
| `question`                | Ask one focused question with optional choices.                                                                                                                   |
| `marionette_draft`        | Compiler-check and atomically write a managed workflow, show it immediately, and return review resources.                                                         |
| `work_packet`             | Read the current managed task and return a named outcome; human intervention stays in the host UI.                                                                |
| `code_intel`              | Query definitions, references, hover details, symbols, and diagnostics through managed Serena language servers.                                                   |
| `create_git_worktree`     | Create an isolated repo-local git worktree and branch.                                                                                                            |
| `summarize_worktree_diff` | Summarize status/diff for a worktree.                                                                                                                             |
| `remove_git_worktree`     | Remove an isolated worktree after confirmation/review.                                                                                                            |
| `run_worktree_agent`      | Create/use a worktree and run an agent there, using automatic multiplexer rendering or headless fallback.                                                         |
| `run_subagent`            | Run one isolated agent with automatic multiplexer rendering or headless fallback; defaults to a 10 minute timeout.                                                |
| `run_subagents`           | Run up to four agents in parallel with the same configured renderer; defaults to a 10 minute timeout per job.                                                     |
| `watch_agent`             | Start/list/stop a sibling watcher agent for PR reviews, checks, or external state changes.                                                                        |
| `mcporter_list`           | Discover MCP servers/tools through `mcporter`.                                                                                                                    |
| `mcporter_call`           | Call MCP tools through `mcporter`.                                                                                                                                |
| `mcporter_resource`       | List/read MCP resources through `mcporter`.                                                                                                                       |
| `repo_status`             | Summarize branch, dirty files, forge, PR, and CI status.                                                                                                          |
| `forge_status`            | Detect/show the configured forge for the current repository.                                                                                                      |
| `forge_prs`               | List PRs/patches using the detected/configured forge.                                                                                                             |
| `forge_pr_status`         | Inspect current/selected PR/patch review and check status.                                                                                                        |
| `github_stack_status`     | Inspect the current GitHub stacked pull request chain with GitHub's official `gh-stack` extension.                                                                |
| `forge_ci_status`         | List CI/builds using the detected/configured forge.                                                                                                               |
| `forge_tickets`           | List issues/tickets using the detected/configured forge.                                                                                                          |
| `todo_list`               | Track a small fallback checklist for flat independent multi-task prompts.                                                                                         |

## Managed code intelligence

`code_intel` is deferred until `search_tools` matches semantic navigation, diagnostics, LSP, or language-server work. It delegates language detection, server lifecycle, and support for mixed-language projects to pinned [Serena](https://github.com/oraios/serena) 1.6.1 instead of maintaining a second LSP client and server catalog in pibarm.

The first trusted call prefers an existing `uv`/`uvx`; if neither exists and `mise` is available, pibarm installs pinned `uv` into its own cache. Serena, Python, indexes, and language servers stay under the Pi agent cache rather than the project or global package directories, with concurrent installation serialized per project. Host toolchains required by a language server, such as Ruby itself, remain prerequisites; an already-installed mise Ruby is selected automatically. `PI_OFFLINE=1` disables acquisition and uses only file types that have completed a cached online query. Disable the feature or automatic acquisition globally or in a trusted project with:

```json
{
  "pibarm": {
    "codeIntel": {
      "enabled": true,
      "autoInstall": false,
      "timeoutMs": 300000
    }
  }
}
```

Projects must be trusted, requested files must resolve inside the project root, subprocesses use argument arrays, and model-facing output is capped at 20,000 characters. If Serena or a language server is unavailable, the tool reports that honestly so the agent can fall back to `rg`, `read`, and project checks.

## Rich planning questions

`elicit_plan_questions` accepts either strings or typed question objects. Strings become free-text prompts. Objects can use `type: "free_text"`, `"select_one"`, `"select_many"`, `"confirm"`, `"boolean"`, or `"number"`, plus optional `label`, `options`, `default`, `min`, `max`, `preview`/`actionPreview`, `notes`, and `allowCustom`.

```json
{
  "questions": [
    {
      "label": "Scope",
      "question": "What should change?",
      "type": "select_many",
      "options": ["UI", "Tool schema", "Docs"]
    },
    {
      "label": "Proceed",
      "question": "Apply schema changes?",
      "type": "confirm",
      "preview": "Keeps string questions backward-compatible."
    },
    { "label": "Retries", "question": "How many retries?", "type": "number", "default": 2, "min": 0, "max": 5 }
  ]
}
```

The TUI is tabbed, has Nerd Font status icons, supports option descriptions/previews, and lets you add per-question notes with `n`.

## Task and workflow events

Todos, managed phases, subagents, worktree agents, and watchers emit the versioned `pibarm:task:v1` contract. `task-events.ts` persists those events on the active Pi session branch without coupling producers to UI state. Todo pills stay below the editor; delegated and workflow activity is condensed into footer counts, with full detail available through `/tasks`. Active subagents and worktree agents also appear vertically in a non-capturing sidebar that toggles with `Ctrl+Shift+A` or `/agent-sidebar`.

Delegation uses a separate `pibarm:delegation-context:v1` request: bound work contributes only the current task, named outcomes, and execution root—never engine names or internal choice ids. Children return evidence; the parent records the transition. Human choices and text requests open automatically as native Pi dialogs. Durable evidence is requested only for explicitly authored high-risk checkpoints. Use `/tasks` for the expanded view.

## Watcher agents

`watch_agent` starts a sibling watcher that polls external state and runs a headless Pi task only when the observed state changes. The primary use case is PR follow-up while the parent Pi session remains active:

```text
watch_agent(action=start, pr="123", goal="Keep this PR moving toward approval", loop="Watch for review comments, requested changes, and failed checks; respond only when useful")
```

It accepts either legacy `task` or Claude Code-style `goal` + `loop`. Each detected change is durably queued, fed into the parent session, and wakes the parent model automatically. Watcher subprocesses load exactly the pibarm package copy that launched them, avoiding global/worktree extension conflicts. Opening or updating a draft/non-draft PR starts a watcher without another confirmation. GitHub watches PR/check status, SourceHut falls back to forge-native builds, and unsupported forges require an explicit `watchCommand`. Equivalent targets are deduplicated, failed polls do not launch a model, GitHub PR watches stop after merge/close, each triggered agent is capped at ten minutes, and otherwise-unbounded watches expire after seven days. Watchers write logs under `.pi/watchers/`, appear in the shared task widget, and can be stopped with `/watcher-stop [name]` or `watch_agent(action=stop, name="...")`.

## Automatic Marionette routing

The deterministic router selects Marionette for stateful workflows: dependent phases, branches, loops, human gates, migrations/rollouts, long-running watches, or delegated coordination. Ambiguous requests default to the simple path. Flat independent lists use `todo_list`.

The standalone Marionette extension owns draft policy and commands. Draft mode permits only inspection, questions, and `marionette_draft`; mutating shell commands and project writes remain blocked. Valid drafts are stored under ignored `.pi/marionette/` unless `/plan --project` explicitly targets `plans/`. The complete review appears immediately, with sibling Mermaid and SVG files available for an agent to open in another pane or application; Pi then asks for approval, refinement, or deferral. pibarm only supplies routing and projects Marionette events into its shared task/attention surfaces.

Configure routing globally or in a trusted project:

```json
{
  "pibarm": {
    "marionette": {
      "routing": "auto",
      "human": "your-explicit-actor-id"
    }
  }
}
```

`routing` accepts `auto`, `on`, or `off`; `/plan` still forces a workflow and `/simple` still bypasses it once. Legacy prose-plan session entries remain display-only.

## Worktrees

`/approve-plan worktree feature-x` creates a repo-local checkout like:

```text
.pi/wt/feature-x
```

with branch:

```text
pibarm/feature-x
```

Generated worktree names use the plan's short project name and are capped at four words. The agent is instructed to make changes under that worktree path, preserving your active checkout. `.pi/wt/` is gitignored.

In GitHub repositories, the first worktree creation in a session asks whether to enable GitHub's public-preview stacked PR flow. Accepting installs the official `github/gh-stack` CLI extension if needed and initializes each worktree branch as a stack; declining or failed setup keeps normal worktrees. Stack-enabled agents use `gh stack add` for further layers and `gh stack submit` rather than `gh pr create`.

Review and cleanup:

```text
/worktrees
/worktree-diff .pi/wt/feature-x
/worktree-remove .pi/wt/feature-x
```

For agent-driven review, ask pi to use `summarize_worktree_diff`.

## Agent sidebar and optional external panes

`run_subagent`, `run_subagents`, and `run_worktree_agent` use one shared runner. By default they run headlessly while active agents appear vertically in Pi's toggleable sidebar. `Ctrl+Shift+A` or `/agent-sidebar` hides or shows it; completed agents disappear automatically. Watchers remain background task pills.

External tmux or Zellij panes are opt-in:

```json
{
  "pibarm": {
    "agentPanes": {
      "enabled": true,
      "include": ["subagent", "worktree"],
      "multiplexer": "auto",
      "outsideMultiplexer": "detached"
    }
  }
}
```

Inside tmux, pibarm creates a dedicated tiled window. Inside Zellij, it creates auto-arranged panes without moving focus. Outside either, it creates a detached session and prints the native attach command. `auto` prefers the active multiplexer, then tmux when both are available outside a session; set `multiplexer` to `tmux` or `zellij` to choose. pibarm only shuts down detached sessions it created, never the parent session.

Set `enabled` to `true` to opt in to external panes. `outsideMultiplexer: "headless"` keeps agents in Pi when no parent multiplexer is active; `include` limits which agent kinds use panes. Zellij support requires pane IDs plus targeted close/focus actions (available in Zellij 0.44.3); older releases fall back headlessly.

When external panes are enabled, agent reasoning, responses, and tool activity render live while the standard tool waits and returns the captured result. Logs live under `.pi/agents/`; completed log/status artifacts expire after seven days and only the latest 20 completed in-memory records are retained. Use `/agents` to list runs, `/agents <name>` to capture a log, `/agents-attach` to focus/show the attach command, and `/agents-kill all` for cleanup. Concurrent delegation keeps the existing four-agent limit and lets the multiplexer arrange panes without another confirmation flow.

## Notifications and permission gates

`waiting-notify.ts` consumes the versioned `pibarm:attention:v1` channel. Questions and Marionette emit attention events for human gates, required observations, due authored timeouts, stranded/errors, and completion. It uses Kitty's notification escape in Kitty, `terminal-notifier` when configured, and otherwise the common iTerm2-style escape. Timeout timers are session-scoped; overdue runs notify immediately when resumed.

Optional notification env vars:

```bash
export PI_NOTIFY_TERMINAL_NOTIFIER=/opt/homebrew/bin/terminal-notifier # optional
export PI_NOTIFY_COOLDOWN_SECONDS=60                                   # optional
export PI_NOTIFY_INCLUDE_QUESTION=1                                    # optional; include question args in notification body
```

`permission-gate.ts` is disabled by default because the current heuristic is too intrusive. Set `PI_PERMISSION_GATE=1` to temporarily re-enable risky bash/write prompts while the smarter gate is redesigned.

## Inline shell and easter eggs

Type `!<command>` as a prompt to run a local shell command immediately and show the output in the transcript, without invoking the model. `!!` is left to Pi's built-in bash handling.

```text
!git status --short
```

`ar-kid.ts` is a small local easter egg: prompts containing `ar kid` ask the model to answer in a warm Manchester/Bolton dialect. If the entire prompt is exactly `alright ar kid`, Pi echoes `alright ar kid` locally without invoking the model.

## Forge/statusline integrations

`repo-status.ts` installs a colorful icon-first footer with project/model/context/thinking on the left and repo/forge/CI status on the right. It includes dirty/uncommitted diff stats, detects Jira-style ticket IDs from branch names, shows GitHub stacked PR position, and filters Ponytail extension chatter. Example:

```text
󰚅 pibarm · 󰚩 anthropic/Sonnet 4 5 · 󰊚 ctx 37%         main ±2 ·  #12 󰽘 1/3 ·  CI
```

Colour mapping (mirrors the pibarm design system's StatusLine):

- Left: orange project, plain model, muted context
- Branch: plain, with muted dirty/diff stats
- PR: green (pea) open, grey draft, plum merged, red (tomato) closed
- CI: green pass, mustard running, red failing, grey unknown

## pibarm theme

`.pi/themes/` ships `pibarm-dark` and `pibarm-light` pi themes built from the design-system palette: cream text on navy for dark terminals, navy ink on cream for light ones, with the orange-dot accent and the pea/sky/mustard/tomato/plum status set. The package manifest exposes them globally when pibarm is installed, while `.pi/settings.json` sets `"theme": "pibarm-light/pibarm-dark"` so pi auto-switches with the terminal background; pick one explicitly with `/theme`.

It uses local CLI auth only:

- GitHub: `gh` (`gh auth login`)
- SourceHut: `hut`

No tokens are stored in this repo. Forge tools detect GitHub vs SourceHut from `origin`; when detection is unclear, `/forge` asks once and remembers the answer in ignored local config `.pi/forge.json`.

## Mcporter

`mcporter` is used as the MCP CLI bridge. Configure command templates in:

```text
.pi/mcporter.json
```

Default call template (`callArgs`):

```json
["call", "{selector}", "--args", "{argumentsJson}", "--output", "json"]
```

There are also `listArgs` and `resourceArgs` templates for discovery/resource tools.

Placeholders:

- `{server}`
- `{tool}`
- `{selector}` = `server.tool`
- `{argumentsJson}`
- `{schemaFlag}`
- `{uri}`

Useful direct checks:

```bash
mcporter list --json
mcporter list <server> --schema --json
mcporter call <server.tool> --args '{"key":"value"}' --output json
```

## Presets

Configure role presets in:

```text
.pi/agent-presets.json
```

Start from:

```bash
cp .pi/agent-presets.example.json .pi/agent-presets.json
```

Presets can set:

- provider/model
- thinking level
- active tools

## Skills

Available skill commands:

- `/skill:pr-open`
- `/skill:github-stack`
- `/skill:plan-worktree`
- `/skill:mcporter`
- `/skill:agent-orchestration`
- `/skill:model-presets`
- `/skill:python`
- `/skill:ruby`
- `/skill:typescript`
- `/skill:pr-review`
- `/skill:ci-triage`

## Files

```text
AGENTS.md                     # single always-on project instruction source
SECURITY.md                   # local security policy
extensions/prompt-context.ts  # keep worktree prompt context inside its git root
extensions/marionette.ts      # thin optional bridge to standalone Marionette
extensions/plan-worktree.ts   # elicitation and worktree tools
extensions/task-events.ts     # event-sourced task widget and agent sidebar
extensions/question.ts        # single-question user prompt tool
extensions/mcporter.ts        # mcporter MCP bridge
extensions/forge.ts            # forge-aware GitHub/SourceHut tools
extensions/github-stack.ts      # official GitHub stacked PR status tools
extensions/review.ts           # /review command for PR/patch review handoff
extensions/pibarm-settings.ts  # settings menu and commit trailer instruction
extensions/obsidian.ts         # Obsidian session export commands/autosync
extensions/repo-status.ts      # git/forge/CI statusline
extensions/waiting-notify.ts   # task/question/workflow attention notifications
extensions/permission-gate.ts  # opt-in confirmation gate for risky/out-of-project actions
extensions/ar-kid.ts           # Manchester/Bolton dialect easter egg
extensions/todo-list.ts        # flat independent multi-task fallback
extensions/watch-agent.ts      # sibling watcher agents for PRs/checks/external state
extensions/usage-limit-status.ts # statusline warning when provider usage limits are hit
extensions/agent-presets.ts   # presets and single/parallel subagents
lib/agent-runner.ts           # shared headless/multiplexer child-agent runner
lib/*-agent-pane.ts           # tmux and Zellij pane adapters
lib/marionette-integration.ts # routing + pibarm event/delegation projection
lib/pibarm-events.ts          # versioned task, attention, and delegation contracts
lib/pibarm-settings.ts        # merged Pi settings helper for pibarm namespace
lib/obsidian-export.ts        # Obsidian Markdown session exporter
host/main.ts                  # pibarmd Bun entry point
host/gateway.ts               # loopback WebSocket + private Unix-socket gateway
host/session-host.ts          # persistent embedded Pi session ownership/adoption
host/journal.ts               # bounded operational journal and replay
host/protocol.ts              # versioned first-party host protocol types
scripts/agent-run.sh          # argv-safe pane process wrapper
scripts/agent-render.mjs      # readable live transcript for agent panes
skills/*/SKILL.md             # progressive-disclosure workflows
prompts/plan-execute.md       # reusable plan/execute prompt
prompts/pr-open.md            # newline-safe PR opening prompt
scripts/doctor.mjs            # onboarding/setup doctor for local CLI dependencies
.pi/themes/pibarm-dark.json   # design-system pi theme (dark terminals)
.pi/themes/pibarm-light.json  # design-system pi theme (light terminals)
.pi/*.example.json            # local config examples
```
