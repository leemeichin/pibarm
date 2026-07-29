import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { emitAttention, PIBARM_ATTENTION_CHANNEL, type PibarmAttentionEvent } from "../lib/pibarm-events.js";

const QUESTION_TOOLS = new Set(["question", "elicit_plan_questions"]);
const DEFAULT_COOLDOWN_SECONDS = 60;

export function sanitizeOscField(value: string, maxChars = 180): string {
  // oxlint-disable-next-line no-control-regex -- control bytes are matched deliberately
  const cleaned = value.replace(/[\u0000-\u001f\u007f;]/g, " ");
  return [...cleaned].slice(0, maxChars).join("");
}

export function cooldownMs(raw: string | undefined): number {
  const seconds = Number(raw ?? DEFAULT_COOLDOWN_SECONDS);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_COOLDOWN_SECONDS * 1000;
  return seconds * 1000;
}

function isKitty(): boolean {
  return (
    Boolean(process.env.KITTY_WINDOW_ID) ||
    /kitty/i.test(process.env.TERM ?? "") ||
    process.env.TERM_PROGRAM === "kitty"
  );
}

async function nativeNotify(pi: ExtensionAPI, canWriteEscapes: boolean, title: string, body: string) {
  if (canWriteEscapes && isKitty()) {
    process.stdout.write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
    process.stdout.write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
    return;
  }
  const terminalNotifier = process.env.PI_NOTIFY_TERMINAL_NOTIFIER;
  if (terminalNotifier) {
    await pi.exec(terminalNotifier, ["-title", title, "-message", body], { timeout: 5000 });
    return;
  }
  if (canWriteEscapes) process.stdout.write(`\x1b]777;notify;${title};${body}\x07`);
}

export default function waitingNotify(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  const notified = new Map<string, number>();

  pi.events.on(PIBARM_ATTENTION_CHANNEL, (value) => {
    const event = value as PibarmAttentionEvent;
    if (event?.version !== 1 || !ctx) return;
    const canWriteEscapes = ctx.mode === "tui" && process.stdout.isTTY === true;
    if (!canWriteEscapes && !process.env.PI_NOTIFY_TERMINAL_NOTIFIER) return;
    const now = Date.now();
    if (now - (notified.get(event.id) ?? 0) < cooldownMs(process.env.PI_NOTIFY_COOLDOWN_SECONDS)) return;
    notified.set(event.id, now);
    void nativeNotify(pi, canWriteEscapes, sanitizeOscField(event.title), sanitizeOscField(event.body)).catch(
      () => undefined,
    );
  });

  pi.on("tool_execution_start", (event) => {
    if (!QUESTION_TOOLS.has(event.toolName)) return;
    emitAttention(pi, {
      id: `question:${event.toolCallId}`,
      kind: "question",
      title: "Pi is waiting",
      body:
        process.env.PI_NOTIFY_INCLUDE_QUESTION === "1"
          ? `${event.toolName}: ${JSON.stringify(event.args)}`
          : "A question is waiting for your input.",
    });
  });

  pi.on("session_start", (_event, current) => {
    ctx = current;
    notified.clear();
  });
  pi.on("session_shutdown", () => {
    ctx = undefined;
    notified.clear();
  });
}
