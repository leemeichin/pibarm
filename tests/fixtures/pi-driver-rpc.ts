import { fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function piDriverRpcProbe(pi: ExtensionAPI) {
  pi.registerProvider(
    fauxProvider({
      provider: "pibarm-faux",
      models: [{ id: "probe", name: "RPC probe" }],
    }).provider,
  );

  pi.registerCommand("probe-question", {
    description: "Exercise extension UI over RPC",
    handler: async (_args, ctx) => {
      const answer = await ctx.ui.select("Adopt session?", ["Adopt", "Cancel"]);
      ctx.ui.notify(`${ctx.mode}:${answer ?? "cancelled"}`);
    },
  });
}
