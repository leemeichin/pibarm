import { randomUUID } from "node:crypto";
import { HostToken } from "./auth.js";
import {
  asJson,
  failure,
  HOST_CAPABILITIES,
  type HostEvent,
  type HostRequest,
  type HostResponse,
  type JsonValue,
  numberParam,
  optionalStringParam,
  parseRequest,
  ProtocolError,
  stringParam,
  success,
} from "./protocol.js";
import { SessionHost, type HostClient } from "./session-host.js";

export interface RouterConnection {
  readonly authenticated: boolean;
  readonly id: string;
  readonly transport: "unix" | "websocket";
  close(): Promise<void>;
  receive(raw: string): Promise<void>;
}

interface ConnectionState extends HostClient {
  authenticated: boolean;
  send(value: HostResponse | HostEvent): void;
}

export class HostRouter {
  private readonly connections = new Map<string, ConnectionState>();
  private readonly unsubscribeSessions: () => void;

  constructor(
    private readonly token: HostToken,
    private readonly sessions: SessionHost,
  ) {
    this.unsubscribeSessions = sessions.subscribe((event) => this.broadcast(event));
  }

  connect(transport: "unix" | "websocket", send: (value: HostResponse | HostEvent) => void): RouterConnection {
    const state: ConnectionState = {
      id: randomUUID(),
      name: "unidentified",
      transport,
      authenticated: false,
      send,
    };
    this.connections.set(state.id, state);
    let queue: Promise<void> = Promise.resolve();
    return {
      get authenticated() {
        return state.authenticated;
      },
      id: state.id,
      transport,
      receive: (raw) => {
        queue = queue.then(async () => {
          let request: HostRequest;
          try {
            request = parseRequest(raw);
            state.send(await this.dispatch(state, request));
          } catch (error) {
            state.send(failure(requestId(raw), error));
          }
        });
        return queue;
      },
      close: async () => {
        this.connections.delete(state.id);
        await this.sessions.disconnectClient(state.id);
      },
    };
  }

  async dispose(): Promise<void> {
    this.unsubscribeSessions();
    await Promise.all(
      [...this.connections.values()].map((connection) => this.sessions.disconnectClient(connection.id)),
    );
    this.connections.clear();
  }

  private async dispatch(connection: ConnectionState, request: HostRequest): Promise<HostResponse> {
    if (request.method === "host.hello") return this.hello(connection, request);
    if (!connection.authenticated) throw new ProtocolError("unauthenticated", "Call host.hello before other methods");

    switch (request.method) {
      case "host.capabilities":
        return success(request.id, asJson(HOST_CAPABILITIES));
      case "session.list":
        return success(request.id, asJson(this.sessions.list()));
      case "session.create":
        return success(request.id, asJson(await this.sessions.create(stringParam(request.params, "cwd"))));
      case "session.attach":
        return success(
          request.id,
          asJson(
            await this.sessions.attach(stringParam(request.params, "sessionId"), connection, {
              entryId: optionalStringParam(request.params, "entryId"),
              hostSeq: numberParam(request.params, "hostSeq", 0),
            }),
          ),
        );
      case "session.detach":
        await this.sessions.detach(stringParam(request.params, "sessionId"), connection.id);
        return success(request.id);
      case "session.prompt":
        await this.sessions.prompt(
          stringParam(request.params, "sessionId"),
          connection,
          stringParam(request.params, "text"),
        );
        return success(request.id, { accepted: true });
      case "session.cancel":
        await this.sessions.abort(stringParam(request.params, "sessionId"), connection.id);
        return success(request.id);
      case "session.close":
        await this.sessions.close(stringParam(request.params, "sessionId"), connection);
        return success(request.id);
      case "session.entries":
        return success(
          request.id,
          this.sessions.entries(
            stringParam(request.params, "sessionId"),
            optionalStringParam(request.params, "after"),
            numberParam(request.params, "limit", 200),
          ) as JsonValue,
        );
      case "journal.read":
        return success(
          request.id,
          asJson(
            this.sessions.journal(
              stringParam(request.params, "sessionId"),
              numberParam(request.params, "after", 0),
              numberParam(request.params, "limit", 200),
            ),
          ),
        );
      case "journal.blob":
        return success(
          request.id,
          await this.sessions.journalBlob(
            stringParam(request.params, "sessionId"),
            stringParam(request.params, "name"),
          ),
        );
      default:
        throw new ProtocolError("method_not_found", `Unknown method: ${request.method}`);
    }
  }

  private hello(connection: ConnectionState, request: HostRequest): HostResponse {
    const version = numberParam(request.params, "version", 0);
    if (version !== HOST_CAPABILITIES.protocolVersion) {
      throw new ProtocolError(
        "unsupported_version",
        `Protocol ${version} is not supported; expected ${HOST_CAPABILITIES.protocolVersion}`,
      );
    }
    const token = optionalStringParam(request.params, "token") ?? "";
    if (connection.transport === "websocket" && !this.token.verify(token)) {
      throw new ProtocolError("unauthenticated", "Invalid host token");
    }
    connection.name = stringParam(request.params, "name");
    connection.authenticated = true;
    return success(request.id, {
      clientId: connection.id,
      capabilities: asJson(HOST_CAPABILITIES),
    });
  }

  private broadcast(event: HostEvent): void {
    for (const connection of this.connections.values()) {
      if (!connection.authenticated) continue;
      const global = event.event === "session.created" || event.event === "session.closed";
      if (global || !event.sessionId || this.sessions.isAttached(event.sessionId, connection.id))
        connection.send(event);
    }
  }
}

function requestId(raw: string): string {
  try {
    const value = JSON.parse(raw) as { id?: unknown };
    return typeof value.id === "string" ? value.id : "";
  } catch {
    return "";
  }
}
