import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const SCRIPT = resolve(HERE, "../scripts/housekeeping-check.sh");

function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
}

function initRepo(dir, { remote, commitDate } = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "hello\n");
  git(dir, ["add", "README.md"]);
  const env = commitDate
    ? { GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate }
    : {};
  git(dir, ["commit", "-q", "-m", "init"], env);
  if (remote) {
    git(dir, ["remote", "add", "origin", remote]);
  }
}

describe("housekeeping-check.sh", () => {
  it("reports stashes, duplicates, dormant repos, stray files, allowlist, and old logs without mutating in read-only mode", () => {
    const root = mkdtempSync(join(tmpdir(), "hk-test-"));
    try {
      const repoA = join(root, "agentic", "repo-a");
      const repoB = join(root, "agentic", "repo-b");
      const dormant = join(root, "agentic", "old-repo");

      initRepo(repoA, { remote: "https://example.com/org/same.git" });
      initRepo(repoB, { remote: "https://example.com/org/same.git" });
      initRepo(dormant, {
        remote: "https://example.com/org/old.git",
        commitDate: "2020-01-01T00:00:00Z",
      });

      // Add a stash and a dirty file to repoA
      writeFileSync(join(repoA, "README.md"), "stashed\n");
      git(repoA, ["stash", "push", "-q", "-m", "wip"]);
      writeFileSync(join(repoA, "untracked.txt"), "dirty\n");

      // Create a prunable worktree ref on repoB
      const deadWt = join(root, "dead-wt");
      git(repoB, ["worktree", "add", "-q", "-b", "wt-branch", deadWt]);
      rmSync(deadWt, { recursive: true, force: true });

      // Stray file and allowed workspace file at non-repo root
      writeFileSync(join(root, "agentic", "stray.txt"), "junk\n");
      writeFileSync(join(root, "agentic", "app.code-workspace"), "{}\n");

      // Old log vs recent log vs brief.md in .agents
      const taskDir = join(root, "agentic", ".agents", "repo-a", "task-1");
      const logsDir = join(taskDir, "logs");
      mkdirSync(logsDir, { recursive: true });
      const briefFile = join(taskDir, "brief.md");
      const oldLog = join(logsDir, "old.log");
      const newLog = join(logsDir, "new.log");
      writeFileSync(briefFile, "# brief\n");
      writeFileSync(oldLog, "old\n");
      writeFileSync(newLog, "new\n");
      const tenDaysAgo = new Date(Date.now() - 10 * 86400 * 1000);
      utimesSync(oldLog, tenDaysAgo, tenDaysAgo);

      // 1. Read-only run
      const out = execFileSync("bash", [SCRIPT, "--root", root], {
        encoding: "utf8",
      });
      assert.match(out, /Mode: READ-ONLY/);
      assert.match(out, /agentic\/repo-a \(repo\) .*dirty=1 .*stashes=1/);
      assert.match(out, /agentic\/repo-b \(repo\) .*prunable=1/);
      assert.match(out, /agentic\/old-repo \(repo\) .*\[DORMANT>30d\]/);
      assert.match(out, /https:\/\/example\.com\/org\/same -> agentic\/repo-a, agentic\/repo-b/);
      assert.match(out, /- file: agentic\/stray\.txt/);
      assert.doesNotMatch(out, /app\.code-workspace/);
      assert.match(out, /logs_older_than_7d: 1/);

      // Nothing mutated in read-only mode
      assert.equal(existsSync(oldLog), true);
      assert.equal(existsSync(dormant), true);

      // 2. --clean run prunes worktree ref and old log only
      const cleanOut = execFileSync(
        "bash",
        [SCRIPT, "--root", root, "--clean"],
        { encoding: "utf8" },
      );
      assert.match(cleanOut, /Mode: CLEAN/);
      assert.match(cleanOut, /agentic\/repo-b \(repo\) .*prunable=0/);
      assert.match(cleanOut, /removed 1 old log file/);
      assert.match(cleanOut, /repos_worktree_pruned: 1/);

      // Old log removed; brief, new log, stash, and dormant repo untouched
      assert.equal(existsSync(oldLog), false);
      assert.equal(existsSync(newLog), true);
      assert.equal(existsSync(briefFile), true);
      assert.equal(existsSync(dormant), true);
      assert.equal(
        git(repoA, ["stash", "list"]).trim().split("\n").length,
        1,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
