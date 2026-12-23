import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plan, loadConfig } from "../scripts/apply.mjs";
import { buildRepo } from "./gitrepo.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF = path.join(ROOT, ".github/workflows");
const workflows = fs.readdirSync(WF).filter((f) => f.endsWith(".yml"));
const reusable = workflows.filter((f) => f !== "ci.yml");
const hasTool = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr })));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "wf-"));

/** Whole text of the step with this name (from its `- name:` line to the next step). */
function stepText(file, name) {
  const lines = fs.readFileSync(path.join(WF, file), "utf8").split("\n");
  const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(i >= 0, `step ${name} not found`);
  let j = i + 1;
  while (j < lines.length && !/^\s{6}(- |#)/.test(lines[j])) j++;
  return lines.slice(i, j).join("\n");
}

/** Body of the `run: |` block of the step with this name. */
function stepScript(file, name) {
  const lines = fs.readFileSync(path.join(WF, file), "utf8").split("\n");
  const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(i >= 0, `step ${name} not found`);
  const r = lines.findIndex((l, j) => j > i && /^\s+run: \|$/.test(l));
  const indent = lines[r].match(/^\s*/)[0].length;
  const out = [];
  for (let j = r + 1; j < lines.length && (lines[j].trim() === "" || lines[j].match(/^\s*/)[0].length > indent); j++) out.push(lines[j].slice(indent + 2));
  return out.join("\n");
}

test("YAML and JSON files parse", (t) => {
  for (const f of ["config/rollout.example.json", "templates/rulesets/work-branch.json", "templates/rulesets/production-branch.json"]) {
    JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));
  }
  if (!hasTool("ruby", ["-ryaml", "-e", "1"])) return t.skip("ruby with yaml is not installed");
  const dir = tmp();
  const cfg = { ...loadConfig(path.join(ROOT, "config/rollout.example.json")), approver: "@a" };
  const files = [...workflows.map((f) => path.join(WF, f)), path.join(ROOT, "templates/dependabot.yml")];
  for (const n of Object.keys(cfg.repos)) {
    for (const c of plan(cfg, n, { exists: () => false, read: () => "", real: (p) => p }).changes) {
      if (c.content && /\.ya?ml$/.test(c.path)) {
        const p = path.join(dir, `${n}-${path.basename(c.path)}`);
        fs.writeFileSync(p, c.content);
        files.push(p);
      }
    }
  }
  execFileSync("ruby", ["-ryaml", "-e", "ARGV.each { |f| YAML.load_file(f) }", ...files]);
  if (hasTool("actionlint", ["-version"])) execFileSync("actionlint", workflows.map((f) => path.join(WF, f)));
});

test("own ci.yml calls the local reusable workflows with the names other repos use", () => {
  const t = fs.readFileSync(path.join(WF, "ci.yml"), "utf8");
  assert.match(t, /^on:\n {2}pull_request:/m);
  assert.ok(!/pull_request_target|workflow_run/.test(t));
  assert.match(t, /^permissions:\n {2}contents: read\n {2}pull-requests: read\n/m);
  assert.deepEqual([...t.matchAll(/^ {2}(\w+):\n {4}uses: (\S+)/gm)].map((m) => [m[1], m[2]]), [
    ["checks", "./.github/workflows/checks.yml"],
    ["hygiene", "./.github/workflows/repo-hygiene.yml"],
  ]);
});

test("workflows: pinned actions, read-only permissions, no pull_request_target, cancel and timeout", () => {
  for (const f of reusable) {
    const t = fs.readFileSync(path.join(WF, f), "utf8");
    for (const m of t.matchAll(/^\s*(?:- )?uses: (\S+)/gm)) assert.match(m[1], /@[0-9a-f]{40}$/, `${f}: ${m[1]} is not pinned by full SHA`);
    assert.ok(!/pull_request_target|workflow_run/.test(t.replace(/^\s*#.*$/gm, "")), `${f} uses a privileged trigger`);
    assert.match(t, /^on:\n {2}workflow_call:/m, f);
    assert.match(t, /^permissions:\n {2}contents: read\n/m, f);
    assert.ok(!/contents: write|pull-requests: write|id-token/.test(t), f);
    assert.match(t, /cancel-in-progress: true/, f);
    assert.match(t, /timeout-minutes: \d+/, f);
    assert.ok(!/secrets\./.test(t), `${f} needs no secrets`);
  }
});

test("no input or event text is pasted into a shell script", () => {
  for (const f of reusable) {
    const lines = fs.readFileSync(path.join(WF, f), "utf8").split("\n");
    let inRun = false;
    let indent = 0;
    lines.forEach((l, i) => {
      const m = l.match(/^(\s*)run:(.*)$/);
      if (m) {
        inRun = m[2].trim() === "|";
        indent = m[1].length;
        if (!inRun) assert.ok(!/\$\{\{/.test(m[2]), `${f}:${i + 1} expression in a one-line run`);
      } else if (inRun && l.trim() !== "" && l.match(/^\s*/)[0].length <= indent) inRun = false;
      else if (inRun) assert.ok(!/\$\{\{/.test(l), `${f}:${i + 1} expression inside a run script`);
    });
  }
});

test("gitleaks is pinned by version and checksum", () => {
  const t = fs.readFileSync(path.join(WF, "checks.yml"), "utf8");
  assert.match(t, /GITLEAKS_VERSION: "\d+\.\d+\.\d+"/);
  assert.match(t, /GITLEAKS_SHA256: "[0-9a-f]{64}"/);
  assert.match(t, /sha256sum -c -/);
});

test("gitleaks runs with a fixed config: repo config, ignore file and allow comments cannot switch rules off", () => {
  const step = stepText("checks.yml", "Secret scan (gitleaks, pinned version and checksum)");
  assert.match(step, /--config "\$TMP\/gitleaks\.toml"/);
  assert.match(step, /--ignore-gitleaks-allow/);
  assert.match(step, /--gitleaks-ignore-path "\$TMP\/gitleaks\.ignore"/);
  assert.match(step, /useDefault = true/);
  assert.ok(!/--no-git|--baseline/.test(step));
  const rm = step.indexOf('rm -rf -- "$GITHUB_WORKSPACE/.gitleaksignore"');
  assert.ok(rm > 0 && rm < step.indexOf('"$TMP/gitleaks" "${args[@]}"'), "the repo's own .gitleaksignore is removed before the scan");
  assert.match(step, /\^\[0-9a-f\]\{7,40\}/, "accepted false positives must look like fingerprints");
  assert.match(fs.readFileSync(path.join(WF, "checks.yml"), "utf8"), /gitleaks-ignore:/);
});

test("validation runs before checkout and does not depend on working-directory; bad paths are refused", () => {
  const text = stepText("checks.yml", "Validate inputs");
  assert.match(text, /working-directory: \$\{\{ github\.workspace \}\}/);
  const all = fs.readFileSync(path.join(WF, "checks.yml"), "utf8");
  assert.ok(all.indexOf("- name: Validate inputs") < all.indexOf("actions/checkout@"));
  const script = stepScript("checks.yml", "Validate inputs");
  const run = (PM, WD) => spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, PM, WD }, encoding: "utf8", cwd: os.tmpdir() }).status;
  assert.equal(run("npm", "."), 0);
  assert.equal(run("uv", "services/app-1"), 0);
  for (const bad of ["../x", "/etc", "a/../../b", "a b", "x;rm -rf", "$(id)", ""]) assert.equal(run("npm", bad), 1, bad);
  assert.equal(run("make", "."), 1);
});

test("checks: a missing command is reported, never a silent pass", () => {
  assert.match(fs.readFileSync(path.join(WF, "checks.yml"), "utf8"), /NOT CONFIGURED/);
});

test("docs-only detection: default pattern, renames, custom and invalid patterns", async (t) => {
  if (!hasTool("git", ["--version"])) return t.skip("git missing");
  const text = fs.readFileSync(path.join(WF, "checks.yml"), "utf8");
  const DEFAULT = /docs-only-pattern:[\s\S]*?default: '([^']*)'/.exec(text)[1];
  const script = stepScript("checks.yml", "Find changed files");
  const DOCS = "code_changed=false";
  const CODE = "code_changed=true";
  const heads = (name, files = {}, rename) => ({ name, from: "base", files, rename });
  const { dir, sha } = buildRepo([
    { name: "base", files: { "src/a.js": "export const a = 1;\n".repeat(20), "a.txt": "1" } },
    heads("docs", { "docs/x.md": "d", "README.md": "r", "CHANGELOG.md": "c", LICENSE: "l" }),
    heads("skills", { "skills/x.md": "prompt" }),
    heads("agents", { "agents/x.md": "prompt" }),
    heads("mixed", { "docs/x.md": "d", "agents/y.md": "d" }),
    heads("moved", {}, [["src/a.js", "docs/a.js"]]),
    heads("one-doc", { "docs/x.md": "d" }),
    heads("empty"),
  ]);
  const cases = [
    ["docs, README, CHANGELOG, LICENSE", "docs", DOCS, {}],
    ["a .md outside docs/ can be the product", "skills", CODE, {}],
    ["agents/*.md is code", "agents", CODE, {}],
    ["mixed", "mixed", CODE, {}],
    ["code moved into docs/ is still code", "moved", CODE, {}],
    ["empty pattern turns the skip off", "one-doc", CODE, { pattern: "" }],
    ["bad regex fails closed", "one-doc", CODE, { pattern: "(" }],
    ["caller can widen the pattern", "skills", DOCS, { pattern: "\\.md$" }],
    ["not a pull request", "one-doc", CODE, { event: "workflow_dispatch" }],
    ["empty diff is not docs-only", "empty", CODE, {}],
  ];
  await Promise.all(
    cases.map(async ([why, head, expect, { pattern = DEFAULT, event = "pull_request" }], i) => {
      const out = path.join(dir, `out-${i}`);
      fs.writeFileSync(out, "");
      const r = await run("bash", ["-c", script], { cwd: dir, env: { ...process.env, EVENT: event, BASE_SHA: sha.base, HEAD_SHA: sha[head], GITHUB_OUTPUT: out, PATTERN: pattern } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(fs.readFileSync(out, "utf8").trim(), expect, why);
    }),
  );
});

test("hygiene: size warning, and protected paths are enforced only when asked", async (t) => {
  if (!hasTool("jq", ["--version"]) || !hasTool("git", ["--version"])) return t.skip("jq or git missing");
  const script = stepScript("repo-hygiene.yml", "Check size and protected paths");
  const heads = (name, files = {}, rename) => ({ name, from: "base", files, rename });
  const { dir, sha } = buildRepo([
    {
      name: "base",
      files: { ".github/CODEOWNERS": "# owners\n/.github/ @Alice @org/team\n", "a.txt": "1\n", ".github/old.yml": "name: old\n".repeat(5) },
    },
    heads("docs", { "docs/big.md": "x\n".repeat(30) }),
    heads("prot", { ".github/x.yml": "a\n" }),
    heads("moved", {}, [[".github/old.yml", "tools/old.yml"]]),
    heads("side", { "docs/only.md": "d\n" }),
    { name: "later", from: "base", files: { ".github/later.yml": "x\n" } }, // the base moved on after "side" branched
    heads("self", { ".github/CODEOWNERS": "/.github/ @carol\n" }),
  ]);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\ncat "$FAKE_REVIEWS"\n', { mode: 0o755 });
  let k = 0;
  const runWith = async (headName, { enforce = "false", limit = "1000", reviews = [], author = "bob", re = "^\\.github/", baseName = "base" } = {}) => {
    const id = k++;
    const head = sha[headName];
    const rv = path.join(bin, `reviews-${id}.json`);
    fs.writeFileSync(rv, JSON.stringify(reviews.map((r, i) => ({ submitted_at: `2026-01-0${i + 1}T00:00:00Z`, commit_id: head, state: "APPROVED", ...r }))));
    const summary = path.join(bin, `summary-${id}.md`);
    fs.writeFileSync(summary, "");
    const r = await run("bash", ["-c", script], {
      cwd: dir,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, EVENT: "pull_request", BASE_SHA: sha[baseName], HEAD_SHA: head, PR_NUMBER: "1", PR_AUTHOR: author, REPO: "o/r", SIZE_LIMIT: limit, PROTECTED_RE: re, ENFORCE: enforce, GH_TOKEN: "x", GITHUB_STEP_SUMMARY: summary, FAKE_REVIEWS: rv },
    });
    return { status: r.status, summary: fs.readFileSync(summary, "utf8"), out: r.stdout };
  };
  const user = (login) => ({ user: { login } });
  const checks = [];
  const want = (promise, fn) => checks.push(promise.then(fn));

  want(runWith("docs", { limit: "10", enforce: "true" }), (big) => {
    assert.equal(big.status, 0);
    assert.match(big.summary, /WARNING 30 changed lines/);
    assert.match(big.out, /::warning/);
    assert.match(big.summary, /none touched/);
  });
  want(runWith("prot", { enforce: "false" }), (off) => {
    assert.equal(off.status, 0);
    assert.match(off.summary, /NOT ENFORCED/);
  });
  want(runWith("prot", { enforce: "true" }), (r) => assert.equal(r.status, 1, "no review"));
  want(runWith("prot", { enforce: "true", reviews: [user("alice")] }), (ok) => {
    assert.equal(ok.status, 0);
    assert.match(ok.summary, /ENFORCED: approved on the head commit by code owner alice/);
  });
  want(runWith("prot", { enforce: "true", reviews: [user("Alice")], author: "ALICE" }), (r) => assert.equal(r.status, 1, "author cannot approve own PR"));
  want(runWith("prot", { enforce: "true", reviews: [user("carol")] }), (r) => assert.equal(r.status, 1, "not a code owner"));
  want(runWith("prot", { enforce: "true", reviews: [{ ...user("alice"), commit_id: "0".repeat(40) }] }), (r) => assert.equal(r.status, 1, "approval of an older commit"));
  want(runWith("prot", { enforce: "true", reviews: [user("alice"), { ...user("alice"), state: "CHANGES_REQUESTED" }] }), (r) => assert.equal(r.status, 1, "later change request wins"));
  // Moving a protected file out of its folder still counts (--no-renames lists the old path).
  want(runWith("moved", { enforce: "true" }), (r) => assert.equal(r.status, 1, "rename out of a protected path"));
  want(runWith("moved", { enforce: "true", reviews: [user("alice")] }), (r) => assert.equal(r.status, 0));
  // Three dots: a protected change that landed on the base after the PR branched is not the PR's change.
  want(runWith("side", { enforce: "true", baseName: "later" }), (three) => {
    assert.equal(three.status, 0, three.summary);
    assert.match(three.summary, /none touched/);
  });
  // A bad or empty regex fails closed.
  for (const re of ["(", "[", ""]) {
    want(runWith("prot", { enforce: "false", re }), (bad) => {
      assert.equal(bad.status, 1, `regex ${JSON.stringify(re)}`);
      assert.match(bad.summary, /not a valid regex/);
    });
  }
  // A PR cannot make itself an owner: CODEOWNERS is read from the base commit.
  want(runWith("self", { enforce: "true", reviews: [user("carol")] }), (r) => assert.equal(r.status, 1));
  await Promise.all(checks);
});
