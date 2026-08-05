---
name: github-stack
description: Create, inspect, update, submit, sync, review, or merge GitHub stacked pull requests with the official gh-stack CLI extension. Use when asked about stacked PRs, PR stacks, dependent PRs, stack layers, or gh stack.
---

# GitHub Stacked PRs

Use GitHub's official public-preview `gh stack` extension. Require GitHub CLI 2.90+ and `github/gh-stack`; do not install or initialize it until the user opts in. Worktree tools ask once per session and use normal git worktrees if the user declines or setup fails.

## Flow

1. Inspect with `gh stack view --json` or `github_stack_status`.
2. Start with `gh stack init BRANCH --base TRUNK`; add review layers with `gh stack add BRANCH`.
3. Keep each layer independently reviewable and ordered by dependency.
4. After changing a lower layer, run `gh stack rebase --upstack`.
5. Submit with `gh stack submit --auto`; add `--open` only when every submitted layer is ready for review. Then edit any custom PR bodies with `gh pr edit --body-file`.
6. Sync merged stacks with `gh stack sync --prune`.
7. Merge from the bottom up. Auto-merge is unsupported; use a merge queue when configured.

Inside a stack-enabled worktree, keep additional layers in that worktree rather than creating one worktree per layer. If `gh stack view --json` says the branch is not in a stack, use the normal PR flow.
