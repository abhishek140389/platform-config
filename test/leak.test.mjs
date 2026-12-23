// This repo is public. Nothing private may be committed: no private repo names, personal paths,
// emails or tokens. Patterns are built from pieces so this file does not match itself.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRepo } from "./gitrepo.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_REPOS = new Set(["rag-confluence", "claude-agents", "platform-config"]);
const OWNER = "abhi" + "shek" + "140389";
const OWNER_URL_OK = new RegExp(OWNER + "/platform-config", "g"); // the owner login is allowed only inside this repo URL

const GENERIC = [
  ["home path", new RegExp("/Us" + "ers/[A-Za-z0-9._-]+|/ho" + "me/[a-z][a-z0-9_-]+|C:\\\\Us" + "ers\\\\")],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ["github token", new RegExp("gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}")],
  ["cloud or api key", new RegExp("AK" + "IA[0-9A-Z]{16}|sk-[A-Za-z0-9]{24,}|xox[abprs]-[A-Za-z0-9-]{10,}")],
  ["private key", new RegExp("-----BEGIN [A-Z ]*PRIVATE" + " KEY-----")],
];
const EMAIL_OK = /@users\.noreply\.github\.com$|^noreply@anthropic\.com$|@example\.(com|org)$/;

function privateNames() {
  const names = new Set();
  const read = (f) => (fs.existsSync(path.join(ROOT, f)) ? JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8")) : null);
  const rollout = read("private/rollout.json");
  for (const n of Object.keys(rollout?.repos ?? {})) names.add(n);
  const repos = read("private/repos.json");
  for (const r of repos?.repos ?? []) names.add(typeof r === "string" ? r : r.name);
  return [...names].filter((n) => n && !PUBLIC_REPOS.has(n));
}

// Names that are common on build machines or in docs are never treated as someone's identity.
const COMMON = new Set(["runner", "runneradmin", "root", "ubuntu", "admin", "administrator", "user", "ci", "build", "test", "node", "github"]);

/** Personal identifiers to look for. The OS user name only counts on a developer machine, never in CI. */
export function identity({ ci = process.env.CI, osUser = os.userInfo().username, git = gitConfig } = {}) {
  const raw = [git("user.name"), git("user.email").split("@")[0]];
  if (!ci) raw.push(osUser);
  return raw.filter((v) => v && v.length >= 4 && !COMMON.has(v.toLowerCase()));
}
function gitConfig(k) {
  try {
    return execFileSync("git", ["config", k], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** Returns problems found in one text. */
export function scanText(label, text, { names = privateNames(), who = identity() } = {}) {
  const hits = [];
  text = text.replace(OWNER_URL_OK, "OWNER/platform-config");
  for (const [what, re] of GENERIC) {
    const m = text.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? [];
    for (const x of m) if (what !== "email" || !EMAIL_OK.test(x)) hits.push(`${label}: ${what}`);
  }
  for (const n of names) if (text.includes(n)) hits.push(`${label}: private repo name`);
  for (const w of who) if (text.toLowerCase().includes(w.toLowerCase())) hits.push(`${label}: personal name or username`);
  if (text.includes(OWNER)) hits.push(`${label}: owner login outside a repo URL`);
  return hits;
}

test("the scanner catches what it should and lets public things through", () => {
  const opts = { names: ["secret-repo"], who: ["jdoe-person"] };
  const bad = (t) => assert.ok(scanText("x", t, opts).length > 0, t);
  const good = (t) => assert.deepEqual(scanText("x", t, opts), [], t);
  bad("see " + "/Us" + "ers/jane/work");
  bad("/ho" + "me/jane/x");
  bad("mail jane@" + "corp.io now");
  bad("ghp" + "_" + "a".repeat(36));
  bad("AK" + "IA" + "A".repeat(16));
  bad("uses the secret-repo repo");
  bad("by JDOE-person");
  bad("owner " + OWNER + " wrote it");
  good("uses: " + OWNER + "/platform-config/.github/workflows/checks.yml@v1.0.0");
  good("Co-Authored-By: Claude <noreply@anthropic.com> and 1234+x@users.noreply.github.com");
  good("rag-confluence and claude-agents are public");
});

test("no tracked file contains a private name, personal path, email or token", () => {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  const names = privateNames();
  const who = identity();
  const hits = [];
  for (const f of files) {
    if (!fs.existsSync(path.join(ROOT, f))) continue;
    hits.push(...scanText(`file name ${f}`, f, { names, who }));
    const buf = fs.readFileSync(path.join(ROOT, f));
    if (buf.includes(0)) continue; // binary
    hits.push(...scanText(f, buf.toString("utf8"), { names, who }));
  }
  assert.deepEqual([...new Set(hits)], []);
});

/** Scans every commit in range: author names, emails, message, changed file names and added lines. */
export function scanHistory(cwd, range, { names = privateNames(), who = identity() } = {}) {
  const git = (...a) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const hits = [];
  for (const sha of git("rev-list", range).split("\n").filter(Boolean)) {
    const label = `commit ${sha.slice(0, 7)}`;
    const [an, ae, cn, ce, ...msg] = git("log", "-1", "--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%B", sha).split("\x1f");
    for (const email of [ae, ce]) if (!/noreply/.test(email)) hits.push(`${label}: email is not a noreply address`);
    hits.push(...scanText(`${label} author name`, `${an} ${cn}`, { names, who: [] }));
    hits.push(...scanText(`${label} message`, msg.join(""), { names, who }));
    const files = git("show", "--format=", "--no-renames", "--name-only", sha).split("\n").filter(Boolean);
    for (const f of files) hits.push(...scanText(`${label} file name`, f, { names, who }));
    const added = git("show", "--format=", "--no-renames", "-U0", sha).split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).map((l) => l.slice(1)).join("\n");
    hits.push(...scanText(`${label} added content`, added, { names, who }));
  }
  return [...new Set(hits)];
}

test("identity: the OS user name is not used in CI or when it is a common name", () => {
  const none = () => "";
  assert.deepEqual(identity({ ci: "true", osUser: "jdoe-person", git: none }), []);
  assert.deepEqual(identity({ ci: "", osUser: "jdoe-person", git: none }), ["jdoe-person"]);
  for (const common of ["runner", "root", "ubuntu", "admin", "user", "ci", "Runner"]) assert.deepEqual(identity({ ci: "", osUser: common, git: none }), [], common);
  assert.deepEqual(identity({ ci: "true", osUser: "x", git: (k) => (k === "user.name" ? "runner" : "") }), []);
  // The word is fine in our own files once identity() drops it.
  assert.deepEqual(scanText("x", "runs on the runner", { names: [], who: identity({ ci: "", osUser: "runner", git: none }) }), []);
});

test("history scan: file names, added lines, author names, emails and messages", () => {
  const { dir } = buildRepo([
    { name: "clean", files: { "a.txt": "fine\n" }, author: "Someone", email: "1+s@users.noreply.github.com" },
    { name: "bad-file", from: "clean", files: { "notes/secret-repo.md": "x\n" }, email: "1+s@users.noreply.github.com" },
    { name: "bad-line", from: "clean", files: { "b.txt": "see secret-repo\n" }, email: "1+s@users.noreply.github.com" },
    { name: "bad-author", from: "clean", files: { "c.txt": "ok\n" }, author: "Mr secret-repo", email: "1+s@users.noreply.github.com" },
    { name: "bad-email", from: "clean", files: { "d.txt": "ok\n" } },
  ]);
  const opts = { names: ["secret-repo"], who: [] };
  assert.deepEqual(scanHistory(dir, "clean", opts), []);
  const kinds = (b) => scanHistory(dir, `clean..${b}`, opts).join(" | ");
  assert.match(kinds("bad-file"), /file name: private repo name/);
  assert.match(kinds("bad-line"), /added content: private repo name/);
  assert.match(kinds("bad-author"), /author name: private repo name/);
  assert.match(kinds("bad-email"), /email is not a noreply address/);
  fs.rmSync(dir, { recursive: true });
});

// Off by default: set LEAK_HISTORY=1 to also check every commit not on origin/main.
// Fresh history is built before anything is pushed, so this is the check to run on that history.
test("commits not on origin/main are clean", { skip: process.env.LEAK_HISTORY !== "1" && "set LEAK_HISTORY=1 to check commit history" }, () => {
  let range = "HEAD";
  try {
    execFileSync("git", ["rev-parse", "--verify", "-q", "origin/main"], { cwd: ROOT, stdio: "ignore" });
    range = "origin/main..HEAD";
  } catch {
    // no origin/main: check every commit
  }
  assert.deepEqual(scanHistory(ROOT, range), []);
});
