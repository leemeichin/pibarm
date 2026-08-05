export const PIBARM_PROTOCOL_VERSION = 1;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface HostRequest {
  id: string;
  method: string;
  params?: Record<string, JsonValue>;
}

export interface HostResponse {
  id: string;
  ok: boolean;
  result?: JsonValue;
  error?: { code: string; message: string };
}

export interface HostEvent {
  event: string;
  sessionId?: string;
  data: JsonValue;
}

export interface HostCapabilities {
  protocolVersion: number;
  piRpcAligned: true;
  transports: Array<"unix" | "websocket">;
  features: {
    audit: true;
    operationalJournal: true;
    sessionAdoption: true;
    twoCursorReplay: true;
  };
}

export const HOST_CAPABILITIES: HostCapabilities = {
  protocolVersion: PIBARM_PROTOCOL_VERSION,
  piRpcAligned: true,
  transports: ["unix", "websocket"],
  features: {
    audit: true,
    operationalJournal: true,
    sessionAdoption: true,
    twoCursorReplay: true,
  },
};

export class ProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function parseRequest(raw: string): HostRequest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ProtocolError("invalid_json", "Request must be valid JSON");
  }
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !value.id ||
    typeof value.method !== "string" ||
    !value.method
  ) {
    throw new ProtocolError("invalid_request", "Request requires non-empty string id and method fields");
  }
  if (value.params !== undefined && !isRecord(value.params)) {
    throw new ProtocolError("invalid_request", "Request params must be an object");
  }
  return value as unknown as HostRequest;
}

export function success(id: string, result: JsonValue = null): HostResponse {
  return { id, ok: true, result };
}

export function failure(id: string, error: unknown): HostResponse {
  const protocolError =
    error instanceof ProtocolError ? error : new ProtocolError("internal_error", errorMessage(error));
  return { id, ok: false, error: { code: protocolError.code, message: protocolError.message } };
}

export function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function stringParam(params: Record<string, JsonValue> | undefined, name: string): string {
  const value = params?.[name];
  if (typeof value !== "string" || !value) throw new ProtocolError("invalid_params", `${name} must be a string`);
  return value;
}

export function optionalStringParam(params: Record<string, JsonValue> | undefined, name: string): string | undefined {
  const value = params?.[name];
  if (value === undefined) return;
  if (typeof value !== "string") throw new ProtocolError("invalid_params", `${name} must be a string`);
  return value;
}

export function numberParam(params: Record<string, JsonValue> | undefined, name: string, fallback: number): number {
  const value = params?.[name];
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new ProtocolError("invalid_params", `${name} must be a non-negative integer`);
  return Number(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
