import { afterEach, describe, expect, test } from "bun:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import {
  emitWatchRequest,
  isDelegationContextRequest,
  isPibarmAttentionEvent,
  isPibarmTaskEvent,
  isPibarmWatchRequest,
  PIBARM_WATCH_REQUEST_CHANNEL,
} from "../lib/pibarm-events.js";

const originalConsoleError = console.error;
afterEach(() => {
  console.error = originalConsoleError;
});

describe("Pibarm event contracts", () => {
  test("an absent optional consumer is a harmless no-op", () => {
    const events = createEventBus();
    expect(() => emitWatchRequest({ events } as never, { source: "test", pr: "12" })).not.toThrow();
  });

  test("validates versions and payload shapes at consumer boundaries", () => {
    expect(
      isPibarmTaskEvent({
        version: 1,
        at: "now",
        operation: "upsert",
        task: { id: "todo:1", kind: "todo", label: "one", status: "pending" },
      }),
    ).toBeTrue();
    expect(isPibarmTaskEvent({ version: 2, at: "now", operation: "clear" })).toBeFalse();
    expect(isPibarmAttentionEvent({ version: 1, at: "now", id: "x", kind: "error", title: "t" })).toBeFalse();
    expect(
      isDelegationContextRequest({
        version: 1,
        kind: "subagent",
        prompt: "inspect",
        cwd: "/repo",
        respond() {},
      }),
    ).toBeTrue();
    expect(isPibarmWatchRequest({ version: 1, at: "now", source: "run_subagent", pr: "12" })).toBeTrue();
    expect(isPibarmWatchRequest({ version: 1, at: "now", source: "run_subagent", pr: 12 })).toBeFalse();
  });

  test("Pi isolates a failing listener from sibling consumers", async () => {
    const events = createEventBus();
    let received = false;
    const errors: unknown[] = [];
    console.error = (...values: unknown[]) => void errors.push(values);
    events.on(PIBARM_WATCH_REQUEST_CHANNEL, () => {
      throw new Error("broken optional consumer");
    });
    events.on(PIBARM_WATCH_REQUEST_CHANNEL, () => {
      received = true;
    });

    emitWatchRequest({ events } as never, { source: "test", pr: "12" });
    await Bun.sleep(0);

    expect(received).toBeTrue();
    expect(errors).toHaveLength(1);
  });
});
