import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MultiplexerKind } from "./agent-pane-adapter.js";

export const PIBARM_AGENT_RUN_CHANNEL = "pibarm:agent-run:v1";

export type AgentRunKind = "subagent" | "worktree";

export interface AgentRunOptions {
  id: string;
  prompt: string;
  kind: AgentRunKind;
  cwd: string;
  stateCwd?: string;
  model?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AgentRunResult {
  code: number;
  stdout: string;
  stderr: string;
  renderer: "headless" | MultiplexerKind;
  pane?: string;
  logPath?: string;
  attachCommand?: string;
}

export interface AgentRunRequest {
  version: 1;
  options: AgentRunOptions;
  ctx: ExtensionContext;
  respond(run: () => Promise<AgentRunResult>): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isAgentRunRequest(value: unknown): value is AgentRunRequest {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.options) || !isRecord(value.ctx)) return false;
  const options = value.options;
  return (
    typeof value.respond === "function" &&
    typeof options.id === "string" &&
    typeof options.prompt === "string" &&
    (options.kind === "subagent" || options.kind === "worktree") &&
    typeof options.cwd === "string" &&
    (options.stateCwd === undefined || typeof options.stateCwd === "string") &&
    (options.model === undefined || typeof options.model === "string") &&
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 0
  );
}

export async function requestChildAgentRun(
  pi: Pick<ExtensionAPI, "events" | "exec">,
  options: AgentRunOptions,
  ctx: ExtensionContext,
): Promise<AgentRunResult> {
  let run: (() => Promise<AgentRunResult>) | undefined;
  pi.events.emit(PIBARM_AGENT_RUN_CHANNEL, {
    version: 1,
    options,
    ctx,
    respond(candidate) {
      run ??= candidate;
    },
  } satisfies AgentRunRequest);
  return (run ?? (() => runHeadlessAgent(pi, options)))();
}

export async function runHeadlessAgent(
  pi: Pick<ExtensionAPI, "exec">,
  options: AgentRunOptions,
): Promise<AgentRunResult> {
  const args = ["-p"];
  if (options.model) args.push("--model", options.model);
  args.push(options.prompt);
  const result = await pi.exec("pi", args, {
    cwd: options.cwd,
    signal: options.signal,
    timeout: options.timeoutMs,
  });
  return {
    code: result.code ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    renderer: "headless",
  };
}
