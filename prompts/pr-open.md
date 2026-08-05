Open a GitHub PR for the current branch.

Requirements:

- Preserve Markdown newlines by writing the body to a temp file and using `gh pr create --body-file "$tmp"`.
- Do not use inline `--body` for multiline content.
- Check whether a PR already exists first; edit it instead of creating a duplicate.
- Check `gh stack view --json`; for an already stack-enabled branch, use `gh stack submit --auto --open` for ready PRs (omit `--open` for drafts), then `gh pr edit --body-file`, instead of creating an ordinary PR. Never initialize a stack without prior user opt-in.
- Include Summary and Test plan sections unless the user provided a different template. Make Test plan 2–4 simple manual steps for trying the feature and checking the expected result; omit automated commands, CI checks, and passing-test counts.
- After creating or updating the PR, immediately start `watch_agent` without asking so draft/non-draft CI and review changes feed back into this parent session.
