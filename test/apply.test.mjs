import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plan, renderRuleset, callerWorkflow, loadConfig, mergeBlock, verifyCommands, repoEntry, CHECK_NAMES, newerTag, chooseRef, highestTag, ownerSteps, safePath, diskFs, ignoredPaths } from "../scripts/apply.mjs";
import { CONTEXT } from "../scripts/post-review.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const example = loadConfig(path.join(ROOT, "config", "rollout.example.json"));
const cfg = { ...example, approver: "@approver" };
const names = Object.keys(cfg.repos);

/** In-memory repo. links: { "AGENTS.md": "CLAUDE.md" } makes one file the same text. */
function memFs(files = {}, links = {}) {
  const real = (p) => links[p] ?? p;
  return {
    files,
    exists: (p) => real(p) in files,
    read: (p) => files[real(p)],
    real,
    write(changes) {
      for (const c of changes) if (c.content !== undefined) files[real(c.path)] = c.content;
    },
  };
}

test("every example repo renders with no problems", () => {
  for (const n of names) {
    const { changes, problems } = plan(cfg, n, memFs());
    assert.deepEqual(problems, [], n);
    assert.ok(changes.length >= 5, n);
  }
});

test("a second run changes nothing (idempotent)", () => {
  for (const n of names) {
    const fsx = memFs();
    fsx.write(plan(cfg, n, fsx).changes);
    const again = plan(cfg, n, fsx);
    const moved = again.changes.filter((c) => ["added", "updated", "block added"].includes(c.action));
    assert.deepEqual(moved, [], n);
    const before = JSON.stringify(fsx.files);
    fsx.write(again.changes);
    assert.equal(JSON.stringify(fsx.files), before, n);
  }
});

test("existing files are kept, and the repo's own AGENTS.md text survives", () => {
  const own = "# My rules\n\nNever touch the vault.\n";
  const fsx = memFs({
    "AGENTS.md": own,
    ".github/CODEOWNERS": "* @someone\n",
    ".github/pull_request_template.md": "mine\n",
    "SECURITY.md": "mine\n",
    ".github/dependabot.yaml": "mine\n",
    ".github/workflows/ci.yml": "name: ci\n",
    ".github/workflows/platform.yml": "name: hand written\n",
  });
  const { changes } = plan(cfg, "example-node-app", fsx);
  const by = Object.fromEntries(changes.map((c) => [c.path, c]));
  assert.equal(by[".github/CODEOWNERS"].action, "kept");
  assert.equal(by[".github/pull_request_template.md"].action, "kept");
  assert.equal(by["SECURITY.md"].action, "kept");
  assert.equal(by[".github/dependabot.yaml"].action, "kept");
  assert.equal(by[".github/workflows/platform.yml"].action, "skipped");
  assert.ok(by["AGENTS.md"].content.startsWith(own));
  fsx.write(changes);
  assert.equal(fsx.files[".github/CODEOWNERS"], "* @someone\n");
  assert.equal(fsx.files[".github/workflows/ci.yml"], "name: ci\n");
  assert.equal(fsx.files[".github/workflows/platform.yml"], "name: hand written\n");
});

test("the AGENTS block is replaced in place and text around it is kept", () => {
  const old = "<!-- platform-config:begin v0.9.0 -->\nold\n<!-- platform-config:end -->";
  const merged = mergeBlock(`top\n\n${old}\n\nbottom\n`, "<!-- platform-config:begin v1 -->\nnew\n<!-- platform-config:end -->");
  assert.equal(merged, "top\n\n<!-- platform-config:begin v1 -->\nnew\n<!-- platform-config:end -->\n\nbottom\n");
  assert.throws(() => mergeBlock("<!-- platform-config:begin v1 -->\nno end", "x"), /marker/);
});

test("rules block goes to CLAUDE.md when only that exists, and through a symlinked AGENTS.md once", () => {
  let r = plan(cfg, "example-node-app", memFs({ "CLAUDE.md": "# c\n" }));
  assert.ok(r.changes.find((c) => c.path === "CLAUDE.md").content.includes("platform-config:begin"));
  assert.ok(!r.changes.some((c) => c.path === "AGENTS.md"));
  const fsx = memFs({ "CLAUDE.md": "# c\n" }, { "AGENTS.md": "CLAUDE.md" });
  r = plan(cfg, "example-node-app", fsx);
  fsx.write(r.changes);
  assert.equal(fsx.files["CLAUDE.md"].match(/platform-config:begin/g).length, 1);
  r = plan(cfg, "example-node-app", memFs({ "AGENTS.md": "# a\n", "CLAUDE.md": "# unrelated\n" }));
  assert.match(r.changes.find((c) => c.path === "CLAUDE.md").note, /does not import/);
});

test("no second approver: owner is the code owner, with a warning, and enforcement stays off", () => {
  const on = { ...example, repos: { x: { ...example.repos["example-node-app"], enforce_protected: true } } };
  const r = plan(on, "x", memFs());
  assert.deepEqual(r.problems, []);
  assert.ok(r.warnings.some((w) => /no second approver/.test(w)));
  assert.ok(r.warnings.some((w) => /enforce_protected is set/.test(w)));
  assert.ok(r.changes.find((c) => c.path === ".github/CODEOWNERS").content.includes("@your-user"));
  assert.match(r.changes.find((c) => c.path === ".github/workflows/platform.yml").content, /enforce_protected: false/);
  assert.ok(!r.changes.some((c) => /REPLACE_WITH_|\{\{/.test(c.content ?? "")));
  const set = plan({ ...on, approver: "@second" }, "x", memFs());
  assert.deepEqual(set.warnings, []);
  assert.match(set.changes.find((c) => c.path === ".github/workflows/platform.yml").content, /enforce_protected: true/);
  assert.ok(plan({ ...example, approver: "not a user" }, "example-node-app", memFs()).problems.length > 0);
});

test("placeholder check covers only our own text, not the repo's", () => {
  const own = "# mine\n\nUse {{name}} and REPLACE_WITH_THIS here.\n";
  const r = plan(cfg, "example-node-app", memFs({ "AGENTS.md": own }));
  assert.deepEqual(r.problems, []);
});

test("a managed CODEOWNERS is updated later, an unmanaged one is kept", () => {
  const first = plan({ ...cfg, approver: "@old" }, "example-node-app", memFs());
  const file = first.changes.find((c) => c.path === ".github/CODEOWNERS");
  assert.ok(file.content.startsWith("# managed-by: platform-config"));
  const fsx = memFs({ ".github/CODEOWNERS": file.content });
  const next = plan({ ...cfg, approver: "@new" }, "example-node-app", fsx).changes.find((c) => c.path === ".github/CODEOWNERS");
  assert.equal(next.action, "updated");
  assert.ok(next.content.includes("@new") && !next.content.includes("@old"));
});

test("the tag is never lowered, and a lower tag is raised", () => {
  assert.ok(newerTag("v1.10.0", "v1.9.0"));
  assert.ok(!newerTag("v1.0.0", "v1.0.0"));
  assert.ok(!newerTag("junk", "v1.0.0"));
  const withTag = (t) => callerWorkflow(cfg, repoEntry(cfg, "example-node-app"), { ref: t });
  assert.equal(chooseRef("v1.0.0", withTag("v1.2.0")), "v1.2.0");
  assert.equal(chooseRef("v1.3.0", withTag("v1.2.0")), "v1.3.0", "a lower tag is raised");
  assert.equal(chooseRef("v1.0.0", withTag("v1.0.0-rc.1")), "v1.0.0");
  const r = plan(cfg, "example-node-app", memFs({ ".github/workflows/platform.yml": withTag("v1.2.0") }));
  const wf = r.changes.find((c) => c.path === ".github/workflows/platform.yml");
  assert.match(wf.content, /checks\.yml@v1\.2\.0/);
  assert.ok(r.warnings.some((w) => /newer tag v1\.2\.0/.test(w)));
  const block = "<!-- platform-config:begin v1.5.0 -->\nold\n<!-- platform-config:end -->\n";
  const r2 = plan(cfg, "example-node-app", memFs({ "AGENTS.md": block }));
  assert.equal(r2.changes.find((c) => c.path === "AGENTS.md").content, block);
});

test("broken or repeated markers are an error, not a silent rewrite", () => {
  const B = "<!-- platform-config:begin v1 -->";
  const E = "<!-- platform-config:end -->";
  assert.throws(() => mergeBlock(`${E}\nx\n${B}\n`, "b"), /before the begin/);
  assert.throws(() => mergeBlock(`${B}\n${E}\n${B}\n${E}\n`, "b"), /repeated/);
  assert.throws(() => mergeBlock(`${B}\nonly begin`, "b"), /unbalanced/);
  const r = plan(cfg, "example-node-app", memFs({ "AGENTS.md": `${E}\n${B}\n` }));
  assert.ok(r.problems.some((p) => /AGENTS\.md/.test(p)));
});

test("line endings of existing files are kept", () => {
  const crlf = "# mine\r\n\r\ntext\r\n";
  const fsx = memFs({ "AGENTS.md": crlf });
  const r = plan(cfg, "example-node-app", fsx);
  const out = r.changes.find((c) => c.path === "AGENTS.md").content;
  assert.ok(out.startsWith(crlf));
  assert.ok(!/[^\r]\n/.test(out), "no bare LF in a CRLF file");
  fsx.write(r.changes);
  assert.equal(plan(cfg, "example-node-app", fsx).changes.find((c) => c.path === "AGENTS.md").action, "unchanged");
  const wf = ".github/workflows/platform.yml";
  const fsx2 = memFs({ [wf]: callerWorkflow(cfg, repoEntry(cfg, "example-node-app"), { ref: "v1.0.0", enforce: true }).replace(/\n/g, "\r\n") });
  const upd = plan(cfg, "example-node-app", fsx2).changes.find((c) => c.path === wf);
  assert.equal(upd.action, "updated");
  assert.ok(!/[^\r]\n/.test(upd.content));
});

test("a symlink that leaves the clone is refused, one inside is fine", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sym-"));
  const clone = path.join(d, "clone");
  fs.mkdirSync(clone);
  fs.writeFileSync(path.join(d, "outside.md"), "secret");
  fs.writeFileSync(path.join(clone, "CLAUDE.md"), "x");
  fs.symlinkSync("../outside.md", path.join(clone, "AGENTS.md"));
  fs.symlinkSync("CLAUDE.md", path.join(clone, "INSIDE.md"));
  fs.symlinkSync("..", path.join(clone, "up"));
  assert.throws(() => safePath(clone, "AGENTS.md"), /outside the clone/);
  assert.throws(() => diskFs(clone).read("AGENTS.md"), /outside the clone/);
  assert.throws(() => safePath(clone, "up/new.txt"), /outside the clone/);
  assert.equal(diskFs(clone).read("INSIDE.md"), "x");
  assert.ok(safePath(clone, ".github/new.yml").startsWith(fs.realpathSync(clone)));
  assert.throws(() => plan(cfg, "example-node-app", diskFs(clone)), /outside the clone/);
  fs.rmSync(d, { recursive: true });
});

test("cases from the example config", () => {
  const get = (n) => Object.fromEntries(plan(cfg, n, memFs()).changes.map((c) => [c.path, c]));
  const pnpm = get("example-pnpm-monorepo");
  assert.ok(!pnpm[".github/workflows/platform.yml"].content.includes("checks.yml"), "own CI: no shared checks");
  assert.ok(pnpm[".github/workflows/platform.yml"].content.includes("repo-hygiene.yml"));
  assert.ok(!pnpm[".github/dependabot.yml"].content.includes('"npm"'), "dependabot_ecosystem false: github-actions only");
  assert.ok(pnpm[".github/dependabot.yml"].content.includes("github-actions"));
  const notes = get("example-notes");
  assert.equal(notes[".github/dependabot.yml"].action, "skipped");
  assert.match(notes[".github/workflows/platform.yml"].content, /package-manager: "none"/);
  assert.match(notes[".github/workflows/platform.yml"].content, /test-command: ""/);
  const dep = get("example-python-service")[".github/dependabot.yml"].content;
  assert.ok(dep.includes('"uv"'));
  assert.match(dep, /ignore:\n {6}- dependency-name: "example-pinned-package"/);
  assert.equal([...dep.matchAll(/target-branch: "main"/g)].length, 2);
  assert.equal([...get("example-two-branch")[".github/dependabot.yml"].content.matchAll(/target-branch: "dev"/g)].length, 2);
  assert.ok(!get("example-notes")[".github/dependabot.yml"]?.content?.includes("{{"));
  assert.match(get("example-two-branch")["AGENTS.md"].content, /Production branch: `main`/);
});

test("enforce_protected is off unless the repo config turns it on", () => {
  assert.match(callerWorkflow(cfg, repoEntry(cfg, "example-node-app")), /enforce_protected: false/);
  const on = { ...cfg, repos: { x: { ...cfg.repos["example-node-app"], enforce_protected: true } } };
  assert.match(callerWorkflow(on, repoEntry(on, "x")), /enforce_protected: true/);
});

test("caller workflows are pinned to the tag", () => {
  for (const n of names) {
    const t = callerWorkflow(cfg, repoEntry(cfg, n));
    for (const m of t.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@v\d+\.\d+\.\d+$/);
    assert.ok(t.startsWith("# managed-by: platform-config"));
    assert.ok(!t.includes("pull_request_target"));
  }
});

test("ruleset check names match what the caller and reusable workflows produce", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, ".github/workflows", f), "utf8");
  const called = (t) => t.match(/^jobs:\n {2}(\w+):\n {4}name: (\S+)/m).slice(1);
  const [checksId, checksName] = called(read("checks.yml"));
  const [hygId, hygName] = called(read("repo-hygiene.yml"));
  assert.equal(checksId, checksName);
  assert.equal(hygId, hygName);
  const caller = callerWorkflow(cfg, repoEntry(cfg, "example-node-app"));
  const callerJobs = [...caller.matchAll(/^ {2}(\w+):\n {4}uses: \S+\/(?:checks|repo-hygiene)\.yml@/gm)].map((m) => m[1]);
  assert.deepEqual(callerJobs, [checksId, hygId]);
  assert.equal(CHECK_NAMES.checks, `${callerJobs[0]} / ${checksName}`);
  assert.equal(CHECK_NAMES.hygiene, `${callerJobs[1]} / ${hygName}`);
  assert.equal(CHECK_NAMES.review, CONTEXT);
  for (const role of ["work", "production"]) {
    const tpl = JSON.parse(fs.readFileSync(path.join(ROOT, "templates/rulesets", `${role}-branch.json`), "utf8"));
    const ctx = tpl.rules.find((r) => r.type === "required_status_checks").parameters.required_status_checks.map((c) => c.context);
    assert.deepEqual(ctx, [CHECK_NAMES.checks, CHECK_NAMES.hygiene], "agent-review is opt in, not in the template");
  }
});

test("rendered rulesets: branches, merge methods, existing checks", () => {
  const w = renderRuleset(cfg, "example-two-branch", "work");
  assert.deepEqual(w.conditions.ref_name.include, ["refs/heads/dev"]);
  const p = renderRuleset(cfg, "example-two-branch", "production", { codeOwnerReview: true });
  assert.deepEqual(p.conditions.ref_name.include, ["refs/heads/main"]);
  const pr = p.rules.find((r) => r.type === "pull_request").parameters;
  assert.deepEqual(pr.allowed_merge_methods, ["merge"]);
  assert.equal(pr.require_code_owner_review, true);
  const ctx = (r) => r.rules.find((x) => x.type === "required_status_checks").parameters.required_status_checks.map((c) => c.context);
  assert.deepEqual(ctx(renderRuleset(cfg, "example-pnpm-monorepo", "work")), ["hygiene / hygiene", "ci"]);
  assert.deepEqual(ctx(renderRuleset(cfg, "example-node-app", "work")), ["checks / checks", "hygiene / hygiene"], "agent-review off by default");
  assert.deepEqual(ctx(w), ["checks / checks", "hygiene / hygiene", "agent-review"], "opt in with require_agent_review");
  assert.ok(!ctx(renderRuleset(cfg, "example-two-branch", "production")).includes("agent-review"));
  assert.deepEqual(ctx(renderRuleset(cfg, "example-pnpm-monorepo", "production")), ["hygiene / hygiene"]);
  assert.throws(() => renderRuleset(cfg, "example-node-app", "production"), /no production branch/);
  for (const n of names) {
    for (const role of ["work", "production"]) {
      if (role === "production" && !repoEntry(cfg, n).production_branch) continue;
      const r = renderRuleset(cfg, n, role);
      assert.equal(r.target, "branch");
      assert.equal(r.enforcement, "active");
      assert.ok(r.rules.every((x) => ["deletion", "non_fast_forward", "pull_request", "required_status_checks"].includes(x.type)));
    }
  }
});

test("verifyCommands finds missing scripts and lockfiles in a clone", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "verify-"));
  fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { test: "x", typecheck: "y" } }));
  const e = { working_directory: ".", commands: { install: "npm ci", lint: "npm run lint", typecheck: "npm run typecheck", test: "npm test" } };
  const r = Object.fromEntries(verifyCommands(e, d).map((x) => [x.kind, x]));
  assert.equal(r.install.ok, false);
  assert.equal(r.lint.ok, false);
  assert.equal(r.typecheck.ok, true);
  assert.equal(r.test.ok, true);
  fs.rmSync(d, { recursive: true });
});

test("no tracked file names a private repo from private/rollout.json", () => {
  const file = path.join(ROOT, "private", "rollout.json");
  if (!fs.existsSync(file)) return;
  const PUBLIC = new Set(["rag-confluence", "claude-agents", "platform-config"]);
  // Files from the baseline branch, which the owner is moving into private/ before anything is pushed.
  const PENDING_MOVE = [/^config\/repos\.json$/, /^reports\/baseline-/];
  const secret = Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).repos).filter((n) => !PUBLIC.has(n));
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  const hits = [];
  for (const f of files) {
    if (PENDING_MOVE.some((re) => re.test(f)) || !fs.existsSync(path.join(ROOT, f))) continue;
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const n of secret) if (text.includes(n)) hits.push(`${f} mentions a private repo`);
  }
  assert.deepEqual(hits, []);
});

test("caller options: docs-only skip off, custom pattern, gitleaks ignore, bad fingerprint", () => {
  const off = callerWorkflow(cfg, repoEntry(cfg, "example-node-app"));
  assert.match(off, /docs-only-pattern: ""/);
  assert.ok(!callerWorkflow(cfg, repoEntry(cfg, "example-two-branch")).includes("docs-only-pattern"));
  const e = { ...repoEntry(cfg, "example-two-branch"), docs_only_pattern: "^docs/", gitleaks_ignore: ["abcdef1:a/b.txt:github-pat:3"] };
  const t = callerWorkflow(cfg, e);
  assert.match(t, /docs-only-pattern: "\^docs\/"/);
  assert.match(t, /gitleaks-ignore: \|\n {8}abcdef1:a\/b\.txt:github-pat:3\n/);
  const bad = { ...cfg, repos: { x: { ...cfg.repos["example-node-app"], gitleaks_ignore: ["not a fingerprint"] } } };
  assert.ok(plan(bad, "x", memFs()).problems.some((p) => /fingerprint/.test(p)));
});

test("owner steps: no delete-branch-on-merge for a two branch repo, the command for a single one", () => {
  const two = ownerSteps(cfg, "example-two-branch").join("\n");
  assert.match(two, /NOT for example-two-branch yet/);
  assert.match(two, /ruleset is active/);
  const one = ownerSteps(cfg, "example-node-app").join("\n");
  assert.match(one, /delete_branch_on_merge=true/);
  assert.ok(!/NOT for/.test(one));
});

test("tags ruleset blocks update and deletion of v* tags", () => {
  const r = JSON.parse(fs.readFileSync(path.join(ROOT, "templates/rulesets/tags.json"), "utf8"));
  assert.equal(r.target, "tag");
  assert.equal(r.enforcement, "active");
  assert.deepEqual(r.conditions.ref_name.include, ["refs/tags/v*"]);
  const types = r.rules.map((x) => x.type);
  assert.ok(types.includes("update") && types.includes("deletion") && types.includes("non_fast_forward"));
});

test("protected paths in CODEOWNERS and the hygiene default cover what AGENTS.md claims", () => {
  const owners = fs.readFileSync(path.join(ROOT, "templates/CODEOWNERS"), "utf8");
  const hyg = fs.readFileSync(path.join(ROOT, ".github/workflows/repo-hygiene.yml"), "utf8");
  const re = new RegExp(/protected_paths:[\s\S]*?default: '([^']+)'/.exec(hyg)[1]);
  for (const f of ["AGENTS.md", "CLAUDE.md", "package.json", "package-lock.json", "pnpm-lock.yaml", "uv.lock", ".github/workflows/x.yml", "sub/package.json"]) {
    assert.ok(re.test(f), `hygiene default misses ${f}`);
  }
  for (const f of ["AGENTS.md", "CLAUDE.md", "package.json", "package-lock.json", "pnpm-lock.yaml", "uv.lock", "pyproject.toml", "/.github/"]) {
    assert.ok(owners.includes(`${f} @`), `CODEOWNERS misses ${f}`);
  }
});

test("tags: prerelease order, SHA pins with a version comment, highest of all uses lines", () => {
  assert.ok(newerTag("v1.0.0", "v1.0.0-rc.1"));
  assert.ok(!newerTag("v1.0.0-rc.1", "v1.0.0"));
  assert.ok(newerTag("v1.0.0-rc.2", "v1.0.0-rc.1"));
  assert.ok(newerTag("v1.0.0-rc.10", "v1.0.0-rc.2"));
  assert.ok(newerTag("v1.0.0-rc.1", "v1.0.0-alpha"));
  const sha = "a".repeat(40);
  const text = ["jobs:", "  a:", `    uses: o/p/.github/workflows/checks.yml@v1.1.0`, "  b:", `    uses: o/p/.github/workflows/repo-hygiene.yml@${sha} # v1.4.0`].join("\n");
  assert.equal(highestTag(text), "v1.4.0");
  assert.equal(chooseRef("v1.0.0", text), "v1.4.0");
  assert.equal(highestTag("uses: x/y@" + sha), undefined);
});

test("a repo that pins by SHA, or sits on another major, is left alone with a warning", () => {
  const wf = ".github/workflows/platform.yml";
  const mk = (a, b) => `# managed-by: platform-config v1.0.0\njobs:\n  checks:\n    uses: o/p/.github/workflows/checks.yml@${a}\n  hygiene:\n    uses: o/p/.github/workflows/repo-hygiene.yml@${b}\n`;
  for (const [text, re] of [
    [mk("a".repeat(40) + " # v1.2.0", "v1.2.0"), /pinned by commit SHA/],
    [mk("v2.0.0", "v2.0.0"), /different major/],
    [mk("v0.9.0", "v0.9.0"), /different major/],
  ]) {
    const r = plan(cfg, "example-node-app", memFs({ [wf]: text }));
    const c = r.changes.find((x) => x.path === wf);
    assert.equal(c.action, "kept");
    assert.equal(c.content, undefined);
    assert.ok(r.warnings.some((w) => re.test(w)), String(re));
  }
  const r = plan(cfg, "example-node-app", memFs({ "AGENTS.md": "<!-- platform-config:begin v2.0.0 -->\nx\n<!-- platform-config:end -->\n" }));
  assert.equal(r.changes.find((c) => c.path === "AGENTS.md").action, "kept");
});

const blockOf = (config, name, files = {}) => plan(config, name, memFs(files)).changes.find((c) => c.path === "AGENTS.md").content;

test("block is Prettier-shaped: blank line after every heading, around the markers, no trailing spaces", () => {
  for (const n of names) {
    const lines = blockOf(cfg, n).split("\n");
    lines.forEach((l, i) => {
      if (/^#{1,6} /.test(l)) assert.equal(lines[i + 1], "", `${n}: heading "${l}" needs a blank line after it`);
      if (/^<!-- platform-config:/.test(l)) {
        if (l.includes(":begin")) assert.equal(lines[i + 1], "", `${n}: blank line after begin marker`);
        else assert.equal(lines[i - 1], "", `${n}: blank line before end marker`);
      }
      assert.ok(!/ +$/.test(l), `${n}: trailing space at line ${i + 1}`);
    });
    assert.ok(!/\n\n\n/.test(blockOf(cfg, n)), `${n}: two blank lines in a row`);
  }
});

test("rendered markdown and yaml pass the real Prettier when it is available", (t) => {
  const bins = fs.existsSync(path.join(os.homedir(), ".npm/_npx")) ? fs.readdirSync(path.join(os.homedir(), ".npm/_npx")).map((d) => path.join(os.homedir(), ".npm/_npx", d, "node_modules/.bin/prettier")) : [];
  const bin = bins.find((b) => fs.existsSync(b));
  if (!bin) return t.skip("no prettier in ~/.npm/_npx");
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pretty-"));
  for (const n of names) {
    const out = path.join(d, n);
    for (const c of plan(cfg, n, memFs()).changes) {
      if (!c.content || !/\.(md|ya?ml)$/.test(c.path)) continue;
      fs.mkdirSync(path.dirname(path.join(out, c.path)), { recursive: true });
      fs.writeFileSync(path.join(out, c.path), c.content);
    }
  }
  const r = spawnSync(bin, ["--check", "--no-config", d], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  fs.rmSync(d, { recursive: true });
});

test("block never says not configured, and never names a gate that does not exist", () => {
  for (const n of names) assert.ok(!/not configured/i.test(blockOf(cfg, n)), n);
  assert.ok(!blockOf(cfg, "example-node-app").includes("Tool-neutral"), "the intro line is not repeated in the block");
  const own = blockOf(cfg, "example-pnpm-monorepo"); // checks skipped: the repo has its own CI
  assert.ok(!own.includes("`checks`") && !/secret scan/i.test(own));
  assert.match(own, /Before every commit: the table "Before you push" in this file\./);
  assert.match(own, /repo's CI/);
  assert.match(blockOf(cfg, "example-python-service"), /Before every commit: `uv run pytest` and `uv run ruff check \.`\./);
  assert.match(blockOf(cfg, "example-node-app"), /CI runs: install `npm ci`; typecheck `npm run typecheck`; test `npm test`\./);
  assert.match(blockOf(cfg, "example-notes"), /Checks: see this repo's own rules above\./);
  assert.ok(!blockOf(cfg, "example-node-app").includes("`checks`"));
  const bad = { ...cfg, repos: { x: { ...cfg.repos["example-node-app"], local_commands: "a\nb" } } };
  assert.ok(plan(bad, "x", memFs()).problems.some((p) => /local_commands/.test(p)));
});

test("shared rules: key rule is scoped, human-merge list adds to the repo's own, no stale gate claims", () => {
  const rules = fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  assert.match(rules, /Development tools, reviews and evals use the local login/);
  assert.match(rules, /product's own runtime key stays where the repo's rules put it/);
  assert.ok(!/in a repo, in CI or in GitHub secrets/.test(rules));
  assert.match(rules, /This adds to the repo's own list/);
  assert.ok(!/Gate: `checks`|secret scan in `checks`/.test(rules));
  assert.ok(rules.split("\n").length < 60);
});

test("SECURITY.md offers private reporting only for public repos", () => {
  const sec = (n, over = {}) => plan({ ...cfg, repos: { x: { ...cfg.repos[n], ...over } } }, "x", memFs()).changes.find((c) => c.path === ".github/SECURITY.md").content;
  assert.match(sec("example-notes"), /Report a vulnerability/);
  const priv = sec("example-node-app");
  assert.ok(!/Report a vulnerability|private vulnerability reporting/i.test(priv));
  assert.match(priv, /Contact the owner of this repository directly/);
  assert.ok(!/\{\{/.test(priv));
  assert.match(sec("example-node-app", { visibility: "oops" }), /Contact the owner/, "unknown visibility is treated as private");
});

test("a v1.0.0 block and caller are updated to the configured version", () => {
  assert.equal(example.ref, "v1.0.1");
  const old = "<!-- platform-config:begin v1.0.0 -->\n\n## Shared rules (platform-config v1.0.0)\n\nold text\n\n<!-- platform-config:end -->\n";
  const r = plan(cfg, "example-node-app", memFs({ "AGENTS.md": `# mine\n\n${old}`, ".github/workflows/platform.yml": callerWorkflow(cfg, repoEntry(cfg, "example-node-app"), { ref: "v1.0.0" }) }));
  const a = r.changes.find((c) => c.path === "AGENTS.md");
  assert.equal(a.action, "updated");
  assert.ok(a.content.includes("begin v1.0.1") && !a.content.includes("v1.0.0") && !a.content.includes("old text") && a.content.startsWith("# mine"));
  const w = r.changes.find((c) => c.path === ".github/workflows/platform.yml");
  assert.equal(w.action, "updated");
  assert.match(w.content, /checks\.yml@v1\.0\.1/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version, "1.0.1");
});

test("files the repo's .gitignore would skip are found, not silently dropped", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ign-"));
  execFileSync("git", ["init", "-q"], { cwd: d });
  fs.writeFileSync(path.join(d, ".gitignore"), "*.md\n/build\n");
  assert.deepEqual(ignoredPaths(d, ["AGENTS.md", ".github/SECURITY.md", ".github/dependabot.yml", "CLAUDE.md"]), ["AGENTS.md", ".github/SECURITY.md", "CLAUDE.md"]);
  assert.deepEqual(ignoredPaths(d, [".github/dependabot.yml"]), []);
  assert.deepEqual(ignoredPaths(d, []), []);
  fs.rmSync(d, { recursive: true });
});
