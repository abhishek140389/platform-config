// Builds a bare git repo with many commits in one git call (git fast-import), so tests stay fast.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * commits: [{ name, from?: name, author?, email?, files?: {path: text}, rename?: [[old, new]] }]
 * A commit without `from` starts from nothing. Returns { dir, sha: {name: sha} }.
 */
export function buildRepo(commits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-"));
  execFileSync("git", ["init", "-q", "--bare", dir]);
  const parts = [];
  const data = (s) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  for (const c of commits) {
    parts.push(`commit refs/heads/${c.name}\nauthor ${c.author ?? "t"} <${c.email ?? "t@example.org"}> 1700000000 +0000\ncommitter t <${c.email ?? "t@example.org"}> 1700000000 +0000\n${data(c.name)}`);
    if (c.from) parts.push(`from refs/heads/${c.from}\n`);
    for (const [p, text] of Object.entries(c.files ?? {})) parts.push(`M 644 inline ${p}\n${data(text)}`);
    for (const [a, b] of c.rename ?? []) parts.push(`R ${a} ${b}\n`);
    parts.push("\n");
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input: parts.join("") });
  const sha = {};
  for (const l of execFileSync("git", ["for-each-ref", "--format=%(refname:short) %(objectname)"], { cwd: dir, encoding: "utf8" }).split("\n").filter(Boolean)) {
    const [n, h] = l.split(" ");
    sha[n] = h;
  }
  return { dir, sha };
}
