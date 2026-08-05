import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function githubStackExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "github_stack_status",
    label: "GitHub Stack Status",
    description: "Show the current GitHub stacked pull request chain using the official gh-stack extension.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _update, ctx) {
      const result = await pi.exec("gh", ["stack", "view", "--json"], { cwd: ctx.cwd, signal, timeout: 30_000 });
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || `gh stack exited ${result.code}`);
      return { content: [{ type: "text" as const, text: result.stdout.trim() }], details: result };
    },
  });

  pi.registerCommand("github-stack", {
    description: "Show the current GitHub stacked pull requests",
    handler: async (_args, ctx) => {
      const result = await pi.exec("gh", ["stack", "view", "--short"], { cwd: ctx.cwd, timeout: 30_000 });
      ctx.ui.notify(
        result.stdout.trim() || result.stderr.trim() || `gh stack exited ${result.code}`,
        result.code === 0 ? "info" : "error",
      );
    },
  });
}
