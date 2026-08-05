import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { JsonValue } from "./protocol.js";
import { ProtocolError } from "./protocol.js";

export type OperationalEventKind =
  | "client_attached"
  | "client_detached"
  | "input_owner_changed"
  | "question_open"
  | "question_answered"
  | "plan_state"
  | "mode_changed"
  | "agent_state"
  | "watcher_event"
  | "forge_event"
  | "task_state"
  | "destructive_action"
  | "notice";

export interface OperationalEvent {
  seq: number;
  ts: string;
  kind: OperationalEventKind;
  agent: string;
  data: JsonValue;
}

export interface JournalOptions {
  maxInlineBytes?: number;
}

const OPERATIONAL_EVENT_KINDS = new Set<OperationalEventKind>([
  "client_attached",
  "client_detached",
  "input_owner_changed",
  "question_open",
  "question_answered",
  "plan_state",
  "mode_changed",
  "agent_state",
  "watcher_event",
  "forge_event",
  "task_state",
  "destructive_action",
  "notice",
]);

export class OperationalJournal {
  private readonly events: OperationalEvent[] = [];
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    readonly dir: string,
    private readonly maxInlineBytes: number,
  ) {}

  static async open(dir: string, options: JournalOptions = {}): Promise<OperationalJournal> {
    await mkdir(join(dir, "blobs"), { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await chmod(join(dir, "blobs"), 0o700);
    const journal = new OperationalJournal(dir, options.maxInlineBytes ?? 16 * 1024);
    try {
      const lines = (await readFile(journal.path, "utf8")).split("\n").filter(Boolean);
      await chmod(journal.path, 0o600);
      for (const line of lines) {
        const event = parseEvent(line);
        const expected = (journal.events.at(-1)?.seq ?? 0) + 1;
        if (event.seq !== expected) throw new Error(`Invalid pibarm operational journal sequence: ${event.seq}`);
        journal.events.push(event);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return journal;
  }

  get path(): string {
    return join(this.dir, "journal.jsonl");
  }

  append(kind: OperationalEventKind, data: JsonValue, agent = "root"): Promise<OperationalEvent> {
    const result = this.queue.then(async () => {
      const seq = (this.events.at(-1)?.seq ?? 0) + 1;
      const bounded = await this.bound(seq, data);
      const event: OperationalEvent = { seq, ts: new Date().toISOString(), kind, agent, data: bounded };
      await appendFile(this.path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
      this.events.push(event);
      return event;
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  read(after = 0, limit = 200): OperationalEvent[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return this.events.filter((event) => event.seq > after).slice(0, boundedLimit);
  }

  async readBlob(name: string): Promise<JsonValue> {
    if (!/^\d{12}-[a-f0-9]{16}\.json$/.test(name) || basename(name) !== name) {
      throw new ProtocolError("invalid_sidecar", "Invalid operational sidecar name");
    }
    try {
      return JSON.parse(await readFile(join(this.dir, "blobs", name), "utf8")) as JsonValue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ProtocolError("sidecar_not_found", `Operational sidecar not found: ${name}`);
      }
      throw error;
    }
  }

  private async bound(seq: number, data: JsonValue): Promise<JsonValue> {
    const serialized = JSON.stringify(data);
    const bytes = Buffer.byteLength(serialized);
    if (bytes <= this.maxInlineBytes) return data;
    const path = join(this.dir, "blobs", `${String(seq).padStart(12, "0")}-${randomBytes(8).toString("hex")}.json`);
    await writeFile(path, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return { sidecar: basename(path), bytes };
  }
}

function parseEvent(line: string): OperationalEvent {
  const event = JSON.parse(line) as OperationalEvent;
  if (
    !Number.isSafeInteger(event.seq) ||
    event.seq < 1 ||
    typeof event.ts !== "string" ||
    typeof event.kind !== "string" ||
    !OPERATIONAL_EVENT_KINDS.has(event.kind) ||
    typeof event.agent !== "string"
  ) {
    throw new Error("Invalid pibarm operational journal entry");
  }
  return event;
}
