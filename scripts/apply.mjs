#!/usr/bin/env node
// Applies the shared layer to one repo, in a temporary clone.
//   node scripts/apply.mjs <repo>                       print the diff (default, nothing is pushed)
//   node scripts/apply.mjs <repo> --pr                  push chore/housekeeping and open a PR
//   (add --force-add to include files the repo's .gitignore would skip)
//   node scripts/apply.mjs <repo> --ruleset work|production [--code-owner-review]
//                                                       print the ruleset JSON for the repo (never sent)
//   node scripts/apply.mjs <repo> --verify <clone>      check the configured commands exist in a local clone
// Config: private/rollout.json (gitignored), or --config <file>. See config/rollout.example.json.
// Rules: managed files and the AGENTS.md block are updated in place; any other existing file is kept.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANAGED = "# managed-by: platform-config";
export const CHECK_NAMES = { checks: "checks / checks", hygiene: "hygiene / hygiene", review: "agent-review" };
const PLACEHOLDER = /REPLACE_WITH_|\{\{/;
const BRANCH = "chore/housekeeping";
// Private vulnerability reporting exists only for public repos.
const REPORTING = {
  public: "Please do not open a public issue. Use GitHub private vulnerability reporting: the **Security** tab of this repository, then **Report a vulnerability**. (The owner must have switched it on in the repository settings.)",
  private: "Please do not open a public issue or pull request. Contact the owner of this repository directly.",
};

export function loadConfig(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`config not found: ${file}\nCopy config/rollout.example.json to private/rollout.json and edit it.`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function repoEntry(cfg, name) {
  const e = cfg.repos?.[name];
  if (!e) throw new Error(`repo not in config: ${name}`);
  return {
    stack: "none",
    work_branch: "main",
    production_branch: null,
    working_directory: ".",
    commands: {},
    skip: [],
    existing_checks: { work: [], production: [] },
    ...e,
  };
}

const q = (v) => JSON.stringify(v ?? "");
const FINGERPRINT = /^[0-9a-f]{7,40}:\S+:[A-Za-z0-9_.-]+:\d+$/;

const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const parseTag = (t) => {
  const m = TAG.exec(t ?? "");
  return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split(".") ?? null } : null;
};
export const majorOf = (t) => parseTag(t)?.n[0];
/** True when tag a is a newer version than tag b (semver order, a release beats its prereleases). */
export function newerTag(a, b) {
  const x = parseTag(a);
  const y = parseTag(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] > y.n[i];
  if (!x.pre || !y.pre) return !x.pre && !!y.pre;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return false;
    if (q === undefined) return true;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) > Number(q);
    if (pn !== qn) return qn;
    return p > q;
  }
  return false;
}
/** Every platform-config tag in the uses: lines: `@vX.Y.Z`, or `@<sha> # vX.Y.Z`. sha: true when pinned by commit. */
export function usesTags(text) {
  const out = [];
  for (const line of (text ?? "").split(/\r?\n/)) {
    const m = /^\s*uses:\s*\S+@(\S+)\s*(?:#\s*(\S+))?\s*$/.exec(line);
    if (!m) continue;
    if (/^[0-9a-f]{40}$/.test(m[1])) out.push({ tag: parseTag(m[2]) ? m[2] : null, sha: true });
    else if (parseTag(m[1])) out.push({ tag: m[1], sha: false });
  }
  return out;
}
/** The highest tag found in the file, or undefined. */
export function highestTag(text) {
  let best;
  for (const { tag } of usesTags(text)) if (tag && (!best || newerTag(tag, best))) best = tag;
  return best;
}
/** The tag to write: never lower than one already in the file (Dependabot may have bumped it). */
export function chooseRef(cfgRef, existingText) {
  const h = highestTag(existingText);
  return h && newerTag(h, cfgRef) ? h : cfgRef;
}

const eolOf = (text) => (text.includes("\r\n") ? "\r\n" : "\n");
const toEol = (text, eol) => text.replace(/\r?\n/g, "\n").replace(/\n/g, eol);

export function callerWorkflow(cfg, e, { ref = cfg.ref, enforce = e.enforce_protected === true } = {}) {
  const uses = (f) => `${cfg.platform_repo}/.github/workflows/${f}@${ref}`;
  const c = e.commands;
  const L = [
    `${MANAGED} ${ref}`,
    "# Thin caller. The logic lives in the platform-config reusable workflows. Re-run apply to update.",
    "name: platform",
    "on:",
    "  pull_request:",
    "permissions:",
    "  contents: read",
    "  pull-requests: read",
    "jobs:",
  ];
  if (!e.skip.includes("checks")) {
    L.push(
      "  checks:",
      `    uses: ${uses("checks.yml")}`,
      "    with:",
      `      package-manager: ${q(e.stack === "none" ? "none" : e.stack)}`,
      `      node-version: ${q(e.node_version ?? "24")}`,
      `      python-version: ${q(e.python_version ?? "3.12")}`,
      `      working-directory: ${q(e.working_directory)}`,
      `      install-command: ${q(c.install)}`,
      `      lint-command: ${q(c.lint)}`,
      `      typecheck-command: ${q(c.typecheck)}`,
      `      test-command: ${q(c.test)}`,
    );
    if (e.docs_only_skip === false) L.push('      docs-only-pattern: ""');
    else if (typeof e.docs_only_pattern === "string") L.push(`      docs-only-pattern: ${q(e.docs_only_pattern)}`);
    if (e.gitleaks_ignore?.length) L.push("      gitleaks-ignore: |", ...e.gitleaks_ignore.map((f) => `        ${f}`));
  }
  if (!e.skip.includes("hygiene")) {
    L.push("  hygiene:", `    uses: ${uses("repo-hygiene.yml")}`, "    with:", `      enforce_protected: ${enforce}`);
  }
  return L.join("\n") + "\n";
}

export function dependabotFile(template, e) {
  const [head, eco] = template.split(/^ {2}# ecosystem entry.*\n/m);
  const h = head.replaceAll("{{branch}}", e.work_branch);
  if (e.stack === "none" || e.dependabot_ecosystem === false) return h;
  const ecosystem = e.stack === "uv" ? "uv" : "npm"; // pnpm uses the npm ecosystem
  const dir = e.working_directory === "." ? "/" : "/" + e.working_directory.replace(/^\.?\//, "");
  let out = h + eco.replaceAll("{{branch}}", e.work_branch).replace("{{ecosystem}}", ecosystem).replace("{{directory}}", dir);
  if (e.dependabot_ignore?.length) out += "    ignore:\n" + e.dependabot_ignore.map((n) => `      - dependency-name: ${q(n)}\n`).join("");
  return out;
}

export function agentsBlock(cfg, e, sharedAgents, ref = cfg.ref) {
  const body = sharedAgents
    .slice(sharedAgents.indexOf("\n## ") + 1) // from the first section: drops the title and the intro line
    .split("\n")
    .map((l) => (l.startsWith("## ") ? "#" + l : l))
    .join("\n")
    .trim();
  const c = e.commands;
  const ci = ["install", "lint", "typecheck", "test"].filter((k) => c[k]).map((k) => `${k} \`${c[k]}\``);
  const run = e.local_commands
    ? `- Before every commit: ${e.local_commands}`
    : ci.length && !e.skip.includes("checks")
      ? `- CI runs: ${ci.join("; ")}.`
      : "- Checks: see this repo's own rules above.";
  return [
    `<!-- platform-config:begin ${ref} -->`,
    "",
    `## Shared rules (platform-config ${ref})`,
    "",
    "Copied from platform-config. Do not edit inside the markers: apply replaces it. The repo's own rules outside them win.",
    "",
    body,
    "",
    "### This repo",
    "",
    `- Work branch: \`${e.work_branch}\`${e.production_branch ? `. Production branch: \`${e.production_branch}\`` : ""}.`,
    run,
    "",
    "<!-- platform-config:end -->",
  ].join("\n");
}

const BLOCK_RE = /<!-- platform-config:begin [^>]*-->[\s\S]*?<!-- platform-config:end -->/;

/** Replaces the block between the markers, or appends it. Keeps the file's line endings. */
export function mergeBlock(existing, block) {
  const begins = [...existing.matchAll(/<!-- platform-config:begin/g)];
  const ends = [...existing.matchAll(/<!-- platform-config:end -->/g)];
  if (begins.length !== ends.length || begins.length > 1) throw new Error("AGENTS block markers are unbalanced or repeated; fix by hand");
  if (begins.length === 1 && begins[0].index > ends[0].index) throw new Error("AGENTS block end marker comes before the begin marker; fix by hand");
  const eol = eolOf(existing);
  const b = toEol(block, eol);
  if (begins.length) return existing.replace(BLOCK_RE, () => b);
  return existing.replace(/\s*$/, "") + eol + eol + b + eol;
}

const firstExisting = (fsx, paths) => paths.find((p) => fsx.exists(p));

/** Pure plan. fsx: { exists(p), read(p), real(p) } relative to the repo root. */
export function plan(cfg, name, fsx, opts = {}) {
  const e = repoEntry(cfg, name);
  const tpl = (f) => fs.readFileSync(path.join(ROOT, "templates", f), "utf8");
  const changes = [];
  const problems = [];
  const warnings = [];
  // generated: only our own text goes through the placeholder check, never the repo's text.
  const add = (p, action, content, note = "", generated = content) => changes.push({ path: p, action, content, note, generated });
  const skip = (p, why) => add(p, "skipped", undefined, why);

  const raw = opts.approver ?? cfg.approver;
  const unset = !raw || PLACEHOLDER.test(raw);
  let approver = raw;
  if (unset) {
    approver = `@${cfg.owner}`;
    warnings.push(`no second approver is set: CODEOWNERS uses the repo owner ${approver}, who cannot approve their own PR, so code owner review cannot be required and enforcement stays off`);
  } else if (!/^@[A-Za-z0-9-]+$/.test(raw)) problems.push(`approver "${raw}" is not a GitHub user like @name`);
  if (!/^[A-Za-z0-9-]+$/.test(cfg.owner ?? "")) problems.push("owner in the config is not a GitHub login");
  if (e.enforce_protected === true && unset) warnings.push("enforce_protected is set but there is no second approver: it is left off");
  if (e.local_commands !== undefined && (typeof e.local_commands !== "string" || /[\r\n]|\{\{/.test(e.local_commands))) problems.push("local_commands must be one line of text");
  for (const f of e.gitleaks_ignore ?? []) if (!FINGERPRINT.test(f)) problems.push(`gitleaks_ignore entry is not a fingerprint (commit:path:rule:line): ${f.slice(0, 30)}`);

  // Managed file: ours to update when it carries the marker, otherwise left alone.
  const managed = (where, render, label, otherwise) => {
    const have = firstExisting(fsx, where);
    if (!have) return add(where[0], "added", render(undefined));
    const cur = fsx.read(have);
    if (!cur.startsWith(MANAGED)) return add(have, otherwise, undefined, `${label} exists and is not managed by platform-config`);
    const out = render(cur);
    if (out === null) return add(have, "kept", undefined, "left alone, see the warning");
    const next = toEol(out, eolOf(cur));
    add(have, next === cur ? "unchanged" : "updated", next, "", next);
  };

  const wf = ".github/workflows/platform.yml";
  if (e.skip.includes("checks") && e.skip.includes("hygiene")) skip(wf, "checks and hygiene both skipped");
  else {
    managed(
      [wf],
      (cur) => {
        if (cur === undefined) return callerWorkflow(cfg, e, { enforce: e.enforce_protected === true && !unset });
        const pins = usesTags(cur);
        const top = highestTag(cur);
        if (pins.some((x) => x.sha)) {
          warnings.push(`${wf}: pinned by commit SHA (${top ?? "tag unknown"}); left alone, update it by hand`);
          return null;
        }
        if (top && majorOf(top) !== majorOf(cfg.ref)) {
          warnings.push(`${wf}: has tag ${top} but the config says ${cfg.ref}, a different major version; left alone, migrate it by hand`);
          return null;
        }
        const ref = chooseRef(cfg.ref, cur);
        if (ref !== cfg.ref) warnings.push(`${wf}: keeps the newer tag ${ref} (config says ${cfg.ref})`);
        return callerWorkflow(cfg, e, { ref, enforce: e.enforce_protected === true && !unset });
      },
      "workflow",
      "skipped",
    );
  }

  const missingOnly = (key, where, make, label) => {
    if (e.skip.includes(key)) return skip(where[0], `${label}: skipped in config`);
    const have = firstExisting(fsx, where);
    if (have) return add(have, "kept", undefined, `${label} exists`);
    add(where[0], "added", make());
  };
  if (e.skip.includes("codeowners")) skip(".github/CODEOWNERS", "CODEOWNERS: skipped in config");
  else managed([".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"], () => tpl("CODEOWNERS").replaceAll("@REPLACE_WITH_APPROVER", approver), "CODEOWNERS", "kept");
  missingOnly(
    "pr_template",
    [".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "pull_request_template.md", "docs/pull_request_template.md"],
    () => tpl("pull_request_template.md"),
    "PR template",
  );
  missingOnly("security", [".github/SECURITY.md", "SECURITY.md", "docs/SECURITY.md"], () => tpl("SECURITY.md").replace("{{reporting}}", REPORTING[e.visibility === "public" ? "public" : "private"]), "SECURITY.md");
  missingOnly("dependabot", [".github/dependabot.yml", ".github/dependabot.yaml"], () => dependabotFile(tpl("dependabot.yml"), e), "dependabot");

  // Rules block: AGENTS.md if present, else CLAUDE.md if present, else new AGENTS.md plus CLAUDE.md.
  if (e.skip.includes("agents_block")) skip("AGENTS.md", "rules block skipped in config");
  else {
    const shared = fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
    const hasA = fsx.exists("AGENTS.md");
    const hasC = fsx.exists("CLAUDE.md");
    const target = hasA ? "AGENTS.md" : hasC ? "CLAUDE.md" : "AGENTS.md";
    if (hasA || hasC) {
      const cur = fsx.read(target);
      const have = /<!-- platform-config:begin (v\S+) -->/.exec(cur)?.[1];
      if (have && majorOf(have) !== undefined && majorOf(have) !== majorOf(cfg.ref)) {
        warnings.push(`${target}: block is ${have} but the config says ${cfg.ref}, a different major version; left alone`);
        add(target, "kept", undefined, "block left alone: different major version");
      } else {
        const ref = have && newerTag(have, cfg.ref) ? have : cfg.ref;
        const block = agentsBlock(cfg, e, shared, ref);
        if (ref !== cfg.ref) warnings.push(`${target}: block is already ${ref}, newer than the config ${cfg.ref}; version not lowered, text may differ from this tag`);
        let next;
        try {
          next = ref !== cfg.ref ? cur : mergeBlock(cur, block);
        } catch (err) {
          problems.push(`${target}: ${err.message}`);
        }
        if (next !== undefined) add(target, next === cur ? "unchanged" : cur.includes("platform-config:begin") ? "updated" : "block added", next, "block only, repo text untouched", block);
      }
      if (hasA && hasC && fsx.real("AGENTS.md") !== fsx.real("CLAUDE.md") && !/@AGENTS\.md/.test(fsx.read("CLAUDE.md"))) {
        add("CLAUDE.md", "kept", undefined, "WARNING: CLAUDE.md does not import AGENTS.md, so Claude Code will not see the block");
      }
    } else {
      const block = agentsBlock(cfg, e, shared);
      add("AGENTS.md", "added", `# ${name}: agent instructions\n\nRepo-specific rules go here, outside the shared block. They win over it.\n\n${block}\n`);
      add("CLAUDE.md", "added", "@AGENTS.md\n");
    }
  }

  for (const c of changes) {
    if (c.generated && PLACEHOLDER.test(c.generated)) problems.push(`${c.path}: generated text still contains a placeholder`);
  }
  return { changes, problems, warnings, entry: e };
}

export function renderRuleset(cfg, name, role, { codeOwnerReview = false } = {}) {
  const e = repoEntry(cfg, name);
  if (role !== "work" && role !== "production") throw new Error("role must be work or production");
  const branch = role === "work" ? e.work_branch : e.production_branch;
  if (!branch) throw new Error(`${name} has no ${role} branch (single branch repos use the work role)`);
  const r = JSON.parse(fs.readFileSync(path.join(ROOT, "templates", "rulesets", `${role}-branch.json`), "utf8"));
  r.name = `${role}-branch`;
  r.conditions.ref_name.include = [`refs/heads/${branch}`];
  const contexts = [];
  if (!e.skip.includes("checks")) contexts.push(CHECK_NAMES.checks);
  if (!e.skip.includes("hygiene")) contexts.push(CHECK_NAMES.hygiene);
  contexts.push(...(e.existing_checks?.[role] ?? []));
  // Opt-in: the status is posted by hand, so requiring it blocks every PR that has no posted review.
  if (role === "work" && e.require_agent_review === true) contexts.push(CHECK_NAMES.review);
  for (const rule of r.rules) {
    if (rule.type === "required_status_checks") {
      rule.parameters.required_status_checks = contexts.map((context) => ({ context }));
    }
    if (rule.type === "pull_request") rule.parameters.require_code_owner_review = codeOwnerReview;
  }
  return r;
}

/** Lines to show the owner after a run. Nothing here is executed. */
export function ownerSteps(cfg, name) {
  const e = repoEntry(cfg, name);
  const slug = `${cfg.owner}/${name}`;
  const L = [];
  L.push(`Ruleset (after approval): node scripts/apply.mjs ${name} --ruleset work > r.json && gh api -X POST repos/${slug}/rulesets --input r.json`);
  if (e.production_branch) L.push(`Ruleset for ${e.production_branch}: node scripts/apply.mjs ${name} --ruleset production > p.json && gh api -X POST repos/${slug}/rulesets --input p.json`);
  if (e.production_branch) {
    L.push(`Delete branch on merge: NOT for ${name} yet. It has two branches: with the setting on, merging ${e.work_branch} into ${e.production_branch} deletes ${e.work_branch}. Enable it only after the ${e.work_branch} ruleset is active (it blocks deletion), then: gh api -X PATCH repos/${slug} -F delete_branch_on_merge=true`);
  } else L.push(`Delete branch on merge: gh api -X PATCH repos/${slug} -F delete_branch_on_merge=true`);
  return L;
}

/** Which of these repo paths the repo's own .gitignore would keep out of a commit. */
export function ignoredPaths(dir, paths) {
  if (!paths.length) return [];
  try {
    return execFileSync("git", ["check-ignore", "--", ...paths], { cwd: dir, encoding: "utf8" }).split("\n").filter(Boolean);
  } catch (err) {
    if (err.status === 1) return []; // none ignored
    throw err;
  }
}

/** Checks that configured commands exist in a local clone. Read-only, runs nothing. */
export function verifyCommands(e, dir) {
  const base = path.join(dir, e.working_directory);
  const read = (p) => (fs.existsSync(path.join(base, p)) ? fs.readFileSync(path.join(base, p), "utf8") : null);
  const pkg = read("package.json") ? JSON.parse(read("package.json")) : null;
  const pyTexts = () => {
    const out = [];
    const walk = (d, depth) => {
      for (const n of fs.existsSync(d) ? fs.readdirSync(d) : []) {
        const p = path.join(d, n);
        if (n === "pyproject.toml") out.push(fs.readFileSync(p, "utf8"));
        else if (depth < 2 && !n.startsWith(".") && n !== "node_modules" && fs.statSync(p).isDirectory()) walk(p, depth + 1);
      }
    };
    walk(base, 0);
    return out.join("\n");
  };
  const results = [];
  for (const k of ["install", "lint", "typecheck", "test"]) {
    const cmd = e.commands[k];
    if (!cmd) {
      results.push({ kind: k, cmd: null, ok: false, why: "not configured" });
      continue;
    }
    let ok = null;
    let why = "";
    let m;
    if ((m = cmd.match(/^(?:npm|pnpm) run (\S+)/)) || (m = cmd.match(/^(?:npm|pnpm) (test)\b/))) {
      ok = !!pkg?.scripts?.[m[1]];
      why = ok ? "" : `no "${m[1]}" script in package.json`;
    } else if (/^npm ci\b/.test(cmd)) {
      ok = !!read("package-lock.json");
      why = ok ? "" : "no package-lock.json";
    } else if (/^pnpm install\b/.test(cmd)) {
      ok = !!read("pnpm-lock.yaml");
      why = ok ? "" : "no pnpm-lock.yaml";
    } else if (/^npx tsc\b/.test(cmd)) {
      ok = !!(pkg && (pkg.devDependencies?.typescript || pkg.dependencies?.typescript) && read("tsconfig.json"));
      why = ok ? "" : "typescript or tsconfig.json missing";
    } else if (/^uv sync\b/.test(cmd)) {
      ok = cmd.includes("--frozen") ? !!read("uv.lock") : !!read("pyproject.toml");
      why = ok ? "" : "no uv.lock or pyproject.toml";
    } else if ((m = cmd.match(/^uv run (?:--no-sync )?(pytest|ruff)\b/))) {
      ok = new RegExp(`\\b${m[1]}\\b`).test(pyTexts());
      why = ok ? "" : `${m[1]} not named in any pyproject.toml`;
    } else why = "unknown command form, not checked";
    results.push({ kind: k, cmd, ok, why });
  }
  return results;
}

// ---------- CLI ----------
const sh = (args, cwd, opts = {}) =>
  execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

/** Absolute path for rel inside dir. Throws when a symlink (or a parent) leads out of dir. */
export function safePath(dir, rel) {
  const root = fs.realpathSync(dir);
  const abs = path.resolve(root, rel);
  let probe = abs;
  while (!lexists(probe)) probe = path.dirname(probe);
  let real;
  try {
    real = fs.realpathSync(probe);
  } catch {
    throw new Error(`${rel} is a dangling symlink; refusing`);
  }
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`${rel} leads outside the clone through a symlink; refusing`);
  return abs;
}
const lexists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

export function diskFs(dir) {
  return {
    exists: (p) => fs.existsSync(safePath(dir, p)),
    read: (p) => fs.readFileSync(safePath(dir, p), "utf8"),
    real: (p) => fs.realpathSync(safePath(dir, p)),
  };
}

function parseArgs(argv) {
  const o = { repo: null, pr: false, forceAdd: false, ruleset: null, codeOwnerReview: false, approver: null, config: null, verify: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pr") o.pr = true;
    else if (a === "--code-owner-review") o.codeOwnerReview = true;
    else if (a === "--force-add") o.forceAdd = true;
    else if (["--ruleset", "--approver", "--config", "--verify"].includes(a)) o[a.slice(2)] = argv[++i];
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else if (!o.repo) o.repo = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!o.repo) throw new Error("usage: apply.mjs <repo> [--pr] [--ruleset work|production] [--verify <clone>]");
  return o;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const cfg = loadConfig(o.config ?? path.join(ROOT, "private", "rollout.json"));
  const e = repoEntry(cfg, o.repo);

  if (o.ruleset) {
    console.log(JSON.stringify(renderRuleset(cfg, o.repo, o.ruleset, { codeOwnerReview: o.codeOwnerReview }), null, 2));
    console.error("Owner steps (not run):\n- " + ownerSteps(cfg, o.repo).join("\n- "));
    console.error(`Not sent. To create it: gh api -X POST repos/${cfg.owner}/${o.repo}/rulesets --input <file>`);
    return;
  }
  if (o.verify) {
    let bad = 0;
    for (const r of verifyCommands(e, o.verify)) {
      if (r.ok !== true) bad++;
      console.log(`${r.ok === true ? "ok     " : r.ok === false ? "MISSING" : "UNKNOWN"} ${r.kind}: ${r.cmd ?? "-"}${r.why ? `  (${r.why})` : ""}`);
    }
    process.exitCode = bad ? 3 : 0;
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apply-"));
  try {
    const dir = path.join(tmp, o.repo);
    sh(["gh", "repo", "clone", `${cfg.owner}/${o.repo}`, dir, "--", "--quiet"]);
    sh(["git", "checkout", "--quiet", e.work_branch], dir);
    let base = e.work_branch;
    if (o.pr && sh(["git", "ls-remote", "--heads", "origin", BRANCH], dir).trim()) {
      sh(["git", "fetch", "--quiet", "origin", BRANCH], dir);
      sh(["git", "checkout", "--quiet", BRANCH], dir);
      try {
        sh(["git", "merge", "--ff-only", "--quiet", `origin/${base}`], dir);
      } catch {
        throw new Error(`${BRANCH} cannot fast-forward to ${base}; fix it by hand, nothing was pushed`);
      }
    } else if (o.pr) sh(["git", "checkout", "--quiet", "-b", BRANCH], dir);

    const { changes, problems, warnings } = plan(cfg, o.repo, diskFs(dir), { approver: o.approver ?? undefined });
    for (const c of changes) console.log(`${c.action.padEnd(9)} ${c.path}${c.note ? `  (${c.note})` : ""}`);
    for (const w of warnings) console.log(`WARNING: ${w}`);
    if (problems.length) {
      console.error(`\nRefusing, nothing written:\n- ${problems.join("\n- ")}`);
      process.exitCode = 1;
      return;
    }
    for (const c of changes) {
      if (c.content === undefined || c.action === "unchanged") continue;
      const p = safePath(dir, c.path); // refuses a symlink that leaves the clone
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, c.content); // follows a symlink inside the clone, so AGENTS.md -> CLAUDE.md stays one text
    }
    const written = changes.filter((c) => c.content !== undefined && c.action !== "unchanged").map((c) => c.path);
    const ignored = ignoredPaths(dir, written);
    if (ignored.length) {
      console.log(`\nWARNING: the repo's .gitignore ignores ${ignored.length} file(s) this run writes, so they are NOT in the diff:\n- ${ignored.join("\n- ")}\nFix the .gitignore (a ! line), or run again with --force-add to add them anyway.`);
      process.exitCode = 3;
    }
    sh(["git", "add", "-A"], dir);
    if (o.forceAdd && ignored.length) sh(["git", "add", "-f", "--", ...ignored], dir);
    if (ignored.length && !o.forceAdd && o.pr) throw new Error("--pr stopped: ignored files would be left out. Nothing was pushed.");
    console.log("\n" + sh(["git", "diff", "--cached"], dir));
    if (!o.pr) {
      console.log("Dry run. Nothing pushed. Add --pr to push and open a pull request.");
      console.log("\nOwner steps (not run):\n- " + ownerSteps(cfg, o.repo).join("\n- "));
      return;
    }
    if (!sh(["git", "diff", "--cached", "--name-only"], dir).trim()) {
      console.log("Nothing to change.");
      return;
    }
    sh(["git", "commit", "--quiet", "-m", `chore: add platform-config ${cfg.ref} shared layer`], dir);
    sh(["git", "push", "--quiet", "-u", "origin", BRANCH], dir);
    const body = `Adds the platform-config ${cfg.ref} shared layer.\n\n${changes.map((c) => `- ${c.action}: ${c.path}`).join("\n")}\n\nTouches \`.github/\`, so a human merges it. Rulesets are not changed by this PR.`;
    console.log(sh(["gh", "pr", "create", "--repo", `${cfg.owner}/${o.repo}`, "--base", base, "--head", BRANCH, "--title", `chore: platform-config ${cfg.ref} shared layer`, "--body", body], dir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
