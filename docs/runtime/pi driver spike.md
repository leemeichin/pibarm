---
title: pi driver spike
stage: evidence
status: complete
created: 2026-08-03
tags:
  - pibarm
  - runtime
  - m1
issue: 56
---

# pi driver spike

Issue [#56](https://github.com/leemeichin/pibarm/issues/56) gates M1. The executable proof is `tests/pi-driver-spike.test.ts` against the repository's exact Pi development pin.

## Result

Use Pi's `AgentSessionRuntime` directly inside the standalone host. Load host policy and elicitation as a small Pi extension factory; clients never implement or bypass those hooks. Keep Pi RPC as an interoperability/conformance surface, not as pibarmd's internal driver: RPC already proves non-TUI extension UI, but its single stdin/stdout connection would still need a host broker for multiple adopting clients.

An extension alone is insufficient because its lifetime belongs to the Pi process that loaded it. `pibarmd` owns process lifetime and authenticated client connections; the extension owns only Pi-specific event, gate, and elicitation bindings. This boundary can be lifted into the smaller internal fork without pulling in unrelated pibarm features.

PTY parsing is not a fallback. The issue's older Plan B conflicts with the later cutting rule in [[roadmap and issue seeds]] and would lose structured safety and replay semantics.

## Fidelity matrix

| Requirement                                            | Evidence                                                                                  | Result |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ------ |
| assistant, thinking, tool, usage, and lifecycle events | asserts tool-call deltas, execution events, durable tool result, text/thinking, and usage | pass   |
| reject a tool before execution                         | policy mode blocks in plan and permits the same tool in execute                           | pass   |
| mode and real preset control                           | host policy transition plus `/preset driver` applying model, thinking, and tools          | pass   |
| cancellation                                           | slow faux stream aborted through `AgentSession.abort()`                                   | pass   |
| extension UI without a TUI                             | host-provided `ExtensionUIContext` bound in `rpc` mode                                    | pass   |
| actual RPC UI request/response framing                 | exact pinned Pi CLI subprocess and `extension_ui_request` round-trip                      | pass   |
| reload and session replacement                         | reload, reopen, extension rebind, and a post-replacement event reach the host sink        | pass   |
| durable replay cursor                                  | Pi entry IDs remain stable across reload and reopen                                       | pass   |

Run only the spike:

```bash
bun test tests/pi-driver-spike.test.ts
```

## Scope boundary

This completes #56's driver-selection gate, not the M1 host acceptance test. The host work deliberately remains in the issues that can implement it:

- #57 and #62 own the authenticated pibarm transports and attached clients;
- #58 and #59 own daemon restart, two-cursor replay, and pending-question restoration;
- #60, #61, and #65 own the complete headless plan → elicit → approve → worktree flow required by #51.

No Pi compatibility gap was found for those slices; they were not exercised here because the host services do not exist yet.

## Journal boundary

Pi's session JSONL and stable entry IDs are already the durable conversation tree. Pibarmd should not duplicate user, assistant, and tool messages into a second transcript journal.

The host needs a small append-only **operational** journal only for state Pi does not own, including authenticated client identity, presence/input ownership, connection-independent pending gates, and destructive-verb audit records. Reattach combines:

1. Pi session entries after the client's last entry ID;
2. host operational events after the client's last host sequence;
3. the live event tail.

Obsidian is not part of this journal or the daemon. `extensions/obsidian.ts` remains optional and continues to project Pi session data into notes when installed. The internal fork can omit that extension entirely.

## Compatibility notes

- Rebind event subscriptions and extension bindings whenever `AgentSessionRuntime` replaces `runtime.session`.
- Bind host UI with `mode: "rpc"`; `ctx.hasUI` is then true without requiring terminal components.
- The host must serialize input per session and fan events out to clients; neither the SDK nor stdin/stdout RPC supplies multi-client ownership.
- Cloudflare Tunnel, Tailscale Serve, and SSH remain authenticated transport/proxy layers in front of the loopback host, not Pi driver concerns.

## Next M1 slice

Issues #57–#59 can now build the narrow host around this boundary: authenticated gateway, operational journal, and create/adopt/input/detach/close lifecycle. Their acceptance test must disconnect one client and let a separately authenticated client control the same still-running `AgentSessionRuntime`.
