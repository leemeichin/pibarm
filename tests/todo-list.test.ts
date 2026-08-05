import { describe, expect, test } from "bun:test";
import todoListExtension from "../extensions/todo-list.js";

function harness() {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any[]>();
  const emitted: Array<{ channel: string; value: unknown }> = [];
  let entries: unknown[] = [];
  const pi = {
    events: {
      emit(channel: string, value: unknown) {
        emitted.push({ channel, value });
      },
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    on(name: string, handler: any) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
  };
  todoListExtension(pi as never);
  const ctx = { sessionManager: { getBranch: () => entries } };
  return {
    tool: tools.get("todo_list"),
    emitted,
    setEntries(value: unknown[]) {
      entries = value;
    },
    async fire(name: string) {
      for (const hook of hooks.get(name) ?? []) await hook({}, ctx);
    },
  };
}

describe("todo_list ownership", () => {
  test("works without the optional task UI extension", async () => {
    const fake = harness();
    await fake.fire("session_start");

    expect((await fake.tool.execute("set", { action: "set", items: ["one"] })).details.todos).toEqual([
      { text: "one", done: false },
    ]);
    expect((await fake.tool.execute("add", { action: "add", items: ["two"] })).details.todos).toEqual([
      { text: "one", done: false },
      { text: "two", done: false },
    ]);
    expect((await fake.tool.execute("done", { action: "done", index: 1 })).details.todos).toEqual([
      { text: "one", done: true },
      { text: "two", done: false },
    ]);
    expect(fake.emitted.length).toBeGreaterThan(0);
  });

  test("restores its own state when the session branch changes", async () => {
    const fake = harness();
    fake.setEntries([
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo_list",
          details: { todos: [{ text: "restored", done: true }] },
        },
      },
    ]);

    await fake.fire("session_tree");
    const result = await fake.tool.execute("list", { action: "list" });
    expect(result.details.todos).toEqual([{ text: "restored", done: true }]);
  });
});
