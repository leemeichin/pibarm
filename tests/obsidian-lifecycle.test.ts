import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import obsidianExtension from "../extensions/obsidian.js";

describe("Obsidian lifecycle", () => {
  test("clears its pending export timer on shutdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "pibarm-obsidian-lifecycle-"));
    await mkdir(join(root, ".pi"));
    await writeFile(
      join(root, ".pi", "settings.json"),
      JSON.stringify({ pibarm: { obsidian: { vault: root, autoSync: true, debounceMs: 250 } } }),
    );
    const hooks = new Map<string, any>();
    const timers: Array<{ unref(): void }> = [];
    const cleared: unknown[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    (globalThis as any).setTimeout = () => {
      const timer = { unref() {} };
      timers.push(timer);
      return timer;
    };
    (globalThis as any).clearTimeout = (timer: unknown) => void cleared.push(timer);
    try {
      obsidianExtension({
        registerCommand() {},
        on(name: string, handler: any) {
          hooks.set(name, handler);
        },
      } as never);
      const ctx = { cwd: root, isProjectTrusted: () => true };

      await hooks.get("turn_end")({}, ctx);
      hooks.get("session_shutdown")();

      expect(timers).toHaveLength(1);
      expect(cleared).toEqual(timers);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});
