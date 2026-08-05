---
title: runtime core and protocol
stage: design
status: draft
created: 2026-07-19
tags:
  - pibarm
  - runtime
  - design
hub: "[[pibarm runtime design]]"
---

# runtime core and protocol

Design for `pibarmd`, the host process from [[pibarm runtime design]] D1–D4. Serves PRD F1.

## Process model

`pibarmd` is a bun/TypeScript daemon started by the user (launchd agent on macOS, systemd user unit on Linux; also `pibarm host start` for foreground). One host per user per machine is the default; it manages sessions across many repos.

```text
pibarmd
├── session manager        one pi session per entry; owns lifecycle + operational journal
│   └── pi driver          pinned AgentSessionRuntime adapter + conversation JSONL (D4)
├── multiplexer            agent children of sessions ([[sessions and multiplexing]])
├── worktree service       create/diff/remove, path policy (.pi/wt/<name>)
├── watcher service        host-side watchers, durable event queue
├── forge service          adapter registry + cache ([[forge integration]])
├── notify service         fan-out to clients + platform notifiers
└── gateway                unix socket + WS listener, auth, capability handshake
```

Obsidian remains an optional Pi extension that projects Pi session data when installed; it is not a pibarmd service or a reason for the host journal to exist.

Existing extensions are the behavioural spec: `plan-worktree.ts`, `watch-agent.ts`, `agent-runner.ts`, `forge.ts` et al are refactored so their logic lives in host services and their pi-extension form becomes a thin binding. That refactor is the riskiest part of M1 after the pi spike; the mitigation is doing it one extension at a time with the CLI as the regression harness.

## Session lifecycle

- **Create**: client asks for a session in a repo (or repo-less). Host spawns a pi driver, opens its operational journal, and registers both with the session manager.
- **Attach**: any number of clients; each replays Pi entries and host events from its two cursors, then joins the live tail. Presence (who's attached, who has input focus) is a broadcast event.
- **Input**: serialized through the host; last-writer-wins with a visible focus indicator, per PRD F1.
- **Detach/crash**: session unaffected. Client reattach resumes from its cursors.
- **End**: explicit close or idle policy; Pi session and host operational journal retained.

## Conversation and operational journals (D3)

Pi's session JSONL remains the durable conversation tree; pibarmd does not copy user, assistant, and tool messages into a second transcript. A small append-only operational journal per session under `~/.pi/pibarm/sessions/<id>/journal.jsonl` stores only host-owned state needed for remote adoption, replay, and audit.

Event envelope:

```json
{
  "seq": 412,
  "ts": "2026-07-19T17:03:11Z",
  "kind": "destructive_action",
  "agent": "root",
  "data": { "client": "client-7", "verb": "plan.approve", "target": "plan-17" }
}
```

Initial host-owned kinds are `client_attached`, `client_detached`, `input_owner_changed`, `question_open`, `question_answered`, `plan_state`, `mode_changed`, `agent_state`, `watcher_event`, `forge_event`, `task_state`, `destructive_action`, and `notice`. Payloads over a size threshold are stored as referenced sidecar blobs so the operational tail stays bounded.

Reattach combines Pi entries after the client's last stable entry id, host events after its last `seq`, and the live event tail. Capture and transcripts read Pi's session; host services read the operational journal. Obsidian continues to read Pi session data through its optional extension.

## ACP boundary (D2)

ACP v1 is the canonical client model. The host implements standard ACP methods where the semantics match and uses underscore-prefixed extension methods for pibarm runtime services. It never adds custom root fields to ACP types; versioned pibarm data lives under `_meta.pibarm`.

| Capability                       | ACP surface                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| initialize and negotiate         | `initialize`; standard capabilities plus `agentCapabilities._meta.pibarm`               |
| discover/create/resume a session | `session/list`, `session/new`, `session/load`                                           |
| prompt, stream, cancel           | `session/prompt`, `session/update`, `session/cancel`                                    |
| tool progress and permission     | ACP tool-call updates and `session/request_permission`                                  |
| plan projection                  | ACP `plan` session updates; validation, revisions, and approval state in `_meta.pibarm` |
| precise conversation replay      | `_pibarm/session/entries` after a stable Pi entry id                                    |
| precise operational replay       | `_pibarm/journal/read` after a host sequence                                            |
| approve/refine/execute a plan    | `_pibarm/plan/approve`, `_pibarm/plan/refine`, `_pibarm/plan/execute`                   |
| rich planning questions          | `_pibarm/question/create`; map to standard elicitation when that RFD is ratified        |
| child agents and worktrees       | `_pibarm/agent/*`, `_pibarm/worktree/*`                                                 |
| watchers, forge, tasks, settings | `_pibarm/watcher/*`, `_pibarm/forge/*`, `_pibarm/task/*`, `_pibarm/settings/*`          |

Generic ACP clients can create/load sessions, prompt, stream tool and plan updates, cancel, and answer standard permission requests. First-party clients inspect `_meta.pibarm` before showing extension UI. Unknown `_pibarm/*` notifications are ignored and unknown requests receive normal JSON-RPC method-not-found responses.

ACP's structured elicitation and remote Streamable HTTP/WebSocket work are still RFDs. Until they land, pibarm keeps its richer question schema namespaced and treats WebSocket as a documented custom ACP transport, not as standard ACP.

### Transports

- **Standard interoperability:** `pibarm acp` is a newline-delimited stdio adapter. An editor launches it as an ACP agent; it connects to or starts the local host.
- **Local first-party clients:** unix socket with the same JSON-RPC messages and lifecycle.
- **Browser/native remote clients:** one same-origin WebSocket carrying ACP JSON-RPC messages. Revisit only the transport adapter when ACP's remote transport is ratified.

ACP v1 transport does not provide missed-event replay. `session/load` supplies the standard conversation replay. First-party reconnect uses `_pibarm/session/entries` for Pi entries after a stable entry id and `_pibarm/journal/read` for host events after a sequence. Both stores remain durable rather than relying on connection affinity or in-flight delivery.

Auth is outside ACP message semantics: a host bearer credential is minted on first run and stored `0600`; unix-socket clients rely on filesystem permissions. Browser and remote handling is defined in [[security, permissions and notifications]].

## Pi SDK adapter (D4) — the M1 spike

The [completed spike](pi%20driver%20spike.md) selects one directly embedded `AgentSessionRuntime` per session. A small, reusable Pi extension factory supplies host policy and elicitation hooks; pibarmd owns lifetime and authenticated client adoption. Pi RPC remains an interoperability and conformance surface, not the daemon's internal single-client transport.

The adapter maps Pi lifecycle and message/tool events to live ACP updates while Pi's own session entries remain the conversation record. Host policy intercepts tool calls before execution. Pi's runtime owns model/provider setup, resource loading, context compaction, cancellation, and session replacement rather than pibarm reproducing them.

The completed #56 spike validates the documented SDK path, not a choice between SDK and terminal scraping. Its driver-selection criteria are:

- stream assistant, thinking, tool-call, tool-result, usage, and lifecycle events without parsing terminal text
- intercept and reject a tool call before execution for plan/permission policy, then permit it after a host-owned mode transition
- apply a real model/thinking/tool preset and cancel a turn cleanly
- bind extension UI without a TUI, reload resources, replace a session, and rebind the host event sink

The M1 host—not the driver spike—must then complete plan → rich elicit → approve → worktree execute with no TUI, expose the session through ACP transports, and restart without losing either replay cursor or pending-question state. Those acceptance paths belong to #57–#62 and #65, and close the #51 epic only when integrated.

A missing SDK hook is recorded as a pinned compatibility gap and upstreamed or handled in the thin adapter. Pty parsing is not a fallback: it would create a second lossy state model and fail the safety/replay requirements.

## CLI dual-mode

The pibarm CLI experience keeps two paths (PRD open question resolved as recommended):

1. **Standalone** (today's behaviour): extensions in-process with pi. Nothing changes for existing users.
2. **Attached**: `pibarm attach [session]` — a TUI ACP client of the host. Agent rendering in this mode may target tmux or Zellij panes (D5): the CLI renderer subscribes to `_pibarm/agent/*` events and maps them through the same adapters `agent-runner.ts` uses today.

Shared behaviour lives in `lib/` so the two paths cannot drift; the standalone path is the regression baseline for the host refactor.

## Issue seeds (M1)

- Pi `AgentSessionRuntime` adapter spike against the exit criteria
- ACP stdio adapter and conformance fixtures for the standard session subset
- `pibarmd` skeleton: gateway, auth token, ACP initialization/capability handshake
- operational journal writer/reader + bounded-payload sidecars (no duplicate transcript) and Pi-entry replay by stable id
- session manager: create/attach/input/detach/close
- extract plan/elicitation logic from `plan-worktree.ts` into host service + extension binding
- worktree service extraction
- `pibarm attach` minimal TUI client
- launchd/systemd unit templates + `bun run doctor` checks

## Related

[[pibarm runtime design]] · [[sessions and multiplexing]] · [[security, permissions and notifications]] · [[parity matrix]]
