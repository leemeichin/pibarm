import { describe, expect, test } from "bun:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import agentRunnerExtension from "../extensions/agent-runner.js";
import { isAgentRunRequest, requestChildAgentRun, PIBARM_AGENT_RUN_CHANNEL } from "../lib/agent-runner-contract.js";

const options = {
  id: "test",
  prompt: "inspect the change",
  kind: "subagent" as const,
  cwd: "/repo",
  timeoutMs: 1000,
};

describe("agent runner contract", () => {
  test("falls back to headless Pi when the owner extension is absent", async () => {
    const calls: unknown[] = [];
    const pi = {
      events: createEventBus(),
      async exec(command: string, args: string[], runOptions: unknown) {
        calls.push({ command, args, runOptions });
        return { code: 0, stdout: "done", stderr: "" };
      },
    };

    const result = await requestChildAgentRun(pi as never, options, {} as never);

    expect(result).toMatchObject({ code: 0, stdout: "done", renderer: "headless" });
    expect(calls).toEqual([
      {
        command: "pi",
        args: ["-p", "inspect the change"],
        runOptions: { cwd: "/repo", signal: undefined, timeout: 1000 },
      },
    ]);
  });

  test("uses the first available owner without invoking sibling candidates", async () => {
    const events = createEventBus();
    let secondRan = false;
    events.on(PIBARM_AGENT_RUN_CHANNEL, (value) => {
      if (isAgentRunRequest(value))
        value.respond(async () => ({ code: 0, stdout: "owner", stderr: "", renderer: "headless" }));
    });
    events.on(PIBARM_AGENT_RUN_CHANNEL, (value) => {
      if (isAgentRunRequest(value))
        value.respond(async () => {
          secondRan = true;
          return { code: 0, stdout: "second", stderr: "", renderer: "headless" };
        });
    });

    const result = await requestChildAgentRun(
      { events, exec: async () => Promise.reject(new Error("must not fall back")) } as never,
      options,
      {} as never,
    );

    expect(result.stdout).toBe("owner");
    expect(secondRan).toBeFalse();
  });

  test("the dedicated extension owns commands, lifecycle hooks, and the run listener", () => {
    const channels: string[] = [];
    const commands: string[] = [];
    const hooks: string[] = [];
    agentRunnerExtension({
      events: { on: (channel: string) => void channels.push(channel) },
      registerCommand: (name: string) => void commands.push(name),
      on: (name: string) => void hooks.push(name),
    } as never);

    expect(channels).toContain(PIBARM_AGENT_RUN_CHANNEL);
    expect(commands).toEqual(expect.arrayContaining(["agents", "agents-attach", "agents-kill"]));
    expect(hooks).toEqual(expect.arrayContaining(["session_start", "session_shutdown"]));
  });

  test("rejects malformed or unknown-version requests", () => {
    expect(isAgentRunRequest({ version: 2, options, ctx: {}, respond() {} })).toBeFalse();
    expect(
      isAgentRunRequest({ version: 1, options: { ...options, timeoutMs: -1 }, ctx: {}, respond() {} }),
    ).toBeFalse();
  });
});
