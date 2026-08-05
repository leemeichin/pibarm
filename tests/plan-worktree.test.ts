import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import planWorktree from "../extensions/plan-worktree.js";

describe("elicit_plan_questions", () => {
  test("submits and records a custom select answer", async () => {
    const tools = new Map<string, any>();
    const pi = {
      registerTool(tool: any) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      on() {},
    };
    planWorktree(pi as never);

    const ctx = {
      hasUI: true,
      mode: "tui",
      ui: {
        async custom(factory: any) {
          let result: any;
          const tui = { requestRender() {} };
          const theme = {
            fg: (_tone: string, text: string) => text,
            bg: (_tone: string, text: string) => text,
            bold: (text: string) => text,
          };
          const component = factory(tui, theme, {}, (value: any) => {
            result = value;
          });
          component.handleInput("\u001b[B");
          component.handleInput("\r");
          for (const character of "kept answer") component.handleInput(character);
          component.handleInput("\r");
          component.handleInput("\r");
          return result;
        },
      },
    };

    const result = await tools.get("elicit_plan_questions").execute(
      "ask",
      {
        questions: [
          {
            id: "scope",
            question: "What scope?",
            type: "select_one",
            options: ["Default"],
            allowCustom: true,
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    expect(result.details.answers[0]).toMatchObject({ answer: "kept answer", value: "kept answer", wasCustom: true });
    expect(result.content[0].text).toContain("kept answer");
  });
});

describe("stacked PR worktrees", () => {
  test("asks once, falls back on refusal, and initializes stacks after opt-in", async () => {
    async function runtime(allowStacks: boolean) {
      const root = await mkdtemp(join(tmpdir(), "pibarm-worktree-"));
      const tools = new Map<string, any>();
      const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
      let confirmations = 0;
      const pi = {
        registerTool(tool: any) {
          tools.set(tool.name, tool);
        },
        registerCommand() {},
        on() {},
        async exec(command: string, args: string[], options: { cwd?: string } = {}) {
          calls.push({ command, args, cwd: options.cwd });
          if (command === "git" && args.includes("remote")) {
            return { code: 0, stdout: "git@github.com:org/repo.git\n", stderr: "" };
          }
          if (command === "git" && args.at(-1) === "--show-toplevel") {
            return { code: 0, stdout: `${root}\n`, stderr: "" };
          }
          if (command === "git" && args.includes("--abbrev-ref")) {
            return { code: 0, stdout: "main\n", stderr: "" };
          }
          if (command === "git") return { code: 0, stdout: "", stderr: "" };
          if (args[0] === "stack" && args[1] === "--help") return { code: 1, stdout: "", stderr: "missing" };
          if (args[0] === "extension") return { code: 0, stdout: "installed", stderr: "" };
          if (args[0] === "stack" && args[1] === "view") return { code: 1, stdout: "", stderr: "not stacked" };
          return { code: 0, stdout: "initialized", stderr: "" };
        },
      };
      planWorktree(pi as never);
      const ctx = {
        cwd: root,
        hasUI: true,
        ui: {
          async confirm() {
            confirmations += 1;
            return allowStacks;
          },
        },
      };
      return { root, tools, calls, ctx, confirmations: () => confirmations };
    }

    const declined = await runtime(false);
    try {
      await declined.tools
        .get("create_git_worktree")
        .execute("one", { name: "one" }, undefined, undefined, declined.ctx);
      await declined.tools
        .get("create_git_worktree")
        .execute("two", { name: "two" }, undefined, undefined, declined.ctx);
      expect(declined.confirmations()).toBe(1);
      expect(declined.calls.some((call) => call.command === "gh")).toBe(false);
    } finally {
      await rm(declined.root, { recursive: true, force: true });
    }

    const accepted = await runtime(true);
    try {
      const result = await accepted.tools
        .get("create_git_worktree")
        .execute("stack", { name: "stack" }, undefined, undefined, accepted.ctx);
      expect(result.details.stacked).toBe(true);
      expect(accepted.calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ command: "gh", args: ["extension", "install", "github/gh-stack"] }),
          expect.objectContaining({
            command: "gh",
            args: ["stack", "init", "--base", "main", "pibarm/stack"],
            cwd: join(accepted.root, ".pi", "wt", "stack"),
          }),
        ]),
      );
    } finally {
      await rm(accepted.root, { recursive: true, force: true });
    }
  });
});
