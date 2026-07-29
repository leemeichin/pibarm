import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import marionetteIntegration from "../extensions/marionette.js";
import { collectDelegationContext } from "../lib/pibarm-events.js";
import { classifyRequest } from "../lib/marionette-routing.js";

function fakeRuntime() {
  const commands = new Map<string, any>();
  const hooks = new Map<string, any[]>();
  const bus = new Map<string, Set<(value: unknown) => void>>();
  const sent: string[] = [];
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
    hasUI: false,
    mode: "tui",
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "session-12345678", getBranch: () => [] },
    ui: {
      setStatus() {},
      notify() {},
      setWidget() {},
      editor: async () => undefined,
      input: async () => undefined,
      select: async () => undefined,
    },
  };
  marionetteIntegration(pi as never);
  return { pi, ctx, commands, hooks, sent, active: () => active };
}

describe("Marionette request routing", () => {
  test("bundles one exact Marionette commit and exposes its Pi resources", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.dependencies.marionette).toMatch(
      /^git\+https:\/\/github\.com\/leemeichin\/marionette\.git#[0-9a-f]{40}$/,
    );
    expect(pkg.pi.extensions).toContain("./node_modules/marionette/src/pi-extension.ts");
    expect(pkg.pi.skills).toContain("./node_modules/marionette/skills");
  });

  test("routes stateful control flow to Marionette and flat lists to todo fallback", () => {
    expect(classifyRequest("Migrate auth, retry twice, and ask for approval before rollout")).toBe("marionette");
    expect(classifyRequest("- update docs\n- fix typo")).toBe("todo");
    expect(classifyRequest("Explain this function")).toBe("simple");
  });

  test("/plan enables a read-only draft toolset and blocks project writes", async () => {
    const fake = fakeRuntime();
    await fake.commands.get("plan").handler("build and gate a rollout", fake.ctx);
    expect(fake.active()).toContain("marionette_draft");
    expect(fake.active()).not.toContain("edit");
    expect(fake.sent[0]).toContain("Do not execute it yet");

    const before = await fake.hooks.get("before_agent_start")![0]({ systemPrompt: "base", prompt: "task" }, fake.ctx);
    expect(before.systemPrompt).toContain("MARIONETTE DRAFT MODE IS ACTIVE");
    const blocked = await fake.hooks.get("tool_call")![0]({ toolName: "write", input: {} });
    expect(blocked).toMatchObject({ block: true });
  });

  test("bound projections enrich delegated agents without giving them traversal authority", async () => {
    const fake = fakeRuntime();
    let bound = true;
    const api = {
      protocol: "1.1.0",
      getBinding: () => (bound ? { planFile: "/repo/plan.mar", runId: "run-1" } : null),
      bind: async () => ({}),
      unbind: async () => ({}),
      execute: async () => ({ kind: "runtime.result" }),
      humanChoose: async () => ({}),
    };
    fake.pi.events.emit("marionette:ready:v1", api);
    for (const handler of fake.hooks.get("session_start") ?? []) await handler({ reason: "startup" }, fake.ctx);
    fake.pi.events.emit("marionette:event:v1", {
      protocol: "1.1.0",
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
    bound = false;
  });
});
