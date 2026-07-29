---
name: model-presets
description: Configure and use named pi model/tool/thinking presets for planning, execution, and subagents. Use when selecting or standardizing models by task role.
---

# Model Presets

This repo includes an `agent-presets` extension that reads `.pi/agent-presets.json`.

## Setup

Copy the example and edit model ids for your account/provider setup:

```bash
cp .pi/agent-presets.example.json .pi/agent-presets.json
```

## Preset Shape

```json
{
  "presets": {
    "planner": {
      "provider": "anthropic",
      "model": "claude-opus-4-1",
      "thinkingLevel": "high",
      "tools": ["read", "bash", "mcporter_list", "elicit_plan_questions", "marionette_draft"]
    }
  }
}
```

`model` may also be `provider/model-id` when `provider` is omitted.

## Usage

- `/preset` — list presets
- `/preset planner` — apply one preset
- `/plan ...` — force compiler-checked Marionette draft mode
- `/approve-plan` — bind the validated plan and execute in an isolated worktree
- `/approve-plan active` — explicit active-checkout override
- `/simple ...` — bypass automatic workflow routing once
- `run_subagents` — run parallel `pi -p` subagents; jobs default to current/heuristic model selection, set each job's `model` for multi-model comparison
