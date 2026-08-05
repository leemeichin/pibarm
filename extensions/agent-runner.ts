import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerChildAgentRunner } from "../lib/agent-runner.js";
import { isAgentRunRequest, PIBARM_AGENT_RUN_CHANNEL } from "../lib/agent-runner-contract.js";

export default function agentRunnerExtension(pi: ExtensionAPI) {
  const runner = registerChildAgentRunner(pi);
  pi.events.on(PIBARM_AGENT_RUN_CHANNEL, (value) => {
    if (!isAgentRunRequest(value)) return;
    value.respond(() => runner.run(value.options, value.ctx));
  });
}
