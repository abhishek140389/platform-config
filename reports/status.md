# Status

## 2026-12-23: baseline script

Done:
- `scripts/baseline.mjs` and `src/` (read-only, GET only, tested offline with `npm test`).
- The real repo list and the reports live in the gitignored `private/` folder. This repo is public, so it holds only code, an example config and docs.
- Numbers were checked by hand against separate `gh` commands for two repos (PR count, median size, median hours, CI runs, branch count, stale branches).

Open:
- Docs-only PR share is not measured (one extra call per PR).
- A run takes about two minutes and about 1300 calls.
- The plan tier and approver account decision is not recorded yet.

Next: review and merge this branch, then the secret scan of public repos.

## 2026-12-23: phase 2, shared layer

Done:
- `AGENTS.md`, `CLAUDE.md`, reusable `checks.yml` and `repo-hygiene.yml`, `templates/`, `scripts/apply.mjs`, `scripts/post-review.mjs`, example config, tests (`npm test`).
- No model call on GitHub: the agent review is recorded locally with `post-review.mjs`.

Not done or open:
- Nothing pushed, tagged or applied. Workflows not run on GitHub; check names unverified.
- Second approver account not created, so `enforce_protected` and code owner review stay off.
- Owner steps are listed in `docs/shared-layer.md`.
