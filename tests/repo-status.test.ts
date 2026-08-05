import { describe, expect, test } from "bun:test";
import repoStatusExtension, { firstJiraTicket, stackLabel } from "../extensions/repo-status.js";

describe("repo status lifecycle", () => {
  test("removes its footer on session shutdown", () => {
    const hooks = new Map<string, any>();
    const footers: unknown[] = [];
    repoStatusExtension({
      registerTool() {},
      registerCommand() {},
      on(name: string, handler: any) {
        hooks.set(name, handler);
      },
      exec: async () => ({ code: 1, stdout: "", stderr: "unavailable" }),
    } as never);
    const ctx = { ui: { setFooter: (value: unknown) => void footers.push(value) } };

    hooks.get("session_start")({}, ctx);
    hooks.get("session_shutdown")();

    expect(typeof footers[0]).toBe("function");
    expect(footers.at(-1)).toBeUndefined();
  });
});

describe("stackLabel", () => {
  test("shows a layered Nerd Font icon and the PR position", () => {
    expect(stackLabel({ position: 2, size: 4 })).toBe("󰽘 2/4");
    expect(stackLabel({ position: 0, size: 4 })).toBeUndefined();
  });
});

describe("firstJiraTicket", () => {
  test("finds real Jira keys in branch names and commit text", () => {
    expect(firstJiraTicket("feature/PROJ-123-add-caching")).toBe("PROJ-123");
    expect(firstJiraTicket("Fix login\n\nRelates to ABC-9")).toBe("ABC-9");
  });

  test("ignores technical acronyms that look like ticket keys", () => {
    // Regression: the footer displayed "UTF-8" as the Jira ticket.
    expect(firstJiraTicket("Normalize UTF-8 handling")).toBeUndefined();
    expect(firstJiraTicket("Use SHA-256 for hashing")).toBeUndefined();
    expect(firstJiraTicket("Dates are ISO-8601 now")).toBeUndefined();
  });

  test("skips acronyms but still finds a later real key", () => {
    expect(firstJiraTicket("SHA-256 change for PLAT-42")).toBe("PLAT-42");
  });
});
