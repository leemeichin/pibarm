import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  emitAttention,
  emitTaskEvent,
  isDelegationContextRequest,
  isPibarmTaskEvent,
  PIBARM_DELEGATION_CONTEXT_CHANNEL,
  PIBARM_TASK_CHANNEL,
} from "./pibarm-events.js";
import { classifyRequest } from "./marionette-routing.js";
import { getPibarmSettings } from "./pibarm-settings.js";

const DISCOVER = "marionette:discover:v1";
const READY = "marionette:ready:v1";
const EVENTS = "marionette:event:v1";
const HUMAN_IDENTITY = "marionette:human:v1";

type ProjectionStatus =
  | "active"
  | "awaiting-observation"
  | "awaiting-operator"
  | "awaiting-external"
  | "awaiting-elicitation"
  | "waiting-timeout"
  | "awaiting-human"
  | "stranded"
  | "completed";

interface InterventionChoice {
  id: string;
  label: string;
  target?: string | null;
  targetTitle?: string | null;
}

interface Projection {
  runId: string;
  revision: number;
  status: ProjectionStatus;
  node: { id: string; title: string; body?: string; refs?: unknown[] } | null;
  choices: Array<{ id: string; label: string; available?: boolean; human: boolean; dueAt?: string | null }>;
  observations: Array<{ name: string; type: string }>;
  escalation: {
    id: string;
    kind?: "operator" | "external" | "human";
    choices: InterventionChoice[];
    fallbacks: unknown[];
  } | null;
  elicitation?: { id: string; question: string } | null;
  progress?: { steps: number; nodesVisited: number; nodesTotal: number; path: string[] };
  delivery?: unknown;
}

interface Draft {
  planFile: string;
  graphHash: string;
  warnings: number;
  resources?: { svg?: { path: string; uri: string } };
}

interface Execution {
  executionRoot: string;
  target: "active" | "worktree";
}

interface MarionetteEvent {
  protocol: string;
  kind:
    | "binding.bound"
    | "binding.unbound"
    | "plan.drafted"
    | "plan.amendment-proposed"
    | "plan.rebound"
    | "runtime.result"
    | "integration.error";
  projection?: Projection;
  draft?: Draft;
  error?: { message: string; code: string };
}

interface HumanIdentity {
  id: string;
  uri?: string;
}

interface HostApi {
  protocol: string;
  getBinding(): { planFile: string; runId: string } | null;
  getExecution?(): Execution | null;
  startDraft?(request: { prompt: string; path?: string; triggerTurn?: boolean }): Promise<void>;
  execute(command: Record<string, unknown>): Promise<MarionetteEvent>;
  resolveHumanIdentity?(): Promise<HumanIdentity | null>;
  humanChoose?(decision: {
    human: HumanIdentity;
    choiceId: string;
    rationale: string;
    idempotencyKey: string;
    triggerTurn: boolean;
  }): Promise<MarionetteEvent>;
  externalConfirm?(confirmation: {
    external: HumanIdentity;
    choiceId: string;
    rationale: string;
    evidence: Array<{ provider: string; kind: string; id: string; url: string }>;
    idempotencyKey: string;
    triggerTurn: boolean;
  }): Promise<MarionetteEvent>;
  humanAnswer?(answer: {
    human: HumanIdentity;
    answer: string;
    idempotencyKey: string;
    triggerTurn: boolean;
  }): Promise<MarionetteEvent>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const compatibleProtocol = (value: unknown) => typeof value === "string" && value.startsWith("1.");
const optionalFunction = (value: unknown) => value === undefined || typeof value === "function";
const projectionStatuses = new Set<ProjectionStatus>([
  "active",
  "awaiting-observation",
  "awaiting-operator",
  "awaiting-external",
  "awaiting-elicitation",
  "waiting-timeout",
  "awaiting-human",
  "stranded",
  "completed",
]);
const eventKinds = new Set<MarionetteEvent["kind"]>([
  "binding.bound",
  "binding.unbound",
  "plan.drafted",
  "plan.amendment-proposed",
  "plan.rebound",
  "runtime.result",
  "integration.error",
]);

export function isMarionetteHostApi(value: unknown): value is HostApi {
  return (
    isRecord(value) &&
    compatibleProtocol(value.protocol) &&
    typeof value.getBinding === "function" &&
    typeof value.execute === "function" &&
    optionalFunction(value.getExecution) &&
    optionalFunction(value.startDraft) &&
    optionalFunction(value.resolveHumanIdentity) &&
    optionalFunction(value.humanChoose) &&
    optionalFunction(value.externalConfirm) &&
    optionalFunction(value.humanAnswer)
  );
}

function isProjection(value: unknown): value is Projection {
  if (
    !isRecord(value) ||
    typeof value.runId !== "string" ||
    typeof value.revision !== "number" ||
    !projectionStatuses.has(value.status as ProjectionStatus) ||
    !Array.isArray(value.choices) ||
    !Array.isArray(value.observations)
  )
    return false;
  const node = value.node;
  if (
    node !== null &&
    (!isRecord(node) ||
      typeof node.id !== "string" ||
      typeof node.title !== "string" ||
      (node.body !== undefined && typeof node.body !== "string") ||
      (node.refs !== undefined && !Array.isArray(node.refs)))
  )
    return false;
  if (
    !value.choices.every(
      (choice) =>
        isRecord(choice) &&
        typeof choice.id === "string" &&
        typeof choice.label === "string" &&
        typeof choice.human === "boolean",
    ) ||
    !value.observations.every(
      (observation) =>
        isRecord(observation) && typeof observation.name === "string" && typeof observation.type === "string",
    )
  )
    return false;
  if (value.escalation !== null) {
    if (
      !isRecord(value.escalation) ||
      typeof value.escalation.id !== "string" ||
      !Array.isArray(value.escalation.choices) ||
      !value.escalation.choices.every(
        (choice) => isRecord(choice) && typeof choice.id === "string" && typeof choice.label === "string",
      ) ||
      !Array.isArray(value.escalation.fallbacks)
    )
      return false;
  }
  return (
    value.elicitation === undefined ||
    value.elicitation === null ||
    (isRecord(value.elicitation) &&
      typeof value.elicitation.id === "string" &&
      typeof value.elicitation.question === "string")
  );
}

export function isMarionetteEvent(value: unknown): value is MarionetteEvent {
  if (!isRecord(value) || !compatibleProtocol(value.protocol) || !eventKinds.has(value.kind as MarionetteEvent["kind"]))
    return false;
  if (value.projection !== undefined && !isProjection(value.projection)) return false;
  if (
    value.draft !== undefined &&
    (!isRecord(value.draft) ||
      typeof value.draft.planFile !== "string" ||
      typeof value.draft.graphHash !== "string" ||
      typeof value.draft.warnings !== "number")
  )
    return false;
  return (
    value.error === undefined ||
    (isRecord(value.error) && typeof value.error.message === "string" && typeof value.error.code === "string")
  );
}

function isHumanIdentityRequest(value: unknown): value is { respond(humanId: string): void } {
  return isRecord(value) && typeof value.respond === "function";
}

/**
 * Optional pibarm projection over the standalone Marionette extension.
 *
 * Marionette owns draft mode, commands, policy, review UI, approval and
 * traversal. This adapter only maps its stable event/API contract into
 * pibarm's task, attention, routing and delegation surfaces.
 */
export default function marionetteIntegration(pi: ExtensionAPI) {
  let api: HostApi | undefined;
  let ctx: ExtensionContext | undefined;
  let projection: Projection | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let humanIdentity = "";
  let openInterventionId = "";

  function discover() {
    pi.events.emit(DISCOVER, {
      respond(value: unknown) {
        if (isMarionetteHostApi(value)) api = value;
      },
    });
  }

  function executionRoot() {
    return api?.getExecution?.()?.executionRoot;
  }

  function scheduleAttention(next: Projection) {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
    if (["awaiting-operator", "awaiting-external", "awaiting-human"].includes(next.status) && next.escalation) {
      emitAttention(pi, {
        id: next.escalation.id,
        kind: "human",
        title: "Workflow needs a decision",
        body: `${next.node?.title ?? next.node?.id}: ${next.escalation.choices.map((choice) => choice.label).join(" / ")}`,
      });
    }
    if (next.status === "awaiting-elicitation" && next.elicitation) {
      emitAttention(pi, {
        id: next.elicitation.id,
        kind: "observation",
        title: "Marionette needs clarification",
        body: next.elicitation.question,
      });
    }
    if (next.status === "awaiting-observation") {
      emitAttention(pi, {
        id: `marionette:${next.runId}:observation:${next.revision}`,
        kind: "observation",
        title: "Marionette needs an observation",
        body: next.observations.map((item) => `${item.name}: ${item.type}`).join(", "),
      });
    }
    if (next.status === "stranded") {
      emitAttention(pi, {
        id: `marionette:${next.runId}:stranded:${next.revision}`,
        kind: "error",
        title: "Marionette is stranded",
        body: next.node?.title ?? "No graph route is available.",
      });
    }
    if (next.status === "completed") {
      emitAttention(pi, {
        id: `marionette:${next.runId}:completed`,
        kind: "completed",
        title: "Marionette completed",
        body: `Run ${next.runId} reached END.`,
      });
    }
    if (next.status !== "waiting-timeout") return;
    const dueAt = next.choices
      .map((choice) => choice.dueAt)
      .filter((value): value is string => Boolean(value))
      .sort()[0];
    if (!dueAt) return;
    const wake = async () => {
      emitAttention(pi, {
        id: `marionette:${next.runId}:timeout:${dueAt}`,
        kind: "timeout",
        title: "Marionette timeout is due",
        body: `${next.node?.title ?? next.node?.id} is ready to be re-evaluated.`,
      });
      if (api) handleEvent(await api.execute({ operation: "next" }));
    };
    const delay = new Date(dueAt).getTime() - Date.now();
    if (delay <= 0) void wake();
    else {
      timeout = setTimeout(() => void wake(), delay);
      timeout.unref();
    }
  }

  async function human(): Promise<HumanIdentity> {
    return (await api?.resolveHumanIdentity?.()) ?? { id: humanIdentity || "operator" };
  }

  function choiceDisplay(choice: InterventionChoice): string {
    return choice.label;
  }

  async function openIntervention(next: Projection): Promise<void> {
    if (!ctx?.hasUI || !api) return;
    if (next.status === "awaiting-elicitation" && !api.humanAnswer) return;
    if (next.status === "awaiting-external" && !api.externalConfirm) return;
    if (["awaiting-operator", "awaiting-human"].includes(next.status) && !api.humanChoose) return;
    const id = next.escalation?.id ?? next.elicitation?.id;
    if (!id || openInterventionId === id) return;
    openInterventionId = id;
    ctx.ui.setWidget("marionette-escalation", undefined);
    try {
      if (next.status === "awaiting-elicitation" && next.elicitation && api.humanAnswer) {
        const answer = (await ctx.ui.editor(next.elicitation.question, ""))?.trim();
        if (!answer) return;
        handleEvent(
          await api.humanAnswer({
            human: await human(),
            answer,
            idempotencyKey: `host:${id}:answer`,
            triggerTurn: true,
          }),
        );
        return;
      }
      const escalation = next.escalation;
      if (!escalation) return;
      const displays = escalation.choices.map(choiceDisplay);
      const selected = await ctx.ui.select(next.node?.title ?? "Choose an outcome", displays);
      const choice = escalation.choices[displays.indexOf(selected ?? "")];
      if (!choice) return;
      if (next.status === "awaiting-external" && api.externalConfirm) {
        const evidenceUrl = (await ctx.ui.input("Evidence URL", "https://…"))?.trim();
        if (!evidenceUrl || !/^https?:\/\//.test(evidenceUrl)) {
          if (evidenceUrl) ctx.ui.notify("A high-risk confirmation needs an HTTP(S) evidence URL.", "error");
          return;
        }
        handleEvent(
          await api.externalConfirm({
            external: await human(),
            choiceId: choice.id,
            rationale: `Confirmed “${choice.label}” in the workflow dialog.`,
            evidence: [{ provider: "url", kind: "evidence", id: evidenceUrl, url: evidenceUrl }],
            idempotencyKey: `host:${id}:${choice.id}:${evidenceUrl}`,
            triggerTurn: true,
          }),
        );
        return;
      }
      if (api.humanChoose) {
        handleEvent(
          await api.humanChoose({
            human: await human(),
            choiceId: choice.id,
            rationale: `Selected “${choice.label}” in the workflow dialog.`,
            idempotencyKey: `host:${id}:${choice.id}`,
            triggerTurn: true,
          }),
        );
      }
    } catch (error) {
      ctx.ui.notify(`Workflow intervention failed: ${(error as Error).message}`, "error");
    } finally {
      openInterventionId = "";
    }
  }

  function updateProjection(next: Projection) {
    projection = next;
    const status =
      next.status === "completed"
        ? "done"
        : next.status === "stranded"
          ? "failed"
          : [
                "awaiting-operator",
                "awaiting-external",
                "awaiting-human",
                "awaiting-elicitation",
                "waiting-timeout",
              ].includes(next.status)
            ? "waiting"
            : "running";
    const progress = next.progress ? `${next.progress.nodesVisited}/${next.progress.nodesTotal}` : `r${next.revision}`;
    emitTaskEvent(pi, {
      operation: "upsert",
      task: {
        id: `marionette:${next.runId}`,
        kind: "marionette",
        label: `workflow ${next.node?.id ?? next.status}`,
        status,
        session: next.runId,
        detail: progress,
      },
    });
    scheduleAttention(next);
    void openIntervention(next);
  }

  function handleEvent(event: MarionetteEvent) {
    if (event.kind === "plan.drafted" && event.draft) {
      emitTaskEvent(pi, {
        operation: "upsert",
        task: {
          id: `marionette-draft:${event.draft.graphHash}`,
          kind: "marionette",
          label: `plan ${
            event.draft.planFile
              .split("/")
              .pop()
              ?.replace(/\.mar$/, "") ?? "draft"
          }`,
          status: "waiting",
          detail: event.draft.resources?.svg?.path ? "approval · SVG ready" : "approval",
        },
      });
    }
    if (event.projection) updateProjection(event.projection);
    if (event.kind === "binding.unbound") projection = undefined;
    if (event.error) {
      emitAttention(pi, {
        id: `marionette:error:${event.error.code}:${event.error.message}`,
        kind: "error",
        title: "Marionette integration error",
        body: event.error.message,
      });
      ctx?.ui.notify(event.error.message, "error");
    }
  }

  pi.events.on(READY, (value) => {
    if (isMarionetteHostApi(value)) api = value;
  });
  pi.events.on(EVENTS, (value) => {
    if (isMarionetteEvent(value)) handleEvent(value);
  });
  pi.events.on(HUMAN_IDENTITY, (value) => {
    if (humanIdentity && isHumanIdentityRequest(value)) value.respond(humanIdentity);
  });
  pi.events.on(PIBARM_DELEGATION_CONTEXT_CHANNEL, (value) => {
    if (!isDelegationContextRequest(value) || !projection?.node || !api?.getBinding()) return;
    const request = value;
    request.respond({
      cwd: request.kind === "worktree" ? undefined : executionRoot(),
      prompt: `Managed work packet (return evidence only; the parent owns transitions):\n${JSON.stringify({
        task: projection.node.body ?? projection.node.title,
        refs: projection.node.refs ?? [],
        outcomes: projection.choices.filter((choice) => choice.available !== false).map((choice) => choice.label),
        executionRoot: executionRoot(),
      })}`,
    });
  });
  pi.events.on(PIBARM_TASK_CHANNEL, (value) => {
    if (!isPibarmTaskEvent(value) || value.operation !== "upsert" || !["done", "failed"].includes(value.task.status))
      return;
    const event = value;
    if (!api?.getBinding() || event.task.kind === "todo" || event.task.kind === "marionette") return;
    void api
      .execute({
        operation: "record",
        kind: "delegated-task",
        summary:
          event.task.evidence ||
          `${event.task.label}: ${event.task.status}${event.task.detail ? ` (${event.task.detail})` : ""}`,
        rationale: "Recorded from pibarm task lifecycle",
        idempotencyKey: `pibarm-task:${event.task.id}:${event.task.status}`,
      })
      .then(handleEvent, (error) =>
        emitAttention(pi, {
          id: `marionette:record:${event.task.id}`,
          kind: "error",
          title: "Could not attach delegated evidence",
          body: String(error),
        }),
      );
  });

  pi.on("input", async (event, current) => {
    if (event.source === "extension" || event.text.startsWith("/") || api?.getBinding()) return;
    if (!current.isProjectTrusted()) return;
    discover();
    if (!api) return;
    const mode = (await getPibarmSettings(current)).marionette?.routing ?? "auto";
    const route = mode === "on" ? "marionette" : mode === "off" ? "simple" : classifyRequest(event.text);
    if (route === "marionette") {
      if (!api.startDraft) {
        current.ui.notify("Automatic workflow routing needs Marionette Pi integration 1.3 or newer.", "warning");
        return;
      }
      await api.startDraft({ prompt: event.text, triggerTurn: false });
    }
  });

  pi.on("session_start", async (_event, current) => {
    ctx = current;
    discover();
    humanIdentity = (await getPibarmSettings(current)).marionette?.human?.trim() ?? "";
    if (api?.getBinding()) handleEvent(await api.execute({ operation: "next" }));
  });
  pi.on("session_tree", async (_event, current) => {
    ctx = current;
    discover();
    if (api?.getBinding()) handleEvent(await api.execute({ operation: "next" }));
  });
  pi.on("session_shutdown", () => {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
    ctx?.ui.setWidget("marionette-escalation", undefined);
    ctx = undefined;
    projection = undefined;
    openInterventionId = "";
  });
}
