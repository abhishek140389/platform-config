# Runbook: adopting the shared setup

How a team moves one repo onto the shared layer, how to update it, how to roll it back, and what usually goes wrong. The full reference is [shared-layer.md](shared-layer.md). This page gives the order of work.

Terms used here:

- **Ruleset**: GitHub's per-branch rule set. It says what a change needs before it can land (a pull request, passing checks, no force push).
- **Required check**: a named check that must pass before a pull request can merge.
- **Work branch**: the branch pull requests land in (`main` or `dev`, set per repo in the config).
- **Dry run**: `apply` prints what it would change and sends nothing.

Not in force today, on purpose: approval by a second person, and `agent-review` as a required check. The approver in the config is still a placeholder, so the repo owner is the code owner and cannot approve their own pull request. `agent-review` is off in every repo (`require_agent_review` is not set). Both are listed under "Not verified" in [shared-layer.md](shared-layer.md).

## Adopt a repo in 4 steps

```mermaid
flowchart LR
  a["1. Config and dry run"] -->|"private config entry"| b["2. PR with shared files"]
  b -->|"human merges PR"| c["3. Check names"]
  c -->|"owner approves ruleset JSON"| d["4. Rules on"]
```

Each step needs the previous one. Step 4 turns merging rules on, so it comes last: switched on early, it blocks every pull request that has no check result yet.

Before step 1, have:

- Node 22 or newer (`engines` in `package.json`). The scripts use only Node's built-in modules, and `package.json` lists no dependencies, so there is nothing to install.
- `gh` installed, `gh auth status` passing, and access to the repo.
- The private config, `private/rollout.json` (a copy of `config/rollout.example.json`), with these fields set:
  - `owner`: the GitHub login that owns the repos.
  - `platform_repo`: `<owner>/platform-config`, the repo the shared workflows are called from.
  - `ref`: a released tag such as `v1.0.1`. Callers are pinned to it.
  - `approver`: a second account as `@name`. While it is empty or still the placeholder `@REPLACE_WITH_APPROVER`, `apply` uses the repo owner as code owner, prints a warning, and enforcement stays off.
  - `repos`: one entry per repo, keyed by repo name.

1. **Config entry and dry run.** Copy `config/rollout.example.json` to `private/rollout.json` (gitignored) and add the repo: work branch, production branch if any, and the four commands. Then run `node scripts/apply.mjs <repo>`. It clones the repo into a temporary folder, prints the planned changes and the owner steps, and sends nothing. Read every `WARNING` line. Exit code 3 means the repo's `.gitignore` hides a file `apply` would write.
2. **PR with the shared files.** Run `node scripts/apply.mjs <repo> --pr`. It pushes `chore/housekeeping` to the repo and opens a pull request into the work branch. The PR changes `.github/`, so a person other than the author merges it. That is a rule in `AGENTS.md`; GitHub does not enforce it until hygiene enforcement is on.
3. **Check the names on the PR, then merge.** While the PR is open, after its first run, list the check names on its head commit:

   ```
   gh api repos/<owner>/<repo>/commits/<sha>/check-runs --jq '.check_runs[].name'
   ```

   The names must be exactly `checks / checks` and `hygiene / hygiene`, plus any `existing_checks` the config lists. Step 4 makes the ruleset wait for these exact names. If a name differs, fix the caller or the config and push before merging. A required name that never reports blocks every pull request. Then a person merges the PR.
4. **Rules, after the owner approves.** Print the ruleset and show the exact file to the repo owner: `node scripts/apply.mjs <repo> --ruleset work > r.json`. `AGENTS.md` requires the owner's written approval before settings change. Then create it: `gh api -X POST repos/<owner>/<repo>/rulesets --input r.json`. Rulesets on a private repo need a paid plan. A repo with a production branch also gets `--ruleset production`.

## Update to a new version

1. **Platform owner:** push a new tag, for example `git tag v1.0.2 && git push origin v1.0.2`. While the tag ruleset in `templates/rulesets/tags.json` is active, a tag cannot be moved, updated or deleted.
2. **Team:** set `ref` in the repo's private config to the new tag, run `node scripts/apply.mjs <repo>` (dry run), read the diff, then run it with `--pr`.
3. What `apply` does to an existing repo: raises the tag in `.github/workflows/platform.yml` when the config is newer, never lowers it, leaves a commit-pinned or other-major caller alone with a warning, and refreshes the rules block between its markers. Text outside the markers is not touched.
4. If the new version changes a check name, the ruleset must change too. `apply` only prints a new ruleset. It has no command to update an existing one (the scripts have no update command), so that step is manual (reason not recorded in the code).

## Roll back

Order matters: remove the required checks before removing the workflow file. If the workflow is gone while the ruleset still requires its checks, pull requests wait for checks that never run. Nothing below has been tried on a real repo.

- **A repo.** Two steps, in this order.
  1. The repo owner edits the work-branch ruleset in Settings, Rules, and removes only the shared check names (`checks / checks`, `hygiene / hygiene`). Keep the repo's own checks from `existing_checks` if their workflow stays. To find the ruleset ID: `gh api repos/<owner>/<repo>/rulesets --jq '.[]|{id,name,target}'`. `gh api -X DELETE repos/<owner>/<repo>/rulesets/<id>` removes the whole ruleset, including the pull request and no-force-push rules, so it would have to be created again. The owner confirms the ID first. Never delete a ruleset whose target is `tag`.
  2. Revert the platform merge in a new pull request: `git revert -m 1 <sha>` for a merge commit, or `git revert <sha>` for a squash commit. A person merges it, since it touches `.github/`.

  Do not re-create the ruleset from `node scripts/apply.mjs <repo> --ruleset work` unedited after a rollback: that output lists the shared checks again.
- **A version.** `apply` never lowers a tag. Edit the `uses:` lines in `.github/workflows/platform.yml` back to the older tag by hand, in a pull request. Do not move a tag: tags are protected while the tag ruleset is active. Fix a bad release with a new patch tag.
- **A ruleset, in an emergency** (nothing can merge). The repo owner makes the change in the first item above. The template has no bypass actors, so a team member cannot push around it. Do not push to the protected branch to get around it.

## Who owns what

| Who | Owns | Where it is written |
| --- | --- | --- |
| Platform owner (`owner` in the config) | Tags, scripts, templates, this repo | `README.md` |
| Repo owner | Repo settings, rulesets, plan, visibility, approving ruleset JSON | `AGENTS.md`, "Needs a human" |
| Second approver | Protected paths (not set up: the config holds a placeholder) | `docs/shared-layer.md`, "Protected paths" |
| Human merger | PRs that touch `.github/`, `AGENTS.md`, `CLAUDE.md`, manifests, lockfiles, infra, auth, secrets or deploy files | `AGENTS.md`, "Needs a human" |
| Champion | Weekly checks | [champion-guide.md](champion-guide.md) (proposal) |
| Coding agent | Opens PRs, runs the review, never changes settings or merges protected paths | `AGENTS.md` |

## What usually goes wrong

| Symptom | Cause | Fix |
| --- | --- | --- |
| Dry run exits 3, `--pr` stops with exit 2 | The repo's `.gitignore` hides a file `apply` writes, such as `*.md` | Add a `!` line for that file to the repo's `.gitignore`. `--force-add` only after the owner agrees. |
| Two CI systems run, or a check nobody set up | The repo already has its own CI | Set `skip: ["checks"]`, list its check names in `existing_checks`, and set `local_commands`. The `example-pnpm-monorepo` entry in `config/rollout.example.json` shows this. |
| Work branch deleted after a merge | Delete-branch-on-merge was on in a repo with a production branch, before the work-branch ruleset was active | Turn the setting on only after the work-branch ruleset is active. `apply` prints this per repo. Restore a deleted branch only from a commit SHA the owner names. |
| Green check, nothing tested | The job summary says `skipped (docs-only pull request)` or `NOT CONFIGURED` | Read the job summary. Set the missing command in the config. A PR that changes code is never docs-only. |
| Old open PRs cannot merge | The PR was opened before the shared file existed | Merge the work branch into the PR branch and push. The new commit starts a new check run. Confirm with the check-runs command. |
| Dependency PRs passed, but before the new check existed | They ran before the required check was added, so the check has no result on them. Likely cause, not tested. | Ask Dependabot to rebase the PR, or close and reopen it, so a new check run starts. |
| Security policy points to private reporting, and it does not work | Private vulnerability reporting is off | Owner turns it on: `gh api -X PUT repos/<owner>/<repo>/private-vulnerability-reporting`. Only public repos get this text. |
| Required check never reports | The repo's Actions policy blocks the shared workflows | Owner allows `<owner>/platform-config/*` and the pinned actions in the two workflow files (`docs/shared-layer.md`, owner step 10). |
| Secret scan fails with "not a fingerprint" | An entry in `gitleaks_ignore` is not in `commit:path:rule:line` form | Copy the fingerprint gitleaks prints for that finding. |
