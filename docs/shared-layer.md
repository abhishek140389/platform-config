# The shared layer

What a repo gets, how it is applied, and what the owner still has to decide or click. Nothing here changes a GitHub setting by itself.

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| Rules | `AGENTS.md`, `CLAUDE.md` | Tool-neutral rules under 60 lines. `CLAUDE.md` imports them and adds Claude notes. |
| Checks | `.github/workflows/checks.yml` | Reusable. Secret scan (gitleaks, pinned by version and checksum), then install, lint, typecheck, test. |
| Hygiene | `.github/workflows/repo-hygiene.yml` | Reusable. Size warning, and a protected-path check that is off until enabled. |
| Templates | `templates/` | CODEOWNERS, PR template, SECURITY.md, dependabot.yml, two ruleset payloads. |
| Config | `config/rollout.example.json` | Shape of the real config. The real one is `private/rollout.json` (ignored by git). |
| Apply | `scripts/apply.mjs` | Renders all of the above into one repo. |
| Review record | `scripts/post-review.mjs` | Posts the local review result as a comment and a commit status. Optional. |
| Own CI | `.github/workflows/ci.yml` | This repo calls its own two workflows, with the same check names other repos get. |

## How a repo calls it

`apply` adds `.github/workflows/platform.yml` to the repo. It has two jobs, `checks` and `hygiene`, each a call to a reusable workflow in this repo pinned to a tag (`@v1.0.1`). The check names GitHub shows are `checks / checks` and `hygiene / hygiene`. The ruleset payloads require exactly those names. `agent-review` is added to the work branch only when the repo sets `require_agent_review: true` in the config (off for every repo today: the status is posted by hand, so requiring it would block every PR without a posted review). `config/rollout.example.json` shows the option on one example repo; no real repo uses it. A repo that already has its own CI skips `checks` in the config and lists its own check names under `existing_checks`.

`platform-config` is public, so every repo, public or private, calls the same workflows by tag. Nothing in them needs a secret. They run on `pull_request`, never `pull_request_target`, so a fork PR gets a read-only token and cannot reach secrets or write anything.

The check job runs on every pull request, so the required check always gets a result. It fails when a configured command fails. A docs-only PR skips install, lint, typecheck and test but still runs the secret scan. Docs-only means every changed path matches `^docs/|^README\.md$|^LICENSE(\.md)?$|^CHANGELOG\.md$`, compared with `--no-renames`, so code moved into `docs/` is still code. A repo whose `.md` files are the product (prompts, skills, agent files) or whose tests read docs sets `docs_only_skip: false` (or its own `docs_only_pattern`) in the config. A bad pattern runs everything.

### Secret scan

gitleaks runs with a fixed config (default rules). The repo's own `.gitleaks.toml`, `.gitleaksignore` (deleted from the checkout before the scan, because gitleaks reads it from the scanned folder whatever the flag says; proven with the real binary) and `gitleaks:allow` comments are ignored, so a PR cannot switch the scan off. A known false positive is accepted by listing its fingerprint (`commit:path:rule:line`, printed by gitleaks) under `gitleaks_ignore` in the config. It lands in the caller file as the `gitleaks-ignore` input, which is under `.github/`, a protected path, so a reviewer sees it. Checked against a real gitleaks 8.30.1 binary: the three flags work as described. A command that is not configured is listed as NOT CONFIGURED in the job summary and as a warning, never as a silent pass.

## Rulesets

`node scripts/apply.mjs <repo> --ruleset work` (or `production`) prints the JSON for that branch role. It is never sent. Branch roles come from the config: `work_branch` is where PRs land, `production_branch` is set only when it is a different branch. A repo with one branch only has the work role.

- work: pull request required, no force push or delete, required checks, squash or merge allowed.
- production: same, but merge commits only, so promotion keeps history. It never requires `agent-review`: a promotion PR carries commits that were reviewed on earlier PRs.

`require_code_owner_review` is false until a second approver account exists. Add `--code-owner-review` then.

`templates/rulesets/tags.json` protects `v*` tags (no update, deletion or force move). It is for this repo, so a pinned tag cannot be moved: `gh api -X POST repos/<owner>/platform-config/rulesets --input templates/rulesets/tags.json`. It is active.

The scripts do not update or remove an existing ruleset: `apply` only prints a new one. The runbook (`docs/runbook.md`) has the `gh api` commands to list and delete rulesets. It has no update command.

## Protected paths

CODEOWNERS and the hygiene default cover `.github/`, `infra/`, `terraform/`, auth, secrets, deploy files, CODEOWNERS, SECURITY.md, AGENTS.md, CLAUDE.md, package manifests and lockfiles. Once `enforce_protected` is on, a Dependabot PR that bumps a manifest also needs the second approver.

When no second approver is configured, `apply` puts the repo owner in CODEOWNERS and prints a warning. The owner cannot approve their own PR, so enforcement stays off in the caller even if the config asks for it. CODEOWNERS written by `apply` has a `managed-by` marker, so a later run can change the approver; a CODEOWNERS without the marker is never touched.

## Dependabot

`dependabot.yml` has github-actions plus one ecosystem for the stack, weekly, grouped, `target-branch` set to the work branch. Per repo: `dependabot_ecosystem: false` keeps only github-actions (for repos whose versions are pinned on purpose), `dependabot_ignore: [names]` ignores packages, `skip: ["dependabot"]` drops the file. Security updates still go to the default branch. `apply` leaves a caller alone, with a warning, when it is pinned by commit SHA or sits on another major version than the config. Otherwise it never lowers the tag (it reads `@vX.Y.Z`, prereleases and `@sha # vX.Y.Z`, all `uses:` lines, and keeps the highest) in a caller or the version in a rules block that is already newer than the config, so a Dependabot bump of `@v1.0.0` survives a re-run.

## Agent rules block text

The block is Prettier-clean (blank line after every heading and around the markers), so a repo that runs `prettier --check .` stays green; a test checks the structure and, when Prettier is available, the real thing. It never says a command is "not configured". A repo can set `local_commands` (one line of text, for agents: what to run before a commit, or where its own rules say so). Without it the block lists the commands CI runs, or says "see this repo's own rules above". The rules name no gate that does not exist: they say "the repo's CI", whatever that is. `SECURITY.md` offers private vulnerability reporting only when the repo is `visibility: "public"` in the config, because it does not exist for private repos.

## Agent rules block

Repos read the rules from a copy, not a link. `apply` writes the shared rules and a short "This repo" part between `<!-- platform-config:begin vX -->` and `<!-- platform-config:end -->` markers in `AGENTS.md` (or `CLAUDE.md` when that is the only rules file). The copy works offline, shows its version, and tools that do not follow links still see it. A second run replaces only what is between the markers. If the repo's `.gitignore` would skip a file `apply` writes (for example `*.md`), the run warns, exits 3 and `--pr` refuses; add a `!` line to the repo's `.gitignore` or use `--force-add`. The file's line endings are kept. A block with a missing, repeated or reversed marker is an error and nothing is written. `apply` also refuses to write through a symlink that leaves the clone. Text outside them is the repo's own and wins. If `AGENTS.md` and `CLAUDE.md` are separate files and `CLAUDE.md` does not import `AGENTS.md`, apply warns and leaves it.

## Review record

```
node scripts/post-review.mjs --repo owner/name --pr 12 --verdict review.json          # dry run
node scripts/post-review.mjs --repo owner/name --pr 12 --verdict review.json --post    # sends
```

Verdict file: `{ "sha": "<40 hex head sha>", "reviewer": "", "model": "", "attempt": 1, "summary": "", "findings": [{ "severity": "high|medium|low|info", "status": "open|fixed|answered|ticketed", "title": "", "note": "" }] }`.

- `success`: valid file, same sha as the PR head, no open high or medium finding.
- `failure`: at least one open high or medium finding.
- `error`: file missing, unreadable or invalid, review of another commit, or attempt past 2.

A new commit has no `agent-review` status, so it needs a new review. One comment is kept up to date instead of a new one per run. Text is escaped (HTML, markdown, mentions) and capped.

This is a record, not proof. Anyone with write access can post the same status. No model is called and no model key is stored on GitHub.

## Owner steps (nothing here was run)

1. Make this repo public: `gh repo edit <owner>/platform-config --visibility public --accept-visibility-change-consequences`. Check first that no tracked file names a private repo (`npm test` has a test for it when `private/rollout.json` exists).
2. Tag each release so callers can pin it. `v1.0.0` and `v1.0.1` are tagged and the tag ruleset is active. For a new release: `git tag vX.Y.Z && git push origin vX.Y.Z`. The tag must exist before a caller PR can pass. Rulesets on `v*` tags (`templates/rulesets/tags.json`) stop a tag from being moved afterwards.
3. Set `approver` in `private/rollout.json` to the second account. Until then `apply` uses the repo owner as code owner and warns (`--approver @name` overrides for one run).
4. Per repo: `node scripts/apply.mjs <repo>` to read the diff, then `--pr`. The PR touches `.github/`, so a human merges it.
5. After the first PR run, check the real check names: `gh api repos/<owner>/<repo>/commits/<sha>/check-runs --jq '.check_runs[].name'`. They must equal `checks / checks` and `hygiene / hygiene`.
6. Rulesets, after approval: `node scripts/apply.mjs <repo> --ruleset work > r.json && gh api -X POST repos/<owner>/<repo>/rulesets --input r.json`. Private repos need a paid plan for this. Public repos can use rulesets for free.
7. Delete branch on merge: `gh api -X PATCH repos/<owner>/<repo> -F delete_branch_on_merge=true`. Not for a repo with two branches until its work-branch ruleset is active: with the setting on, merging the work branch into production deletes the work branch. `apply` prints this per repo.
8. When the approver account exists: set `"enforce_protected": true` for the repo in the config, re-run apply, and render rulesets with `--code-owner-review`.
9. SECURITY.md points to GitHub private vulnerability reporting. Switch it on per public repo: `gh api -X PUT repos/<owner>/<repo>/private-vulnerability-reporting`.
10. If a repo limits which actions may run (Settings, Actions, General), allow `<owner>/platform-config/*` and the pinned actions listed in the two workflow files.

## Tests that guard what is public

`test/leak.test.mjs` scans every tracked or unignored file (name and content) for private repo names from `private/rollout.json` and `private/repos.json`, home paths, email addresses, tokens, the git user name and the local username. The owner login may appear only inside an `<owner>/platform-config` URL. Run `LEAK_HISTORY=1 npm test` to also check every commit not on `origin/main`: author names, only `noreply` emails, messages, changed file names and added lines. Run it on the final history before the first push.

## Verified on GitHub

- `apply.mjs --pr` was used for the real rollout.
- The check names `checks / checks` and `hygiene / hygiene`, the work-branch ruleset JSON, the tag ruleset, and the shared checks, work in both private and public callers.
- A PR with a made-up secret failed the secret scan, as intended.
- A PR with code moved into `docs/` failed as intended. The docs-only rule does not skip code, even when it sits in `docs/`.

## Not verified

- `post-review.mjs --post`.
- `enforce_protected` with a real approval by a second account (no second account exists).
- Fork pull requests.
- A repo whose `working-directory` is not the root.
- `actionlint` was not installed, so the workflow files were not linted with it.
- That gitleaks `--log-opts` with the PR range behaves on a shallow or merge-ref checkout. Not checked on its own.
