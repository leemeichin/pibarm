---
title: pibarm host protocol
stage: design
status: implementing
created: 2026-08-03
tags:
  - pibarm
  - runtime
  - protocol
hub: "[[pibarm runtime design]]"
---

# pibarm host protocol

M1 uses a small versioned protocol owned by pibarm. Pi remains embedded through `AgentSessionRuntime`; the wire protocol follows Pi RPC's command/response/event shape where the semantics match, then adds the session id, authenticated client identity, multi-client adoption, and durable replay Pi RPC does not provide.

ACP is deferred. The pinned Pi 0.81 release and current 0.83 release expose SDK and RPC surfaces but no ACP adapter. Pibarm will add an ACP adapter only when a concrete generic editor/client requires one; it is not the daemon's internal protocol.

## Envelope

Requests and responses carry a caller-chosen string id. Events are independent messages:

```json
{ "id": "17", "method": "session.prompt", "params": { "sessionId": "…", "text": "continue" } }
{ "id": "17", "ok": true, "result": { "accepted": true } }
{ "event": "session.event", "sessionId": "…", "data": { "type": "message_update", "…": "…" } }
```

The M1 protocol version is `1`. Unknown methods return `method_not_found`; malformed input and parameters return stable error codes without terminating the host.

## Authentication and handshake

Every connection starts with `host.hello` and a protocol version plus a client display name. WebSocket clients must also supply the bearer credential from `~/.pi/pibarm/host-token`; Unix-socket clients rely on the socket's `0600` filesystem permissions. The response assigns the durable connection identity used by presence and audit events and returns feature flags:

```json
{
  "id": "hello",
  "method": "host.hello",
  "params": { "version": 1, "name": "tablet", "token": "…" }
}
```

The host token remains required behind Cloudflare Tunnel, Tailscale Serve, or SSH. A browser origin must be loopback or explicitly configured through `PIBARM_ALLOWED_ORIGINS`; forwarded identity headers are never authorization.

## M1 core methods

| Method              | Semantics                                                             |
| ------------------- | --------------------------------------------------------------------- |
| `host.hello`        | authenticate, assign client identity, negotiate version/capabilities  |
| `host.capabilities` | return versioned feature flags                                        |
| `session.list`      | list live/restored host sessions                                      |
| `session.create`    | create one persisted embedded Pi runtime for a trusted cwd            |
| `session.attach`    | register presence and replay from optional Pi/host cursors            |
| `session.detach`    | remove client presence without ending execution                       |
| `session.prompt`    | submit/steer input and make that client the visible input owner       |
| `session.cancel`    | cancel the active turn                                                |
| `session.close`     | explicitly close the session and write client-identity audit evidence |
| `session.entries`   | read Pi entries after an optional stable entry id                     |
| `journal.read`      | read operational events after an optional host sequence               |
| `journal.blob`      | expand one validated bounded-payload sidecar reference                |

Plan, question, worktree, policy, agent, watcher, forge, and task methods are added by the service layers. They use the same envelope and capability negotiation rather than inventing parallel transports.

## Events and replay

`session.event` carries structured Pi lifecycle/message/tool events. `session.operational` carries host events such as presence, input ownership, pending gates, and destructive-action audit records. Session-created/closed and protocol errors use their own event names.

Reconnect is two independent durable reads followed by both live tails:

1. `session.entries` after the client's last stable Pi entry id;
2. `journal.read` after the client's last host sequence;
3. `session.event` and `session.operational` as they occur.

Reads are bounded; continue from the last returned entry id or sequence until caught up. A live event may overlap the attach response, so clients deduplicate conversation entries by Pi id and operational events by sequence.

Pi JSONL remains the conversation source of truth. The operational journal never copies prompts, assistant messages, or tool results, and Obsidian remains an optional Pi extension.

## Transports

- Unix socket: newline-delimited JSON, socket mode `0600`.
- WebSocket: one JSON envelope per text/binary message, loopback bind by default.
- HTTP: unauthenticated `/health` returns only `{ "status": "ok" }` for service supervision.

Tunnel and TLS provisioning stay outside pibarm. The same protocol runs over local and proxied connections, so remote adoption does not migrate the repository or Pi process.
