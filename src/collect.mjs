// Fetching. Takes an `api(path)` function returning { status, headers, body }, so tests can fake it.
import { summarizePrs, summarizeCi, detectFiles, classifyProtection, summarizeBranches, SMALL_N } from './calc.mjs';

const DAY = 86400 * 1000;
export const CAPS = { maxPages: 30, perPage: 100 };
const seg = (s) => s.split('/').map(encodeURIComponent).join('/');

export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Read every page. Stops early when `stop(items)` is true. Records a cap instead of cutting silently.
export async function paginate(api, path, { pick = (b) => b, stop = () => false, maxPages = CAPS.maxPages } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const items = [];
  let total = null;
  for (let page = 1; page <= maxPages; page++) {
    const res = await api(`${path}${sep}per_page=${CAPS.perPage}&page=${page}`);
    if (res.status !== 200) return { items, status: res.status, body: res.body, capped: false, total };
    const batch = pick(res.body) || [];
    if (res.body && res.body.total_count != null) total = res.body.total_count;
    items.push(...batch);
    if (batch.length < CAPS.perPage || stop(batch)) return { items, status: 200, capped: false, total };
  }
  return { items, status: 200, capped: true, total };
}

export async function collectRepo({ api, owner, repo, workBranchCfg, now, windowDays, staleDays, concurrency = 5 }) {
  const base = `repos/${owner}/${repo}`;
  const winStart = now - windowDays * DAY;
  const row = { repo, default_branch: null, work_branch: null, metrics: {}, null_reasons: {}, n: {}, small_n: [], caps: [], warnings: [], error: null };
  const m = row.metrics;
  const nul = (k, reason) => {
    m[k] = null;
    row.null_reasons[k] = reason;
  };
  const merge = (s) => {
    Object.assign(m, s.values);
    Object.assign(row.null_reasons, s.reasons);
    Object.assign(row.n, s.n);
  };

  const info = await api(base);
  if (info.status !== 200) {
    row.error = `repo not readable (HTTP ${info.status})`;
    return row;
  }
  row.default_branch = info.body.default_branch;
  row.work_branch = workBranchCfg || row.default_branch;
  const { default_branch: def, work_branch: work } = row;

  // Protection and rulesets
  const prot = async (b, key) => {
    const c = classifyProtection(await api(`${base}/branches/${seg(b)}/protection`));
    m[key] = c.value;
    if (c.reason) row.null_reasons[key] = c.reason;
    return c;
  };
  // Rules that apply to the branch from any source (repo or organisation rulesets).
  const rules = async (b, key) => {
    const r = await api(`${base}/rules/branches/${seg(b)}`);
    if (r.status === 200 && Array.isArray(r.body)) m[key] = r.body.length;
    else nul(key, `rules not readable (${r.status})`);
  };
  await rules(def, 'default_branch_rules_count');
  if (work !== def) await rules(work, 'work_branch_rules_count');
  else m.work_branch_rules_count = m.default_branch_rules_count;
  if (work === def && m.work_branch_rules_count == null) row.null_reasons.work_branch_rules_count = row.null_reasons.default_branch_rules_count;
  const dp = await prot(def, 'default_branch_protected');
  if (work === def) {
    m.work_branch_protected = dp.value;
    if (dp.reason) row.null_reasons.work_branch_protected = dp.reason;
  } else await prot(work, 'work_branch_protected');
  const rs = await api(`${base}/rulesets`);
  if (rs.status === 200 && Array.isArray(rs.body)) m.ruleset_count = rs.body.length;
  else nul('ruleset_count', rs.status === 403 ? 'needs a paid plan (403)' : `unexpected response (${rs.status})`);

  // Files, read from the work branch tree
  const tree = await api(`${base}/git/trees/${seg(work)}?recursive=1`);
  const fileKeys = ['has_codeowners', 'has_pr_template', 'has_dependabot', 'has_security_md', 'has_agents_md', 'has_claude_md'];
  if (tree.status === 200 && tree.body && Array.isArray(tree.body.tree)) {
    Object.assign(m, detectFiles(tree.body.tree.map((t) => t.path), !!tree.body.truncated));
    if (tree.body.truncated) {
      row.caps.push('git tree truncated by GitHub, missing files are reported as null');
      for (const k of fileKeys) if (m[k] == null) row.null_reasons[k] = 'git tree truncated';
    }
  } else {
    const why = tree.status === 409 ? 'repository is empty (409)' : `tree not readable (${tree.status})`;
    for (const k of fileKeys) nul(k, why);
  }

  // CI
  const wf = await api(`${base}/actions/workflows?per_page=1`);
  const workflowCount = wf.status === 200 ? wf.body.total_count : null;
  let runs = [];
  if (workflowCount == null) {
    for (const k of ['ci_runs_last_90d', 'ci_pass_rate', 'median_ci_minutes']) nul(k, `workflows not readable (${wf.status})`);
  } else if (workflowCount === 0) {
    merge(summarizeCi([], 0));
  } else {
    const since = encodeURIComponent('>=' + new Date(winStart).toISOString().replace(/\.\d+Z$/, 'Z'));
    const r = await paginate(api, `${base}/actions/runs?created=${since}`, { pick: (b) => b.workflow_runs });
    if (r.status !== 200) {
      for (const k of ['ci_runs_last_90d', 'ci_pass_rate', 'median_ci_minutes']) nul(k, `runs not readable (${r.status})`);
    } else {
      runs = r.items;
      if (r.capped) row.caps.push(`CI runs capped at ${CAPS.maxPages} pages (${r.items.length} of ${r.total})`);
      else if (r.total != null && r.total > r.items.length) row.caps.push(`CI runs: GitHub returned ${r.items.length} of ${r.total}`);
      merge(summarizeCi(runs, workflowCount));
    }
  }

  // Merged PRs
  const closed = await paginate(api, `${base}/pulls?state=closed&sort=updated&direction=desc`, {
    stop: (b) => b.length && Date.parse(b[b.length - 1].updated_at) < winStart,
  });
  if (closed.status !== 200) {
    for (const k of ['prs_merged_last_90d', 'prs_per_week', 'median_hours_open_to_merge', 'p90_hours_open_to_merge', 'review_count_per_merged_pr', 'share_of_prs_with_zero_reviews', 'share_of_prs_with_zero_reviews_by_others', 'share_of_prs_author_reviewed_own', 'median_pr_size_lines', 'prs_by_base', 'share_of_merged_prs_first_head_commit_failed_check'])
      nul(k, `PRs not readable (${closed.status})`);
  } else {
    if (closed.capped) row.caps.push(`closed PR list capped at ${CAPS.maxPages} pages`);
    const merged = closed.items.filter((p) => p.merged_at && Date.parse(p.merged_at) >= winStart && Date.parse(p.merged_at) <= now);
    // Headline numbers use PRs merged into the work branch. Promotions and stacked PRs are counted apart.
    const kindOf = (p) => (p.base && p.base.ref === work ? 'work' : p.base && p.base.ref === def ? 'default' : 'other');
    m.prs_by_base = { work: 0, default: 0, other: 0 };
    for (const p of merged) m.prs_by_base[kindOf(p)]++;
    // Base branch names with counts (private report only). Unnamed bases are not expected.
    row.prs_by_base_branch = {};
    for (const p of merged) {
      const ref = (p.base && p.base.ref) || 'unknown';
      row.prs_by_base_branch[ref] = (row.prs_by_base_branch[ref] || 0) + 1;
    }
    const elsewhere = m.prs_by_base.default + m.prs_by_base.other;
    if (elsewhere > m.prs_by_base.work) {
      row.warnings.push(`more PRs were merged into other branches (${elsewhere}) than into the work branch "${work}" (${m.prs_by_base.work}); check work_branch in the config. Bases: ${Object.entries(row.prs_by_base_branch).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
    const wantChecks = workflowCount > 0;
    const prs = await pool(merged, concurrency, async (p) => {
      const o = { kind: kindOf(p), created_at: p.created_at, merged_at: p.merged_at, additions: null, deletions: null, reviews: null, firstFailed: null };
      const d = await api(`${base}/pulls/${p.number}`);
      if (d.status === 200) {
        o.additions = d.body.additions;
        o.deletions = d.body.deletions;
      }
      const rv = await paginate(api, `${base}/pulls/${p.number}/reviews`);
      if (rv.status === 200 && !rv.capped) {
        const author = p.user && p.user.login;
        o.reviews = rv.items.map((x) => ({ state: x.state, byAuthor: !!author && !!x.user && x.user.login === author }));
      }
      if (wantChecks && o.kind === 'work') {
        const cm = await api(`${base}/pulls/${p.number}/commits?per_page=1`);
        const sha = cm.status === 200 && cm.body[0] && cm.body[0].sha;
        if (sha) {
          const cr = await api(`${base}/commits/${sha}/check-runs?per_page=100`);
          if (cr.status === 200 && cr.body.total_count > 0 && cr.body.check_runs.length === cr.body.total_count) {
            o.firstFailed = cr.body.check_runs.some((c) => ['failure', 'timed_out', 'startup_failure'].includes(c.conclusion));
          }
        }
      }
      return o;
    });
    merge(summarizePrs(prs.filter((p) => p.kind === 'work'), windowDays));
    const all = summarizePrs(prs, windowDays);
    row.all_prs = { values: all.values, reasons: all.reasons, n: all.n };
    if (wantChecks) {
      const known = prs.filter((p) => p.kind === 'work' && p.firstFailed != null);
      row.n.first_commit_checks = known.length;
      if (known.length) m.share_of_merged_prs_first_head_commit_failed_check = Math.round((known.filter((p) => p.firstFailed).length / known.length) * 1000) / 1000;
      else nul('share_of_merged_prs_first_head_commit_failed_check', 'no work-branch PR had check runs on its first commit');
    } else nul('share_of_merged_prs_first_head_commit_failed_check', 'no CI workflows');
  }

  // Branches
  const br = await paginate(api, `${base}/branches`);
  if (br.status !== 200) {
    nul('branch_count', `branches not readable (${br.status})`);
    nul('branches_older_than_30d_unmerged', `branches not readable (${br.status})`);
    nul('branches_older_than_30d_ahead_of_work', `branches not readable (${br.status})`);
  } else {
    if (br.capped) row.caps.push(`branch list capped at ${CAPS.maxPages} pages`);
    m.branch_count = br.items.length;
    const others = br.items.filter((b) => b.name !== def && b.name !== work);
    const workExists = br.items.some((b) => b.name === work);
    if (!workExists) {
      nul('branches_older_than_30d_unmerged', `work branch ${work} not found`);
      nul('branches_older_than_30d_ahead_of_work', `work branch ${work} not found`);
    }
    else {
      const detail = await pool(others, concurrency, async (b) => {
        const c = await api(`${base}/commits/${b.commit.sha}`);
        const date = c.status === 200 ? Date.parse(c.body.commit.committer.date) : NaN;
        const o = { ageDays: Number.isFinite(date) ? (now - date) / DAY : null, aheadBy: null, hasMergedPr: false };
        if (o.ageDays != null && o.ageDays > staleDays) {
          const cmp = await api(`${base}/compare/${seg(work)}...${seg(b.name)}?per_page=1`);
          if (cmp.status === 200) o.aheadBy = cmp.body.ahead_by;
          if (o.aheadBy > 0) {
            const pr = await api(`${base}/pulls?state=closed&head=${encodeURIComponent(owner + ':' + b.name)}&per_page=100`);
            o.hasMergedPr = pr.status === 200 && pr.body.some((x) => x.merged_at);
          }
        }
        return o;
      });
      const stale = detail.filter((b) => b.ageDays != null && b.ageDays > staleDays);
      const unknown = stale.filter((b) => b.aheadBy == null).length;
      const s = summarizeBranches(stale.filter((b) => b.aheadBy != null), staleDays);
      m.branches_older_than_30d_unmerged = s.older_than_30d_unmerged;
      m.branches_older_than_30d_ahead_of_work = s.older_than_30d_ahead_of_work;
      row.n.branches_checked = detail.length;
      if (unknown) row.caps.push(`${unknown} stale branches could not be compared and are not counted`);
      const unaged = detail.filter((b) => b.ageDays == null).length;
      if (unaged) row.caps.push(`${unaged} branches had no readable commit date and are not counted`);
    }
  }

  // Small-n flags
  const flags = { median_hours_open_to_merge: 'merged_prs', p90_hours_open_to_merge: 'merged_prs', median_pr_size_lines: 'pr_size', median_ci_minutes: 'median_ci_minutes' };
  for (const [k, nk] of Object.entries(flags)) if (m[k] != null && row.n[nk] < SMALL_N) row.small_n.push(`${k} (n=${row.n[nk]})`);
  return row;
}
