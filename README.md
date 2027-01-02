# platform-config

Shared GitHub checks, templates and measurements for my repos.

## Shared layer

Rules (`AGENTS.md`), reusable workflows, templates, `scripts/apply.mjs` and `scripts/post-review.mjs`. See `docs/shared-layer.md` for how a repo adopts it, the owner steps and what is not verified. [`docs/runbook.md`](docs/runbook.md) gives the adoption steps, updates, rollback, owners and common failures. [`docs/champion-guide.md`](docs/champion-guide.md) is a proposal for a team champion's weekly work; it has not been tried with a team. `post-review` (optional) records a local review as a commit status: anyone with write access can post it, so it is a record, not proof. The real repo list lives in `private/rollout.json` (ignored by git); `config/rollout.example.json` shows the shape.

## Housekeeping check

`scripts/housekeeping-check.sh` audits a local workspace root in read-only mode by default. It reports dirty/unpushed/stash counts, extra and prunable worktrees, duplicate remotes, stray files at non-repo roots (allowlisting `.DS_Store`, `.agents`, `documents`, `*.code-workspace`, plus any `--allow <pattern>`), dormant repos (report-only), and `.agents` log age.

```
bash scripts/housekeeping-check.sh --root /path/to/codebase
bash scripts/housekeeping-check.sh --root /path/to/codebase --clean
```

`--clean` performs only `git worktree prune` on discovered repos and deletes log files under `<agents-dir>/*/*/logs/*` older than 7 days (change with `--log-days`). It never deletes repos, branches, stashes, or `brief.md` files.

## Baseline script

`scripts/baseline.mjs` measures how each repo in `config/repos.json` works today, so later changes can be compared against it. It only reads from GitHub.

Needs Node 22 or newer and an authenticated `gh` (`gh auth status`). No dependencies.

```
npm test            # unit tests, no network
npm run baseline    # writes private/reports/baseline-<date>.json and .md
```

It makes about 1300 GET calls, at most 10 at once and about 11 per second, and takes around two minutes. It prints progress and calls used. A secondary rate limit is waited out (bounded, from `retry-after`). If fewer than 100 calls are left in the hourly limit, or a repo fails, the run ends with exit code 2 and writes a `-partial` report in which failed repos are marked as errors.

The repo list lives in `private/repos.json`, which is gitignored: real repo names and real numbers never go into this public repo. Copy `config/repos.example.json` to `private/repos.json` and edit it, or pass `--config <file>`. The script stops with a message if the file is missing. Reports are written to `private/reports/` (change with `--out <dir>`).

The config holds the owner, the 90 day window, the 30 day stale branch limit and the repo list. `work_branch` is the branch where work lands when it is not the default branch (for example `dev`). Protection is reported for both.

### Safety

Every call goes through `src/gh.mjs`, which refuses any method except GET, refuses GraphQL and extra `gh` arguments (tested in `test/gh.test.mjs`). No repo or setting is changed. Reports contain no tokens, emails, names, commit messages or PR titles.

### What the numbers mean

The report lists the exact definition of every metric. Short version:

- Null means unknown, never zero. Each null has a reason in the report (no CI workflows, no merged PRs, plan limit, and so on).
- PRs are those merged in the last 90 days. Hours are merged_at minus created_at. Median is the middle value, p90 is nearest rank. n is shown and n under 5 is flagged.
- CI pass rate is success over success, failure and timed out. Cancelled, skipped and running runs are left out. CI minutes are wall clock, not billed minutes.
- Reviews are submitted GitHub reviews. Reviews of a PR by its own author are counted apart.
- Headline PR numbers cover PRs merged into the work branch only. The count per base (work, default, other) is shown, and the JSON has the same values over all PRs.
- CI time is the median over head commits of the longest pull request run (what a PR waits for). Per run and per workflow medians are in the JSON.
- Stale unmerged branches are older than 30 days, ahead of the work branch and have no merged PR from that branch name. The broader "ahead of work" count also includes squash-merged branches.
- Every report records the script git sha, a dirty flag, the config, the schema version and the node version.

### What they do not mean

- Reviews done outside GitHub (a local agent, chat, pairing) are invisible. Zero reviews is not zero review.
- Docs-only share of PRs is not measured (one extra call per PR).
- Organisation level rulesets are not included in the ruleset count.
- A single run is one point in time. Re-run to compare.

### Sample output (made-up numbers)

| repo | work branch | PRs 90d (work) | by base w/d/o | median h | reviews/PR | CI pass | stale unmerged | default prot. |
|---|---|---|---|---|---|---|---|---|
| example-app | main | 40 | 40/0/0 | 1.5 | 0.2 | 0.95 | 2 | no |
| example-service | dev | 20 | 15/4/1 | 0.5 | 0 | null | 0 | no |
