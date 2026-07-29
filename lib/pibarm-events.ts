import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PIBARM_TASK_CHANNEL = "pibarm:task:v1";
export const PIBARM_ATTENTION_CHANNEL = "pibarm:attention:v1";
export const PIBARM_DELEGATION_CONTEXT_CHANNEL = "pibarm:delegation-context:v1";

export type TaskKind = "todo" | "agent" | "worktree" | "watcher" | "marionette";
export type TaskStatus = "pending" | "running" | "waiting" | "done" | "failed";

export interface PibarmTask {
  id: string;
  kind: TaskKind;
  label: string;
  status: TaskStatus;
  session?: string;
  detail?: string;
  evidence?: string;
}

export type PibarmTaskEvent =
  | { version: 1; at: string; operation: "upsert"; task: PibarmTask; persist?: boolean }
  | { version: 1; at: string; operation: "remove"; id: string; persist?: boolean }
  | { version: 1; at: string; operation: "clear"; kind?: TaskKind; persist?: boolean };

export function emitTaskEvent(
  pi: ExtensionAPI,
  event:
    | Omit<Extract<PibarmTaskEvent, { operation: "upsert" }>, "version" | "at">
    | Omit<Extract<PibarmTaskEvent, { operation: "remove" }>, "version" | "at">
    | Omit<Extract<PibarmTaskEvent, { operation: "clear" }>, "version" | "at">,
) {
  pi.events.emit(PIBARM_TASK_CHANNEL, { version: 1, at: new Date().toISOString(), ...event } satisfies PibarmTaskEvent);
}

export interface PibarmAttentionEvent {
  version: 1;
  id: string;
  kind: "question" | "human" | "observation" | "timeout" | "completed" | "error";
  title: string;
  body: string;
  at: string;
}

export function emitAttention(pi: ExtensionAPI, event: Omit<PibarmAttentionEvent, "version" | "at">) {
  pi.events.emit(PIBARM_ATTENTION_CHANNEL, {
    version: 1,
    at: new Date().toISOString(),
    ...event,
  } satisfies PibarmAttentionEvent);
}

export type DelegationKind = "subagent" | "worktree" | "watcher";
export interface DelegationContextRequest {
  version: 1;
  kind: DelegationKind;
  prompt: string;
  cwd: string;
  respond(contribution: { prompt?: string; cwd?: string }): void;
}

export function collectDelegationContext(
  pi: ExtensionAPI,
  request: Omit<DelegationContextRequest, "version" | "respond">,
) {
  const prompts: string[] = [];
  let cwd = request.cwd;
  pi.events.emit(PIBARM_DELEGATION_CONTEXT_CHANNEL, {
    version: 1,
    ...request,
    respond(contribution) {
      if (contribution.prompt?.trim()) prompts.push(contribution.prompt.trim());
      if (contribution.cwd) cwd = contribution.cwd;
    },
  } satisfies DelegationContextRequest);
  return {
    cwd,
    prompt: [request.prompt, ...prompts].filter(Boolean).join("\n\n"),
  };
}
