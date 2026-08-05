import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import marionetteIntegration from "../extensions/marionette.js";
import { isMarionetteEvent, isMarionetteHostApi } from "../lib/marionette-integration.js";
import { collectDelegationContext } from "../lib/pibarm-events.js";
import { classifyRequest } from "../lib/marionette-routing.js";

function fakeRuntime(
  options: {
    hasUI?: boolean;
    select?: (title: string, choices: string[]) => Promise<string | undefined>;
    editor?: (title: string, initial: string) => Promise<string | undefined>;
    input?: (title: string, placeholder: string) => Promise<string | undefined>;
  } = {},
) {
  const commands = new Map<string, any>();
  const hooks = new Map<string, any[]>();
  const bus = new Map<string, Set<(value: unknown) => void>>();
  const sent: string[] = [];
  const widgets: Array<{ name: string; value: unknown }> = [];
  let active = ["read", "bash", "edit", "write", "question", "todo_list", "marionette_walk", "marionette_draft"];
  const pi = {
    events: {
      on(name: string, handler: (value: unknown) => void) {
        const handlers = bus.get(name) ?? new Set();
        handlers.add(handler);
        bus.set(name, handlers);
        return () => handlers.delete(handler);
      },
      emit(name: string, value: unknown) {
        for (const handler of bus.get(name) ?? []) handler(value);
      },
    },
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
    on(name: string, handler: any) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    getActiveTools: () => active,
    setActiveTools(value: string[]) {
      active = value;
    },
    sendUserMessage(message: string) {
      sent.push(message);
    },
    sendMessage() {},
    appendEntry() {},
  };
  const ctx = {
    cwd: "/repo",
    hasUI: options.hasUI ?? false,
    mode: "tui",
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "session-12345678", getBranch: () => [] },
    ui: {
      setStatus() {},
      notify() {},
      setWidget(name: string, value: unknown) {
        widgets.push({ name, value });
      },
      editor: options.editor ?? (async () => undefined),
      input: options.input ?? (async () => undefined),
      select: options.select ?? (async () => undefined),
    },
  };
  marionetteIntegration(pi as never);
  return { pi, ctx, commands, hooks, sent, widgets, active: () => active };
}

describe("Marionette request routing", () => {
  test("keeps Marionette optional instead of bundling a second copy", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.dependencies?.marionette).toBeUndefined();
    expect(pkg.bundledDependencies ?? []).not.toContain("marionette");
    expect(pkg.pi.extensions).not.toContain("./node_modules/marionette/src/pi-extension.ts");
    expect(pkg.pi.skills).not.toContain("./node_modules/marionette/skills");
  });

  test("ignores incompatible or malformed standalone extension payloads", async () => {
    const fake = fakeRuntime();
    const api = {
      protocol: "1.6.0",
      getBinding: () => null,
      execute: async () => ({ protocol: "1.6.0", kind: "runtime.result" }),
    };
    expect(isMarionetteHostApi(api)).toBeTrue();
    expect(isMarionetteHostApi({ ...api, protocol: "2.0.0" })).toBeFalse();
    expect(isMarionetteEvent({ protocol: "2.0.0", kind: "runtime.result" })).toBeFalse();
    expect(
      isMarionetteEvent({
        protocol: "1.6.0",
        kind: "runtime.result",
        projection: { runId: "run", revision: 1, status: "active" },
      }),
    ).toBeFalse();

    fake.pi.events.emit("marionette:ready:v1", { ...api, protocol: "2.0.0" });
    fake.pi.events.emit("marionette:event:v1", {
      protocol: "2.0.0",
      kind: "runtime.result",
      projection: { runId: "run", revision: 1, status: "active" },
    });
    await fake.hooks.get("session_start")![0]({ reason: "startup" }, fake.ctx);
    const delegated = collectDelegationContext(fake.pi as never, {
      kind: "subagent",
      prompt: "unchanged",
      cwd: "/repo",
    });
    expect(delegated).toEqual({ prompt: "unchanged", cwd: "/repo" });
  });

  test("clears timeout and intervention UI ownership on shutdown", async () => {
    const fake = fakeRuntime();
    const timers: Array<{ unref(): void }> = [];
    const cleared: unknown[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    (globalThis as any).setTimeout = () => {
      const timer = { unref() {} };
      timers.push(timer);
      return timer;
    };
    (globalThis as any).clearTimeout = (timer: unknown) => void cleared.push(timer);
    try {
      fake.pi.events.emit("marionette:ready:v1", {
        protocol: "1.6.0",
        getBinding: () => ({ planFile: "/repo/plan.mar", runId: "run-1" }),
        execute: async () => ({ protocol: "1.6.0", kind: "runtime.result" }),
      });
      await fake.hooks.get("session_start")![0]({ reason: "startup" }, fake.ctx);
      fake.pi.events.emit("marionette:event:v1", {
        protocol: "1.6.0",
        kind: "runtime.result",
        projection: {
          runId: "run-1",
          revision: 2,
          status: "waiting-timeout",
          node: { id: "wait", title: "Wait" },
          choices: [
            { id: "wait#0", label: "Timeout", human: false, dueAt: new Date(Date.now() + 60_000).toISOString() },
          ],
          observations: [],
          escalation: null,
        },
      });
      await fake.hooks.get("session_shutdown")![0]();

      expect(timers).toHaveLength(1);
      expect(cleared).toEqual(timers);
      expect(fake.widgets.at(-1)).toEqual({ name: "marionette-escalation", value: undefined });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test("routes stateful control flow to Marionette and flat lists to todo fallback", () => {
    expect(classifyRequest("Migrate auth, retry twice, and ask for approval before rollout")).toBe("marionette");
    expect(classifyRequest("- update docs\n- fix typo")).toBe("todo");
    expect(classifyRequest("Explain this function")).toBe("simple");
  });

  test("automatic routing asks the standalone extension to enter draft mode", async () => {
    const fake = fakeRuntime();
    const requests: unknown[] = [];
    fake.pi.events.emit("marionette:ready:v1", {
      protocol: "1.3.0",
      getBinding: () => null,
      getExecution: () => null,
      startDraft: async (request: unknown) => requests.push(request),
      execute: async () => ({ kind: "runtime.result" }),
    });
    await fake.hooks.get("input")![0](
      {
        source: "interactive",
        text: "Migrate auth, retry twice, and ask for approval before rollout",
      },
      fake.ctx,
    );
    expect(requests).toEqual([
      {
        prompt: "Migrate auth, retry twice, and ask for approval before rollout",
        triggerTurn: false,
      },
    ]);
    expect(fake.commands.size).toBe(0);
  });

  test("bound projections enrich delegated agents without giving them traversal authority", async () => {
    const fake = fakeRuntime();
    let bound = true;
    const api = {
      protocol: "1.3.0",
      getBinding: () => (bound ? { planFile: "/repo/plan.mar", runId: "run-1" } : null),
      getExecution: () => ({ executionRoot: "/repo/.pi/wt/plan", target: "worktree" }),
      startDraft: async () => {},
      execute: async () => ({ kind: "runtime.result" }),
    };
    fake.pi.events.emit("marionette:ready:v1", api);
    for (const handler of fake.hooks.get("session_start") ?? []) await handler({ reason: "startup" }, fake.ctx);
    fake.pi.events.emit("marionette:event:v1", {
      protocol: "1.3.0",
      kind: "runtime.result",
      projection: {
        runId: "run-1",
        revision: 2,
        status: "active",
        node: { id: "build", title: "Build", body: "Implement the phase." },
        choices: [{ id: "build#0", label: "Done", human: false }],
        observations: [],
        escalation: null,
        progress: { steps: 1, nodesVisited: 1, nodesTotal: 3, path: ["build"] },
      },
    });
    const delegated = collectDelegationContext(fake.pi as never, {
      kind: "subagent",
      prompt: "Run checks",
      cwd: "/repo",
    });
    expect(delegated.prompt).toContain("return evidence only");
    expect(delegated.prompt).toContain("Implement the phase");
    expect(delegated.prompt).toContain('"outcomes":["Done"]');
    expect(delegated.prompt).not.toContain("Marionette");
    expect(delegated.prompt).not.toContain("build#0");
    bound = false;
  });

  test("opens named operator choices automatically without exposing internal ids", async () => {
    const shown: string[][] = [];
    const fake = fakeRuntime({
      hasUI: true,
      select: async (_title, choices) => {
        shown.push(choices);
        return choices[0];
      },
    });
    const decisions: unknown[] = [];
    fake.pi.events.emit("marionette:ready:v1", {
      protocol: "1.6.0",
      getBinding: () => ({ planFile: "/repo/plan.mar", runId: "run-1" }),
      getExecution: () => ({ executionRoot: "/repo/.pi/wt/plan", target: "worktree" }),
      execute: async () => ({ kind: "runtime.result" }),
      resolveHumanIdentity: async () => ({ id: "operator" }),
      humanChoose: async (decision: unknown) => {
        decisions.push(decision);
        return {
          kind: "runtime.result",
          projection: {
            runId: "run-1",
            revision: 3,
            status: "completed",
            node: null,
            choices: [],
            observations: [],
            escalation: null,
          },
        };
      },
    });
    await fake.hooks.get("session_start")![0]({ reason: "startup" }, fake.ctx);
    fake.pi.events.emit("marionette:event:v1", {
      protocol: "1.6.0",
      kind: "runtime.result",
      projection: {
        runId: "run-1",
        revision: 2,
        status: "awaiting-operator",
        node: { id: "approval", title: "Review the result", body: "Choose whether to ship." },
        choices: [{ id: "approval#0", label: "Ship it", human: false }],
        observations: [],
        escalation: {
          id: "escalation-1",
          kind: "operator",
          choices: [{ id: "approval#0", label: "Ship it", target: "END", targetTitle: "Finish" }],
          fallbacks: [],
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(shown).toEqual([["Ship it"]]);
    expect(shown.flat().join(" ")).not.toContain("approval#0");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ choiceId: "approval#0", human: { id: "operator" } });
  });

  test("opens text and high-risk evidence interventions through native UI", async () => {
    const fake = fakeRuntime({
      hasUI: true,
      select: async (_title, choices) => choices[0],
      editor: async () => "Linux and macOS",
      input: async () => "https://example.com/review/12",
    });
    const answers: unknown[] = [];
    const confirmations: unknown[] = [];
    const completed = {
      kind: "runtime.result",
      projection: {
        runId: "run-1",
        revision: 4,
        status: "completed",
        node: null,
        choices: [],
        observations: [],
        escalation: null,
      },
    };
    fake.pi.events.emit("marionette:ready:v1", {
      protocol: "1.6.0",
      getBinding: () => ({ planFile: "/repo/plan.mar", runId: "run-1" }),
      getExecution: () => ({ executionRoot: "/repo/.pi/wt/plan", target: "worktree" }),
      execute: async () => ({ kind: "runtime.result" }),
      resolveHumanIdentity: async () => ({ id: "operator" }),
      humanAnswer: async (answer: unknown) => {
        answers.push(answer);
        return completed;
      },
      externalConfirm: async (confirmation: unknown) => {
        confirmations.push(confirmation);
        return completed;
      },
    });
    await fake.hooks.get("session_start")![0]({ reason: "startup" }, fake.ctx);

    fake.pi.events.emit("marionette:event:v1", {
      protocol: "1.6.0",
      kind: "runtime.result",
      projection: {
        runId: "run-1",
        revision: 2,
        status: "awaiting-elicitation",
        node: { id: "targets", title: "Choose targets", body: "Supply target platforms." },
        choices: [],
        observations: [],
        escalation: null,
        elicitation: { id: "input-1", question: "Which platforms?" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answers[0]).toMatchObject({ answer: "Linux and macOS", human: { id: "operator" } });

    fake.pi.events.emit("marionette:event:v1", {
      protocol: "1.6.0",
      kind: "runtime.result",
      projection: {
        runId: "run-1",
        revision: 3,
        status: "awaiting-external",
        node: { id: "release", title: "Release", body: "Confirm the production release." },
        choices: [{ id: "release#0", label: "Release approved", human: true }],
        observations: [],
        escalation: {
          id: "external-1",
          kind: "external",
          choices: [{ id: "release#0", label: "Release approved", target: "END" }],
          fallbacks: [],
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(confirmations[0]).toMatchObject({
      choiceId: "release#0",
      external: { id: "operator" },
      evidence: [{ url: "https://example.com/review/12" }],
    });
  });
});
