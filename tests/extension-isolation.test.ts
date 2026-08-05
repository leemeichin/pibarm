import { describe, expect, test } from "bun:test";
import agentPresets from "../extensions/agent-presets.js";
import agentRunner from "../extensions/agent-runner.js";
import arKid from "../extensions/ar-kid.js";
import codeIntel from "../extensions/code-intel.js";
import forge from "../extensions/forge.js";
import githubStack from "../extensions/github-stack.js";
import marionette from "../extensions/marionette.js";
import mcporter from "../extensions/mcporter.js";
import obsidian from "../extensions/obsidian.js";
import permissionGate from "../extensions/permission-gate.js";
import pibarmSettings from "../extensions/pibarm-settings.js";
import planWorktree from "../extensions/plan-worktree.js";
import promptContext from "../extensions/prompt-context.js";
import question from "../extensions/question.js";
import repoStatus from "../extensions/repo-status.js";
import review from "../extensions/review.js";
import taskEvents from "../extensions/task-events.js";
import todoList from "../extensions/todo-list.js";
import toolSearch from "../extensions/tool-search.js";
import usageLimitStatus from "../extensions/usage-limit-status.js";
import waitingNotify from "../extensions/waiting-notify.js";
import watchAgent from "../extensions/watch-agent.js";

const extensions = {
  agentPresets,
  agentRunner,
  arKid,
  codeIntel,
  forge,
  githubStack,
  marionette,
  mcporter,
  obsidian,
  permissionGate,
  pibarmSettings,
  planWorktree,
  promptContext,
  question,
  repoStatus,
  review,
  taskEvents,
  todoList,
  toolSearch,
  usageLimitStatus,
  waitingNotify,
  watchAgent,
};

function isolatedApi() {
  return new Proxy(
    {
      events: { on() {}, emit() {} },
      getActiveTools: () => [],
    },
    {
      get(target, key) {
        return Reflect.get(target, key) ?? (() => {});
      },
    },
  );
}

describe("optional extension isolation", () => {
  for (const [name, extension] of Object.entries(extensions)) {
    test(`${name} loads without peer extensions`, () => {
      expect(() => extension(isolatedApi() as never)).not.toThrow();
    });
  }
});
