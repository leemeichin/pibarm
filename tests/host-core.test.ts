import { describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostToken } from "../host/auth.js";
import type { HostConfig } from "../host/config.js";
import { HostGateway } from "../host/gateway.js";
import { OperationalJournal } from "../host/journal.js";
import { PiSessionDriver, type PiDriverOptions, type SessionDriver } from "../host/pi-driver.js";
import type { HostEvent, HostResponse, JsonValue } from "../host/protocol.js";
import { HostRouter } from "../host/router.js";
import { SessionHost, type HostClient } from "../host/session-host.js";

class FakeDriver implements SessionDriver {
  private readonly listeners = new Set<(event: JsonValue) => void>();
  private values: JsonValue[];
  private streaming = false;

  private constructor(
    readonly cwd: string,
    readonly sessionFile: string,
    entries: JsonValue[],
  ) {
    this.values = entries;
  }

  static async open(options: PiDriverOptions): Promise<FakeDriver> {
    await mkdir(options.sessionDir, { recursive: true });
    const sessionFile = options.sessionFile ?? join(options.sessionDir, "fake-session.json");
    let entries: JsonValue[] = [];
    try {
      entries = JSON.parse(await readFile(sessionFile, "utf8")) as JsonValue[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return new FakeDriver(options.cwd, sessionFile, entries);
  }

  get isStreaming(): boolean {
    return this.streaming;
  }

  async prompt(text: string): Promise<void> {
    this.streaming = true;
    const entry = { id: `entry-${this.values.length + 1}`, role: "user", text };
    this.values.push(entry);
    for (const listener of this.listeners) listener({ type: "entry_appended", entry });
    writeFileSync(this.sessionFile, JSON.stringify(this.values), { mode: 0o600 });
    this.streaming = false;
  }

  async abort(): Promise<void> {
    this.streaming = false;
  }

  entries(after?: string): JsonValue[] {
    if (!after) return [...this.values];
    const index = this.values.findIndex((entry) => isRecord(entry) && entry.id === after);
    if (index < 0) throw new Error(`cursor not found: ${after}`);
    return this.values.slice(index + 1);
  }

  subscribe(listener: (event: JsonValue) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {}
}

class WebSocketProbe {
  private readonly messages: Array<HostResponse | HostEvent> = [];
  private readonly waiters: Array<{
    match: (value: HostResponse | HostEvent) => boolean;
    resolve: (value: HostResponse | HostEvent) => void;
  }> = [];

  private constructor(private readonly socket: WebSocket) {
    socket.onmessage = (message) => this.accept(JSON.parse(String(message.data)) as HostResponse | HostEvent);
  }

  static async open(url: string): Promise<WebSocketProbe> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("WebSocket connection failed"));
    });
    return new WebSocketProbe(socket);
  }

  async request(id: string, method: string, params: Record<string, JsonValue> = {}): Promise<HostResponse> {
    this.socket.send(JSON.stringify({ id, method, params }));
    return (await this.next((value) => "id" in value && value.id === id)) as HostResponse;
  }

  next(match: (value: HostResponse | HostEvent) => boolean, timeoutMs = 5_000): Promise<HostResponse | HostEvent> {
    const index = this.messages.findIndex(match);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]!);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve };
      this.waiters.push(waiter);
      const timeout = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Timed out waiting for host message"));
      }, timeoutMs);
      waiter.resolve = (value) => {
        clearTimeout(timeout);
        resolve(value);
      };
    });
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => {
      this.socket.onclose = () => resolve();
    });
    this.socket.close();
    await closed;
  }

  private accept(value: HostResponse | HostEvent): void {
    const waiter = this.waiters.find((candidate) => candidate.match(value));
    if (!waiter) {
      this.messages.push(value);
      return;
    }
    this.waiters.splice(this.waiters.indexOf(waiter), 1);
    waiter.resolve(value);
  }
}

const clientA: HostClient = { id: "client-a", name: "first device", transport: "websocket" };
const clientB: HostClient = { id: "client-b", name: "second device", transport: "websocket" };

describe("pibarmd core", () => {
  test("host token is stable, private, and timing-safe to verify", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-auth-"));
    try {
      const path = join(root, "host-token");
      const first = await HostToken.loadOrCreate(path);
      const second = await HostToken.loadOrCreate(path);
      expect(first.value).toBe(second.value);
      expect(first.verify(second.value)).toBe(true);
      expect(first.verify("wrong")).toBe(false);
      await chmod(path, 0o644);
      await HostToken.loadOrCreate(path);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("operational journal replays ordered events and bounds large payloads", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-journal-"));
    try {
      const journal = await OperationalJournal.open(root, { maxInlineBytes: 24 });
      await Promise.all([
        journal.append("client_attached", { client: "one" }),
        journal.append("notice", { text: "x".repeat(100) }),
        journal.append("client_detached", { client: "one" }),
      ]);
      expect(journal.read().map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(journal.read(1, 1)).toHaveLength(1);
      expect(journal.read()[1]?.data).toMatchObject({ bytes: 111 });
      const sidecar = journal.read()[1]?.data as { sidecar: string };
      expect(await journal.readBlob(sidecar.sidecar)).toEqual({ text: "x".repeat(100) });
      expect(journal.readBlob("../host-token")).rejects.toThrow("Invalid operational sidecar name");
      expect((await stat(journal.path)).mode & 0o777).toBe(0o600);
      expect((await OperationalJournal.open(root)).read()).toEqual(journal.read());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("production Pi driver opens and restores a persisted AgentSessionRuntime", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-pi-driver-"));
    try {
      const sessionDir = join(root, "sessions");
      const agentDir = join(root, "agent");
      const resourceLoaderOptions = {
        noContextFiles: true,
        noExtensions: true,
        noPromptTemplates: true,
        noSkills: true,
        noThemes: true,
      };
      const first = await PiSessionDriver.open({ cwd: root, sessionDir, agentDir, resourceLoaderOptions });
      const sessionFile = first.sessionFile;
      expect(first.entries().length).toBeGreaterThan(0);
      await first.dispose();
      const restored = await PiSessionDriver.open({
        cwd: root,
        sessionDir,
        sessionFile,
        agentDir,
        resourceLoaderOptions,
      });
      expect(restored.sessionFile).toBe(sessionFile);
      await restored.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a second client adopts the same runtime with two-cursor replay and audit identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-sessions-"));
    let driverCreations = 0;
    const factory = async (options: PiDriverOptions) => {
      driverCreations++;
      return FakeDriver.open(options);
    };
    try {
      const host = await SessionHost.open(root, { createDriver: factory });
      const session = await host.create(root);
      const initial = await host.attach(session.id, clientA);
      await host.prompt(session.id, clientA, "first");
      const firstEntry = (host.entries(session.id)[0] as { id: string }).id;
      const hostCursor = initial.operationalEvents.at(-1)?.seq ?? 0;
      await host.prompt(session.id, clientA, "second");
      await host.detach(session.id, clientA.id);
      const adopted = await host.attach(session.id, clientB, { entryId: firstEntry, hostSeq: hostCursor });

      expect(driverCreations).toBe(1);
      expect(adopted.entries).toEqual([{ id: "entry-2", role: "user", text: "second" }]);
      expect(adopted.operationalEvents.some((event) => event.kind === "client_detached")).toBe(true);
      expect(
        adopted.operationalEvents.some(
          (event) => event.kind === "input_owner_changed" && isRecord(event.data) && event.data.client === null,
        ),
      ).toBe(true);
      await host.audit(session.id, clientB, "plan.approve", "plan-17");
      expect(host.journal(session.id).at(-1)?.data).toMatchObject({ client: clientB.id, verb: "plan.approve" });

      await host.shutdown();
      const restored = await SessionHost.open(root, { createDriver: factory });
      expect(restored.list()).toHaveLength(1);
      const replay = await restored.attach(session.id, clientB, { entryId: firstEntry, hostSeq: hostCursor });
      expect(replay.entries).toEqual([{ id: "entry-2", role: "user", text: "second" }]);
      expect(driverCreations).toBe(2);
      await restored.close(session.id, clientB);
      const afterClose = await SessionHost.open(root, { createDriver: factory });
      expect(afterClose.list()).toEqual([]);
      await afterClose.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("WebSocket requires the host token while the private Unix socket uses filesystem auth", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-gateway-"));
    const config: HostConfig = {
      allowedOrigins: [],
      home: root,
      hostname: "127.0.0.1",
      port: 0,
      sessionsDir: join(root, "sessions"),
      tokenFile: join(root, "host-token"),
      unixSocket: join(root, "pibarm.sock"),
    };
    const token = await HostToken.loadOrCreate(config.tokenFile);
    const sessions = await SessionHost.open(config.sessionsDir, { createDriver: FakeDriver.open });
    const router = new HostRouter(token, sessions);
    const gateway = await HostGateway.start(config, router);
    try {
      expect((await fetch(`http://127.0.0.1:${gateway.port}/health`)).status).toBe(200);
      expect(
        (
          await fetch(`http://127.0.0.1:${gateway.port}/ws`, {
            headers: { origin: "https://untrusted.example" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`http://127.0.0.1:${gateway.port}/ws`, {
            headers: { origin: "http://localhost:1" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`http://127.0.0.1:${gateway.port}/ws`, {
            headers: { origin: `http://localhost:${gateway.port}` },
          })
        ).status,
      ).toBe(426);
      const websocket = await WebSocketProbe.open(`ws://127.0.0.1:${gateway.port}/ws`);
      expect((await websocket.request("early", "session.list")).error?.code).toBe("unauthenticated");
      expect(
        (
          await websocket.request("bad", "host.hello", {
            version: 1,
            name: "remote",
            token: "wrong",
          })
        ).error?.code,
      ).toBe("unauthenticated");
      expect(
        await websocket.request("hello", "host.hello", {
          version: 1,
          name: "remote-a",
          token: token.value,
        }),
      ).toMatchObject({ ok: true });

      const created = await websocket.request("create", "session.create", { cwd: root });
      const sessionId = (created.result as { id: string }).id;
      const initial = await websocket.request("attach-a", "session.attach", { sessionId });
      const hostCursor = ((initial.result as { operationalEvents: Array<{ seq: number }> }).operationalEvents.at(-1)
        ?.seq ?? 0) as number;
      await websocket.request("prompt-a1", "session.prompt", { sessionId, text: "first" });
      const entries = await websocket.request("entries", "session.entries", { sessionId });
      const entryId = ((entries.result as Array<{ id: string }>)[0] as { id: string }).id;
      await websocket.request("prompt-a2", "session.prompt", { sessionId, text: "second" });
      await websocket.request("detach-a", "session.detach", { sessionId });

      const adopter = await WebSocketProbe.open(`ws://127.0.0.1:${gateway.port}/ws`);
      await adopter.request("hello-b", "host.hello", {
        version: 1,
        name: "remote-b",
        token: token.value,
      });
      const adopted = await adopter.request("attach-b", "session.attach", {
        sessionId,
        entryId,
        hostSeq: hostCursor,
      });
      expect(adopted.result).toMatchObject({
        entries: [{ id: "entry-2", role: "user", text: "second" }],
      });
      expect(
        (adopted.result as { operationalEvents: Array<{ kind: string }> }).operationalEvents.some(
          (event) => event.kind === "client_detached",
        ),
      ).toBe(true);
      await adopter.request("prompt-b", "session.prompt", { sessionId, text: "third" });
      expect(
        await adopter.next(
          (value) => "event" in value && value.event === "session.event" && value.sessionId === sessionId,
        ),
      ).toMatchObject({ event: "session.event", sessionId });

      const unixHello = await unixRequest(config.unixSocket, {
        id: "unix-hello",
        method: "host.hello",
        params: { version: 1, name: "local" },
      });
      expect(unixHello).toMatchObject({ id: "unix-hello", ok: true });
      expect((await stat(config.unixSocket)).mode & 0o777).toBe(0o600);
      await adopter.close();
      await websocket.close();
    } finally {
      await gateway.stop();
      await sessions.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function unixRequest(socketPath: string, request: JsonValue): Promise<HostResponse> {
  const socket = connect(socketPath);
  socket.setEncoding("utf8");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const response = new Promise<HostResponse>((resolve, reject) => {
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      resolve(JSON.parse(buffer.slice(0, newline)) as HostResponse);
    });
    socket.once("error", reject);
  });
  socket.write(`${JSON.stringify(request)}\n`);
  const value = await response;
  socket.end();
  return value;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
