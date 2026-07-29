import { basename, join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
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
import { createWorktree, isReadOnlyCommand } from "../extensions/plan-worktree.js";

const DISCOVER = "marionette:discover:v1";
const READY = "marionette:ready:v1";
const EVENTS = "marionette:event:v1";
const HUMAN_IDENTITY = "marionette:human:v1";
const EXECUTION_ENTRY = "pibarm-marionette-execution";
const PLAN_TOOLS = new Set([
  "read",
  "bash",
  "grep",
  "find",
  "ls",
  "question",
  "elicit_plan_questions",
  "mcporter_list",
  "mcporter_resource",
  "marionette_draft",
]);

type ProjectionStatus =
  | "active"
  | "awaiting-observation"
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
  progress?: { steps: number; nodesVisited: number; nodesTotal: number; path: string[] };
  delivery?: unknown;
}

interface Draft {
  planFile: string;
  graphHash: string;
  summary: string;
  mermaid: string;
  warnings: number;
}

interface MarionetteEvent {
  protocol: string;
  kind: "binding.bound" | "binding.unbound" | "plan.drafted" | "runtime.result" | "integration.error";
  projection?: Projection;
  draft?: Draft;
  error?: { message: string; code: string };
  binding?: { planFile: string; runId: string } | null;
}

interface HostApi {
  protocol: string;
  getBinding(): { planFile: string; runId: string } | null;
  bind(request: { planFile: string; runId?: string; triggerTurn?: boolean }): Promise<MarionetteEvent>;
  unbind(): Promise<MarionetteEvent>;
  execute(command: Record<string, unknown>): Promise<MarionetteEvent>;
  humanChoose(decision: Record<string, unknown>): Promise<MarionetteEvent>;
}

function slug(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "workflow"
  );
}

function planName(prompt: string) {
  return slug(prompt.split(/\s+/).slice(0, 7).join(" "));
}

function latestEntry<T>(ctx: ExtensionContext, customType: string): T | undefined {
  const entry = [...ctx.sessionManager.getBranch()]
    .reverse()
    .find((candidate) => candidate.type === "custom" && candidate.customType === customType);
  return entry?.type === "custom" ? (entry.data as T | undefined) : undefined;
}

export default function marionetteIntegration(pi: ExtensionAPI) {
  let api: HostApi | undefined;
  let ctx: ExtensionContext | undefined;
  let planning = false;
  let toolsBeforePlanning: string[] | undefined;
  let draftPath = "";
  let pendingDraft: Draft | undefined;
  let projection: Projection | undefined;
  let executionRoot = "";
  let approvalPrompted = "";
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let legacyPlan: { plan?: string; status?: string } | undefined;
  let humanIdentity = "";

  function discover() {
    pi.events.emit(DISCOVER, {
      respond(value: HostApi) {
        api = value;
      },
    });
  }

  function setRuntimeTools() {
    const active = pi.getActiveTools().filter((name) => name !== "marionette_draft" && name !== "marionette_walk");
    if (planning) active.push("marionette_draft");
    else if (api?.getBinding()) active.push("marionette_walk");
    pi.setActiveTools([...new Set(active)]);
  }

  function enablePlanning(current: ExtensionContext, path?: string) {
    if (!toolsBeforePlanning) toolsBeforePlanning = pi.getActiveTools();
    planning = true;
    if (path) draftPath = path;
    pi.setActiveTools([...PLAN_TOOLS]);
    current.ui.setStatus("pibarm-marionette-plan", "drafting workflow");
  }

  function disablePlanning(current: ExtensionContext) {
    planning = false;
    if (toolsBeforePlanning) pi.setActiveTools(toolsBeforePlanning);
    toolsBeforePlanning = undefined;
    current.ui.setStatus("pibarm-marionette-plan", undefined);
    setRuntimeTools();
  }

  function localPlanPath(current: ExtensionContext, prompt: string) {
    return join(
      current.cwd,
      CONFIG_DIR_NAME,
      "marionette",
      "plans",
      `${planName(prompt)}-${current.sessionManager.getSessionId().slice(0, 8)}.mar`,
    );
  }

  function updateProjection(next: Projection | undefined) {
    if (!next || !ctx) return;
    projection = next;
    const status =
      next.status === "completed"
        ? "done"
        : next.status === "stranded"
          ? "failed"
          : next.status === "awaiting-human" || next.status === "waiting-timeout"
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

  function handleEvent(event: MarionetteEvent) {
    if (event.kind === "plan.drafted" && event.draft) {
      pendingDraft = event.draft;
      draftPath = event.draft.planFile;
      approvalPrompted = "";
      if (ctx) {
        ctx.ui.setStatus(
          "pibarm-marionette-plan",
          `plan ready${event.draft.warnings ? ` · ${event.draft.warnings} warning(s)` : ""}`,
        );
        emitTaskEvent(pi, {
          operation: "upsert",
          task: {
            id: `marionette-draft:${event.draft.graphHash}`,
            kind: "marionette",
            label: `plan ${basename(event.draft.planFile, ".mar")}`,
            status: "waiting",
            detail: "approval",
          },
        });
      }
    }
    if (event.projection) updateProjection(event.projection);
    if (event.kind === "binding.unbound") {
      projection = undefined;
      setRuntimeTools();
    }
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

  async function approve(current: ExtensionContext, target = "worktree") {
    if (api?.getBinding()) return current.ui.notify("A Marionette run is already bound.", "warning");
    if (!pendingDraft) return current.ui.notify("No validated Marionette plan is awaiting approval.", "warning");
    discover();
    if (!api)
      return current.ui.notify("Marionette extension is unavailable. Reload after installing its package.", "error");
    executionRoot = current.cwd;
    if (target !== "active") {
      const requested =
        target.replace(/^worktree\s*/i, "").trim() || `marionette-${basename(pendingDraft.planFile, ".mar")}`;
      executionRoot = (await createWorktree(pi, current.cwd, requested)).path;
    }
    pi.appendEntry(EXECUTION_ENTRY, {
      planFile: pendingDraft.planFile,
      graphHash: pendingDraft.graphHash,
      executionRoot,
    });
    const event = await api.bind({
      planFile: pendingDraft.planFile,
      runId: `pi-${current.sessionManager.getSessionId()}`,
      triggerTurn: false,
    });
    handleEvent(event);
    if (event.error) return;
    disablePlanning(current);
    pi.sendMessage(
      {
        customType: "pibarm-marionette-approved",
        display: true,
        content: `The validated Marionette workflow is approved. Execute project changes only under ${executionRoot}. The parent session owns traversal; delegated agents return evidence and must not advance the run.\n\n${JSON.stringify(event.projection ?? {})}`,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  }

  async function show(current: ExtensionContext) {
    if (api?.getBinding()) {
      const next = await api.execute({ operation: "next" });
      handleEvent(next);
      const history = await api.execute({ operation: "events", after: 0, limit: 20 });
      current.ui.notify(
        `Execution root: ${executionRoot || current.cwd}\n\n${JSON.stringify(next.projection ?? next, null, 2)}\n\nRecent events:\n${JSON.stringify(history, null, 2)}`,
        "info",
      );
      return;
    }
    if (pendingDraft) {
      current.ui.notify(`${pendingDraft.summary}\n\n\`\`\`mermaid\n${pendingDraft.mermaid}\n\`\`\``, "info");
      return;
    }
    if (legacyPlan?.plan) {
      current.ui.notify(
        `Legacy prose plan (${legacyPlan.status ?? "captured"}, read-only):\n\n${legacyPlan.plan}\n\nUse /plan <task> to re-author it as a validated Marionette workflow.`,
        "info",
      );
      return;
    }
    current.ui.notify("No Marionette draft or bound run.", "info");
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
      cwd: request.kind === "worktree" ? undefined : executionRoot || undefined,
      prompt: `Marionette phase work packet (child agents return evidence only; do not bind or advance the run):\n${JSON.stringify(
        {
          runId: projection.runId,
          status: projection.status,
          node: projection.node,
          choices: projection.choices,
          delivery: projection.delivery,
          executionRoot,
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

  pi.registerCommand("plan", {
    description: "Force Marionette planning for a task; use --project to keep the plan under plans/",
    handler: async (args, current) => {
      if (api?.getBinding()) return current.ui.notify("A Marionette run is already bound.", "warning");
      const project = /^--project\s+/i.test(args);
      const task = args.replace(/^--project\s+/i, "").trim();
      if (!task) return current.ui.notify("Usage: /plan [--project] <task>", "warning");
      const path = project ? join(current.cwd, "plans", `${planName(task)}.mar`) : localPlanPath(current, task);
      enablePlanning(current, path);
      pi.sendUserMessage(`Author and validate a Marionette workflow for this task. Do not execute it yet.\n\n${task}`, {
        deliverAs: "followUp",
      });
    },
  });
  pi.registerCommand("simple", {
    description: "Bypass automatic Marionette routing for one request",
    handler: async (args, current) => {
      const task = args.trim();
      if (!task) return current.ui.notify("Usage: /simple <request>", "warning");
      pi.sendUserMessage(task, { deliverAs: "followUp" });
    },
  });
  pi.registerCommand("plan-mode", {
    description: "Toggle Marionette draft mode",
    handler: async (_args, current) => (planning ? disablePlanning(current) : enablePlanning(current)),
  });
  pi.registerCommand("plan-show", {
    description: "Show the current Marionette draft or run",
    handler: async (_args, current) => show(current),
  });
  pi.registerCommand("marionette-show", {
    description: "Show detailed Marionette phase, frontier, progress, and events",
    handler: async (_args, current) => show(current),
  });
  pi.registerCommand("approve-plan", {
    description: "Approve the validated plan; defaults to an isolated worktree",
    handler: async (args, current) => approve(current, args.trim() || "worktree"),
  });
  pi.registerCommand("execute-plan", {
    description: "Approve and execute the validated Marionette plan",
    handler: async (args, current) => approve(current, args.trim() || "worktree"),
  });
  pi.registerCommand("refine-plan", {
    description: "Refine the pending validated Marionette plan before approval",
    handler: async (args, current) => {
      if (!pendingDraft) return current.ui.notify("No pending Marionette draft.", "warning");
      const feedback = args.trim() || (await current.ui.editor("Refine the Marionette plan", ""));
      if (!feedback?.trim()) return;
      enablePlanning(current, pendingDraft.planFile);
      pi.sendUserMessage(
        `Revise the Marionette plan at ${pendingDraft.planFile} using this feedback. Read the existing source, call marionette_draft with overwrite=true, validate it, and do not execute it.\n\n${feedback.trim()}`,
        { deliverAs: "followUp" },
      );
    },
  });
  pi.on("input", async (event, current) => {
    if (event.source === "extension" || event.text.startsWith("/") || api?.getBinding() || planning) return;
    if (!current.isProjectTrusted()) return;
    const mode = (await getPibarmSettings(current)).marionette?.routing ?? "auto";
    const route = mode === "on" ? "marionette" : mode === "off" ? "simple" : classifyRequest(event.text);
    if (route === "marionette") enablePlanning(current, localPlanPath(current, event.text));
  });

  pi.on("before_agent_start", async (event, current) => {
    if (api?.getBinding()) {
      setRuntimeTools();
      return {
        systemPrompt: `${event.systemPrompt}\n\nA Marionette run is bound. Call marionette_walk(next) for the authoritative work packet. The parent session alone records graph transitions. Execute file changes under ${executionRoot || current.cwd}; delegated agents receive only the current phase and return evidence.`,
      };
    }
    if (!planning) return;
    if (!draftPath) draftPath = localPlanPath(current, event.prompt);
    return {
      systemPrompt: `${event.systemPrompt}\n\nMARIONETTE DRAFT MODE IS ACTIVE. Do not mutate project files. Follow the loaded marionette-authoring skill, ask at most one round of graph-shape questions when genuinely needed, and call marionette_draft with a complete validated plan at ${draftPath}. Preserve the user's original wording in # prompt metadata. Do not bind or execute the plan; approval is a separate human step.`,
    };
  });

  pi.on("tool_call", (event) => {
    if (!planning) return;
    if (!PLAN_TOOLS.has(event.toolName))
      return { block: true, reason: "Marionette draft mode permits only inspection, questions, and marionette_draft." };
    if (event.toolName === "bash" && !isReadOnlyCommand(String((event.input as { command?: unknown }).command ?? ""))) {
      return { block: true, reason: "Marionette draft mode blocks mutating shell commands." };
    }
  });

  pi.on("agent_settled", async (_event, current) => {
    if (!planning || !pendingDraft || !current.hasUI || approvalPrompted === pendingDraft.graphHash) return;
    approvalPrompted = pendingDraft.graphHash;
    const choice = await current.ui.select("Validated Marionette plan", [
      "Approve and execute in a worktree",
      "Refine before approval",
      "Keep for later",
    ]);
    if (choice?.startsWith("Approve")) await approve(current);
    else if (choice?.startsWith("Refine")) {
      const feedback = await current.ui.editor("Refine the Marionette plan", "");
      if (feedback?.trim()) {
        pi.sendUserMessage(
          `Revise ${pendingDraft.planFile} from this feedback, call marionette_draft with overwrite=true, and do not execute it.\n\n${feedback.trim()}`,
          { deliverAs: "followUp" },
        );
      }
    } else disablePlanning(current);
  });

  pi.on("session_start", async (_event, current) => {
    ctx = current;
    discover();
    const target = latestEntry<{ executionRoot?: string }>(current, EXECUTION_ENTRY);
    executionRoot = target?.executionRoot ?? "";
    legacyPlan = latestEntry(current, "pibarm-plan");
    humanIdentity = (await getPibarmSettings(current)).marionette?.human?.trim() ?? "";
    if (api?.getBinding()) {
      const next = await api.execute({ operation: "next" });
      handleEvent(next);
    } else {
      const draftEvent = [...current.sessionManager.getBranch()]
        .reverse()
        .find(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "marionette-event" &&
            (entry.data as MarionetteEvent)?.kind === "plan.drafted",
        );
      pendingDraft =
        (draftEvent?.type === "custom" ? (draftEvent.data as MarionetteEvent).draft : undefined) ?? pendingDraft;
    }
    setRuntimeTools();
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
