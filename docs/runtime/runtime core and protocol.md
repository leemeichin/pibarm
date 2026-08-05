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

## Pibarm host protocol (D2)

M1 uses the versioned [[host protocol]] rather than implementing ACP. Pi 0.81 and current 0.83 expose SDK and RPC surfaces but no ACP adapter, and no current pibarm client requires generic editor interoperability. The host embeds Pi through `AgentSessionRuntime`, aligns session commands/events with Pi RPC where useful, and adds only what a long-lived multi-client host needs: authenticated identity, session ids, adoption, capability negotiation, and durable replay.

| Capability                       | Host protocol surface                                         |
| -------------------------------- | ------------------------------------------------------------- |
| authenticate and negotiate       | `host.hello`, `host.capabilities`                             |
| discover/create/adopt a session  | `session.list`, `session.create`, `session.attach`            |
| prompt, stream, cancel           | `session.prompt`, `session.event`, `session.cancel`           |
| detach/close                     | `session.detach`, `session.close`                             |
| precise conversation replay      | `session.entries` after a stable Pi entry id                  |
| precise operational replay       | `journal.read` after a host sequence                          |
| plan/question/worktree services  | `plan.*`, `question.*`, `worktree.*`                          |
| agents, watchers, forge and task | `agent.*`, `watcher.*`, `forge.*`, `task.*`, capability-gated |

Unknown methods return a stable method-not-found response. ACP can be a later adapter over these services if a real generic client needs it; it is neither an M1 acceptance requirement nor pibarmd's internal transport.

### Transports

- **Local clients:** newline-delimited JSON over a `0600` Unix socket.
- **Browser/native remote clients:** one JSON envelope per same-origin WebSocket message, loopback-bound by default.
- **Supervision:** `/health` exposes status only; it is not a control surface.

Every connection starts with `host.hello`. WebSocket clients supply the host bearer credential minted at first run and stored `0600`; Unix-socket clients rely on filesystem permissions. Browser origins are loopback or explicitly allowlisted. Reconnect combines `session.entries` after the last Pi entry id, `journal.read` after the last host sequence, then both live tails. Details are in [[host protocol]] and [[security, permissions and notifications]].

## Pi SDK adapter (D4) — the M1 spike

The [completed spike](pi%20driver%20spike.md) selects one directly embedded `AgentSessionRuntime` per session. A small, reusable Pi extension factory supplies host policy and elicitation hooks; pibarmd owns lifetime and authenticated client adoption. Pi RPC remains an interoperability and conformance surface, not the daemon's internal single-client transport.

The adapter maps Pi lifecycle and message/tool events to live host-protocol updates while Pi's own session entries remain the conversation record. Host policy intercepts tool calls before execution. Pi's runtime owns model/provider setup, resource loading, context compaction, cancellation, and session replacement rather than pibarm reproducing them.

The completed #56 spike validates the documented SDK path, not a choice between SDK and terminal scraping. Its driver-selection criteria are:

- stream assistant, thinking, tool-call, tool-result, usage, and lifecycle events without parsing terminal text
- intercept and reject a tool call before execution for plan/permission policy, then permit it after a host-owned mode transition
- apply a real model/thinking/tool preset and cancel a turn cleanly
- bind extension UI without a TUI, reload resources, replace a session, and rebind the host event sink

The M1 host—not the driver spike—must then complete plan → rich elicit → approve → worktree execute with no TUI, expose the session through the authenticated host transports, and restart without losing either replay cursor or pending-question state. Those acceptance paths belong to #57–#62 and #65, and close the #51 epic only when integrated.

A missing SDK hook is recorded as a pinned compatibility gap and upstreamed or handled in the thin adapter. Pty parsing is not a fallback: it would create a second lossy state model and fail the safety/replay requirements.

## CLI dual-mode

The pibarm CLI experience keeps two paths (PRD open question resolved as recommended):

1. **Standalone** (today's behaviour): extensions in-process with pi. Nothing changes for existing users.
2. **Attached**: `pibarm attach [session]` — a terminal client of the host protocol. Agent rendering in this mode may target tmux or Zellij panes (D5): the CLI renderer subscribes to `agent.*` events and maps them through the same adapters `agent-runner.ts` uses today.

Shared behaviour lives in `lib/` so the two paths cannot drift; the standalone path is the regression baseline for the host refactor.

## Issue seeds (M1)

- Pi `AgentSessionRuntime` adapter spike against the exit criteria
- pibarm host protocol types + conformance fixtures for the supported session subset
- `pibarmd` skeleton: Unix/WebSocket gateway, auth token, `host.hello` capability handshake
- operational journal writer/reader + bounded-payload sidecars (no duplicate transcript) and Pi-entry replay by stable id
- session manager: create/attach/input/detach/close
- extract plan/elicitation logic from `plan-worktree.ts` into host service + extension binding
- worktree service extraction
- `pibarm attach` minimal TUI client
- launchd/systemd unit templates + `bun run doctor` checks

## Related

[[pibarm runtime design]] · [[sessions and multiplexing]] · [[security, permissions and notifications]] · [[parity matrix]]
