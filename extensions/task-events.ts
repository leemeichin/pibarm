import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PIBARM_TASK_CHANNEL, type PibarmTaskEvent } from "../lib/pibarm-events.js";
import { applyTaskEvent, resetTasks, taskSummaryLines, updateTaskWidget } from "../lib/task-widget.js";

const ENTRY_TYPE = "pibarm-task-event";

export default function taskEvents(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let pending: PibarmTaskEvent[] = [];

  pi.events.on(PIBARM_TASK_CHANNEL, (value) => {
    const event = value as PibarmTaskEvent;
    if (event?.version !== 1 || !event.operation) return;
    if (!ctx) {
      pending.push(event);
      return;
    }
    applyTaskEvent(event);
    if (event.persist !== false) pi.appendEntry(ENTRY_TYPE, event);
    updateTaskWidget(ctx);
  });

  pi.registerCommand("tasks", {
    description: "Show all todo, workflow, and delegated-agent tasks",
    handler: async (_args, current) => {
      const lines = taskSummaryLines();
      current.ui.notify(lines.length ? lines.join("\n") : "No active task widget items.", "info");
    },
  });

  pi.on("session_start", (_event, current) => {
    ctx = current;
    resetTasks();
    for (const entry of current.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      const event = entry.data as PibarmTaskEvent;
      if (event?.version === 1) applyTaskEvent(event);
    }
    for (const event of pending) {
      applyTaskEvent(event);
      if (event.persist !== false) pi.appendEntry(ENTRY_TYPE, event);
    }
    pending = [];
    updateTaskWidget(current);
  });

  pi.on("session_tree", (_event, current) => {
    ctx = current;
    resetTasks();
    for (const entry of current.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY_TYPE) applyTaskEvent(entry.data as PibarmTaskEvent);
    }
    updateTaskWidget(current);
  });

  pi.on("session_shutdown", () => {
    ctx = undefined;
    pending = [];
    resetTasks();
  });
}
