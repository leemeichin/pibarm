---
name: pr-open
description: Open GitHub pull requests with newline-safe bodies. Use when asked to create, open, draft, or update a PR description/body.
---

# PR Open

Use `gh pr create` with `--body-file`, not inline `--body`, so Markdown newlines survive. Enable repository and watcher tools with `search_tools` if they are inactive.

## Flow

1. Check branch/status with `git status --short --branch` and `repo_status` when available.
2. Run `gh stack view --json`. If the branch is stacked, load the `github-stack` skill, use `gh stack submit --auto --open` for ready PRs (omit `--open` for drafts) instead of `gh pr create`, then apply custom bodies with `gh pr edit --body-file`.
3. Otherwise, get or infer title, base branch, draft state, and body content.
4. Write the PR body to a temp file with a quoted heredoc.
5. Run `gh pr create --title ... --body-file "$tmp"`.
6. Print the PR URL.
7. Immediately start `watch_agent` for every created or updated PR without asking, including drafts, so CI and review changes feed back into the parent session.

## Body pattern

```bash
tmp=$(mktemp)
cat > "$tmp" <<'EOF'
## Summary
- ...

## Test plan
- Open or run ...
- Try ...
- Confirm ...
EOF

gh pr create --title "..." --body-file "$tmp"
```

Rules:

- Never pass multiline Markdown through `--body "...\n..."`.
- Keep Test plan to 2–4 simple, user-facing manual steps and expected results. Do not list automated test commands, CI checks, or passing-test counts; CI already reports them.
- Use `--draft` if the user asks for draft or checks are unfinished.
- If a PR already exists for the branch, use `gh pr edit --body-file "$tmp"` instead of creating a duplicate.
- Always start the watcher after creating or updating the PR. GitHub uses PR/check status; SourceHut uses forge-native builds; unsupported forges need an explicit `watchCommand`.
- Do not convert an ordinary branch into a stack during PR opening; stack initialization requires the user's prior opt-in.
