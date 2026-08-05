import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { OperationalJournal, type OperationalEvent } from "./journal.js";
import { PiSessionDriver, type PiDriverOptions, type SessionDriver } from "./pi-driver.js";
import { asJson, type HostEvent, type JsonValue, ProtocolError } from "./protocol.js";

const METADATA_VERSION = 1;

export interface HostClient {
  id: string;
  name: string;
  transport: "unix" | "websocket";
}

export interface HostSessionSummary {
  id: string;
  cwd: string;
  attachedClients: number;
  inputOwner: string | null;
  isStreaming: boolean;
}

export interface AttachReplay {
  session: HostSessionSummary;
  entries: JsonValue[];
  operationalEvents: OperationalEvent[];
}

interface PersistedSession {
  version: 1;
  id: string;
  cwd: string;
  sessionFile: string;
  createdAt: string;
  closedAt?: string;
}

interface HostedSession {
  metadata: PersistedSession;
  dir: string;
  driver: SessionDriver;
  journal: OperationalJournal;
  clients: Map<string, HostClient>;
  inputOwner: string | null;
  unsubscribeDriver: () => void;
  turn?: Promise<void>;
}

export type SessionDriverFactory = (options: PiDriverOptions) => Promise<SessionDriver>;

export class SessionHost {
  private readonly sessions = new Map<string, HostedSession>();
  private readonly listeners = new Set<(event: HostEvent) => void>();

  private constructor(
    readonly sessionsDir: string,
    private readonly createDriver: SessionDriverFactory,
    private readonly agentDir?: string,
  ) {}

  static async open(
    sessionsDir: string,
    options: { createDriver?: SessionDriverFactory; agentDir?: string } = {},
  ): Promise<SessionHost> {
    const root = resolve(sessionsDir);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const host = new SessionHost(root, options.createDriver ?? PiSessionDriver.open, options.agentDir);
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(root, entry.name);
        let metadata: PersistedSession;
        try {
          metadata = parseMetadata(await readFile(join(dir, "session.json"), "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (metadata.closedAt) continue;
        if (metadata.id !== entry.name || !isInside(join(dir, "pi"), metadata.sessionFile)) {
          throw new Error(`Invalid pibarm session paths in ${dir}`);
        }
        const journal = await OperationalJournal.open(join(dir, "operational"));
        const driver = await host.createDriver({
          cwd: metadata.cwd,
          sessionDir: join(dir, "pi"),
          sessionFile: metadata.sessionFile,
          agentDir: host.agentDir,
        });
        host.add({
          metadata,
          dir,
          driver,
          journal,
          clients: new Map(),
          inputOwner: null,
          unsubscribeDriver: () => {},
        });
      }
      return host;
    } catch (error) {
      await host.shutdown().catch(() => {});
      throw error;
    }
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): HostSessionSummary[] {
    return [...this.sessions.values()].map(summary);
  }

  async create(cwd: string): Promise<HostSessionSummary> {
    const absoluteCwd = resolve(cwd);
    const cwdStat = await stat(absoluteCwd);
    if (!cwdStat.isDirectory()) throw new ProtocolError("invalid_cwd", `Not a directory: ${absoluteCwd}`);
    const id = randomUUID();
    const dir = join(this.sessionsDir, id);
    await mkdir(join(dir, "pi"), { recursive: true, mode: 0o700 });
    let driver: SessionDriver | undefined;
    try {
      const journal = await OperationalJournal.open(join(dir, "operational"));
      driver = await this.createDriver({ cwd: absoluteCwd, sessionDir: join(dir, "pi"), agentDir: this.agentDir });
      if (!isInside(join(dir, "pi"), driver.sessionFile)) throw new Error("Pi session file escaped its host directory");
      const metadata: PersistedSession = {
        version: METADATA_VERSION,
        id,
        cwd: absoluteCwd,
        sessionFile: driver.sessionFile,
        createdAt: new Date().toISOString(),
      };
      await writeMetadata(dir, metadata);
      const session: HostedSession = {
        metadata,
        dir,
        driver,
        journal,
        clients: new Map(),
        inputOwner: null,
        unsubscribeDriver: () => {},
      };
      this.add(session);
      this.emit({ event: "session.created", sessionId: id, data: asJson(summary(session)) });
      return summary(session);
    } catch (error) {
      await driver?.dispose().catch(() => {});
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async attach(
    sessionId: string,
    client: HostClient,
    cursors: { entryId?: string; hostSeq?: number } = {},
  ): Promise<AttachReplay> {
    const session = this.get(sessionId);
    session.clients.set(client.id, client);
    await this.operational(session, "client_attached", { client: asJson(client) });
    return {
      session: summary(session),
      entries: session.driver.entries(cursors.entryId).slice(0, 200),
      operationalEvents: session.journal.read(cursors.hostSeq ?? 0),
    };
  }

  async detach(sessionId: string, clientId: string): Promise<void> {
    const session = this.get(sessionId);
    if (!session.clients.delete(clientId)) return;
    const releasedInput = session.inputOwner === clientId;
    if (releasedInput) session.inputOwner = null;
    await this.operational(session, "client_detached", { client: clientId });
    if (releasedInput) await this.operational(session, "input_owner_changed", { client: null });
  }

  async disconnectClient(clientId: string): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => this.detach(session.metadata.id, clientId)));
  }

  async prompt(sessionId: string, client: HostClient, text: string): Promise<void> {
    const session = this.requireAttached(sessionId, client.id);
    session.inputOwner = client.id;
    await this.operational(session, "input_owner_changed", { client: client.id });
    const turn = session.driver.prompt(text).catch((error) => {
      this.emit({
        event: "session.error",
        sessionId,
        data: { code: "prompt_failed", message: error instanceof Error ? error.message : String(error) },
      });
    });
    const tracked = turn.finally(() => {
      if (session.turn === tracked) session.turn = undefined;
    });
    session.turn = tracked;
  }

  async abort(sessionId: string, clientId: string): Promise<void> {
    const session = this.requireAttached(sessionId, clientId);
    await session.driver.abort();
  }

  entries(sessionId: string, after?: string, limit = 200): JsonValue[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return this.get(sessionId).driver.entries(after).slice(0, boundedLimit);
  }

  journal(sessionId: string, after = 0, limit = 200): OperationalEvent[] {
    return this.get(sessionId).journal.read(after, limit);
  }

  journalBlob(sessionId: string, name: string): Promise<JsonValue> {
    return this.get(sessionId).journal.readBlob(name);
  }

  isAttached(sessionId: string, clientId: string): boolean {
    return this.sessions.get(sessionId)?.clients.has(clientId) ?? false;
  }

  async audit(sessionId: string, client: HostClient, verb: string, target: string): Promise<OperationalEvent> {
    const session = this.requireAttached(sessionId, client.id);
    return this.operational(session, "destructive_action", { client: client.id, verb, target });
  }

  async close(sessionId: string, client: HostClient): Promise<void> {
    const session = this.requireAttached(sessionId, client.id);
    await this.audit(sessionId, client, "session.close", sessionId);
    await session.driver.abort();
    await session.turn;
    session.unsubscribeDriver();
    await session.driver.dispose();
    session.metadata.closedAt = new Date().toISOString();
    await writeMetadata(session.dir, session.metadata);
    this.sessions.delete(sessionId);
    this.emit({ event: "session.closed", sessionId, data: { client: client.id } });
  }

  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        await session.driver.abort();
        await session.turn;
        session.unsubscribeDriver();
        await session.driver.dispose();
      }),
    );
    this.sessions.clear();
  }

  private add(session: HostedSession): void {
    session.unsubscribeDriver = session.driver.subscribe((event) => {
      this.emit({ event: "session.event", sessionId: session.metadata.id, data: event });
    });
    this.sessions.set(session.metadata.id, session);
  }

  private get(sessionId: string): HostedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ProtocolError("session_not_found", `Unknown session: ${sessionId}`);
    return session;
  }

  private requireAttached(sessionId: string, clientId: string): HostedSession {
    const session = this.get(sessionId);
    if (!session.clients.has(clientId))
      throw new ProtocolError("not_attached", `Client is not attached to ${sessionId}`);
    return session;
  }

  private async operational(
    session: HostedSession,
    kind: Parameters<OperationalJournal["append"]>[0],
    data: JsonValue,
  ): Promise<OperationalEvent> {
    const event = await session.journal.append(kind, data);
    this.emit({ event: "session.operational", sessionId: session.metadata.id, data: asJson(event) });
    return event;
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function summary(session: HostedSession): HostSessionSummary {
  return {
    id: session.metadata.id,
    cwd: session.metadata.cwd,
    attachedClients: session.clients.size,
    inputOwner: session.inputOwner,
    isStreaming: session.driver.isStreaming,
  };
}

async function writeMetadata(dir: string, metadata: PersistedSession): Promise<void> {
  const path = join(dir, "session.json");
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

function isInside(root: string, path: string): boolean {
  const child = relative(resolve(root), resolve(path));
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function parseMetadata(raw: string): PersistedSession {
  const value = JSON.parse(raw) as PersistedSession;
  if (
    value.version !== METADATA_VERSION ||
    typeof value.id !== "string" ||
    typeof value.cwd !== "string" ||
    typeof value.sessionFile !== "string" ||
    typeof value.createdAt !== "string"
  ) {
    throw new Error("Invalid pibarm session metadata");
  }
  return value;
}
