// Pure calculation. No network, no clock: everything comes in as arguments.
export const SMALL_N = 5;
const HOUR = 3600 * 1000;

export const round = (x, d = 2) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

// median: middle value; average of the two middle values when n is even. n=0 gives null.
export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// p90: nearest rank, the value at position ceil(0.9 * n) of the sorted list. n=0 gives null.
export function p90(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.ceil(0.9 * v.length) - 1];
}

const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const share = (num, den) => (den ? num / den : null);

// A metric is value (or null) plus a reason when null. Reasons collect in `reasons`.
function put(row, reasons, key, value, reason) {
  row[key] = value == null ? null : value;
  if (value == null && reason) reasons[key] = reason;
}

// prs: [{ created_at, merged_at, additions, deletions, reviews: [{state, byAuthor}] | null }]
export function summarizePrs(prs, windowDays) {
  const out = { values: {}, reasons: {}, n: {} };
  const { values: o, reasons: r } = out;
  const n = prs.length;
  out.n.merged_prs = n;
  put(o, r, 'prs_merged_last_90d', n);
  put(o, r, 'prs_per_week', round(n / (windowDays / 7)));

  const hours = prs.map((p) => (Date.parse(p.merged_at) - Date.parse(p.created_at)) / HOUR);
  out.n.hours_open_to_merge = hours.length;
  put(o, r, 'median_hours_open_to_merge', round(median(hours)), 'no PRs merged into the work branch in window');
  put(o, r, 'p90_hours_open_to_merge', round(p90(hours)), 'no PRs merged into the work branch in window');

  const withReviews = prs.filter((p) => Array.isArray(p.reviews));
  out.n.prs_with_review_data = withReviews.length;
  const submitted = (p) => p.reviews.filter((x) => x.state !== 'PENDING');
  const counts = withReviews.map((p) => submitted(p).length);
  put(o, r, 'review_count_per_merged_pr', round(mean(counts)), 'no PRs merged into the work branch in window');
  put(o, r, 'share_of_prs_with_zero_reviews', round(share(counts.filter((c) => c === 0).length, counts.length)), 'no PRs merged into the work branch in window');
  const byOthers = withReviews.map((p) => submitted(p).filter((x) => !x.byAuthor).length);
  put(o, r, 'share_of_prs_with_zero_reviews_by_others', round(share(byOthers.filter((c) => c === 0).length, byOthers.length)), 'no PRs merged into the work branch in window');
  put(o, r, 'share_of_prs_author_reviewed_own', round(share(withReviews.filter((p) => submitted(p).some((x) => x.byAuthor)).length, withReviews.length)), 'no PRs merged into the work branch in window');

  const sizes = prs.filter((p) => Number.isFinite(p.additions) && Number.isFinite(p.deletions)).map((p) => p.additions + p.deletions);
  out.n.pr_size = sizes.length;
  put(o, r, 'median_pr_size_lines', median(sizes), 'no PRs merged into the work branch in window');
  return out;
}

const PASS = new Set(['success']);
const FAIL = new Set(['failure', 'timed_out', 'startup_failure']);
const PR_EVENTS = new Set(['pull_request', 'pull_request_target']);
const minutes = (x) => (Date.parse(x.updated_at) - Date.parse(x.run_started_at)) / 60000;

// runs: [{ status, conclusion, run_started_at, updated_at, event, head_sha, name, run_attempt }].
// The runs list shows the latest attempt of each run, so earlier failed attempts are not in the pass rate.
export function summarizeCi(runs, workflowCount) {
  const out = { values: {}, reasons: {}, n: {} };
  const { values: o, reasons: r } = out;
  o.ci_runs_last_90d = runs.length;
  o.ci_runs_with_reruns = runs.filter((x) => x.run_attempt > 1).length;
  const counted = runs.filter((x) => x.status === 'completed' && (PASS.has(x.conclusion) || FAIL.has(x.conclusion)));
  o.ci_runs_by_conclusion = {};
  for (const x of runs) {
    const k = x.status === 'completed' ? x.conclusion || 'unknown' : x.status || 'unknown';
    o.ci_runs_by_conclusion[k] = (o.ci_runs_by_conclusion[k] || 0) + 1;
  }
  out.n.ci_pass_rate = counted.length;
  let reason = null;
  if (workflowCount === 0) reason = 'no CI workflows';
  else if (!counted.length) reason = 'no runs with a pass or fail result in window';
  put(o, r, 'ci_pass_rate', reason ? null : round(counted.filter((x) => PASS.has(x.conclusion)).length / counted.length, 3), reason);

  const valid = counted.filter((x) => Number.isFinite(minutes(x)) && minutes(x) >= 0);
  // Per run: median over all counted runs.
  out.n.median_ci_minutes_per_run = valid.length;
  put(o, r, 'median_ci_minutes_per_run', reason ? null : round(median(valid.map(minutes))), reason);
  // Per commit (headline): longest counted pull_request run per head commit, i.e. what a PR waits for.
  const longest = new Map();
  for (const x of valid.filter((v) => PR_EVENTS.has(v.event) && v.head_sha)) longest.set(x.head_sha, Math.max(longest.get(x.head_sha) ?? 0, minutes(x)));
  out.n.median_ci_minutes = longest.size;
  put(o, r, 'median_ci_minutes', reason ? null : round(median([...longest.values()])), reason || 'no pull_request runs with a result in window');
  // Per workflow, all events.
  const by = {};
  for (const x of valid) (by[x.name || 'unnamed'] ||= []).push(minutes(x));
  o.median_ci_minutes_by_workflow = reason ? null : Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { n: v.length, median: round(median(v)) }]));
  return out;
}

// Files present in a git tree (array of paths), matched case-insensitively.
export function detectFiles(paths, truncated = false) {
  const set = new Set(paths.map((p) => p.toLowerCase()));
  const any = (...c) => c.some((x) => set.has(x));
  const under = (dir) => paths.some((p) => p.toLowerCase().startsWith(dir) && p.length > dir.length);
  const found = {
    has_codeowners: any('codeowners', '.github/codeowners', 'docs/codeowners'),
    has_pr_template:
      any('pull_request_template.md', '.github/pull_request_template.md', 'docs/pull_request_template.md') ||
      under('.github/pull_request_template/'),
    has_dependabot: any('.github/dependabot.yml', '.github/dependabot.yaml'),
    has_security_md: any('security.md', '.github/security.md', 'docs/security.md'),
    has_agents_md: any('agents.md'),
    has_claude_md: any('claude.md'),
  };
  // A truncated tree can miss files: "no" becomes unknown.
  if (truncated) for (const k of Object.keys(found)) if (!found[k]) found[k] = null;
  return found;
}

// Decide a protection answer from a branch protection response.
export function classifyProtection({ status, body }) {
  const msg = (body && body.message) || '';
  if (status === 200) return { value: true, reason: null };
  if (status === 404 && /branch not protected/i.test(msg)) return { value: false, reason: null };
  if (status === 403 && /upgrade to github|make this repository public/i.test(msg)) return { value: null, reason: 'needs a paid plan (403)' };
  if (status === 403) return { value: null, reason: 'access denied (403)' };
  if (status === 404) return { value: null, reason: 'branch or repo not found (404)' };
  return { value: null, reason: `unexpected response (${status})` };
}

// branches: [{ ageDays, aheadBy, hasMergedPr }] for branches other than default and work branch.
// Headline: stale, ahead of the work branch, and no merged PR from that branch name.
// ahead_of_work is the broader number: it also counts squash-merged branches.
export function summarizeBranches(branches, staleDays) {
  const stale = branches.filter((b) => b.ageDays != null && b.ageDays > staleDays);
  const ahead = stale.filter((b) => b.aheadBy > 0);
  return {
    older_than_30d_unmerged: ahead.filter((b) => !b.hasMergedPr).length,
    older_than_30d_ahead_of_work: ahead.length,
    older_than_30d_total: stale.length,
  };
}

export function renderMarkdown(report) {
  const rows = report.repos;
  const f = (v) => (v == null ? 'null' : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v));
  const cols = [
    ['repo', (x) => x.repo],
    ['work branch', (x) => x.work_branch],
    ['PRs 90d (work)', (x) => x.metrics.prs_merged_last_90d],
    ['by base w/d/o', (x) => (x.metrics.prs_by_base ? `${x.metrics.prs_by_base.work}/${x.metrics.prs_by_base.default}/${x.metrics.prs_by_base.other}` : null)],
    ['PRs/wk', (x) => x.metrics.prs_per_week],
    ['median h', (x) => x.metrics.median_hours_open_to_merge],
    ['p90 h', (x) => x.metrics.p90_hours_open_to_merge],
    ['reviews/PR', (x) => x.metrics.review_count_per_merged_pr],
    ['0 reviews', (x) => x.metrics.share_of_prs_with_zero_reviews],
    ['0 by others', (x) => x.metrics.share_of_prs_with_zero_reviews_by_others],
    ['self-reviewed', (x) => x.metrics.share_of_prs_author_reviewed_own],
    ['median lines', (x) => x.metrics.median_pr_size_lines],
    ['CI runs', (x) => x.metrics.ci_runs_last_90d],
    ['CI pass', (x) => x.metrics.ci_pass_rate],
    ['CI min/commit', (x) => x.metrics.median_ci_minutes],
    ['CI min/run', (x) => x.metrics.median_ci_minutes_per_run],
    ['first-commit fail (n)', (x) => (x.metrics.share_of_merged_prs_first_head_commit_failed_check == null ? null : `${x.metrics.share_of_merged_prs_first_head_commit_failed_check} (${x.n.first_commit_checks})`)],
    ['branches', (x) => x.metrics.branch_count],
    ['stale unmerged', (x) => x.metrics.branches_older_than_30d_unmerged],
    ['stale ahead', (x) => x.metrics.branches_older_than_30d_ahead_of_work],
    ['CODEOWNERS', (x) => x.metrics.has_codeowners],
    ['PR tmpl', (x) => x.metrics.has_pr_template],
    ['dependabot', (x) => x.metrics.has_dependabot],
    ['SECURITY', (x) => x.metrics.has_security_md],
    ['AGENTS', (x) => x.metrics.has_agents_md],
    ['CLAUDE', (x) => x.metrics.has_claude_md],
    ['default prot.', (x) => x.metrics.default_branch_protected],
    ['work prot.', (x) => x.metrics.work_branch_protected],
    ['rulesets', (x) => x.metrics.ruleset_count],
    ['rules default/work', (x) => (x.metrics.default_branch_rules_count == null && x.metrics.work_branch_rules_count == null ? null : `${f(x.metrics.default_branch_rules_count)}/${f(x.metrics.work_branch_rules_count)}`)],
  ];
  const lines = [];
  lines.push(`# Baseline ${report.meta.run_date}${report.meta.partial ? ' (PARTIAL)' : ''}`, '');
  if (report.meta.partial) lines.push(`**This run is partial: ${report.meta.partial_reason}. Repos marked as errors below have no numbers.**`, '');
  lines.push(`Script ${report.meta.script_git_sha}${report.meta.script_dirty ? ' (dirty)' : ''}, schema ${report.meta.schema_version}, node ${report.meta.node_version}.`, '');
  lines.push(`Generated ${report.meta.generated_at}. Window: ${report.meta.window.start} to ${report.meta.window.end} (${report.meta.window.days} days). Calls used: ${report.meta.api_calls}.`, '');
  lines.push('`null` means unknown, not zero. The reason is listed under the table.', '');
  lines.push(`| ${cols.map((c) => c[0]).join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`);
  for (const x of rows) lines.push(`| ${cols.map((c) => f(c[1](x))).join(' | ')} |`);
  lines.push('', '## Sample sizes (n) and small-n flags', '');
  lines.push(`Medians and p90 with n under ${SMALL_N} are flagged "small n".`, '');
  lines.push('| repo | n merged PRs (work) | n PRs with review data | n size | n CI runs counted | n CI commits | small n |', '|---|---|---|---|---|---|---|');
  for (const x of rows) {
    lines.push(`| ${x.repo} | ${f(x.n.merged_prs)} | ${f(x.n.prs_with_review_data)} | ${f(x.n.pr_size)} | ${f(x.n.ci_pass_rate)} | ${f(x.n.median_ci_minutes)} | ${(x.small_n || []).length ? x.small_n.join(', ') : 'none'} |`);
  }
  const errs = rows.filter((x) => x.error);
  if (errs.length) {
    lines.push('', '## Errors', '');
    for (const x of errs) lines.push(`- **${x.repo}**: ${x.error}`);
  }
  lines.push('', '## Null values and why', '');
  let any = false;
  for (const x of rows) {
    const keys = Object.keys(x.null_reasons || {});
    if (!keys.length) continue;
    any = true;
    lines.push(`- **${x.repo}**: ${keys.map((k) => `${k} (${x.null_reasons[k]})`).join('; ')}`);
  }
  if (!any) lines.push('None.');
  lines.push('', '## Definitions and notes', '');
  for (const [k, v] of Object.entries(report.definitions)) lines.push(`- **${k}**: ${v}`);
  const warned = rows.filter((x) => (x.warnings || []).length);
  if (warned.length) {
    lines.push('', '## Warnings', '');
    for (const x of warned) for (const w of x.warnings) lines.push(`- **${x.repo}**: ${w}`);
  }
  lines.push('', '## Notes, caps and omissions', '');
  for (const n of report.notes) lines.push(`- ${n}`);
  if (report.caps_hit.length) lines.push(`- Caps hit in this run: ${report.caps_hit.join('; ')}`);
  else lines.push('- No cap was hit in this run.');
  return lines.join('\n') + '\n';
}
