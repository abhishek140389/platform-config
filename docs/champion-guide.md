# Champion guide

> **Proposal.** This has not been tried with any team yet. The weeks, measures and thresholds are plans to test, not results.

A champion is one person in a team who runs the shared setup for that team. The champion needs no admin rights. The repo owner still approves settings, and a person still merges protected paths. The steps are in [runbook.md](runbook.md).

Ground rules:

- Team repo names and numbers stay out of this public repo. The platform owner gives the champion the team's entries for the private config.
- Every change to a team repo goes through a pull request that a person merges.
- Keep it to about two hours a week (a proposed limit).

The one measure each week comes from `scripts/baseline.mjs`. It only reads from GitHub. It needs Node 22 or newer and `gh auth status` to pass. Run `node scripts/baseline.mjs --config <your team's config file>`. `--config` takes a file shaped like `config/repos.example.json`. It writes `private/reports/baseline-<date>.md` in this repo, which is gitignored. The README gives the run time and call count; this guide has not timed it. The report looks at the last 90 days, so a single week of change moves the numbers only a little. Compare week 6 with week 1, not one week with the next. A median or p90 with n under 5 is flagged in the report; treat it as no signal.

## Weeks

| Week | Do (small) | Measure (one thing, from the baseline report) | Record |
| --- | --- | --- | --- |
| 1 | Read `docs/shared-layer.md` and the runbook. Get the team's repo entries from the platform owner. Run the baseline once. | PRs merged in 90 days, per team repo (the n) | The n for each repo |
| 2 | Pick one pilot repo with few open PRs. Do the dry run and `--pr` (runbook step 1 and 2). Agree with the repo owner who merges the PR. | Stale unmerged branches | The count before any cleanup |
| 3 | After the PR merges, check the check names (runbook step 3). Get the owner's approval of the ruleset JSON, then apply it (runbook step 4). | CI pass rate for the pilot | The value |
| 4 | Ask two team members for one thing that got in their way. Fix the cause or write it down. | Reviews per PR. Only GitHub reviews count; reviews done elsewhere are invisible to the baseline. | The value |
| 5 | Fix the most common failure from the runbook table. Delete stale branches only from a list the owner approved by name. | Median hours from PR open to merge | The value |
| 6 | Run the baseline again. Compare every week 1 value with the week 6 value. Send the platform owner a short note: keep, change or cut. | All of the above against week 1 | The note |

## Signs to cut

The thresholds below are proposals. None has been measured.

- A required check that no pull request can pass for two working days.
- People merging around the rules: pushing to a protected branch, or merging with a red check, more than once.
- Median hours rising for three weeks in a row on a repo with n of 5 or more.
- CI pass rate falling, and the failures are setup problems (missing commands, wrong check names) rather than code.
- The champion spends more than two hours a week for three weeks.
- The team asks to skip checks on most pull requests. The docs-only skip is for docs-only changes, not a way around the checks.

To cut, follow the rollback steps in the runbook. Keep the baseline reports so the decision can be checked later.
