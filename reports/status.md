# Status

## 2026-12-23: baseline script

Done:
- `scripts/baseline.mjs` and `src/` (read-only, GET only, tested offline with `npm test`).
- The real repo list and the reports live in the gitignored `private/` folder. This repo is public, so it holds only code, an example config and docs.
- Numbers were checked by hand against separate `gh` commands for two repos (PR count, median size, median hours, CI runs, branch count, stale branches).

Open:
- Docs-only PR share is not measured (one extra call per PR).
- A run takes about two minutes and about 1300 calls (from the README; not timed again here).
- The plan tier and approver account decision is not recorded yet.

Merged (PR #1).

## 2026-12-23: phase 2, shared layer

Done:
- `AGENTS.md`, `CLAUDE.md`, reusable `checks.yml` and `repo-hygiene.yml`, `templates/`, `scripts/apply.mjs`, `scripts/post-review.mjs`, example config, tests (`npm test`).
- No model call on GitHub: the agent review is recorded locally with `post-review.mjs`.

Released and in use:
- Tags `v1.0.0` and `v1.0.1` are on origin. `v1.0.1` is the version in use (per the platform owner).
- Adoption, updates and rollback are in `docs/runbook.md`. The champion guide, `docs/champion-guide.md`, is a proposal and has not been tried with a team.

Open:
- Check names on a real pull request: confirm with runbook step 3 for each repo.
- Second approver account not created, so `enforce_protected` and code owner review stay off. Approval by a second person and `agent-review` as a required check are not in force.
- Owner steps are listed in `docs/shared-layer.md`.
