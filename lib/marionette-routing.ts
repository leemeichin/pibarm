export type RequestRoute = "marionette" | "todo" | "simple";

const WORKFLOW_SIGNAL =
  /\b(workflow|orchestrat(?:e|ion)|co-ordinat(?:e|ion)|coordinat(?:e|ion)|roadmap|phases?|milestones?|long[- ]running|ongoing|monitor|watch|human gate|approval checkpoint|rollout|migration)\b/i;
const CONTROL_FLOW_SIGNAL =
  /\b(if .+ then|otherwise|depending on|until|while|retry|fallback|branch(?:es|ing)?|in parallel)\b/i;
const ACTION_SIGNAL =
  /\b(add|fix|update|change|implement|test|review|commit|push|check|deploy|migrate|build|investigate)\b/i;

export function classifyRequest(prompt: string): RequestRoute {
  const text = prompt.trim();
  if (!text) return "simple";
  const taskLines = text.split("\n").filter((line) => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(line));
  if (WORKFLOW_SIGNAL.test(text) || CONTROL_FLOW_SIGNAL.test(text)) return "marionette";
  if (taskLines.length >= 3 && /\b(then|after|before|parallel|delegate|coordinate)\b/i.test(text)) return "marionette";
  if (taskLines.length >= 2) return "todo";
  if (/\b(and then|also|after that)\b/i.test(text) && ACTION_SIGNAL.test(text)) return "todo";
  return "simple";
}
