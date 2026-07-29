import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { emitTaskEvent } from "../lib/pibarm-events.js";
import { classifyRequest } from "../lib/marionette-routing.js";
import { getTasks, type TodoItem } from "../lib/task-widget.js";

const TODO_PARAMS = Type.Object({
  action: StringEnum(["set", "add", "done", "list", "clear"] as const),
  items: Type.Optional(Type.Array(Type.String(), { description: "Todo items for action=set or action=add" })),
  index: Type.Optional(Type.Number({ description: "1-based todo index for action=done" })),
});

function todos() {
  return getTasks("todo").map((task) => ({ text: task.label, done: task.status === "done" }));
}

function setTodoItems(pi: ExtensionAPI, items: string[], persist = true) {
  emitTaskEvent(pi, { operation: "clear", kind: "todo", persist });
  items.forEach((label, index) =>
    emitTaskEvent(pi, {
      operation: "upsert",
      task: { id: `todo:${index + 1}`, kind: "todo", label, status: "pending" },
      persist,
    }),
  );
}

export default function todoListExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "todo_list",
    label: "Todo List",
    description: "Track a short fallback checklist for flat, independent multi-task prompts.",
    promptSnippet: "Track flat multi-task requests that do not need workflow orchestration",
    promptGuidelines: [
      "Use todo_list only for flat independent multi-task requests; use Marionette for stateful workflows, branches, loops, gates, long-running work, or delegated coordination.",
    ],
    parameters: TODO_PARAMS,
    async execute(_id, params) {
      const current = getTasks("todo");
      if (params.action === "set") setTodoItems(pi, params.items ?? []);
      if (params.action === "add") {
        const start = current.length;
        (params.items ?? []).forEach((label, index) =>
          emitTaskEvent(pi, {
            operation: "upsert",
            task: { id: `todo:${start + index + 1}`, kind: "todo", label, status: "pending" },
          }),
        );
      }
      if (params.action === "done" && params.index) {
        const task = getTasks("todo")[params.index - 1];
        if (task) emitTaskEvent(pi, { operation: "upsert", task: { ...task, status: "done" } });
      }
      if (params.action === "clear") emitTaskEvent(pi, { operation: "clear", kind: "todo" });
      const snapshot = todos();
      const done = snapshot.filter((item) => item.done).length;
      const text =
        params.action === "list"
          ? snapshot.length
            ? snapshot.map((item, index) => `${item.done ? "✓" : "○"} ${index + 1}. ${item.text}`).join("\n")
            : "No todos."
          : snapshot.length
            ? `Todo updated: ${done}/${snapshot.length}`
            : "Todos cleared.";
      return { content: [{ type: "text", text }], details: { todos: snapshot } };
    },
  });

  pi.on("before_agent_start", (event) => {
    if (classifyRequest(event.prompt) !== "todo") return;
    return {
      systemPrompt: `${event.systemPrompt}\n\nThis is a flat multi-task request, not a stateful workflow. Use todo_list(action=set) with a short checklist before starting and mark items done as they complete.`,
    };
  });

  pi.on("session_start", (_event, ctx) => {
    if (getTasks("todo").length) return;
    const restored = latestTodoSnapshot(ctx);
    if (restored) {
      setTodoItems(
        pi,
        restored.map((item) => item.text),
        false,
      );
      restored.forEach((item, index) => {
        if (!item.done) return;
        const task = getTasks("todo")[index];
        if (task) emitTaskEvent(pi, { operation: "upsert", task: { ...task, status: "done" }, persist: false });
      });
    }
  });
}

function latestTodoSnapshot(ctx: ExtensionContext): TodoItem[] | undefined {
  const entries = ctx.sessionManager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as {
      type: string;
      message?: { role?: string; toolName?: string; details?: { todos?: unknown } };
    };
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "toolResult" || message.toolName !== "todo_list") continue;
    const value = message.details?.todos;
    if (Array.isArray(value))
      return value.filter((item): item is TodoItem => Boolean(item) && typeof (item as TodoItem).text === "string");
  }
}
