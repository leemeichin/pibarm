# Extension architecture

Pibarm extensions are optional peers. They share pure helpers by import and communicate at runtime through namespaced, versioned `pi.events` contracts. A producer must still work when no consumer is loaded.

Pi 0.81's event bus uses an isolated wrapper per listener: an absent listener is a no-op, one listener's sync/async failure is logged without stopping sibling listeners, and `emit()` does not await async work. Request/response contracts therefore respond synchronously with a callback or promise; fire-and-forget consumers own their async errors and user feedback.

## Runtime contracts

| Channel                                                                                       | Producers                                      | Consumer/owner                                                                                              | Semantics                                                                            |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `pibarm:task:v1`                                                                              | todo, delegation, watcher, workflow extensions | `task-events.ts` owns task projection/UI; `marionette-integration.ts` optionally records delegated evidence | Fire-and-forget; invalid/unknown payloads are ignored.                               |
| `pibarm:attention:v1`                                                                         | question and workflow integrations             | `waiting-notify.ts` owns native notifications and cooldown state                                            | Fire-and-forget; invalid/unknown payloads are ignored.                               |
| `pibarm:delegation-context:v1`                                                                | subagent, worktree, and watcher tools          | `marionette-integration.ts` optionally contributes the active work packet                                   | Synchronous callback; no consumer leaves the original prompt/cwd unchanged.          |
| `pibarm:watch-request:v1`                                                                     | delegated-agent PR detection                   | `watch-agent.ts` owns watcher creation, polling, processes, and cleanup                                     | Fire-and-forget; no consumer is harmless.                                            |
| `pibarm:agent-run:v1`                                                                         | subagent and worktree tools                    | `agent-runner.ts` owns panes, commands, process records, and shutdown                                       | Synchronous provider callback; no consumer falls back to bounded headless Pi.        |
| `marionette:discover:v1`, `marionette:ready:v1`, `marionette:event:v1`, `marionette:human:v1` | standalone Marionette and Pibarm adapter       | Marionette owns workflow state; `marionette-integration.ts` owns only Pibarm projection/dialogs             | Versioned external package contract; Pibarm remains inert when Marionette is absent. |

## Import and ownership inventory

There are no direct imports from one `extensions/*.ts` module into another. Shared-module edges are classified below.

| Extension               | Shared imports                                                        | Classification and owned runtime state                                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-presets.ts`      | agent-run contract, model selection, event contracts, output clipping | Model/output helpers are pure. It owns preset tools and requests optional managed rendering through `pibarm:agent-run:v1`. PR watching uses `pibarm:watch-request:v1`. |
| `agent-runner.ts`       | agent-run contract and runner implementation                          | Sole owner of agent commands, pane adapters, process records, artifact pruning, and shutdown.                                                                          |
| `ar-kid.ts`             | none                                                                  | Owns one-turn dialect state.                                                                                                                                           |
| `code-intel.ts`         | settings                                                              | Settings access is pure. The extension owns Serena/mcporter daemon handles and shuts them down.                                                                        |
| `forge.ts`              | forge helper                                                          | Forge detection/configuration is pure/IO-bound; the extension owns stateless GitHub and SourceHut command adapters.                                                    |
| `github-stack.ts`       | none                                                                  | Owns stateless `gh stack` command/tool adapters.                                                                                                                       |
| `marionette.ts`         | `marionette-integration.ts`                                           | Thin entrypoint. The adapter owns Pibarm-side discovery, timeout, projection, and intervention UI state.                                                               |
| `mcporter.ts`           | none                                                                  | Owns stateless command invocations; mcporter owns its external daemon lifecycle.                                                                                       |
| `obsidian.ts`           | export and settings helpers                                           | Helpers own no session state. The extension owns export scheduling, its debounce timer, and queued export context.                                                     |
| `permission-gate.ts`    | none                                                                  | Owns its tool-call policy hook.                                                                                                                                        |
| `plan-worktree.ts`      | agent-run contract, model selection, event contracts, output clipping | Pure helpers stay imported. It owns worktree tools/dialogs and requests optional managed rendering through `pibarm:agent-run:v1`.                                      |
| `prompt-context.ts`     | prompt-context helper                                                 | Pure prompt filtering; extension owns its per-root cache.                                                                                                              |
| `question.ts`           | none                                                                  | Owns question tools and dialogs.                                                                                                                                       |
| `repo-status.ts`        | none                                                                  | Owns footer, render callback, and repository/Jira caches.                                                                                                              |
| `review.ts`             | none                                                                  | Owns the review command.                                                                                                                                               |
| `task-events.ts`        | event contracts, task-widget reducer/renderers                        | Owns task projection state, persistence, footer widget, and agent sidebar.                                                                                             |
| `todo-list.ts`          | event contracts, routing classifier                                   | Routing is pure. The todo tool owns and restores todo state, then emits an optional UI projection.                                                                     |
| `tool-search.ts`        | tool-policy helper                                                    | Pure policy lookup; extension owns active-tool changes.                                                                                                                |
| `pibarm-settings.ts`    | settings helper                                                       | Helper performs settings IO; extension owns settings UI and prompt guidance.                                                                                           |
| `usage-limit-status.ts` | none                                                                  | Owns provider-limit state, footer status, and its clear timer.                                                                                                         |
| `waiting-notify.ts`     | attention contract                                                    | Owns notification cooldown state and native notifier calls.                                                                                                            |
| `watch-agent.ts`        | model selection, event contracts, output clipping                     | Pure helpers stay imported. It owns watcher processes, polling timer, persisted metadata, feedback, and cleanup.                                                       |

## Rules for new edges

1. Import pure functions, immutable data, and erased types directly.
2. Use `pi.events` when an optional extension requests behavior, publishes state, or would otherwise access another extension's mutable state.
3. Put a version in every channel and payload; validate the complete payload before acting and ignore unknown versions.
4. Document one resource owner. That owner handles startup, normal completion, cancellation, reload/session replacement, and shutdown.
5. Test the producer with no consumer and the consumer with malformed/unknown payloads.
6. Do not add a service container or convert ordinary helper calls into events.

## Verification

Focused tests cover every optional extension loading without peers, absent consumers, invalid versions and payloads, Pi listener failure isolation, independent GitHub-stack and forge/SourceHut registration, todo state without task UI, child-runner fallback and ownership, watcher loop completion/cancellation/timer cleanup, agent-pane process shutdown, task/sidebar projection cleanup, workflow timeout/intervention cleanup, code-intelligence daemon shutdown, usage-limit and Obsidian timer cleanup, and footer removal.
