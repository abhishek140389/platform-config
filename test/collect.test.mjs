import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRepo, paginate, pool, CAPS } from '../src/collect.mjs';
import { makeApi, emptyRepoRoutes, noPrRoutes, ok, ago, NOW } from './fixtures.mjs';

const run = (api, extra = {}) => collectRepo({ api, owner: 'o', repo: 'r', now: NOW, windowDays: 90, staleDays: 30, ...extra });
const B = 'repos/o/r';

test('empty repo: no crash, nulls with reasons, no zero for unknowns', async () => {
  const row = await run(makeApi(emptyRepoRoutes()));
  assert.equal(row.error, null);
  assert.equal(row.metrics.prs_merged_last_90d, 0);
  assert.equal(row.metrics.has_claude_md, null);
  assert.match(row.null_reasons.has_claude_md, /empty/);
  assert.equal(row.metrics.ci_pass_rate, null);
  assert.equal(row.metrics.default_branch_protected, false);
  assert.equal(row.metrics.branch_count, 0);
  assert.equal(row.metrics.branches_older_than_30d_unmerged, null);
});

test('repo with no PRs and no workflows', async () => {
  const row = await run(makeApi(noPrRoutes()));
  assert.equal(row.metrics.prs_merged_last_90d, 0);
  assert.equal(row.metrics.median_hours_open_to_merge, null);
  assert.equal(row.metrics.ci_runs_last_90d, 0);
  assert.equal(row.metrics.ci_pass_rate, null);
  assert.equal(row.metrics.median_ci_minutes, null);
  assert.match(row.null_reasons.ci_pass_rate, /no CI workflows/);
  assert.equal(row.metrics.has_claude_md, true);
  assert.equal(row.metrics.has_codeowners, true);
  assert.equal(row.metrics.has_agents_md, false);
  assert.equal(row.metrics.branch_count, 1);
  assert.equal(row.metrics.branches_older_than_30d_unmerged, 0);
});

test('403 on protection and rulesets gives null with plan reason; 404 gives false', async () => {
  const plan = { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } };
  const row = await run(makeApi({ ...noPrRoutes(), [`${B}/branches/main/protection`]: plan, [`${B}/rulesets`]: plan }));
  assert.equal(row.metrics.default_branch_protected, null);
  assert.match(row.null_reasons.default_branch_protected, /paid plan/);
  assert.equal(row.metrics.ruleset_count, null);
  assert.match(row.null_reasons.ruleset_count, /paid plan/);
  const row2 = await run(makeApi(noPrRoutes()));
  assert.equal(row2.metrics.default_branch_protected, false);
  assert.equal(row2.metrics.ruleset_count, 0);
});

test('unreadable repo returns an error row', async () => {
  const row = await run(makeApi({}));
  assert.match(row.error, /404/);
});

test('work branch differs from default: both protections reported', async () => {
  const routes = {
    ...noPrRoutes(),
    [B]: ok({ default_branch: 'main' }),
    [`${B}/branches/dev/protection`]: ok({}),
    [`${B}/git/trees/dev?recursive=1`]: ok({ tree: [{ path: 'AGENTS.md' }] }),
    [`${B}/branches?per_page=100&page=1`]: ok([{ name: 'main', commit: { sha: 'a' } }, { name: 'dev', commit: { sha: 'b' } }]),
  };
  const row = await run(makeApi(routes), { workBranchCfg: 'dev' });
  assert.equal(row.default_branch, 'main');
  assert.equal(row.work_branch, 'dev');
  assert.equal(row.metrics.default_branch_protected, false);
  assert.equal(row.metrics.work_branch_protected, true);
  assert.equal(row.metrics.has_agents_md, true);
  assert.equal(row.metrics.has_claude_md, false);
});

test('paginate reads every page and records a cap instead of cutting silently', async () => {
  const mk = (n, start) => Array.from({ length: n }, (_, i) => ({ i: start + i }));
  const api = makeApi({
    'x?per_page=100&page=1': ok(mk(100, 0)),
    'x?per_page=100&page=2': ok(mk(100, 100)),
    'x?per_page=100&page=3': ok(mk(7, 200)),
  });
  const r = await paginate(api, 'x');
  assert.equal(r.items.length, 207);
  assert.equal(r.capped, false);
  const capped = await paginate(api, 'x', { maxPages: 2 });
  assert.equal(capped.items.length, 200);
  assert.equal(capped.capped, true);
  assert.equal(CAPS.perPage, 100);
});

test('paginate returns the error status of a failing page', async () => {
  const api = makeApi({ 'x?per_page=100&page=1': { status: 403, body: { message: 'no' } } });
  const r = await paginate(api, 'x');
  assert.equal(r.status, 403);
  assert.equal(r.items.length, 0);
});

test('pool limits concurrency to the given number', async () => {
  let active = 0;
  let peak = 0;
  await pool(Array.from({ length: 20 }, (_, i) => i), 5, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 1));
    active--;
  });
  assert.equal(peak, 5);
});

test('full repo: PRs over two pages, reviews, CI with cancelled runs, stale branch', async () => {
  const prList = (nums) => nums.map((n) => ({ number: n, created_at: ago(30 * 24 + 10), merged_at: ago(30 * 24), updated_at: ago(30 * 24), user: { login: 'a' }, base: { ref: 'main' } }));
  const page1 = prList(Array.from({ length: 100 }, (_, i) => i + 1));
  const page2 = [...prList([101]), { number: 102, created_at: ago(200 * 24), merged_at: null, updated_at: ago(100 * 24), user: { login: 'a' }, base: { ref: 'main' } }];
  const routes = {
    ...noPrRoutes(),
    [`${B}/actions/workflows?per_page=1`]: ok({ total_count: 1 }),
    [`${B}/actions/runs?created=${encodeURIComponent('>=2026-09-24T12:00:00Z')}&per_page=100&page=1`]: ok({
      total_count: 3,
      workflow_runs: [
        { status: 'completed', conclusion: 'success', event: 'pull_request', head_sha: 's1', name: 'ci', run_started_at: ago(5), updated_at: ago(4.9) },
        { status: 'completed', conclusion: 'cancelled', run_started_at: ago(5), updated_at: ago(4.9) },
        { status: 'completed', conclusion: 'failure', run_started_at: ago(5), updated_at: ago(4.8) },
      ],
    }),
    [`${B}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`]: ok(page1),
    [`${B}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=2`]: ok(page2),
    [`${B}/pulls/*`]: (p) => {
      if (p.includes('/reviews')) return ok(p.includes('/pulls/1/') ? [{ state: 'APPROVED', user: { login: 'b' } }] : []);
      if (p.includes('/commits')) return ok([{ sha: 'c1' }]);
      return ok({ additions: 3, deletions: 1 });
    },
    [`${B}/commits/c1/check-runs?per_page=100`]: ok({ total_count: 1, check_runs: [{ conclusion: 'failure' }] }),
    [`${B}/branches?per_page=100&page=1`]: ok([{ name: 'main', commit: { sha: 'm' } }, { name: 'old', commit: { sha: 'o1' } }, { name: 'new', commit: { sha: 'n1' } }]),
    [`${B}/commits/o1`]: ok({ commit: { committer: { date: ago(60 * 24) } } }),
    [`${B}/commits/n1`]: ok({ commit: { committer: { date: ago(24) } } }),
    [`${B}/compare/main...old?per_page=1`]: ok({ ahead_by: 2 }),
    [`${B}/pulls?state=closed&head=o%3Aold&per_page=100`]: ok([{ merged_at: ago(70 * 24) }]),
  };
  const api = makeApi(routes);
  const row = await run(api);
  const m = row.metrics;
  assert.equal(m.prs_merged_last_90d, 101);
  assert.equal(m.median_pr_size_lines, 4);
  assert.equal(m.share_of_prs_with_zero_reviews, 0.99);
  assert.equal(m.ci_runs_last_90d, 3);
  assert.equal(m.ci_pass_rate, 0.5);
  assert.equal(m.share_of_merged_prs_first_head_commit_failed_check, 1);
  assert.equal(m.branch_count, 3);
  assert.equal(m.branches_older_than_30d_unmerged, 0); // the old branch has a merged PR (squash)
  assert.equal(m.branches_older_than_30d_ahead_of_work, 1);
  assert.equal(m.prs_by_base.work, 101);
  assert.equal(m.median_ci_minutes, 6); // one PR commit, longest run 6 min
  assert.deepEqual(row.caps, []);
  assert.deepEqual(row.small_n, ['median_ci_minutes (n=1)']);
});

test('only GET-shaped paths are requested (no mutation verbs in paths)', async () => {
  const api = makeApi(noPrRoutes());
  await run(api);
  assert.ok(api.calls.length > 0);
  assert.ok(api.calls.every((p) => p.startsWith('repos/')));
});

// Shared routes for PR window and base branch tests.
const prRoutes = (list, extra = {}) => ({
  ...noPrRoutes(),
  [`${B}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`]: ok(list),
  [`${B}/pulls/*`]: (p) => (p.includes('/reviews') ? ok([]) : ok({ additions: 10, deletions: 2 })),
  ...extra,
});
const mkPr = (number, mergedAt, baseRef = 'main') => ({ number, created_at: mergedAt, merged_at: mergedAt, updated_at: mergedAt, user: { login: 'a' }, base: { ref: baseRef } });

test('window edges: merged exactly at the start counts, one second earlier does not', async () => {
  const start = new Date(NOW - 90 * 86400000);
  const row = await run(makeApi(prRoutes([mkPr(1, start.toISOString()), mkPr(2, new Date(start - 1000).toISOString()), mkPr(3, new Date(NOW + 1000).toISOString())])));
  assert.equal(row.metrics.prs_merged_last_90d, 1);
});

test('mixed base branches: headline is the work branch only, all PRs kept apart', async () => {
  const t = ago(48);
  const list = [mkPr(1, t, 'dev'), mkPr(2, t, 'dev'), mkPr(3, t, 'main'), mkPr(4, t, 'feat/x')];
  const routes = prRoutes(list, {
    [B]: ok({ default_branch: 'main' }),
    [`${B}/branches/dev/protection`]: ok({}),
    [`${B}/rules/branches/dev`]: ok([{}, {}]),
    [`${B}/git/trees/dev?recursive=1`]: ok({ tree: [] }),
    [`${B}/branches?per_page=100&page=1`]: ok([{ name: 'main', commit: { sha: 'a' } }, { name: 'dev', commit: { sha: 'b' } }]),
  });
  const row = await run(makeApi(routes), { workBranchCfg: 'dev' });
  assert.equal(row.metrics.prs_merged_last_90d, 2);
  assert.deepEqual(row.metrics.prs_by_base, { work: 2, default: 1, other: 1 });
  assert.equal(row.all_prs.values.prs_merged_last_90d, 4);
  assert.equal(row.metrics.median_pr_size_lines, 12);
  assert.equal(row.metrics.work_branch_rules_count, 2);
  assert.equal(row.metrics.default_branch_rules_count, 0);
});

test('truncated tree: absent files are null with a reason, present files stay true', async () => {
  const row = await run(makeApi({ ...noPrRoutes(), [`${B}/git/trees/main?recursive=1`]: ok({ truncated: true, tree: [{ path: 'CLAUDE.md' }] }) }));
  assert.equal(row.metrics.has_claude_md, true);
  assert.equal(row.metrics.has_agents_md, null);
  assert.equal(row.null_reasons.has_agents_md, 'git tree truncated');
  assert.ok(row.caps.length === 1);
});

test('stale branch with a merged PR is not in the headline but is in the broader count', async () => {
  const routes = {
    ...noPrRoutes(),
    [`${B}/branches?per_page=100&page=1`]: ok([{ name: 'main', commit: { sha: 'm' } }, { name: 'a', commit: { sha: 'a1' } }, { name: 'b', commit: { sha: 'b1' } }]),
    [`${B}/commits/a1`]: ok({ commit: { committer: { date: ago(40 * 24) } } }),
    [`${B}/commits/b1`]: ok({ commit: { committer: { date: ago(40 * 24) } } }),
    [`${B}/compare/main...a?per_page=1`]: ok({ ahead_by: 1 }),
    [`${B}/compare/main...b?per_page=1`]: ok({ ahead_by: 4 }),
    [`${B}/pulls?state=closed&head=o%3Aa&per_page=100`]: ok([{ merged_at: ago(50 * 24) }]),
    [`${B}/pulls?state=closed&head=o%3Ab&per_page=100`]: ok([{ merged_at: null }]),
  };
  const row = await run(makeApi(routes));
  assert.equal(row.metrics.branches_older_than_30d_unmerged, 1);
  assert.equal(row.metrics.branches_older_than_30d_ahead_of_work, 2);
});

test('warning when more PRs went into other bases than into the work branch', async () => {
  const t = ago(48);
  const list = [mkPr(1, t, 'dev'), mkPr(2, t, 'dev'), mkPr(3, t, 'dev'), mkPr(4, t, 'main')];
  // work branch main (wrong setting): 1 PR in work, 3 elsewhere
  const row = await run(makeApi(prRoutes(list)));
  assert.equal(row.metrics.prs_merged_last_90d, 1);
  assert.deepEqual(row.prs_by_base_branch, { dev: 3, main: 1 });
  assert.equal(row.warnings.length, 1);
  assert.match(row.warnings[0], /check work_branch/);
  assert.match(row.warnings[0], /dev 3/);
});

test('no warning when the work branch gets most PRs; promotions land in other with names', async () => {
  const t = ago(48);
  const row = await run(makeApi(prRoutes([mkPr(1, t), mkPr(2, t), mkPr(3, t, 'release')])));
  assert.deepEqual(row.warnings, []);
  assert.deepEqual(row.prs_by_base_branch, { main: 2, release: 1 });
  assert.deepEqual(row.metrics.prs_by_base, { work: 2, default: 0, other: 1 });
});
