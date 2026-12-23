#!/usr/bin/env node
// Read-only GitHub baseline. GET calls through `gh api` only.
// Usage: node scripts/baseline.mjs [--config private/repos.json] [--out private/reports]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ghApi } from '../src/gh.mjs';
import { createClient, RateLimitLow } from '../src/client.mjs';
import { collectRepo, CAPS } from '../src/collect.mjs';
import { renderMarkdown } from '../src/calc.mjs';
import { definitions, notes } from '../src/report.mjs';

const SCHEMA_VERSION = 2;
const CONCURRENCY = 10;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flag = (name, dflt) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : dflt);
const cfgPath = path.resolve(flag('--config', path.join(root, 'private/repos.json')));
const outDir = path.resolve(flag('--out', path.join(root, 'private/reports')));
if (!existsSync(cfgPath)) {
  console.error(`Config not found: ${cfgPath}\nCopy config/repos.example.json to private/repos.json and put your real repos in it (private/ is gitignored), or pass --config <file>.`);
  process.exit(1);
}
const inside = (dir, parent) => path.relative(parent, dir) === '' || (!path.relative(parent, dir).startsWith('..') && !path.isAbsolute(path.relative(parent, dir)));
if (inside(outDir, root) && !inside(outDir, path.join(root, 'private'))) {
  console.error(`Refusing --out ${outDir}: inside the repo but outside private/ (reports hold private data).`);
  process.exit(1);
}
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));

const git = (...args) => {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
};

const api = createClient({ call: ghApi, concurrency: CONCURRENCY });
const started = Date.now();
const now = Date.now();
const errorRow = (repo, error) => ({ repo, default_branch: null, work_branch: null, metrics: {}, null_reasons: {}, n: {}, small_n: [], caps: [], warnings: [], error });

// Repos run side by side; the client caps the total at CONCURRENCY calls at once.
const rows = await Promise.all(
  cfg.repos.map(async (r) => {
    try {
      const row = await collectRepo({ api, owner: cfg.owner, repo: r.name, workBranchCfg: r.work_branch, now, windowDays: cfg.window_days, staleDays: cfg.stale_branch_days, concurrency: CONCURRENCY });
      process.stderr.write(`${r.name} done (calls so far ${api.state.calls})\n`);
      return row;
    } catch (e) {
      process.stderr.write(`${r.name} failed: ${e.message}\n`);
      return errorRow(r.name, e instanceof RateLimitLow ? `not finished: ${e.message}` : `failed: ${e.message}`);
    }
  }),
);

for (const w of rows.flatMap((x) => (x.warnings || []).map((w) => `${x.repo}: ${w}`))) process.stderr.write(`WARNING ${w}\n`);
const partial = rows.some((x) => x.error) ? rows.filter((x) => x.error).map((x) => `${x.repo}: ${x.error}`).join('; ') : null;
const runDate = new Date(now).toISOString().slice(0, 10);
const report = {
  meta: {
    schema_version: SCHEMA_VERSION,
    run_date: runDate,
    generated_at: new Date(now).toISOString(),
    window: { days: cfg.window_days, start: new Date(now - cfg.window_days * 86400000).toISOString(), end: new Date(now).toISOString() },
    partial: !!partial,
    partial_reason: partial,
    api_calls: api.state.calls,
    rate_limit_retries: api.state.retries,
    rate_limit_remaining_at_end: api.state.remaining,
    run_seconds: Math.round((Date.now() - started) / 1000),
    max_parallel_calls: CONCURRENCY,
    read_only: 'GET only, enforced in src/gh.mjs',
    script_git_sha: git('rev-parse', 'HEAD'),
    script_dirty: (git('status', '--porcelain') || '') !== '',
    node_version: process.version,
    config: cfg,
  },
  definitions: definitions(cfg),
  notes: notes({ ...cfg, maxPages: CAPS.maxPages }),
  warnings: rows.flatMap((x) => (x.warnings || []).map((w) => `${x.repo}: ${w}`)),
  caps_hit: rows.flatMap((x) => x.caps.map((c) => `${x.repo}: ${c}`)),
  repos: rows,
};
mkdirSync(outDir, { recursive: true });
const name = `baseline-${runDate}${partial ? '-partial' : ''}`;
writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(report, null, 2) + '\n');
writeFileSync(path.join(outDir, `${name}.md`), renderMarkdown(report));
console.log(`${partial ? 'PARTIAL: ' : ''}${api.state.calls} API calls, ${report.meta.run_seconds}s, wrote ${name}.json and .md`);
if (partial) {
  console.error(`Partial run: ${partial}`);
  process.exit(2);
}
