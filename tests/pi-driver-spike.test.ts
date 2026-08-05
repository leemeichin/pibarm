import { describe, expect, test } from "bun:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionFactory,
  type ExtensionUIContext,
  getPackageDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Type } from "typebox";
import agentPresets from "../extensions/agent-presets.js";

interface ProbeState {
  blocked: number;
  executed: number;
  mode: "plan" | "execute";
  questions: Array<{ answer: string | undefined; mode: string }>;
}

function probeExtension(state: ProbeState): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "probe_mutation",
      label: "Probe mutation",
      description: "A probe that must be blocked before execution",
      parameters: Type.Object({}),
      async execute() {
        state.executed++;
        return { content: [{ type: "text", text: "executed" }], details: {} };
      },
    });

    pi.on("tool_call", (event) => {
      if (event.toolName !== "probe_mutation" || state.mode === "execute") return;
      state.blocked++;
      return { block: true, reason: "blocked by host policy" };
    });

    pi.registerCommand("probe-question", {
      description: "Exercise host-provided extension UI",
      handler: async (_args, ctx) => {
        state.questions.push({
          answer: await ctx.ui.select("Adopt session?", ["Adopt", "Cancel"]),
          mode: ctx.mode,
        });
      },
    });
  };
}

function rpcUi(): ExtensionUIContext {
  const noop = () => {};
  return {
    select: async () => "Adopt",
    confirm: async () => true,
    input: async () => "answer",
    editor: async () => "answer",
    notify: noop,
    onTerminalInput: () => noop,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    custom: async () => undefined as never,
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    addAutocompleteProvider: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme: {} as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };
}

async function waitForTextDelta(session: AgentSession): Promise<void> {
  await new Promise<void>((resolve) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      unsubscribe();
      resolve();
    });
  });
}

class RpcProcess {
  readonly child;
  readonly events: Array<Record<string, any>> = [];
  readonly stderr: string[] = [];
  private waiters: Array<{
    match: (event: Record<string, any>) => boolean;
    resolve: (event: Record<string, any>) => void;
  }> = [];

  constructor(command: string, args: string[], home?: string) {
    this.child = spawn(command, args, {
      env: home ? { ...process.env, HOME: home } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => this.stderr.push(chunk));
    this.readJsonl();
  }

  send(value: Record<string, unknown>) {
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  next(match: (event: Record<string, any>) => boolean, timeoutMs = 5_000) {
    const existing = this.events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise<Record<string, any>>((resolve, reject) => {
      const waiter = { match, resolve };
      this.waiters.push(waiter);
      const timeout = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new Error(`Timed out waiting for RPC event. stderr: ${this.stderr.join("")}`));
      }, timeoutMs);
      waiter.resolve = (event) => {
        clearTimeout(timeout);
        resolve(event);
      };
    });
  }

  async stop() {
    this.child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      this.child.once("exit", () => resolve());
    });
  }

  private readJsonl() {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    this.child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) continue;
        const event = JSON.parse(line) as Record<string, any>;
        this.events.push(event);
        for (const waiter of this.waiters) {
          if (!waiter.match(event)) continue;
          this.waiters = this.waiters.filter((item) => item !== waiter);
          waiter.resolve(event);
        }
      }
    });
  }
}

describe("Pi driver fidelity", () => {
  test("AgentSessionRuntime exposes structured events, policy hooks, controls, cancellation, UI, and durable entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-driver-"));
    const state: ProbeState = { blocked: 0, executed: 0, mode: "plan", questions: [] };
    await mkdir(join(root, ".pi"));
    await writeFile(
      join(root, ".pi", "agent-presets.json"),
      JSON.stringify({
        presets: {
          driver: {
            model: "pibarm-faux/probe-b",
            thinkingLevel: "high",
            tools: ["probe_mutation"],
          },
        },
      }),
    );
    const faux = fauxProvider({
      provider: "pibarm-faux",
      models: [
        { id: "probe-a", name: "Probe A", reasoning: true },
        { id: "probe-b", name: "Probe B", reasoning: true },
      ],
      tokenSize: { min: 1, max: 1 },
      tokensPerSecond: 200,
    });
    faux.setResponses([
      fauxAssistantMessage([fauxThinking("inspect"), fauxText("ready")]),
      fauxAssistantMessage(fauxToolCall("probe_mutation", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("blocked safely"),
      fauxAssistantMessage(fauxToolCall("probe_mutation", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("executed safely"),
      fauxAssistantMessage("cancel me ".repeat(2_000)),
      fauxAssistantMessage("rebound"),
    ]);

    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const ui = rpcUi();
    const events: AgentSessionEvent[] = [];
    let unsubscribeEvents: (() => void) | undefined;
    const bind = async (session: AgentSession) => {
      unsubscribeEvents?.();
      await session.bindExtensions({ mode: "rpc", uiContext: ui });
      unsubscribeEvents = session.subscribe((event) => events.push(event));
    };
    const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          extensionFactories: [
            { name: "pibarm-driver-probe", factory: probeExtension(state) },
            { name: "pibarm-agent-presets", factory: agentPresets },
          ],
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPrompt: "Pi driver fidelity probe",
        },
      });
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          model: faux.getModel("probe-a"),
          thinkingLevel: "medium",
          scopedModels: faux.models.map((model) => ({ model })),
          tools: ["probe_mutation"],
        })),
        services,
        diagnostics: services.diagnostics,
      };
    };

    const runtime = await createAgentSessionRuntime(createRuntime, {
      cwd: root,
      agentDir,
      sessionManager: SessionManager.create(root, sessionDir),
    });
    runtime.setRebindSession(bind);

    try {
      let session = runtime.session;
      await bind(session);

      await session.prompt("stream structured output");
      const deltas = events.flatMap((event) =>
        event.type === "message_update" ? [event.assistantMessageEvent.type] : [],
      );
      expect(deltas).toContain("thinking_delta");
      expect(deltas).toContain("text_delta");
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining(["agent_start", "turn_start", "message_end", "turn_end", "agent_settled"]),
      );
      const streamed = session.messages.findLast((message) => message.role === "assistant");
      expect(streamed?.usage.totalTokens).toBeGreaterThan(0);

      await session.prompt("/preset driver");
      expect(session.model?.id).toBe("probe-b");
      expect(session.thinkingLevel).toBe("high");
      expect(session.getActiveToolNames()).toEqual(["probe_mutation"]);

      await session.prompt("/probe-question");
      expect(state.questions).toEqual([{ answer: "Adopt", mode: "rpc" }]);
      const entriesBeforeReload = session.sessionManager.getEntries().map((entry) => entry.id);
      await session.reload();
      await session.prompt("/probe-question");
      expect(state.questions).toHaveLength(2);
      expect(session.sessionManager.getEntries().map((entry) => entry.id)).toEqual(entriesBeforeReload);

      const toolEventStart = events.length;
      await session.prompt("attempt blocked mutation");
      const toolEvents = events.slice(toolEventStart);
      expect(state).toMatchObject({ blocked: 1, executed: 0, mode: "plan" });
      expect(
        toolEvents.flatMap((event) => (event.type === "message_update" ? [event.assistantMessageEvent.type] : [])),
      ).toEqual(expect.arrayContaining(["toolcall_start", "toolcall_delta", "toolcall_end"]));
      expect(toolEvents.map((event) => event.type)).toEqual(
        expect.arrayContaining(["tool_execution_start", "tool_execution_end"]),
      );
      expect(
        session.sessionManager
          .getEntries()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolName === "probe_mutation" &&
              entry.message.isError,
          ),
      ).toBe(true);

      state.mode = "execute";
      await session.prompt("attempt allowed mutation");
      expect(state).toMatchObject({ blocked: 1, executed: 1, mode: "execute" });

      const cancelling = session.prompt("start cancellable output");
      await waitForTextDelta(session);
      await session.abort();
      await cancelling;
      expect(session.messages.findLast((message) => message.role === "assistant")?.stopReason).toBe("aborted");

      const originalFile = session.sessionFile!;
      const originalIds = session.sessionManager.getEntries().map((entry) => entry.id);
      expect(originalIds.length).toBeGreaterThan(0);
      await runtime.newSession();
      expect(runtime.session.sessionFile).not.toBe(originalFile);
      await runtime.switchSession(originalFile);
      session = runtime.session;
      expect(session.sessionManager.getEntries().map((entry) => entry.id)).toEqual(originalIds);
      const reboundEventStart = events.length;
      await session.prompt("prove replacement event rebinding");
      expect(events.slice(reboundEventStart).some((event) => event.type === "agent_start")).toBe(true);
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("Pi RPC carries extension UI requests and responses without a TUI", async () => {
    const home = await mkdtemp(join(tmpdir(), "pibarm-rpc-"));
    const cli = join(getPackageDir(), "dist", "cli.js");
    const fixture = join(import.meta.dir, "fixtures", "pi-driver-rpc.ts");
    const rpc = new RpcProcess(
      "node",
      [
        cli,
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--extension",
        fixture,
        "--model",
        "pibarm-faux/probe",
      ],
      home,
    );

    try {
      rpc.send({ id: "prompt-1", type: "prompt", message: "/probe-question" });
      const request = await rpc.next((event) => event.type === "extension_ui_request" && event.method === "select");
      expect(request).toMatchObject({ title: "Adopt session?", options: ["Adopt", "Cancel"] });
      rpc.send({ type: "extension_ui_response", id: request.id, value: "Adopt" });
      await rpc.next(
        (event) => event.type === "extension_ui_request" && event.method === "notify" && event.message === "rpc:Adopt",
      );
      expect(await rpc.next((event) => event.type === "response" && event.id === "prompt-1")).toMatchObject({
        success: true,
      });
    } finally {
      await rpc.stop();
      await rm(home, { recursive: true, force: true });
    }
  }, 10_000);
});
