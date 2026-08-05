import { mkdir } from "node:fs/promises";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Editor, type EditorTheme, Key, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { join } from "node:path";
import { registerChildAgentRunner } from "../lib/agent-runner.js";
import { selectAgentModelRef } from "../lib/current-model.js";
import { collectDelegationContext, emitTaskEvent } from "../lib/pibarm-events.js";
import { clipHead, clipTail } from "../lib/tool-output.js";

const PLAN_OPTION = Type.Union([
  Type.String(),
  Type.Object({
    label: Type.String({ description: "Option label shown to the user" }),
    value: Type.Optional(Type.Unknown({ description: "Optional machine-readable value returned in details" })),
    description: Type.Optional(Type.String({ description: "Optional detail shown under the option" })),
    preview: Type.Optional(Type.String({ description: "Optional preview shown when this option is highlighted" })),
  }),
]);

const PLAN_QUESTION = Type.Object({
  id: Type.Optional(Type.String({ description: "Stable answer id" })),
  label: Type.Optional(Type.String({ description: "Short tab label" })),
  question: Type.Optional(Type.String({ description: "Question text" })),
  prompt: Type.Optional(Type.String({ description: "Alias for question" })),
  type: Type.Optional(
    StringEnum(
      [
        "text",
        "free_text",
        "select",
        "select_one",
        "multi",
        "select_many",
        "confirm",
        "bool",
        "boolean",
        "number",
      ] as const,
      { description: "Input type. Defaults to free_text." },
    ),
  ),
  options: Type.Optional(Type.Array(PLAN_OPTION, { description: "Options for select/select_many/confirm inputs" })),
  default: Type.Optional(Type.Unknown({ description: "Default answer/value" })),
  min: Type.Optional(Type.Number({ description: "Minimum number value" })),
  max: Type.Optional(Type.Number({ description: "Maximum number value" })),
  placeholder: Type.Optional(Type.String({ description: "Placeholder/help text for text inputs" })),
  preview: Type.Optional(Type.String({ description: "Preview of the intended action or consequences" })),
  actionPreview: Type.Optional(Type.String({ description: "Alias for preview" })),
  notes: Type.Optional(Type.Boolean({ description: "Enable per-question notes. Defaults to true." })),
  allowCustom: Type.Optional(
    Type.Boolean({ description: "Allow custom text for select_one/select_many. Defaults to false." }),
  ),
});

const ELICIT_PARAMS = Type.Object({
  questions: Type.Array(Type.Union([Type.String(), PLAN_QUESTION]), {
    description:
      "Specific questions to ask before finalizing or executing a plan. Strings become free_text questions; objects may request select_one/select_many/confirm/boolean/number/free_text.",
  }),
  context: Type.Optional(Type.String({ description: "Short context explaining why these answers are needed" })),
  edit: Type.Optional(
    Type.Boolean({ description: "Use a rich tabbed multi-question UI when available. Defaults to true." }),
  ),
});

type PlanQuestionType = "free_text" | "select_one" | "select_many" | "confirm" | "boolean" | "number";

interface PlanOption {
  label: string;
  value: unknown;
  description?: string;
  preview?: string;
  custom?: boolean;
}

interface PlanQuestion {
  id: string;
  label: string;
  question: string;
  type: PlanQuestionType;
  options: PlanOption[];
  default?: unknown;
  min?: number;
  max?: number;
  placeholder?: string;
  preview?: string;
  notes: boolean;
  allowCustom: boolean;
}

interface RichPlanAnswer {
  id: string;
  question: string;
  answer: string;
  value: unknown;
  notes?: string;
  wasCustom?: boolean;
  index?: number;
}

interface PlanAnswerState {
  answer: string;
  value: unknown;
  notes: string;
  selected: number[];
  wasCustom?: boolean;
  index?: number;
}

const NF = {
  border: "─",
  empty: "󰄱",
  done: "󰄲",
  dot: "󰄮",
  text: "󰦨",
  select: "󰕣",
  multi: "󰄲",
  confirm: "󰔡",
  number: "󰎠",
  note: "󰎚",
  preview: "󰈙",
  submit: "󰄬",
  cursor: "",
};

function normalizeQuestionType(type: unknown, options: PlanOption[]): PlanQuestionType {
  switch (type) {
    case "select":
      return "select_one";
    case "multi":
      return "select_many";
    case "bool":
      return "boolean";
    case "text":
      return "free_text";
    case "free_text":
    case "select_one":
    case "select_many":
    case "confirm":
    case "boolean":
    case "number":
      return type;
    default:
      return options.length > 0 ? "select_one" : "free_text";
  }
}

function normalizePlanOption(option: unknown): PlanOption {
  if (typeof option === "string") return { label: option, value: option };
  const raw = option as { label?: unknown; value?: unknown; description?: unknown; preview?: unknown };
  const label = String(raw.label ?? raw.value ?? "Option");
  return {
    label,
    value: raw.value ?? label,
    description: typeof raw.description === "string" ? raw.description : undefined,
    preview: typeof raw.preview === "string" ? raw.preview : undefined,
  };
}

function normalizePlanQuestions(input: Array<string | Record<string, unknown>>): PlanQuestion[] {
  return input.map((item, index) => {
    if (typeof item === "string") {
      return {
        id: `q${index + 1}`,
        label: `Q${index + 1}`,
        question: item,
        type: "free_text",
        options: [],
        notes: true,
        allowCustom: false,
      };
    }
    const raw = item;
    const options = Array.isArray(raw.options) ? raw.options.map(normalizePlanOption) : [];
    const type = normalizeQuestionType(raw.type, options);
    const question = String(raw.question ?? raw.prompt ?? raw.label ?? `Question ${index + 1}`);
    const defaultOptions =
      type === "confirm" || type === "boolean"
        ? options.length
          ? options
          : [
              { label: "Yes", value: true },
              { label: "No", value: false },
            ]
        : options;
    return {
      id: String(raw.id ?? `q${index + 1}`),
      label: String(raw.label ?? `Q${index + 1}`),
      question,
      type,
      options: defaultOptions,
      default: raw.default,
      min: typeof raw.min === "number" ? raw.min : undefined,
      max: typeof raw.max === "number" ? raw.max : undefined,
      placeholder: typeof raw.placeholder === "string" ? raw.placeholder : undefined,
      preview:
        typeof raw.preview === "string"
          ? raw.preview
          : typeof raw.actionPreview === "string"
            ? raw.actionPreview
            : undefined,
      notes: raw.notes !== false,
      allowCustom: raw.allowCustom === true,
    };
  });
}

function initialAnswer(question: PlanQuestion): PlanAnswerState {
  const state: PlanAnswerState = { answer: "", value: "", notes: "", selected: [] };
  if (question.default === undefined) return state;
  if (question.type === "select_many" && Array.isArray(question.default)) {
    const defaults = question.default;
    state.selected = question.options.flatMap((option, index) =>
      defaults.includes(option.value) || defaults.includes(option.label) ? [index] : [],
    );
    state.answer = state.selected
      .map((i) => question.options[i]?.label)
      .filter(Boolean)
      .join(", ");
    state.value = state.selected.map((i) => question.options[i]?.value);
    return state;
  }
  const selectedIndex = question.options.findIndex(
    (option) => option.value === question.default || option.label === question.default,
  );
  if (selectedIndex >= 0) {
    const option = question.options[selectedIndex]!;
    state.selected = [selectedIndex];
    state.answer = option.label;
    state.value = option.value;
    state.index = selectedIndex + 1;
    return state;
  }
  state.answer = String(question.default);
  state.value = question.default;
  return state;
}

async function askTabbedPlanQuestions(ctx: ExtensionContext, questions: PlanQuestion[], context?: string) {
  const result = await ctx.ui.custom<{ answers: RichPlanAnswer[]; cancelled: boolean }>((tui, theme, _kb, done) => {
    let current = 0;
    let optionIndex = 0;
    let noteMode = false;
    let customMode = false;
    let cached: string[] | undefined;
    const states = questions.map(initialAnswer);
    const editorTheme: EditorTheme = {
      borderColor: (s) => theme.fg("accent", s),
      selectList: {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("dim", t),
        noMatch: (t) => theme.fg("warning", t),
      },
    };
    const editor = new Editor(tui, editorTheme);
    editor.setText(states[0]?.answer ?? "");

    function questionIcon(question: PlanQuestion) {
      if (question.type === "select_many") return NF.multi;
      if (question.type === "select_one") return NF.select;
      if (question.type === "confirm" || question.type === "boolean") return NF.confirm;
      if (question.type === "number") return NF.number;
      return NF.text;
    }

    function refresh() {
      cached = undefined;
      tui.requestRender();
    }

    function currentQuestion() {
      return questions[current];
    }

    function currentState() {
      return states[current];
    }

    function saveEditor(input = editor.getText()) {
      const question = currentQuestion();
      const state = currentState();
      if (!question || !state) return;
      const text = input.trim();
      if (noteMode) {
        state.notes = text;
      } else if (customMode) {
        state.answer = text;
        state.value = text;
        state.wasCustom = true;
        state.index = undefined;
      } else if (question.type === "free_text") {
        state.answer = text;
        state.value = text;
      } else if (question.type === "number") {
        const value = text === "" ? undefined : Number(text);
        state.answer = text;
        state.value = Number.isFinite(value) ? value : text;
      }
    }

    function loadEditor() {
      const question = currentQuestion();
      const state = currentState();
      if (!question || !state) return;
      if (noteMode) editor.setText(state.notes);
      else if (customMode) editor.setText(state.wasCustom ? state.answer : "");
      else editor.setText(String(state.answer ?? ""));
    }

    function goto(index: number) {
      saveEditor();
      current = Math.max(0, Math.min(questions.length, index));
      optionIndex = 0;
      noteMode = false;
      customMode = false;
      if (current < questions.length) loadEditor();
      refresh();
    }

    function answerFromSelection(question: PlanQuestion, state: PlanAnswerState) {
      const selected = state.selected.map((i) => question.options[i]).filter((o): o is PlanOption => Boolean(o));
      state.answer = selected.map((option) => option.label).join(", ");
      state.value = question.type === "select_many" ? selected.map((option) => option.value) : selected[0]?.value;
      state.index =
        question.type === "select_many"
          ? undefined
          : state.selected[0] === undefined
            ? undefined
            : state.selected[0] + 1;
      state.wasCustom = false;
    }

    function finalAnswers(): RichPlanAnswer[] {
      saveEditor();
      return questions.map((question, index) => {
        const state = states[index]!;
        return {
          id: question.id,
          question: question.question,
          answer: state.answer,
          value: state.value,
          notes: state.notes || undefined,
          wasCustom: state.wasCustom,
          index: state.index,
        };
      });
    }

    function submit() {
      done({ answers: finalAnswers(), cancelled: false });
    }

    function advance() {
      if (current < questions.length - 1) goto(current + 1);
      else goto(questions.length);
    }

    editor.onSubmit = (text) => {
      saveEditor(text);
      if (noteMode) {
        noteMode = false;
        loadEditor();
        refresh();
        return;
      }
      if (customMode) customMode = false;
      advance();
    };

    function toggleNoteMode() {
      const question = currentQuestion();
      if (!question?.notes) return;
      saveEditor();
      noteMode = !noteMode;
      customMode = false;
      loadEditor();
      refresh();
    }

    function nudgeNumber(delta: number) {
      const question = currentQuestion();
      const state = currentState();
      if (!question || !state || question.type !== "number") return false;
      saveEditor();
      const base =
        typeof state.value === "number" && Number.isFinite(state.value) ? state.value : Number(state.answer) || 0;
      const next = Math.max(
        question.min ?? Number.NEGATIVE_INFINITY,
        Math.min(question.max ?? Number.POSITIVE_INFINITY, base + delta),
      );
      state.answer = String(next);
      state.value = next;
      editor.setText(state.answer);
      refresh();
      return true;
    }

    function selectCurrentOption(advanceOnSelect: boolean) {
      const question = currentQuestion();
      const state = currentState();
      if (!question || !state) return;
      if (question.allowCustom && optionIndex === question.options.length) {
        saveEditor();
        customMode = true;
        noteMode = false;
        loadEditor();
        refresh();
        return;
      }
      if (!question.options[optionIndex]) return;
      if (question.type === "select_many") {
        state.selected = state.selected.includes(optionIndex)
          ? state.selected.filter((i) => i !== optionIndex)
          : [...state.selected, optionIndex].sort((a, b) => a - b);
        answerFromSelection(question, state);
        refresh();
        return;
      }
      state.selected = [optionIndex];
      answerFromSelection(question, state);
      refresh();
      if (advanceOnSelect) advance();
    }

    function handleInput(data: string) {
      if (matchesKey(data, Key.escape)) {
        if (noteMode || customMode) {
          noteMode = false;
          customMode = false;
          loadEditor();
          refresh();
          return;
        }
        return done({ answers: finalAnswers(), cancelled: true });
      }
      if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) return goto((current + 1) % (questions.length + 1));
      if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left))
        return goto((current - 1 + questions.length + 1) % (questions.length + 1));
      if (current === questions.length) {
        if (matchesKey(data, Key.enter)) submit();
        return;
      }
      const question = currentQuestion();
      if (!question) return;
      if (noteMode || customMode || question.type === "free_text" || question.type === "number") {
        if (question.type === "number" && !noteMode && !customMode) {
          if (matchesKey(data, Key.up)) return void nudgeNumber(1);
          if (matchesKey(data, Key.down)) return void nudgeNumber(-1);
        }
        editor.handleInput(data);
        refresh();
        return;
      }
      // Only treat "n" as the notes shortcut when keystrokes are not being
      // routed to a text editor, so it stays typeable in answers and notes.
      if (data === "n" || data === "N") return toggleNoteMode();
      const optionCount = question.options.length + (question.allowCustom ? 1 : 0);
      if (matchesKey(data, Key.up)) {
        optionIndex = Math.max(0, optionIndex - 1);
        refresh();
        return;
      }
      if (matchesKey(data, Key.down)) {
        optionIndex = Math.min(Math.max(0, optionCount - 1), optionIndex + 1);
        refresh();
        return;
      }
      if (/^[1-9]$/.test(data)) {
        const index = Number(data) - 1;
        if (index >= 0 && index < optionCount) {
          optionIndex = index;
          selectCurrentOption(question.type !== "select_many");
        }
        return;
      }
      if (matchesKey(data, Key.space) && question.type === "select_many") return selectCurrentOption(false);
      if (matchesKey(data, Key.enter)) {
        if (question.type === "select_many") {
          if (states[current]!.selected.length > 0) return advance();
          return selectCurrentOption(false);
        }
        selectCurrentOption(true);
      }
    }

    function addWrapped(lines: string[], prefix: string, text: string, width: number) {
      const prefixWidth = visibleWidth(prefix);
      const wrapped = wrapTextWithAnsi(text, Math.max(1, width - prefixWidth));
      for (let i = 0; i < wrapped.length; i++) lines.push(`${i === 0 ? prefix : " ".repeat(prefixWidth)}${wrapped[i]}`);
    }

    function renderOptions(lines: string[], width: number, question: PlanQuestion, state: PlanAnswerState) {
      const options = question.allowCustom
        ? [...question.options, { label: "Other / custom", value: "", custom: true }]
        : question.options;
      options.forEach((option, index) => {
        const selected = state.selected.includes(index) || (option.custom && state.wasCustom);
        const active = index === optionIndex;
        const box = question.type === "select_many" ? (selected ? NF.done : NF.empty) : selected ? NF.dot : " ";
        const prefix = active ? theme.fg("accent", `${NF.cursor} `) : "  ";
        const label = `${box} ${index + 1}. ${option.label}${option.custom && customMode ? " 󰏫" : ""}`;
        addWrapped(lines, prefix, theme.fg(active ? "accent" : selected ? "success" : "text", label), width);
        if (option.description) addWrapped(lines, "     ", theme.fg("muted", option.description), width);
      });
    }

    function render(width: number) {
      if (cached) return cached;
      const w = Math.max(24, width);
      const lines: string[] = [];
      lines.push(theme.fg("accent", NF.border.repeat(w)));
      const tabs = questions.map((question, i) => {
        const answered = states[i]?.answer || states[i]?.selected.length;
        const label = ` ${answered ? NF.done : NF.empty} ${question.label} `;
        return i === current
          ? theme.bg("selectedBg", theme.fg("text", label))
          : theme.fg(answered ? "success" : "muted", label);
      });
      const submitLabel = ` ${NF.submit} Submit `;
      tabs.push(
        current === questions.length
          ? theme.bg("selectedBg", theme.fg("text", submitLabel))
          : theme.fg("success", submitLabel),
      );
      addWrapped(lines, " ", tabs.join(" "), w);
      lines.push("");
      if (context) {
        addWrapped(lines, " ", theme.fg("muted", context), w);
        lines.push("");
      }
      if (current === questions.length) {
        addWrapped(lines, " ", theme.fg("accent", theme.bold(`${NF.submit} Review answers`)), w);
        lines.push("");
        questions.forEach((question, i) => {
          const state = states[i]!;
          addWrapped(lines, " ", theme.fg("muted", `${question.label}: `) + question.question, w);
          addWrapped(lines, "   ", state.answer ? theme.fg("text", state.answer) : theme.fg("warning", "(blank)"), w);
          if (state.notes) addWrapped(lines, "   ", theme.fg("muted", `${NF.note} ${state.notes}`), w);
        });
        lines.push("");
        addWrapped(lines, " ", theme.fg("success", "Enter to submit"), w);
      } else {
        const question = currentQuestion()!;
        const state = currentState()!;
        addWrapped(
          lines,
          " ",
          theme.fg(
            "accent",
            `${questionIcon(question)} ${question.label}  ${theme.fg("muted", `${current + 1}/${questions.length}`)}`,
          ),
          w,
        );
        addWrapped(lines, " ", question.question, w);
        if (question.preview) {
          lines.push("");
          addWrapped(lines, " ", theme.fg("muted", `${NF.preview} Preview: ${question.preview}`), w);
        }
        const highlighted = question.options[optionIndex];
        if (highlighted?.preview)
          addWrapped(lines, " ", theme.fg("muted", `${NF.preview} Option: ${highlighted.preview}`), w);
        lines.push("");
        if (noteMode) {
          addWrapped(lines, " ", theme.fg("muted", `${NF.note} Notes:`), w);
          for (const line of editor.render(Math.max(1, w - 2))) lines.push(` ${line}`);
        } else if (customMode) {
          addWrapped(lines, " ", theme.fg("muted", "Custom answer:"), w);
          for (const line of editor.render(Math.max(1, w - 2))) lines.push(` ${line}`);
        } else if (question.type === "free_text" || question.type === "number") {
          const label = question.type === "number" ? `${NF.number} Number:` : `${NF.text} Answer:`;
          addWrapped(
            lines,
            " ",
            theme.fg("muted", question.placeholder ? `${label} ${question.placeholder}` : label),
            w,
          );
          for (const line of editor.render(Math.max(1, w - 2))) lines.push(` ${line}`);
        } else {
          renderOptions(lines, w, question, state);
        }
      }
      lines.push("");
      const help =
        current === questions.length
          ? "Enter submit • Tab/←→ navigate • Esc cancel"
          : "Tab/←→ navigate • ↑↓ select/nudge • Space multi-toggle • Enter next/select • n notes • Esc cancel";
      addWrapped(lines, " ", theme.fg("dim", help), w);
      lines.push(theme.fg("accent", NF.border.repeat(w)));
      cached = lines;
      return lines;
    }

    return {
      render,
      invalidate: () => {
        cached = undefined;
      },
      handleInput,
    };
  });

  if (result.cancelled) return undefined;
  return result.answers;
}

const WORKTREE_PARAMS = Type.Object({
  name: Type.String({ description: "Short slug/name for the worktree and branch" }),
  baseRef: Type.Optional(Type.String({ description: "Git ref to branch from. Defaults to HEAD" })),
});

const WORKTREE_AGENT_PARAMS = Type.Object({
  task: Type.String({ description: "Self-contained task for the subagent to run in an isolated git worktree" }),
  name: Type.String({ description: "Short slug/name for the worktree and branch" }),
  model: Type.Optional(
    Type.String({
      description:
        "Optional pi model pattern for the subagent. Defaults to the current active model, with a lighter available model for simple tasks.",
    }),
  ),
  baseRef: Type.Optional(Type.String({ description: "Git ref to branch from. Defaults to HEAD" })),
  timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds" })),
});

const WORKTREE_DIFF_PARAMS = Type.Object({
  path: Type.String({ description: "Path to the git worktree to summarize" }),
  statOnly: Type.Optional(Type.Boolean({ description: "Only return --stat output" })),
});

const WORKTREE_REMOVE_PARAMS = Type.Object({
  path: Type.String({ description: "Path to the git worktree to remove" }),
  force: Type.Optional(Type.Boolean({ description: "Pass --force to git worktree remove" })),
});

function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || `task-${Date.now()}`;
}

function modelLabel(model: string | undefined) {
  return (
    model
      ?.split("/")
      .pop()
      ?.replace(/^claude-/, "") ?? "default"
  );
}

async function gitRoot(pi: ExtensionAPI, cwd = process.cwd()): Promise<string> {
  const rootResult = await pi.exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 10000 });
  const root = rootResult.stdout.trim();
  if (!root || rootResult.code !== 0) throw new Error("Not inside a git repository");
  return root;
}

async function initializeStack(pi: ExtensionAPI, path: string, branch: string, trunk: string | undefined) {
  if (!trunk) return { stacked: false, stackError: "Stacked PRs require a branch base." };

  try {
    const available = await pi.exec("gh", ["stack", "--help"], { cwd: path, timeout: 30000 });
    if (available.code !== 0) {
      const installed = await pi.exec("gh", ["extension", "install", "github/gh-stack"], {
        cwd: path,
        timeout: 60000,
      });
      if (installed.code !== 0) {
        return {
          stacked: false,
          stackError:
            installed.stderr || installed.stdout || "Could not install the official github/gh-stack extension.",
        };
      }
    }

    const existing = await pi.exec("gh", ["stack", "view", "--json"], { cwd: path, timeout: 30000 });
    if (existing.code === 0) return { stacked: true };
    const initialized = await pi.exec("gh", ["stack", "init", "--base", trunk, branch], {
      cwd: path,
      timeout: 30000,
    });
    return initialized.code === 0
      ? { stacked: true }
      : {
          stacked: false,
          stackError: initialized.stderr || initialized.stdout || "Could not initialize the worktree as a stack.",
        };
  } catch (error) {
    return { stacked: false, stackError: error instanceof Error ? error.message : String(error) };
  }
}

export async function createWorktree(pi: ExtensionAPI, cwd: string, name: string, baseRef = "HEAD", stacked = false) {
  const root = await gitRoot(pi, cwd);
  const base = stacked
    ? await pi.exec("git", ["-C", root, "rev-parse", "--abbrev-ref", baseRef], { timeout: 10000 })
    : undefined;
  const trunk = base?.code === 0 && base.stdout.trim() !== "HEAD" ? base.stdout.trim() : undefined;

  const slug = slugify(name);
  const path = join(root, CONFIG_DIR_NAME, "wt", slug);
  const branch = `pibarm/${slug}`;
  await mkdir(join(root, CONFIG_DIR_NAME, "wt"), { recursive: true });
  const result = await pi.exec("git", ["-C", root, "worktree", "add", "-b", branch, path, baseRef], { timeout: 30000 });
  if (result.code === 0) {
    const stack = stacked ? await initializeStack(pi, path, branch, trunk) : { stacked: false };
    return { root, path, branch, reused: false, stdout: result.stdout, stderr: result.stderr, ...stack };
  }
  if (!/already exists|is already checked out/i.test(result.stderr ?? "")) {
    throw new Error(result.stderr || result.stdout || "git worktree add failed");
  }
  // "already exists" also fires when only the branch survived a removed
  // worktree, so verify the path is actually registered before claiming reuse.
  const list = await pi.exec("git", ["-C", root, "worktree", "list", "--porcelain"], { timeout: 10000 });
  if (list.stdout.split("\n").includes(`worktree ${path}`)) {
    const stack = stacked ? await initializeStack(pi, path, branch, trunk) : { stacked: false };
    return { root, path, branch, reused: true, stdout: result.stdout, stderr: result.stderr, ...stack };
  }
  const reattach = await pi.exec("git", ["-C", root, "worktree", "add", path, branch], { timeout: 30000 });
  if (reattach.code !== 0) {
    throw new Error(
      reattach.stderr ||
        reattach.stdout ||
        `Branch ${branch} exists but its worktree is gone and could not be recreated. Remove the branch or run 'git worktree prune' and retry.`,
    );
  }
  const stack = stacked ? await initializeStack(pi, path, branch, trunk) : { stacked: false };
  return { root, path, branch, reused: true, stdout: reattach.stdout, stderr: reattach.stderr, ...stack };
}

async function listWorktrees(pi: ExtensionAPI) {
  const root = await gitRoot(pi);
  const result = await pi.exec("git", ["-C", root, "worktree", "list", "--porcelain"], { timeout: 10000 });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || "git worktree list failed");
  const worktrees: Array<{ path: string; branch?: string; head?: string; bare?: boolean; detached?: boolean }> = [];
  let current: { path: string; branch?: string; head?: string; bare?: boolean; detached?: boolean } | undefined;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: line.slice("worktree ".length) };
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line === "bare") {
      current.bare = true;
    } else if (current && line === "detached") {
      current.detached = true;
    }
  }
  if (current) worktrees.push(current);
  return { root, worktrees };
}

async function summarizeWorktree(pi: ExtensionAPI, path: string, statOnly = false) {
  const status = await pi.exec("git", ["-C", path, "status", "--short", "--branch"], { timeout: 10000 });
  const stat = await pi.exec("git", ["-C", path, "diff", "--stat"], { timeout: 10000 });
  const diff = statOnly
    ? undefined
    : await pi.exec("git", ["-C", path, "diff", "--", ":!package-lock.json", ":!pnpm-lock.yaml", ":!yarn.lock"], {
        timeout: 30000,
      });
  return {
    path,
    status: status.stdout.trim(),
    stat: stat.stdout.trim(),
    diff: diff?.stdout.trim(),
    stderr: [status.stderr, stat.stderr, diff?.stderr]
      .map((err) => err?.trim())
      .filter(Boolean)
      .join("\n"),
    code: Math.max(status.code ?? 0, stat.code ?? 0, diff?.code ?? 0),
  };
}

export default function planWorktree(pi: ExtensionAPI) {
  const runner = registerChildAgentRunner(pi);
  let stackedWorktrees: boolean | undefined;

  async function useStackedWorktrees(ctx: ExtensionContext) {
    if (stackedWorktrees !== undefined) return stackedWorktrees;
    const remote = await pi.exec("git", ["-C", ctx.cwd, "remote", "get-url", "origin"], { timeout: 10000 });
    if (remote.code !== 0 || !/github\.com[:/]/i.test(remote.stdout) || !ctx.hasUI) return (stackedWorktrees = false);
    stackedWorktrees = await ctx.ui.confirm(
      "Enable GitHub stacked PRs?",
      "Use GitHub's public-preview gh-stack flow for worktrees in this session? If needed, this installs the official github/gh-stack CLI extension. Choose No for normal git worktrees.",
    );
    return stackedWorktrees;
  }

  pi.registerCommand("worktrees", {
    description: "List git worktrees for this repository",
    handler: async (_args, ctx) => {
      try {
        const { worktrees } = await listWorktrees(pi);
        const text = worktrees
          .map((wt) => `${wt.path}${wt.branch ? `  [${wt.branch}]` : ""}${wt.detached ? "  (detached)" : ""}`)
          .join("\n");
        ctx.ui.notify(text || "No worktrees found", "info");
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });

  pi.registerCommand("worktree-diff", {
    description: "Show status and diff stat for a worktree: /worktree-diff <path>",
    handler: async (args, ctx) => {
      const path = args.trim();
      if (!path) {
        ctx.ui.notify("Usage: /worktree-diff <path>", "warning");
        return;
      }
      try {
        const summary = await summarizeWorktree(pi, path, true);
        ctx.ui.notify([summary.status, summary.stat].filter(Boolean).join("\n\n") || "No changes", "info");
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });

  pi.registerCommand("worktree-remove", {
    description: "Remove a git worktree: /worktree-remove [--force] <path>",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const force = parts[0] === "--force";
      const path = force ? parts.slice(1).join(" ") : parts.join(" ");
      if (!path) {
        ctx.ui.notify("Usage: /worktree-remove [--force] <path>", "warning");
        return;
      }
      if (ctx.hasUI) {
        const ok = await ctx.ui.confirm("Remove worktree?", `${path}${force ? "\n\nUsing --force." : ""}`);
        if (!ok) return;
      }
      const root = await gitRoot(pi);
      const result = await pi.exec("git", ["-C", root, "worktree", "remove", ...(force ? ["--force"] : []), path], {
        timeout: 30000,
      });
      ctx.ui.notify(
        result.code === 0 ? `Removed ${path}` : result.stderr || result.stdout || "remove failed",
        result.code === 0 ? "info" : "error",
      );
    },
  });

  pi.registerTool({
    name: "elicit_plan_questions",
    label: "Elicit Plan Questions",
    description: "Ask the user specific questions before finalizing or executing a plan.",
    promptSnippet: "Ask the user clarifying questions for plan elicitation",
    promptGuidelines: [
      "Use elicit_plan_questions in plan mode before finalizing a plan when requirements, risks, scope, or execution location are unclear.",
    ],
    parameters: ELICIT_PARAMS,
    async execute(_id, params, _signal, _update, ctx) {
      const questions = normalizePlanQuestions(params.questions as Array<string | Record<string, unknown>>);
      const prompt = `${params.context ? `${params.context}\n\n` : ""}${questions
        .map((q, i) => {
          const options = q.options.length ? ` [${q.options.map((o) => o.label).join(" / ")}]` : "";
          return `${i + 1}. ${q.question}${options}`;
        })
        .join("\n")}`;
      if (!ctx.hasUI) {
        return { content: [{ type: "text", text: `Questions needing answers:\n${prompt}` }], details: undefined };
      }

      if (params.edit !== false && ctx.mode === "tui") {
        const answers = await askTabbedPlanQuestions(ctx, questions, params.context);
        if (!answers) {
          return {
            content: [{ type: "text", text: "User cancelled the planning questions." }],
            details: { questions, answers: [], answer: null },
          };
        }
        return {
          content: [
            {
              type: "text",
              text: answers.some((a) => a.answer)
                ? `User answered:\n${answers.map((a, i) => `${i + 1}. ${a.answer || "(blank)"}${a.notes ? ` — note: ${a.notes}` : ""}`).join("\n")}`
                : "User did not provide answers.",
            },
          ],
          details: { questions, answers, answer: answers.map((a, i) => `${i + 1}. ${a.answer}`).join("\n") },
        };
      }

      const answers = [];
      for (let i = 0; i < questions.length; i++) {
        const prefix = params.context ? `${params.context}\n\n` : "";
        const answer = await ctx.ui.input(`${prefix}${i + 1}/${questions.length}: ${questions[i]!.question}`, "");
        answers.push({
          id: questions[i]!.id,
          question: questions[i]!.question,
          answer: answer?.trim() ?? "",
          value: answer?.trim() ?? "",
        });
      }
      return {
        content: [
          {
            type: "text",
            text: answers.some((a) => a.answer)
              ? `User answered:\n${answers.map((a, i) => `${i + 1}. ${a.answer || "(blank)"}`).join("\n")}`
              : "User did not provide answers.",
          },
        ],
        details: { questions, answers, answer: answers.map((a, i) => `${i + 1}. ${a.answer}`).join("\n") },
      };
    },
  });

  pi.registerTool({
    name: "create_git_worktree",
    label: "Create Git Worktree",
    description: "Create an isolated git worktree for safe execution without modifying the active checkout.",
    parameters: WORKTREE_PARAMS,
    async execute(_id, params, _signal, _update, ctx) {
      const wt = await createWorktree(
        pi,
        ctx.cwd,
        params.name,
        params.baseRef ?? "HEAD",
        await useStackedWorktrees(ctx),
      );
      const stack = wt.stacked
        ? "\nStacked PRs: enabled"
        : wt.stackError
          ? `\nStacked PRs unavailable; using a normal worktree: ${wt.stackError}`
          : "\nStacked PRs: disabled";
      return {
        content: [
          {
            type: "text",
            text: `Worktree ready: ${wt.path}\nBranch: ${wt.branch}${wt.reused ? "\n(reused existing worktree/branch)" : ""}${stack}`,
          },
        ],
        details: wt,
      };
    },
  });

  pi.registerTool({
    name: "summarize_worktree_diff",
    label: "Summarize Worktree Diff",
    description:
      "Return git status, diff stat, and optionally diff for a worktree. Large diffs are truncated to the first ~50KB/2000 lines.",
    parameters: WORKTREE_DIFF_PARAMS,
    async execute(_id, params) {
      const summary = await summarizeWorktree(pi, params.path, params.statOnly ?? false);
      if (summary.code !== 0) {
        throw new Error(
          `git failed while summarizing ${params.path} (exit ${summary.code}).${summary.stderr ? `\n${summary.stderr}` : ""}`,
        );
      }
      const text = [
        `Status:\n${summary.status || "(clean)"}`,
        `Diff stat:\n${summary.stat || "(none)"}`,
        summary.diff && `Diff:\n${clipHead(summary.diff)}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return { content: [{ type: "text", text }], details: summary };
    },
  });

  pi.registerTool({
    name: "remove_git_worktree",
    label: "Remove Git Worktree",
    description: "Remove a git worktree after review/merge or abandonment, and only with user confirmation.",
    parameters: WORKTREE_REMOVE_PARAMS,
    async execute(_id, params) {
      const root = await gitRoot(pi);
      const result = await pi.exec(
        "git",
        ["-C", root, "worktree", "remove", ...(params.force ? ["--force"] : []), params.path],
        { timeout: 30000 },
      );
      if (result.code !== 0) {
        throw new Error(result.stderr || result.stdout || `git worktree remove failed (exit ${result.code})`);
      }
      return {
        content: [{ type: "text", text: `Removed ${params.path}` }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "run_worktree_agent",
    label: "Run Worktree Agent",
    description:
      "Create an isolated git worktree and run a pi subagent inside it using the configured multiplexer/headless renderer.",
    parameters: WORKTREE_AGENT_PARAMS,
    async execute(_id, params, signal, _update, ctx) {
      const wt = await createWorktree(
        pi,
        ctx.cwd,
        params.name,
        params.baseRef ?? "HEAD",
        await useStackedWorktrees(ctx),
      );
      const stackInstructions = wt.stacked
        ? "This worktree is initialized for GitHub stacked PRs. Use gh stack add for additional review layers and gh stack submit instead of gh pr create."
        : "";
      const delegated = collectDelegationContext(pi, {
        kind: "worktree",
        prompt: [params.task, stackInstructions].filter(Boolean).join("\n\n"),
        cwd: wt.path,
      });
      const modelSelection = selectAgentModelRef(ctx, params.model, delegated.prompt);
      const taskId = `worktree-agent:${params.name}`;
      emitTaskEvent(pi, {
        operation: "upsert",
        task: {
          id: taskId,
          kind: "worktree",
          label: `wt ${params.name}`,
          status: "running",
          session: modelLabel(modelSelection.model),
        },
      });
      const result = await runner.run(
        {
          id: taskId,
          prompt: delegated.prompt,
          kind: "worktree",
          cwd: delegated.cwd,
          stateCwd: ctx.cwd,
          model: modelSelection.model,
          timeoutMs: params.timeoutMs ?? 600000,
          signal,
        },
        ctx,
      );
      const failed = result.code !== 0;
      const output = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join("\n\n--- stderr ---\n");
      emitTaskEvent(pi, {
        operation: "upsert",
        task: {
          id: taskId,
          kind: "worktree",
          label: `wt ${params.name}`,
          status: failed ? "failed" : "done",
          session: modelLabel(modelSelection.model),
          detail: failed ? `exit ${result.code}` : "evidence returned",
          evidence: clipTail(output).slice(0, 2_000) || `worktree agent ${failed ? "failed" : "completed"}`,
        },
      });
      const text = [output, result.attachCommand && `Attach: ${result.attachCommand}`].filter(Boolean).join("\n\n");
      if (failed) {
        throw new Error(`Worktree subagent failed (exit ${result.code}).${text ? `\n\n${clipTail(text)}` : ""}`);
      }
      return {
        content: [{ type: "text", text: clipTail(text) || "(subagent produced no output)" }],
        details: { worktree: wt, modelSelection, result },
      };
    },
  });
}
