import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import watchAgentExtension, {
  buildWatcherScript,
  DEFAULT_WATCHER_MAX_AGE_SECONDS,
  defaultWatchCommand,
  normalizeWatcherFeedback,
  watcherKey,
  watcherMaxIterations,
  watcherPiArgs,
  watcherPrompt,
  type WatcherScriptOptions,
} from "../extensions/watch-agent.js";

async function makeScript(overrides: Partial<WatcherScriptOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pibarm-watch-"));
  const options: WatcherScriptOptions = {
    name: "test",
    dir,
    logPath: join(dir, "watch.log"),
    stopPath: join(dir, "stop"),
    statusPath: join(dir, "status"),
    feedbackDir: join(dir, "feedback"),
    watchCommand: "echo hello",
    piCommand: "echo [fake-agent-run]",
    intervalSeconds: 15,
    maxIterations: 1,
    ...overrides,
  };
  const scriptPath = join(dir, "watch.sh");
  await mkdir(options.feedbackDir);
  await writeFile(scriptPath, buildWatcherScript(options), { encoding: "utf8", mode: 0o700 });
  return { dir, options, scriptPath };
}

describe("watcherPiArgs", () => {
  test("loads only the package copy that launched the watcher", () => {
    expect(watcherPiArgs("/worktree/pibarm", "/tmp/prompt.md", "provider/model", ["bash", "github_pr_status"])).toEqual(
      [
        "pi",
        "-p",
        "--no-session",
        "--no-extensions",
        "--extension",
        "/worktree/pibarm",
        "--model",
        "provider/model",
        "--tools",
        "bash,github_pr_status",
        "@/tmp/prompt.md",
      ],
    );
  });
});

describe("PR target grounding", () => {
  test("pins the prompt to the watched PR", () => {
    expect(watcherPrompt("Monitor it", "Report changes", "gh pr view 115", "115")).toContain(
      "This watcher targets PR #115. Never mention a different PR number",
    );
  });

  test("discards feedback that names a different PR", () => {
    expect(normalizeWatcherFeedback("PR #116 is healthy", "115")).toBe(
      "Watcher analysis referenced a different pull request and was discarded. This watcher targets PR #115.",
    );
    expect(normalizeWatcherFeedback("PR #115 is healthy", "115")).toBe("PR #115 is healthy");
    expect(normalizeWatcherFeedback("custom command changed", undefined)).toBe("custom command changed");
  });
});

describe("watcher extension lifecycle", () => {
  test("owns one polling timer and clears it across replacement and shutdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-watch-lifecycle-"));
    const hooks = new Map<string, any>();
    const intervals: Array<{ unref(): void }> = [];
    const cleared: unknown[] = [];
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    (globalThis as any).setInterval = () => {
      const handle = { unref() {} };
      intervals.push(handle);
      return handle;
    };
    (globalThis as any).clearInterval = (handle: unknown) => void cleared.push(handle);
    try {
      watchAgentExtension({
        events: { on() {} },
        registerCommand() {},
        registerTool() {},
        on(name: string, handler: any) {
          hooks.set(name, handler);
        },
        exec: async () => ({ code: 0, stdout: root, stderr: "" }),
      } as never);
      const ctx = { cwd: root };

      await hooks.get("session_start")({}, ctx);
      await hooks.get("session_start")({}, ctx);
      await hooks.get("session_shutdown")();

      expect(intervals).toHaveLength(2);
      expect(cleared).toEqual(intervals);
    } finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });
});

describe("watcher bounds", () => {
  test("uses a seven-day default while honoring positive explicit iteration limits", () => {
    expect(watcherMaxIterations(300)).toBe(DEFAULT_WATCHER_MAX_AGE_SECONDS / 300);
    expect(watcherMaxIterations(300, 12)).toBe(12);
    expect(watcherMaxIterations(300, 0)).toBe(DEFAULT_WATCHER_MAX_AGE_SECONDS / 300);
  });

  test("canonicalizes equivalent GitHub PR targets", () => {
    const remote = "git@github.com:leemeichin/pibarm.git";
    expect(watcherKey("12", "ignored", remote)).toBe("pr:leemeichin/pibarm#12");
    expect(watcherKey("https://github.com/leemeichin/pibarm/pull/12", "ignored", remote)).toBe(
      "pr:leemeichin/pibarm#12",
    );
  });
});

describe("buildWatcherScript", () => {
  test("falls back across sha256sum/shasum/cksum instead of requiring shasum", () => {
    const script = buildWatcherScript({
      name: "t",
      dir: "/d",
      logPath: "/d/l",
      stopPath: "/d/s",
      statusPath: "/d/st",
      feedbackDir: "/d/feedback",
      watchCommand: "true",
      piCommand: "true",
      intervalSeconds: 15,
      maxIterations: 1,
    });
    expect(script).toContain("command -v sha256sum");
    expect(script).toContain("command -v shasum");
    expect(script).toContain("cksum");
    expect(script).toContain("hashing output failed");
  });

  test("detects a change, runs the agent command, and records completion status", async () => {
    // Regression: on Linux (no shasum) the watcher hashed to "" forever and
    // never fired. This runs the real script end to end.
    const { options, scriptPath } = await makeScript();
    const result = spawnSync("bash", [scriptPath], { encoding: "utf8", timeout: 20000 });
    expect(result.status).toBe(0);
    const log = await readFile(options.logPath, "utf8");
    expect(log).toContain("change detected iteration 1");
    expect(log).toContain("[fake-agent-run]");
    const feedback = await readFile(join(options.feedbackDir, "000001.md"), "utf8");
    expect(feedback).toContain("[fake-agent-run]");
    const status = await readFile(options.statusPath, "utf8");
    expect(status.trim()).toBe("max iterations reached");
  });

  test("honors the stop file and records stopped status", async () => {
    const { options, scriptPath } = await makeScript({ maxIterations: 5 });
    await writeFile(options.stopPath, "stop\n", "utf8");
    const result = spawnSync("bash", [scriptPath], { encoding: "utf8", timeout: 20000 });
    expect(result.status).toBe(0);
    const status = await readFile(options.statusPath, "utf8");
    expect(status.trim()).toBe("stopped");
    const log = await readFile(options.logPath, "utf8");
    expect(log).not.toContain("change detected");
  });

  test("does not spend a model call on a failed watch command", async () => {
    const { dir, options, scriptPath } = await makeScript({
      watchCommand: "echo unavailable >&2; exit 1",
      piCommand: "touch agent-ran",
    });
    const result = spawnSync("bash", [scriptPath], { cwd: dir, encoding: "utf8", timeout: 20000 });
    expect(result.status).toBe(0);
    expect(await Bun.file(join(dir, "agent-ran")).exists()).toBeFalse();
    expect(await readFile(options.statusPath, "utf8")).toContain("max iterations reached");
    expect(await readFile(options.logPath, "utf8")).toContain("watch command failed");
  });

  test("stops a PR watcher after reporting a terminal state", async () => {
    const { options, scriptPath } = await makeScript({
      watchCommand: `printf '%s\\n' '{"state":"MERGED"}'`,
      maxIterations: 5,
      stopOnTerminalPr: true,
    });
    const result = spawnSync("bash", [scriptPath], { encoding: "utf8", timeout: 20000 });
    expect(result.status).toBe(0);
    expect(await readFile(options.statusPath, "utf8")).toContain("pull request reached terminal state");
    expect(buildWatcherScript(options)).toContain("agent timed out after 600s");
  });
});

describe("defaultWatchCommand", () => {
  test("uses GitHub PR status for GitHub remotes", () => {
    expect(defaultWatchCommand("12", "git@github.com:org/repo.git")).toContain("gh pr view '12'");
  });

  test("falls back to SourceHut builds for SourceHut remotes", () => {
    expect(defaultWatchCommand(undefined, "git@git.sr.ht:~user/repo")).toBe("hut builds list --count 10");
  });

  test("requires an explicit command for unsupported forges", () => {
    expect(defaultWatchCommand(undefined, "https://example.com/repo.git")).toBeUndefined();
  });
});
