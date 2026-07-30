import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  emitAttention,
  emitTaskEvent,
  PIBARM_DELEGATION_CONTEXT_CHANNEL,
  PIBARM_TASK_CHANNEL,
  type DelegationContextRequest,
  type PibarmTaskEvent,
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
  | "awaiting-elicitation"
  | "waiting-timeout"
  | "awaiting-human"
  | "stranded"
  | "completed";

interface Projection {
  runId: string;
  revision: number;
  status: ProjectionStatus;
  node: { id: string; title: string; body?: string; refs?: unknown[] } | null;
  choices: Array<{ id: string; label: string; available?: boolean; human: boolean; dueAt?: string | null }>;
  observations: Array<{ name: string; type: string }>;
  escalation: { id: string; choices: Array<{ id: string; label: string }>; fallbacks: unknown[] } | null;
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
  kind: "binding.bound" | "binding.unbound" | "plan.drafted" | "runtime.result" | "integration.error";
  projection?: Projection;
  draft?: Draft;
  error?: { message: string; code: string };
}

interface HostApi {
  protocol: string;
  getBinding(): { planFile: string; runId: string } | null;
  getExecution?(): Execution | null;
  startDraft?(request: { prompt: string; path?: string; triggerTurn?: boolean }): Promise<void>;
  execute(command: Record<string, unknown>): Promise<MarionetteEvent>;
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

  function discover() {
    pi.events.emit(DISCOVER, {
      respond(value: HostApi) {
        api = value;
      },
    });
  }

  function executionRoot() {
    return api?.getExecution?.()?.executionRoot;
  }

  function scheduleAttention(next: Projection) {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
    if (next.status === "awaiting-human" && next.escalation) {
      emitAttention(pi, {
        id: next.escalation.id,
        kind: "human",
        title: "Marionette needs a decision",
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

  function updateProjection(next: Projection) {
    projection = next;
    const status =
      next.status === "completed"
        ? "done"
        : next.status === "stranded"
          ? "failed"
          : ["awaiting-human", "awaiting-elicitation", "waiting-timeout"].includes(next.status)
            ? "waiting"
            : "running";
    const progress = next.progress ? `${next.progress.nodesVisited}/${next.progress.nodesTotal}` : `r${next.revision}`;
    emitTaskEvent(pi, {
      operation: "upsert",
      task: {
        id: `marionette:${next.runId}`,
        kind: "marionette",
        label: `mar ${next.node?.id ?? next.status}`,
        status,
        session: next.runId,
        detail: progress,
      },
    });
    scheduleAttention(next);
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
    api = value as HostApi;
  });
  pi.events.on(EVENTS, (value) => handleEvent(value as MarionetteEvent));
  pi.events.on(HUMAN_IDENTITY, (value) => {
    const request = value as { respond(humanId: string): void };
    if (humanIdentity) request.respond(humanIdentity);
  });
  pi.events.on(PIBARM_DELEGATION_CONTEXT_CHANNEL, (value) => {
    const request = value as DelegationContextRequest;
    if (request?.version !== 1 || !projection?.node || !api?.getBinding()) return;
    request.respond({
      cwd: request.kind === "worktree" ? undefined : executionRoot(),
      prompt: `Marionette phase work packet (child agents return evidence only; do not bind or advance the run):\n${JSON.stringify(
        {
          runId: projection.runId,
          status: projection.status,
          node: projection.node,
          choices: projection.choices,
          delivery: projection.delivery,
          executionRoot: executionRoot(),
        },
      )}`,
    });
  });
  pi.events.on(PIBARM_TASK_CHANNEL, (value) => {
    const event = value as PibarmTaskEvent;
    if (event?.operation !== "upsert" || !["done", "failed"].includes(event.task.status)) return;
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
    ctx = undefined;
    projection = undefined;
  });
}
