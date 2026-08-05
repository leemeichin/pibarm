import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { isPibarmTaskEvent, PIBARM_TASK_CHANNEL, type PibarmTaskEvent } from "../lib/pibarm-events.js";
import {
  applyTaskEvent,
  getTasks,
  renderAgentSidebar,
  resetTasks,
  taskSummaryLines,
  updateTaskWidget,
} from "../lib/task-widget.js";

const ENTRY_TYPE = "pibarm-task-event";
const SIDEBAR_SHORTCUT = "ctrl+shift+a";

export default function taskEvents(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let pending: PibarmTaskEvent[] = [];
  let sidebarVisible = true;
  let sidebarHandle: OverlayHandle | undefined;
  let sidebarTui: TUI | undefined;
  let closeSidebar: (() => void) | undefined;

  const hasActiveAgents = () =>
    getTasks().some(
      (task) =>
        (task.kind === "agent" || task.kind === "worktree") && (task.status === "running" || task.status === "waiting"),
    );

  const refresh = () => {
    if (ctx) updateTaskWidget(ctx);
    sidebarHandle?.setHidden(!sidebarVisible || !hasActiveAgents());
    sidebarTui?.requestRender();
  };

  const mountSidebar = (current: ExtensionContext) => {
    if (current.mode !== "tui" || sidebarHandle) return;
    void current.ui
      .custom<void>(
        (tui, theme, _keybindings, done) => {
          sidebarTui = tui;
          closeSidebar = () => done();
          return {
            render: (width: number) => renderAgentSidebar(getTasks(), width, theme),
            invalidate: () => {},
          };
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "top-right",
            width: 38,
            minWidth: 30,
            maxHeight: "90%",
            margin: { top: 1, right: 1 },
            nonCapturing: true,
            visible: (width) => width >= 100,
          },
          onHandle: (handle) => {
            sidebarHandle = handle;
            handle.setHidden(!sidebarVisible || !hasActiveAgents());
          },
        },
      )
      .catch((error) => current.ui.notify(`Agent sidebar failed: ${(error as Error).message}`, "error"))
      .finally(() => {
        sidebarHandle = undefined;
        sidebarTui = undefined;
        closeSidebar = undefined;
      });
  };

  const toggleSidebar = (current: ExtensionContext) => {
    if (current.mode !== "tui") {
      current.ui.notify("The agent sidebar requires TUI mode.", "warning");
      return;
    }
    mountSidebar(current);
    sidebarVisible = !sidebarVisible;
    refresh();
    current.ui.notify(
      `Agent sidebar ${sidebarVisible ? (hasActiveAgents() ? "shown" : "enabled; it will open when an agent runs") : "hidden"}.`,
      "info",
    );
  };

  pi.events.on(PIBARM_TASK_CHANNEL, (value) => {
    if (!isPibarmTaskEvent(value)) return;
    const event = value;
    if (!ctx) {
      pending.push(event);
      return;
    }
    applyTaskEvent(event);
    if (event.persist !== false) pi.appendEntry(ENTRY_TYPE, event);
    refresh();
  });

  pi.registerCommand("tasks", {
    description: "Show all todo, workflow, and delegated-agent tasks",
    handler: async (_args, current) => {
      const lines = taskSummaryLines();
      current.ui.notify(lines.length ? lines.join("\n") : "No task items.", "info");
    },
  });

  pi.registerCommand("agent-sidebar", {
    description: `Toggle the in-agent sidebar (${SIDEBAR_SHORTCUT})`,
    handler: async (_args, current) => toggleSidebar(current),
  });

  pi.registerShortcut(SIDEBAR_SHORTCUT, {
    description: "Toggle the in-agent sidebar",
    handler: toggleSidebar,
  });

  pi.on("session_start", (_event, current) => {
    ctx = current;
    resetTasks();
    for (const entry of current.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      if (isPibarmTaskEvent(entry.data)) applyTaskEvent(entry.data);
    }
    for (const event of pending) {
      applyTaskEvent(event);
      if (event.persist !== false) pi.appendEntry(ENTRY_TYPE, event);
    }
    pending = [];
    mountSidebar(current);
    refresh();
  });

  pi.on("session_tree", (_event, current) => {
    ctx = current;
    resetTasks();
    for (const entry of current.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY_TYPE && isPibarmTaskEvent(entry.data))
        applyTaskEvent(entry.data);
    }
    refresh();
  });

  pi.on("session_shutdown", () => {
    closeSidebar?.();
    ctx?.ui.setStatus("pibarm-tasks", undefined);
    ctx?.ui.setWidget("pibarm-tasks", undefined);
    ctx = undefined;
    pending = [];
    resetTasks();
  });
}
