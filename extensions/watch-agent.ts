import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { selectAgentModelRef } from "../lib/current-model.js";
import {
  collectDelegationContext,
  emitTaskEvent,
  isPibarmWatchRequest,
  PIBARM_WATCH_REQUEST_CHANNEL,
} from "../lib/pibarm-events.js";
import { clipTail } from "../lib/tool-output.js";

const WATCH_AGENT_PARAMS = Type.Object({
  action: Type.Optional(
    StringEnum(["start", "stop", "list"] as const, {
      description: "Start, stop, or list watcher agents. Defaults to start.",
    }),
  ),
  name: Type.Optional(Type.String({ description: "Short watcher name. Defaults to pr-watch or watch." })),
  task: Type.Optional(
    Type.String({ description: "What the watcher should do when observed state changes. Alias/legacy form of goal." }),
  ),
  goal: Type.Optional(
    Type.String({
      description: "Claude Code-style goal: the outcome the watcher should work toward when changes are observed.",
    }),
  ),
  loop: Type.Optional(
    Type.String({ description: "Claude Code-style loop: recurring instructions for each poll/change cycle." }),
  ),
  pr: Type.Optional(
    Type.String({
      description: "PR number or URL to watch. Uses forge-native PR/CI status when watchCommand is omitted.",
    }),
  ),
  watchCommand: Type.Optional(Type.String({ description: "Shell command whose output is polled for changes" })),
  intervalSeconds: Type.Optional(Type.Number({ description: "Poll interval. Defaults to 300 seconds." })),
  maxIterations: Type.Optional(Type.Number({ description: "Optional maximum polling iterations before stopping" })),
  model: Type.Optional(
    Type.String({ description: "Optional pi model pattern. Defaults to current/heuristic model selection." }),
  ),
  tools: Type.Optional(
    Type.Array(Type.String(), { description: "Optional tool allowlist for watcher pi invocations" }),
  ),
});

type WatchParams = {
  action?: "start" | "stop" | "list";
  name?: string;
  task?: string;
  goal?: string;
  loop?: string;
  pr?: string;
  watchCommand?: string;
  intervalSeconds?: number;
  maxIterations?: number;
  model?: string;
  tools?: string[];
};

type Watcher = {
  name: string;
  key?: string;
  pr?: string;
  pid: number;
  dir: string;
  logPath: string;
  stopPath: string;
  statusPath: string;
  feedbackDir: string;
  taskId: string;
  model?: string;
  startedAt: number;
};

const watchers = new Map<string, Watcher>();

export const DEFAULT_WATCHER_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_WATCH_AGENT_TIMEOUT_SECONDS = 10 * 60;
const WATCHER_ARTIFACT_RETENTION_MS = 24 * 60 * 60 * 1000;

export function watcherMaxIterations(intervalSeconds: number, requested?: number) {
  if (requested !== undefined && requested > 0) return Math.floor(requested);
  return Math.ceil(DEFAULT_WATCHER_MAX_AGE_SECONDS / Math.max(15, Math.floor(intervalSeconds)));
}

function githubRepo(value: string) {
  return value.match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?(?:$|\/)/i)?.[1]?.toLowerCase();
}

export function watcherKey(pr: string | undefined, watchCommand: string, remote: string) {
  if (!pr) return `command:${watchCommand.trim()}`;
  const url = pr.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/i);
  if (url) return `pr:${url[1]!.toLowerCase()}#${url[2]}`;
  if (/^\d+$/.test(pr.trim())) return `pr:${githubRepo(remote) ?? "local"}#${pr.trim()}`;
  return `pr:${pr.trim().toLowerCase()}`;
}

export function watcherPrNumber(target: string | undefined) {
  if (!target) return;
  if (/^\d+$/.test(target.trim())) return target.trim();
  return target.match(/(?:\/pull\/|#)(\d+)(?:\/|$)/i)?.[1];
}

export function normalizeWatcherFeedback(content: string, target: string | undefined) {
  const expected = watcherPrNumber(target);
  if (!expected) return content;
  const references = [...content.matchAll(/\bPR\s*#?\s*(\d+)\b/gi)];
  return references.some((match) => match[1] !== expected)
    ? `Watcher analysis referenced a different pull request and was discarded. This watcher targets PR #${expected}.`
    : content;
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "watch"
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function modelLabel(model: string | undefined) {
  return (
    model
      ?.split("/")
      .pop()
      ?.replace(/^claude-/, "") ?? "default"
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gitRoot(pi: ExtensionAPI, cwd: string) {
  const result = await pi.exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 10000 });
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : cwd;
}

async function forgeHint(pi: ExtensionAPI, cwd: string) {
  try {
    const configured = JSON.parse(await readFile(join(cwd, CONFIG_DIR_NAME, "forge.json"), "utf8"));
    if (configured.forge === "github" || configured.forge === "sourcehut") return configured.forge;
  } catch {
    // Fall back to the origin remote.
  }
  const result = await pi.exec("git", ["-C", cwd, "remote", "get-url", "origin"], { timeout: 10000 });
  return result.code === 0 ? result.stdout.trim() : "";
}

export function defaultWatchCommand(pr: string | undefined, forge: string) {
  if (forge === "github" || /github\.com[:/]/i.test(forge) || /^https:\/\/github\.com\//i.test(pr ?? "")) {
    const selector = pr ? ` ${shellQuote(pr)}` : "";
    return `gh pr view${selector} --json number,title,state,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup,comments,reviews`;
  }
  if (forge === "sourcehut" || /git\.sr\.ht[:/]/i.test(forge) || /sr\.ht/i.test(forge))
    return "hut builds list --count 10";
  return undefined;
}

export function watcherPrompt(goal: string, loop: string, watchCommand: string, pr?: string) {
  const number = watcherPrNumber(pr);
  const target = number
    ? `\n\nAuthoritative target:\nThis watcher targets PR #${number}. Never mention a different PR number; use the number in the observed JSON as authoritative.`
    : "";
  return `You are a watcher sibling agent. A parent Pi session is still active, but you are responsible for monitoring external state and responding only when useful.\n\nGoal:\n${goal}\n\nLoop:\n${loop}\n\nObserved state comes from this command:\n${watchCommand}${target}\n\nWhen observed state changes, run the loop instructions against the latest state and take the smallest appropriate action toward the goal. If this is a pull request watcher, look for new review comments, failed checks, or requested changes. Respond via available tools/CLI only when the goal/loop explicitly allows it; otherwise summarize what changed in your log.`;
}

export function watcherPiArgs(packageRoot: string, promptPath: string, model?: string, tools?: string[]) {
  const args = ["pi", "-p", "--no-session", "--no-extensions", "--extension", packageRoot];
  if (model) args.push("--model", model);
  if (tools?.length) args.push("--tools", tools.join(","));
  args.push(`@${promptPath}`);
  return args;
}

export interface WatcherScriptOptions {
  name: string;
  dir: string;
  logPath: string;
  stopPath: string;
  statusPath: string;
  feedbackDir: string;
  watchCommand: string;
  piCommand: string;
  intervalSeconds: number;
  maxIterations: number;
  agentTimeoutSeconds?: number;
  stopOnTerminalPr?: boolean;
}

export function buildWatcherScript(options: WatcherScriptOptions): string {
  const {
    name,
    dir,
    logPath,
    stopPath,
    statusPath,
    feedbackDir,
    watchCommand,
    piCommand,
    intervalSeconds,
    maxIterations,
    agentTimeoutSeconds = DEFAULT_WATCH_AGENT_TIMEOUT_SECONDS,
    stopOnTerminalPr = false,
  } = options;
  return `#!/usr/bin/env bash
set -u
# Pick an available hasher: shasum is a macOS default, sha256sum the Linux
# one; cksum is POSIX. An empty hash must abort loudly, never loop silently.
if command -v sha256sum >/dev/null 2>&1; then
  hash_output() { sha256sum; }
elif command -v shasum >/dev/null 2>&1; then
  hash_output() { shasum -a 256; }
else
  hash_output() { cksum; }
fi
last_hash=""
iteration=0
reason="stopped"
agent_pid=""
watchdog_pid=""
stop_agent() {
  if [ -n "$watchdog_pid" ]; then
    kill "$watchdog_pid" >/dev/null 2>&1 || true
    wait "$watchdog_pid" 2>/dev/null || true
  fi
  if [ -n "$agent_pid" ]; then
    pkill -TERM -P "$agent_pid" >/dev/null 2>&1 || true
    kill -TERM "$agent_pid" >/dev/null 2>&1 || true
    sleep 1
    pkill -KILL -P "$agent_pid" >/dev/null 2>&1 || true
    kill -KILL "$agent_pid" >/dev/null 2>&1 || true
    wait "$agent_pid" 2>/dev/null || true
  fi
}
finish() {
  stop_agent
  printf '%s\\n' "$reason" > ${shellQuote(statusPath)}
  printf '\\n[watcher ${name} stopped: %s]\\n' "$reason" >> ${shellQuote(logPath)}
}
trap finish EXIT
trap 'reason="stopped"; exit 143' HUP INT TERM
printf '[watcher ${name} started]\\nlog: ${logPath}\\ncommand: %s\\n' ${shellQuote(watchCommand)} >> ${shellQuote(logPath)}
while [ ! -f ${shellQuote(stopPath)} ]; do
  iteration=$((iteration + 1))
  output="$(${watchCommand} 2>&1)"
  watch_status=$?
  if [ "$watch_status" -ne 0 ]; then
    printf '\\n[watcher ${name} watch command failed iteration %s, exit %s]\\n%s\\n' "$iteration" "$watch_status" "$output" >> ${shellQuote(logPath)}
  else
    hash="$(printf '%s' "$output" | hash_output | awk '{print $1}')"
    if [ -z "$hash" ]; then
      reason="error: hashing output failed"
      printf '\\n[watcher ${name} error: hashing output failed; stopping]\\n' >> ${shellQuote(logPath)}
      break
    fi
    if [ "$hash" != "$last_hash" ]; then
      last_hash="$hash"
      observation=${shellQuote(join(dir, "observation.md"))}
      {
        printf '# Watcher observation: ${name}\\n\\n'
        printf 'Iteration: %s\\n\\n' "$iteration"
        printf '## Watch command\\n\\n%s\\n\\n' ${shellQuote(watchCommand)}
        printf '## Output\\n\\n\`\`\`text\\n%s\\n\`\`\`\\n' "$output"
      } > "$observation"
      {
        printf '\\n[watcher ${name} change detected iteration %s]\\n' "$iteration"
        printf '%s\\n' "$output"
        printf '\\n[watcher ${name} agent run]\\n'
      } >> ${shellQuote(logPath)}
      feedback_tmp=${shellQuote(join(feedbackDir, ".pending"))}."$iteration"."$$"
      ${piCommand} "@$observation" > "$feedback_tmp" 2>&1 &
      agent_pid=$!
      (
        sleep ${Math.max(1, Math.floor(agentTimeoutSeconds))}
        if kill -0 "$agent_pid" >/dev/null 2>&1; then
          printf '\\n[watcher ${name} agent timed out after ${Math.max(1, Math.floor(agentTimeoutSeconds))}s]\\n' >> "$feedback_tmp"
          pkill -TERM -P "$agent_pid" >/dev/null 2>&1 || true
          kill -TERM "$agent_pid" >/dev/null 2>&1 || true
          sleep 5
          pkill -KILL -P "$agent_pid" >/dev/null 2>&1 || true
          kill -KILL "$agent_pid" >/dev/null 2>&1 || true
        fi
      ) &
      watchdog_pid=$!
      wait "$agent_pid"
      agent_status=$?
      kill "$watchdog_pid" >/dev/null 2>&1 || true
      wait "$watchdog_pid" 2>/dev/null || true
      agent_pid=""
      watchdog_pid=""
      if [ "$agent_status" -ne 0 ]; then
        printf '\\n[watcher ${name} agent exited %s]\\n' "$agent_status" >> "$feedback_tmp"
      fi
      cat "$feedback_tmp" >> ${shellQuote(logPath)}
      mv "$feedback_tmp" ${shellQuote(feedbackDir)}/"$(printf '%06d.md' "$iteration")"
      if [ ${stopOnTerminalPr ? 1 : 0} -eq 1 ] && printf '%s' "$output" | grep -Eq '"state":"(MERGED|CLOSED)"'; then
        reason="pull request reached terminal state"
        break
      fi
    fi
  fi
  if [ "$iteration" -ge ${Math.max(1, Math.floor(maxIterations))} ]; then
    reason="max iterations reached"
    break
  fi
  sleep ${Math.max(15, Math.floor(intervalSeconds))}
done
`;
}

function trackWatcher(pi: ExtensionAPI, watcher: Watcher, detail?: string) {
  watchers.set(watcher.name, watcher);
  emitTaskEvent(pi, {
    operation: "upsert",
    task: {
      id: watcher.taskId,
      kind: "watcher",
      label: `watch ${watcher.name}`,
      status: "running",
      session: modelLabel(watcher.model),
      detail,
    },
  });
}

async function startWatcher(pi: ExtensionAPI, ctx: ExtensionContext, params: WatchParams) {
  const forge = await forgeHint(pi, ctx.cwd);
  const watchCommand = params.watchCommand ?? defaultWatchCommand(params.pr, forge);
  if (!watchCommand) throw new Error("Could not detect a supported forge; provide watchCommand for this CI provider.");
  const name = slug(params.name ?? (params.pr ? `pr-${params.pr}` : "watch"));
  const key = watcherKey(params.pr, watchCommand, forge);
  await sweepWatchers(pi);
  const equivalent = Array.from(watchers.values()).find((watcher) => watcher.key === key);
  if (equivalent)
    return {
      name: equivalent.name,
      pid: equivalent.pid,
      dir: equivalent.dir,
      logPath: equivalent.logPath,
      stopPath: equivalent.stopPath,
      reused: true,
    };
  if (watchers.has(name)) throw new Error(`Watcher name already in use for a different target: ${name}`);

  const goal =
    params.goal ??
    params.task ??
    (params.pr
      ? `Watch PR ${params.pr} for review comments, failed checks, and requested changes. If safe and clearly requested, respond or update the PR; otherwise log a concise summary.`
      : "Watch for changes and respond if action is needed.");
  const loop =
    params.loop ??
    (params.pr
      ? "Poll the PR state. On each change, inspect reviews, comments, reviewDecision, and statusCheckRollup. Identify only new/actionable changes since the previous observation."
      : "Poll the watched state. On each change, inspect the latest output and decide whether action is needed.");
  const root = await gitRoot(pi, ctx.cwd);
  const startedAt = Date.now();
  const dir = join(root, CONFIG_DIR_NAME, "watchers", `${name}-${startedAt}`);
  await mkdir(dir, { recursive: true });
  const logPath = join(dir, "watch.log");
  const stopPath = join(dir, "stop");
  const statusPath = join(dir, "status");
  const feedbackDir = join(dir, "feedback");
  const scriptPath = join(dir, "watch.sh");
  const promptPath = join(dir, "prompt.md");
  const delegated = collectDelegationContext(pi, {
    kind: "watcher",
    prompt: watcherPrompt(goal, loop, watchCommand, params.pr),
    cwd: ctx.cwd,
  });
  const modelSelection = selectAgentModelRef(ctx, params.model, delegated.prompt);
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const piArgs = watcherPiArgs(packageRoot, promptPath, modelSelection.model, params.tools);
  const intervalSeconds = Math.max(15, Math.floor(params.intervalSeconds ?? 300));

  await mkdir(feedbackDir, { recursive: true });
  await writeFile(promptPath, delegated.prompt, "utf8");
  const script = buildWatcherScript({
    name,
    dir,
    logPath,
    stopPath,
    statusPath,
    feedbackDir,
    watchCommand,
    piCommand: piArgs.map(shellQuote).join(" "),
    intervalSeconds,
    maxIterations: watcherMaxIterations(intervalSeconds, params.maxIterations),
    stopOnTerminalPr: Boolean(params.pr),
  });
  await writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });
  const result = await pi.exec(
    "bash",
    ["-lc", `cd ${shellQuote(delegated.cwd)}; nohup bash ${shellQuote(scriptPath)} >/dev/null 2>&1 & echo $!`],
    { timeout: 10000 },
  );
  const pid = Number(result.stdout.trim().split(/\s+/).pop());
  if (!Number.isFinite(pid) || pid <= 0) throw new Error(result.stderr || result.stdout || "failed to start watcher");

  const watcher: Watcher = {
    name,
    key,
    pr: params.pr,
    pid,
    dir,
    logPath,
    stopPath,
    statusPath,
    feedbackDir,
    taskId: `watch:${name}`,
    model: modelSelection.model,
    startedAt,
  };
  // Persist metadata so a restarted/reloaded session can re-adopt the
  // still-running loop instead of orphaning it.
  await writeFile(join(dir, "meta.json"), `${JSON.stringify(watcher, null, 2)}\n`, "utf8");
  trackWatcher(pi, watcher, params.pr ? `PR ${params.pr}` : undefined);
  return { name, pid, dir, logPath, stopPath, modelSelection, reused: false };
}

async function terminateWatcher(pi: ExtensionAPI, watcher: Watcher) {
  await writeFile(watcher.stopPath, "stop\n", "utf8").catch(() => undefined);
  // Kill direct children first so an in-flight Pi run cannot outlive its loop.
  await pi
    .exec("bash", ["-lc", `pkill -P ${watcher.pid} >/dev/null 2>&1; kill ${watcher.pid} >/dev/null 2>&1 || true`], {
      timeout: 5000,
    })
    .catch(() => undefined);
}

async function stopWatcher(pi: ExtensionAPI, _ctx: ExtensionContext, name: string | undefined) {
  const targetName = name ? slug(name) : undefined;
  const targets = targetName
    ? ([watchers.get(targetName)].filter(Boolean) as Watcher[])
    : Array.from(watchers.values());
  if (!targets.length) return "No matching watchers.";
  for (const watcher of targets) {
    await terminateWatcher(pi, watcher);
    emitTaskEvent(pi, {
      operation: "upsert",
      task: {
        id: watcher.taskId,
        kind: "watcher",
        label: `watch ${watcher.name}`,
        status: "done",
        session: modelLabel(watcher.model),
        detail: "stopped",
      },
    });
    watchers.delete(watcher.name);
  }
  return `Stopped ${targets.map((watcher) => watcher.name).join(", ")}.`;
}

async function readStatus(watcher: Watcher): Promise<string | undefined> {
  try {
    const status = (await readFile(watcher.statusPath, "utf8")).trim();
    return status || "stopped";
  } catch {
    return undefined;
  }
}

async function feedbackEntries(watcher: Watcher) {
  return (await readdir(watcher.feedbackDir).catch(() => [])).filter((entry) => entry.endsWith(".md")).sort();
}

async function drainFeedback(pi: ExtensionAPI, watcher: Watcher) {
  for (const entry of await feedbackEntries(watcher)) {
    const path = join(watcher.feedbackDir, entry);
    try {
      const raw = clipTail((await readFile(path, "utf8")).trim()) || "(watcher produced no output)";
      const number = watcherPrNumber(watcher.pr ?? watcher.key);
      const content = normalizeWatcherFeedback(raw, watcher.pr ?? watcher.key);
      pi.sendMessage(
        {
          customType: "watch-agent-update",
          content: `Watcher ${watcher.name}${number ? ` for PR #${number}` : ""} detected a change:\n\n${content}`,
          display: true,
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
      await rm(path);
    } catch {
      // Keep unread feedback for the next poll.
    }
  }
}

async function drainWatcherFeedback(pi: ExtensionAPI) {
  for (const watcher of watchers.values()) await drainFeedback(pi, watcher);
}

async function pruneWatcherArtifacts(watcher: Watcher, force = false) {
  if ((await feedbackEntries(watcher)).length) return;
  if (force || Date.now() - watcher.startedAt >= WATCHER_ARTIFACT_RETENTION_MS)
    await rm(watcher.dir, { recursive: true, force: true });
}

async function sweepWatchers(pi: ExtensionAPI) {
  for (const watcher of Array.from(watchers.values())) {
    const status = await readStatus(watcher);
    const failed = status?.startsWith("error") || (!status && !isPidAlive(watcher.pid));
    if (!status && !failed) continue;
    emitTaskEvent(pi, {
      operation: "upsert",
      task: {
        id: watcher.taskId,
        kind: "watcher",
        label: `watch ${watcher.name}`,
        status: failed ? "failed" : "done",
        session: modelLabel(watcher.model),
        detail: status ?? "process died",
      },
    });
    watchers.delete(watcher.name);
    await pruneWatcherArtifacts(watcher);
  }
}

async function adoptWatchers(pi: ExtensionAPI, ctx: ExtensionContext) {
  const root = await gitRoot(pi, ctx.cwd);
  const base = join(root, CONFIG_DIR_NAME, "watchers");
  const metas: Watcher[] = [];
  for (const entry of await readdir(base).catch(() => [])) {
    try {
      const meta = JSON.parse(await readFile(join(base, entry, "meta.json"), "utf8")) as Watcher;
      if (!meta?.name || !meta.pid) continue;
      meta.feedbackDir ??= join(meta.dir, "feedback");
      meta.key ??= `name:${meta.name}`;
      metas.push(meta);
    } catch {
      // Ignore directories without readable metadata.
    }
  }

  for (const meta of metas.sort((a, b) => b.startedAt - a.startedAt)) {
    const alive = isPidAlive(meta.pid);
    const finished = await readStatus(meta);
    const expired = Date.now() - meta.startedAt >= DEFAULT_WATCHER_MAX_AGE_SECONDS * 1000;
    const duplicate = watchers.has(meta.name) || Array.from(watchers.values()).some((item) => item.key === meta.key);
    if (expired || duplicate) {
      if (alive) await terminateWatcher(pi, meta);
      await drainFeedback(pi, meta);
      await pruneWatcherArtifacts(meta, true);
      continue;
    }
    if (finished || !alive) {
      if ((await feedbackEntries(meta)).length) trackWatcher(pi, meta, "finishing");
      else await pruneWatcherArtifacts(meta);
      continue;
    }
    trackWatcher(pi, meta, "adopted");
  }
}

async function listWatchers() {
  const rows = await Promise.all(
    Array.from(watchers.values()).map(async (watcher) => {
      const status = (await readStatus(watcher)) ?? (isPidAlive(watcher.pid) ? "running" : "not running");
      return `${watcher.name}: ${status} pid ${watcher.pid} log ${watcher.logPath}`;
    }),
  );
  return rows.length ? rows.join("\n") : "No watchers.";
}

export default function watchAgentExtension(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      await drainWatcherFeedback(pi);
      await sweepWatchers(pi);
    } finally {
      polling = false;
    }
  }

  pi.events.on(PIBARM_WATCH_REQUEST_CHANNEL, async (value) => {
    if (!ctx || !isPibarmWatchRequest(value)) return;
    const current = ctx;
    try {
      const watcher = await startWatcher(pi, current, {
        pr: value.pr,
        name: value.name,
        goal: value.goal,
        loop: value.loop,
      });
      if (!watcher.reused && current.hasUI)
        current.ui.notify(`Watcher started for ${value.pr} (${value.source}).`, "info");
    } catch (error) {
      current.ui.notify(`Could not watch ${value.pr}: ${(error as Error).message}`, "error");
    }
  });

  pi.registerCommand("watchers", {
    description: "List active watcher sibling agents",
    handler: async (_args, ctx) => ctx.ui.notify(await listWatchers(), "info"),
  });

  pi.registerCommand("watcher-stop", {
    description: "Stop watcher sibling agents: /watcher-stop [name]",
    handler: async (args, ctx) => ctx.ui.notify(await stopWatcher(pi, ctx, args.trim() || undefined), "info"),
  });

  pi.on("session_start", async (_event, current) => {
    ctx = current;
    if (pollTimer) clearInterval(pollTimer);
    await adoptWatchers(pi, current);
    await poll();
    pollTimer = setInterval(() => void poll().catch(() => undefined), 1000);
    pollTimer.unref();
  });

  pi.on("session_tree", (_event, current) => {
    ctx = current;
  });

  pi.on("turn_end", async () => poll());

  pi.on("session_shutdown", async () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    ctx = undefined;
  });

  pi.registerTool({
    name: "watch_agent",
    label: "Watch Agent",
    description: "Start, stop, or list a sibling watcher agent that polls external state and runs pi when it changes.",
    parameters: WATCH_AGENT_PARAMS,
    async execute(_id, params, _signal, _update, ctx) {
      const action = params.action ?? "start";
      if (action === "list")
        return {
          content: [{ type: "text", text: await listWatchers() }],
          details: { watchers: Array.from(watchers.values()) },
        };
      if (action === "stop")
        return {
          content: [{ type: "text", text: await stopWatcher(pi, ctx, params.name) }],
          details: { watchers: Array.from(watchers.values()) },
        };
      const watcher = await startWatcher(pi, ctx, params);
      return {
        content: [
          {
            type: "text",
            text: `${watcher.reused ? "Watcher already running" : "Watcher started"}: ${watcher.name}\nPID: ${watcher.pid}\nLog: ${watcher.logPath}`,
          },
        ],
        details: watcher,
      };
    },
  });
}
