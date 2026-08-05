import { describe, expect, test } from "bun:test";
import taskEvents from "../extensions/task-events.js";
import { PIBARM_TASK_CHANNEL } from "../lib/pibarm-events.js";
import { getTasks } from "../lib/task-widget.js";

describe("task UI lifecycle", () => {
  test("loads alone and clears its task state and UI on shutdown", async () => {
    const bus = new Map<string, (value: unknown) => void>();
    const hooks = new Map<string, any>();
    const statuses: Array<string | undefined> = [];
    const widgets: unknown[] = [];
    const pi = {
      events: {
        on(name: string, handler: (value: unknown) => void) {
          bus.set(name, handler);
        },
      },
      registerCommand() {},
      registerShortcut() {},
      appendEntry() {},
      on(name: string, handler: any) {
        hooks.set(name, handler);
      },
    };
    const ctx = {
      mode: "json",
      sessionManager: { getBranch: () => [] },
      ui: {
        setStatus(_name: string, value: string | undefined) {
          statuses.push(value);
        },
        setWidget(_name: string, value: unknown) {
          widgets.push(value);
        },
      },
    };
    taskEvents(pi as never);

    await hooks.get("session_start")({}, ctx);
    bus.get(PIBARM_TASK_CHANNEL)?.({
      version: 1,
      at: "now",
      operation: "upsert",
      task: { id: "agent:1", kind: "agent", label: "worker", status: "running" },
    });
    expect(getTasks()).toHaveLength(1);
    expect(statuses.at(-1)).toBe("running 1");

    await hooks.get("session_shutdown")();
    expect(getTasks()).toEqual([]);
    expect(statuses.at(-1)).toBeUndefined();
    expect(widgets.at(-1)).toBeUndefined();
  });
});
