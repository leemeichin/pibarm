import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PIBARM_TASK_CHANNEL = "pibarm:task:v1";
export const PIBARM_ATTENTION_CHANNEL = "pibarm:attention:v1";
export const PIBARM_DELEGATION_CONTEXT_CHANNEL = "pibarm:delegation-context:v1";
export const PIBARM_WATCH_REQUEST_CHANNEL = "pibarm:watch-request:v1";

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const optionalString = (value: unknown) => value === undefined || typeof value === "string";
const optionalBoolean = (value: unknown) => value === undefined || typeof value === "boolean";
const taskKinds = new Set<TaskKind>(["todo", "agent", "worktree", "watcher", "marionette"]);
const taskStatuses = new Set<TaskStatus>(["pending", "running", "waiting", "done", "failed"]);

function isTask(value: unknown): value is PibarmTask {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    taskKinds.has(value.kind as TaskKind) &&
    taskStatuses.has(value.status as TaskStatus) &&
    optionalString(value.session) &&
    optionalString(value.detail) &&
    optionalString(value.evidence)
  );
}

export function isPibarmTaskEvent(value: unknown): value is PibarmTaskEvent {
  if (!isRecord(value) || value.version !== 1 || typeof value.at !== "string" || !optionalBoolean(value.persist))
    return false;
  if (value.operation === "upsert") return isTask(value.task);
  if (value.operation === "remove") return typeof value.id === "string";
  return value.operation === "clear" && (value.kind === undefined || taskKinds.has(value.kind as TaskKind));
}

export function emitTaskEvent(
  pi: Pick<ExtensionAPI, "events">,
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

const attentionKinds = new Set<PibarmAttentionEvent["kind"]>([
  "question",
  "human",
  "observation",
  "timeout",
  "completed",
  "error",
]);

export function isPibarmAttentionEvent(value: unknown): value is PibarmAttentionEvent {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.id === "string" &&
    attentionKinds.has(value.kind as PibarmAttentionEvent["kind"]) &&
    typeof value.title === "string" &&
    typeof value.body === "string" &&
    typeof value.at === "string"
  );
}

export function emitAttention(pi: Pick<ExtensionAPI, "events">, event: Omit<PibarmAttentionEvent, "version" | "at">) {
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

export function isDelegationContextRequest(value: unknown): value is DelegationContextRequest {
  return (
    isRecord(value) &&
    value.version === 1 &&
    (value.kind === "subagent" || value.kind === "worktree" || value.kind === "watcher") &&
    typeof value.prompt === "string" &&
    typeof value.cwd === "string" &&
    typeof value.respond === "function"
  );
}

export function collectDelegationContext(
  pi: Pick<ExtensionAPI, "events">,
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

export interface PibarmWatchRequest {
  version: 1;
  at: string;
  source: string;
  pr: string;
  name?: string;
  goal?: string;
  loop?: string;
}

export function isPibarmWatchRequest(value: unknown): value is PibarmWatchRequest {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.at === "string" &&
    typeof value.source === "string" &&
    typeof value.pr === "string" &&
    optionalString(value.name) &&
    optionalString(value.goal) &&
    optionalString(value.loop)
  );
}

export function emitWatchRequest(
  pi: Pick<ExtensionAPI, "events">,
  request: Omit<PibarmWatchRequest, "version" | "at">,
) {
  pi.events.emit(PIBARM_WATCH_REQUEST_CHANNEL, {
    version: 1,
    at: new Date().toISOString(),
    ...request,
  } satisfies PibarmWatchRequest);
}
