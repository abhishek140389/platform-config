import test from 'node:test';
import assert from 'node:assert/strict';
import { median, p90, summarizePrs, summarizeCi, detectFiles, classifyProtection, summarizeBranches, renderMarkdown } from '../src/calc.mjs';
import { definitions, notes } from '../src/report.mjs';

test('median: odd, even, zero n', () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([7]), 7);
});

test('p90: nearest rank, zero n', () => {
  assert.equal(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9);
  assert.equal(p90([1, 2, 3]), 3);
  assert.equal(p90([]), null);
});

const pr = (hours, add, del, reviews) => ({ created_at: '2026-12-01T00:00:00Z', merged_at: new Date(Date.parse('2026-12-01T00:00:00Z') + hours * 3600000).toISOString(), additions: add, deletions: del, reviews });

test('no PRs: counts are 0, everything else null with a reason', () => {
  const s = summarizePrs([], 90);
  assert.equal(s.values.prs_merged_last_90d, 0);
  assert.equal(s.values.prs_per_week, 0);
  for (const k of ['median_hours_open_to_merge', 'p90_hours_open_to_merge', 'review_count_per_merged_pr', 'share_of_prs_with_zero_reviews', 'median_pr_size_lines']) {
    assert.equal(s.values[k], null, k);
    assert.ok(s.reasons[k], k);
  }
});

test('PR summary: reviews, self review, size, hours', () => {
  const s = summarizePrs(
    [
      pr(10, 5, 5, []),
      pr(20, 10, 0, [{ state: 'APPROVED', byAuthor: false }, { state: 'PENDING', byAuthor: false }]),
      pr(30, 1, 1, [{ state: 'COMMENTED', byAuthor: true }]),
      pr(40, 100, 20, null),
    ],
    90,
  );
  const v = s.values;
  assert.equal(v.prs_merged_last_90d, 4);
  assert.equal(v.median_hours_open_to_merge, 25);
  assert.equal(v.median_pr_size_lines, 10);
  assert.equal(s.n.prs_with_review_data, 3);
  assert.equal(v.review_count_per_merged_pr, 0.67); // (0 + 1 + 1) / 3, pending excluded
  assert.equal(v.share_of_prs_with_zero_reviews, 0.33);
  assert.equal(v.share_of_prs_with_zero_reviews_by_others, 0.67);
  assert.equal(v.share_of_prs_author_reviewed_own, 0.33);
});

test('CI: no workflows gives null rate and minutes, not 0', () => {
  const s = summarizeCi([], 0);
  assert.equal(s.values.ci_runs_last_90d, 0);
  assert.equal(s.values.ci_pass_rate, null);
  assert.equal(s.values.median_ci_minutes, null);
  assert.match(s.reasons.ci_pass_rate, /no CI workflows/);
});

test('CI: cancelled, skipped and running runs are not failures', () => {
  const run = (conclusion, status = 'completed', mins = 2, extra = {}) => ({ event: 'pull_request', head_sha: 'a', name: 'ci', run_attempt: 1, ...extra, status, conclusion, run_started_at: '2026-12-01T00:00:00Z', updated_at: new Date(Date.parse('2026-12-01T00:00:00Z') + mins * 60000).toISOString() });
  const s = summarizeCi([run('success'), run('success', 'completed', 4), run('failure'), run('cancelled'), run('skipped'), run(null, 'in_progress')], 2);
  assert.equal(s.values.ci_runs_last_90d, 6);
  assert.equal(s.values.ci_pass_rate, 0.667);
  assert.equal(s.values.median_ci_minutes_per_run, 2);
  assert.equal(s.values.median_ci_minutes, 4); // one commit, longest counted run
  assert.equal(s.n.median_ci_minutes, 1);
  assert.equal(s.n.ci_pass_rate, 3);
  assert.equal(s.values.ci_runs_by_conclusion.cancelled, 1);
  assert.equal(s.values.ci_runs_by_conclusion.in_progress, 1);
});

test('CI: only cancelled runs gives null with a reason', () => {
  const s = summarizeCi([{ status: 'completed', conclusion: 'cancelled', run_started_at: 'x', updated_at: 'y' }], 1);
  assert.equal(s.values.ci_pass_rate, null);
  assert.ok(s.reasons.ci_pass_rate);
});

test('protection: 200, 404 not protected, 403 plan, other', () => {
  assert.deepEqual(classifyProtection({ status: 200, body: {} }), { value: true, reason: null });
  assert.deepEqual(classifyProtection({ status: 404, body: { message: 'Branch not protected' } }), { value: false, reason: null });
  const p = classifyProtection({ status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } });
  assert.equal(p.value, null);
  assert.match(p.reason, /paid plan/);
  const nf = classifyProtection({ status: 404, body: { message: 'Branch not found' } });
  assert.equal(nf.value, null);
  assert.match(nf.reason, /not found/);
  assert.equal(classifyProtection({ status: 500, body: {} }).value, null);
  // "protected" must not be read as a plan limit
  assert.match(classifyProtection({ status: 403, body: { message: 'Resource protected by organization SAML enforcement' } }).reason, /access denied/);
});

test('files: detected case-insensitively in known places only', () => {
  const f = detectFiles(['README.md', '.github/CODEOWNERS', '.github/pull_request_template/a.md', '.github/dependabot.yaml', 'docs/SECURITY.md', 'AGENTS.md', 'src/CLAUDE.md']);
  assert.deepEqual(f, { has_codeowners: true, has_pr_template: true, has_dependabot: true, has_security_md: true, has_agents_md: true, has_claude_md: false });
  assert.ok(Object.values(detectFiles([])).every((x) => x === false));
});

test('branches: stale and ahead counted, squash-merged shown separately', () => {
  const s = summarizeBranches(
    [
      { ageDays: 40, aheadBy: 3, hasMergedPr: true },
      { ageDays: 40, aheadBy: 0, hasMergedPr: false },
      { ageDays: 40, aheadBy: 2, hasMergedPr: false },
      { ageDays: 5, aheadBy: 9, hasMergedPr: false },
    ],
    30,
  );
  assert.deepEqual(s, { older_than_30d_unmerged: 1, older_than_30d_ahead_of_work: 2, older_than_30d_total: 3 });
});

test('markdown: table, null reasons, definitions, no cap line', () => {
  const cfg = { window_days: 90, maxPages: 30 };
  const report = {
    meta: { run_date: '2026-12-23', generated_at: 'T', window: { start: 'a', end: 'b', days: 90 }, api_calls: 5 },
    definitions: definitions(cfg),
    notes: notes(cfg),
    caps_hit: [],
    repos: [{ repo: 'demo', work_branch: 'main', metrics: { prs_merged_last_90d: 0, ci_pass_rate: null, has_claude_md: true }, null_reasons: { ci_pass_rate: 'no CI workflows' }, n: { merged_prs: 0 }, small_n: [], warnings: ['more PRs elsewhere'] }],
  };
  const md = renderMarkdown(report);
  assert.match(md, /\| demo \| main \| 0 \|/);
  assert.match(md, /null/);
  assert.match(md, /yes/);
  assert.match(md, /ci_pass_rate \(no CI workflows\)/);
  assert.match(md, /not visible/);
  assert.match(md, /No cap was hit/);
  assert.match(md, /## Warnings/);
  assert.match(md, /more PRs elsewhere/);
  assert.match(md, /ceil\(0\.9\*n\)/);
});

test('CI: per-commit median, per-workflow medians, reruns counted', () => {
  const mk = (sha, mins, extra = {}) => ({ event: 'pull_request', head_sha: sha, name: 'ci', run_attempt: 1, status: 'completed', conclusion: 'success', run_started_at: '2026-12-01T00:00:00Z', updated_at: new Date(Date.parse('2026-12-01T00:00:00Z') + mins * 60000).toISOString(), ...extra });
  const s = summarizeCi([mk('a', 1), mk('a', 9, { name: 'lint' }), mk('b', 3, { run_attempt: 2 }), mk('c', 5, { event: 'push' })], 2);
  assert.equal(s.values.median_ci_minutes, 6); // commits a (9) and b (3)
  assert.equal(s.n.median_ci_minutes, 2);
  assert.equal(s.values.median_ci_minutes_per_run, 4); // 1, 3, 5, 9
  assert.deepEqual(s.values.median_ci_minutes_by_workflow.lint, { n: 1, median: 9 });
  assert.equal(s.values.median_ci_minutes_by_workflow.ci.n, 3);
  assert.equal(s.values.ci_runs_with_reruns, 1);
  const none = summarizeCi([mk('x', 2, { event: 'push' })], 1);
  assert.equal(none.values.median_ci_minutes, null);
  assert.ok(none.reasons.median_ci_minutes);
});

test('files: truncated tree turns no into null, keeps yes', () => {
  const f = detectFiles(['CLAUDE.md'], true);
  assert.equal(f.has_claude_md, true);
  assert.equal(f.has_codeowners, null);
});
