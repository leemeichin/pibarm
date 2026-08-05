import { describe, expect, test } from "bun:test";
import { detectPrRefs, offerPrWatcher } from "../extensions/agent-presets.js";
import { PIBARM_WATCH_REQUEST_CHANNEL } from "../lib/pibarm-events.js";

describe("preset example", () => {
  test("uses the standard delegation tools without a second pane API", async () => {
    const config = await Bun.file(new URL("../.pi/agent-presets.example.json", import.meta.url)).json();
    const tools = config.presets.executor.tools;

    expect(tools).toEqual(expect.arrayContaining(["run_subagent", "run_subagents", "run_worktree_agent"]));
  });
});

describe("detectPrRefs", () => {
  test("detects GitHub PR URLs", () => {
    expect(detectPrRefs("See https://github.com/foo/bar/pull/123 for details")).toEqual([
      "https://github.com/foo/bar/pull/123",
    ]);
  });

  test("detects explicitly opened PRs by number", () => {
    expect(detectPrRefs("I opened PR #42 with the fix")).toEqual(["42"]);
    expect(detectPrRefs("Created pull request 7.")).toEqual(["7"]);
  });

  test("ignores incidental PR mentions", () => {
    // Regression: "fixed in PR #42" used to trigger the watcher offer.
    expect(detectPrRefs("This was fixed in PR #42 last week")).toEqual([]);
    expect(detectPrRefs("see PR #9 for context")).toEqual([]);
  });
});

describe("offerPrWatcher", () => {
  const output = "Opened PR #12 for the fix";

  test("does nothing in headless runs", async () => {
    const emitted: unknown[] = [];
    const pi = { events: { emit: (_channel: string, value: unknown) => void emitted.push(value) } };
    await offerPrWatcher(pi as never, { hasUI: false }, output, "run_subagent");
    expect(emitted).toEqual([]);
  });

  test("emits an optional watcher request without another model turn", async () => {
    const emitted: Array<{ channel: string; value: unknown }> = [];
    const pi = {
      events: { emit: (channel: string, value: unknown) => void emitted.push({ channel, value }) },
    };
    await offerPrWatcher(pi as never, { hasUI: true }, output, "run_subagent");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.channel).toBe(PIBARM_WATCH_REQUEST_CHANNEL);
    expect(emitted[0]?.value).toMatchObject({ version: 1, source: "run_subagent", pr: "12" });
  });
});
