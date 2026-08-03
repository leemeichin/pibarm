import {
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  type CreateAgentSessionServicesOptions,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "./protocol.js";
import { asJson, ProtocolError } from "./protocol.js";

export interface SessionDriver {
  readonly cwd: string;
  readonly isStreaming: boolean;
  readonly sessionFile: string;
  abort(): Promise<void>;
  dispose(): Promise<void>;
  entries(after?: string): JsonValue[];
  prompt(text: string): Promise<void>;
  subscribe(listener: (event: JsonValue) => void): () => void;
}

export interface PiDriverOptions {
  cwd: string;
  sessionDir: string;
  sessionFile?: string;
  agentDir?: string;
  resourceLoaderOptions?: CreateAgentSessionServicesOptions["resourceLoaderOptions"];
}

export class PiSessionDriver implements SessionDriver {
  private readonly listeners = new Set<(event: JsonValue) => void>();
  private unsubscribeSession?: () => void;

  private constructor(
    readonly cwd: string,
    private readonly runtime: AgentSessionRuntime,
  ) {}

  static async open(options: PiDriverOptions): Promise<PiSessionDriver> {
    const agentDir = options.agentDir ?? getAgentDir();
    const sessionManager = options.sessionFile
      ? SessionManager.open(options.sessionFile, options.sessionDir)
      : SessionManager.create(options.cwd, options.sessionDir);
    const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        resourceLoaderOptions: options.resourceLoaderOptions,
      });
      return {
        ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
        services,
        diagnostics: services.diagnostics,
      };
    };
    const runtime = await createAgentSessionRuntime(createRuntime, {
      cwd: sessionManager.getCwd(),
      agentDir,
      sessionManager,
    });
    const driver = new PiSessionDriver(sessionManager.getCwd(), runtime);
    runtime.setRebindSession((session) => driver.bind(session));
    await driver.bind(runtime.session);
    return driver;
  }

  get isStreaming(): boolean {
    return this.runtime.session.isStreaming;
  }

  get sessionFile(): string {
    const path = this.runtime.session.sessionFile;
    if (!path) throw new Error("Persisted Pi session has no session file");
    return path;
  }

  async prompt(text: string): Promise<void> {
    await this.runtime.session.prompt(text, {
      ...(this.isStreaming ? { streamingBehavior: "steer" as const } : {}),
      source: "rpc",
    });
  }

  async abort(): Promise<void> {
    await this.runtime.session.abort();
  }

  entries(after?: string): JsonValue[] {
    const entries = this.runtime.session.sessionManager.getEntries();
    if (!after) return entries.map(asJson);
    const index = entries.findIndex((entry) => entry.id === after);
    if (index < 0) throw new ProtocolError("cursor_not_found", `Pi entry not found: ${after}`);
    return entries.slice(index + 1).map(asJson);
  }

  subscribe(listener: (event: JsonValue) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    this.unsubscribeSession?.();
    this.listeners.clear();
    await this.runtime.dispose();
  }

  private async bind(session: AgentSession): Promise<void> {
    this.unsubscribeSession?.();
    await session.bindExtensions({ mode: "rpc" });
    this.unsubscribeSession = session.subscribe((event: AgentSessionEvent) => {
      const value = asJson(event);
      for (const listener of this.listeners) listener(value);
    });
  }
}
