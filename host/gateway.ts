import { chmod, lstat, rm } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import type { HostConfig } from "./config.js";
import type { HostEvent, HostResponse } from "./protocol.js";
import { HostRouter, type RouterConnection } from "./router.js";

interface WebSocketData {
  authenticationTimeout?: ReturnType<typeof setTimeout>;
  connection?: RouterConnection;
}

interface BunWebSocket<T> {
  data: T;
  close(code?: number, reason?: string): void;
  send(value: string): void;
}

interface BunServer<T> {
  port: number;
  stop(closeActiveConnections?: boolean): void;
  upgrade(request: Request, options: { data: T }): boolean;
}

interface BunRuntime {
  serve<T>(options: {
    hostname: string;
    port: number;
    maxRequestBodySize?: number;
    fetch(request: Request, server: BunServer<T>): Response | undefined;
    websocket: {
      maxPayloadLength?: number;
      open(socket: BunWebSocket<T>): void;
      message(socket: BunWebSocket<T>, message: string | ArrayBuffer | Uint8Array): void;
      close(socket: BunWebSocket<T>): void;
    };
  }): BunServer<T>;
}

const bun = (globalThis as unknown as { Bun: BunRuntime }).Bun;

export class HostGateway {
  private constructor(
    readonly web: BunServer<WebSocketData>,
    private readonly unix: NetServer,
    private readonly router: HostRouter,
    private readonly unixSocket: string,
    private readonly unixClients: Set<Socket>,
  ) {}

  static async start(config: HostConfig, router: HostRouter): Promise<HostGateway> {
    const web = bun.serve<WebSocketData>({
      hostname: config.hostname,
      port: config.port,
      maxRequestBodySize: 1024 * 1024,
      fetch(request, server) {
        const url = new URL(request.url);
        if (url.pathname === "/health") {
          return Response.json({ status: "ok" });
        }
        if (url.pathname !== "/ws") return new Response("Not found", { status: 404 });
        const origin = request.headers.get("origin");
        if (origin && !originAllowed(origin, config, server.port))
          return new Response("Origin not allowed", { status: 403 });
        if (!server.upgrade(request, { data: {} })) return new Response("WebSocket upgrade required", { status: 426 });
      },
      websocket: {
        maxPayloadLength: 1024 * 1024,
        open(socket) {
          const connection = router.connect("websocket", (value) => socket.send(JSON.stringify(value)));
          socket.data.connection = connection;
          socket.data.authenticationTimeout = setTimeout(() => {
            if (!connection.authenticated) socket.close(1008, "host.hello required");
          }, 5_000);
        },
        message(socket, message) {
          const raw =
            typeof message === "string"
              ? message
              : message instanceof ArrayBuffer
                ? Buffer.from(message).toString("utf8")
                : Buffer.from(message).toString("utf8");
          const received = socket.data.connection?.receive(raw);
          if (received) {
            void received
              .then(() => {
                if (!socket.data.connection?.authenticated || !socket.data.authenticationTimeout) return;
                clearTimeout(socket.data.authenticationTimeout);
                socket.data.authenticationTimeout = undefined;
              })
              .catch(() => socket.close(1011, "host protocol failure"));
          }
        },
        close(socket) {
          if (socket.data.authenticationTimeout) clearTimeout(socket.data.authenticationTimeout);
          void socket.data.connection?.close().catch(() => {});
        },
      },
    });

    let unix: NetServer | undefined;
    try {
      await removeStaleSocket(config.unixSocket);
      const unixClients = new Set<Socket>();
      const created = createServer((socket) => {
        unixClients.add(socket);
        socket.once("close", () => unixClients.delete(socket));
        bindUnixClient(socket, router);
      });
      unix = created;
      await new Promise<void>((resolve, reject) => {
        created.once("error", reject);
        created.listen(config.unixSocket, () => {
          created.off("error", reject);
          resolve();
        });
      });
      await chmod(config.unixSocket, 0o600);
      return new HostGateway(web, created, router, config.unixSocket, unixClients);
    } catch (error) {
      web.stop(true);
      unix?.close();
      throw error;
    }
  }

  get port(): number {
    return this.web.port;
  }

  async stop(): Promise<void> {
    this.web.stop(true);
    for (const socket of this.unixClients) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      this.unix.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(this.unixSocket, { force: true });
    await this.router.dispose();
  }
}

function bindUnixClient(socket: Socket, router: HostRouter): void {
  socket.setEncoding("utf8");
  const connection = router.connect("unix", (value: HostResponse | HostEvent) => {
    socket.write(`${JSON.stringify(value)}\n`);
  });
  let buffer = "";
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) {
      socket.destroy(new Error("pibarm protocol line exceeds 1 MiB"));
      return;
    }
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) void connection.receive(line);
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => void connection.close().catch(() => {}));
}

async function removeStaleSocket(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isSocket()) throw new Error(`Refusing to replace non-socket path: ${path}`);
    await rm(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function originAllowed(origin: string, config: HostConfig, port: number): boolean {
  if (config.allowedOrigins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    const originPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    return isLoopback(config.hostname) && isLoopback(url.hostname) && originPort === port;
  } catch {
    return false;
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]" || hostname === "localhost";
}
