import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { PibarmTask, PibarmTaskEvent, TaskStatus } from "./pibarm-events.js";

export type TodoItem = { text: string; done: boolean };
export type AgentTaskStatus = "running" | "done" | "failed";
type PillTone = "dim" | "muted" | "success" | "warning" | "error" | "text" | "accent" | "border";
type PillTheme = { name?: string; fg(tone: PillTone, text: string): string };
const PLAIN_THEME: PillTheme = { fg: (_tone, text) => text };
const STATUS_TONE: Record<TaskStatus, PillTone> = {
  pending: "muted",
  running: "warning",
  waiting: "warning",
  done: "success",
  failed: "error",
};
export type AgentTask = {
  id: string;
  label: string;
  status: AgentTaskStatus;
  session?: string;
  detail?: string;
};

const tasks = new Map<string, PibarmTask>();

export function applyTaskEvent(event: PibarmTaskEvent) {
  if (event.operation === "upsert") tasks.set(event.task.id, event.task);
  if (event.operation === "remove") tasks.delete(event.id);
  if (event.operation === "clear") {
    for (const [id, task] of tasks) if (!event.kind || task.kind === event.kind) tasks.delete(id);
  }
}

export function resetTasks() {
  tasks.clear();
}

export function getTasks(kind?: PibarmTask["kind"]) {
  return [...tasks.values()].filter((task) => !kind || task.kind === kind);
}

export function getTodos() {
  return getTasks("todo").map((task) => ({ text: task.label, done: task.status === "done" }));
}

// Compatibility helpers for extensions outside pibarm's event path.
export function setTodos(items: string[]) {
  for (const task of getTasks("todo")) tasks.delete(task.id);
  items.forEach((label, index) =>
    tasks.set(`todo:${index + 1}`, { id: `todo:${index + 1}`, kind: "todo", label, status: "pending" }),
  );
}
export function restoreTodos(items: TodoItem[]) {
  setTodos(items.map((item) => item.text));
  items.forEach((item, index) => {
    if (item.done)
      tasks.set(`todo:${index + 1}`, { id: `todo:${index + 1}`, kind: "todo", label: item.text, status: "done" });
  });
}
export function addTodos(items: string[]) {
  const start = getTasks("todo").length;
  items.forEach((label, index) =>
    tasks.set(`todo:${start + index + 1}`, { id: `todo:${start + index + 1}`, kind: "todo", label, status: "pending" }),
  );
}
export function markTodoDone(index: number) {
  const task = getTasks("todo")[index - 1];
  if (task) tasks.set(task.id, { ...task, status: "done" });
}
export function clearTodos() {
  for (const task of getTasks("todo")) tasks.delete(task.id);
}
export function todoLines() {
  return getTodos().map((todo, index) => `${todo.done ? "✓" : "○"} ${index + 1}. ${todo.text}`);
}
export function todoSummary() {
  const todos = getTodos();
  return `todo ${todos.filter((todo) => todo.done).length}/${todos.length}`;
}
export function upsertAgentTask(task: AgentTask) {
  tasks.set(task.id, { ...task, kind: "agent" });
}
export function finishAgentTask(id: string, status: Exclude<AgentTaskStatus, "running">, detail?: string) {
  const current = tasks.get(id);
  if (current) tasks.set(id, { ...current, status, detail: detail ?? current.detail });
}
export function removeAgentTask(id: string) {
  tasks.delete(id);
}
export function clearAgentTasks() {
  for (const [id, task] of tasks) if (task.kind !== "todo") tasks.delete(id);
}

export function taskSummaryLines() {
  const rows = getTasks();
  return rows.map(
    (task) =>
      `${statusIcon(task.status)} ${task.label}${task.session ? ` @ ${task.session}` : ""}${task.detail ? ` (${task.detail})` : ""}`,
  );
}

export function updateTaskWidget(ctx: ExtensionContext) {
  const rows = getTasks();
  if (!rows.length) {
    ctx.ui.setStatus("pibarm-tasks", undefined);
    ctx.ui.setWidget("pibarm-tasks", undefined);
    return;
  }
  const todos = getTodos();
  const running = rows.filter((task) => task.status === "running").length;
  const waiting = rows.filter((task) => task.status === "waiting").length;
  const failed = rows.filter((task) => task.status === "failed").length;
  const status = [
    todos.length && `todo ${todos.filter((todo) => todo.done).length}/${todos.length}`,
    running && `running ${running}`,
    waiting && `waiting ${waiting}`,
    failed && `failed ${failed}`,
  ]
    .filter(Boolean)
    .join(" · ");
  ctx.ui.setStatus("pibarm-tasks", status || undefined);
  if (!todos.length) {
    ctx.ui.setWidget("pibarm-tasks", undefined);
  } else if (ctx.mode === "tui") {
    ctx.ui.setWidget(
      "pibarm-tasks",
      (_tui, theme) => ({
        render: (width: number) => renderTaskPills(todos, [], width, theme),
        invalidate: () => {},
      }),
      { placement: "belowEditor" },
    );
  } else {
    ctx.ui.setWidget("pibarm-tasks", renderTaskPills(todos, [], 80), { placement: "belowEditor" });
  }
}

export function renderAgentSidebar(rows: PibarmTask[], width: number, theme: PillTheme = PLAIN_THEME) {
  const agents = rows.filter(
    (task) =>
      (task.kind === "agent" || task.kind === "worktree") && (task.status === "running" || task.status === "waiting"),
  );
  if (width < 3) return ["─".repeat(Math.max(0, width))];
  const innerWidth = width - 2;
  const border = (text: string) => theme.fg("border", text);
  const line = (text: string) => `${border("│")}${truncateToWidth(` ${text}`, innerWidth, "", true)}${border("│")}`;
  const title = truncateToWidth(` agents ${agents.length} `, innerWidth, "");
  const lines = [
    `${border("╭")}${theme.fg("accent", title)}${border(`${"─".repeat(innerWidth - visibleWidth(title))}╮`)}`,
  ];
  for (const task of agents) {
    const meta = [task.session, task.detail].filter(Boolean).join(" · ");
    lines.push(
      line(
        `${theme.fg(STATUS_TONE[task.status], statusIcon(task.status))} ${agentLabel(task.label, theme)}${meta ? ` ${theme.fg("muted", `· ${meta}`)}` : ""}`,
      ),
    );
  }
  if (!agents.length) lines.push(line(theme.fg("muted", "No active agents")));
  lines.push(line(theme.fg("dim", "Ctrl+Shift+A hide")), border(`╰${"─".repeat(innerWidth)}╯`));
  return lines;
}

export function renderTaskPills(
  items: TodoItem[],
  agents: Array<Omit<AgentTask, "status"> & { status: TaskStatus }>,
  width: number,
  theme: PillTheme = PLAIN_THEME,
) {
  const light = theme.name === "pibarm-light";
  const chromeTone: PillTone = light ? "border" : "dim";
  const metaTone: PillTone = light ? "dim" : "muted";
  const sep = ` ${theme.fg(chromeTone, "·")} `;
  const allPills = [
    ...items.map((todo, index) =>
      pill(
        `${theme.fg(todo.done ? "success" : "muted", todo.done ? "✓" : "○")} ${theme.fg(metaTone, `${index + 1}`)}${sep}${theme.fg("text", shorten(todo.text, 34))}`,
        theme,
        chromeTone,
      ),
    ),
    ...agents.map((task) =>
      pill(
        `${theme.fg(STATUS_TONE[task.status], statusIcon(task.status))} ${agentLabel(task.label, theme)}${task.session ? `${sep}${theme.fg(metaTone, shorten(task.session, 18))}` : ""}${task.detail ? `${sep}${theme.fg(metaTone, shorten(task.detail, 16))}` : ""}`,
        theme,
        chromeTone,
      ),
    ),
  ];
  const visible = allPills.slice(0, 10);
  const hidden = allPills.length - visible.length;
  const pills = hidden > 0 ? [...visible, pill(theme.fg(metaTone, `+${hidden} more`), theme, chromeTone)] : visible;
  const maxWidth = Math.max(12, width);
  const lines: string[] = [];
  let line = "";
  for (const nextPill of pills) {
    const candidate = line ? `${line} ${nextPill}` : nextPill;
    if (line && visibleWidth(candidate) > maxWidth) {
      lines.push(line);
      line = visibleWidth(nextPill) > maxWidth ? truncateToWidth(nextPill, maxWidth) : nextPill;
    } else line = visibleWidth(candidate) > maxWidth ? truncateToWidth(candidate, maxWidth) : candidate;
  }
  if (line) lines.push(line);
  return lines;
}

function pill(text: string, theme = PLAIN_THEME, chromeTone: PillTone = "dim") {
  return `${theme.fg(chromeTone, "‹")} ${text} ${theme.fg(chromeTone, "›")}`;
}
function agentLabel(label: string, theme: PillTheme) {
  const [kind, ...rest] = shorten(label, 24).split(" ");
  return `${theme.fg("accent", kind ?? "")}${rest.length ? ` ${theme.fg("text", rest.join(" "))}` : ""}`;
}
function statusIcon(status: TaskStatus) {
  if (status === "running") return "●";
  if (status === "waiting") return "◐";
  if (status === "failed") return "!";
  if (status === "done") return "✓";
  return "○";
}
function shorten(text: string, max: number) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (visibleWidth(normalized) <= max) return normalized;
  return `${truncateToWidth(normalized, Math.max(1, max - 1))}…`;
}
