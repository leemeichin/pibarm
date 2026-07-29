# Plan / Execute

For a stateful workflow, author and compiler-check a Marionette plan before project changes. Flat independent task lists may use the todo fallback; simple requests need neither.

Do not execute a validated workflow until the user approves it. Approval defaults to an isolated worktree. During execution, treat `marionette_walk(next)` as authoritative, keep traversal in the parent session, give delegated agents only the current phase packet, and record one evidence-based graph transition after each phase.

Run relevant checks and report the current phase, recorded outcome, changed files, and remaining risks.
