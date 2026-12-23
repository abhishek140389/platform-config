#!/usr/bin/env node
// Records the result of a local, fresh-context review on a pull request.
//   node scripts/post-review.mjs --repo owner/name --pr 12 --verdict review.json [--sha <head>] [--post]
// Default is a dry run: it prints the status and comment it would send and calls nothing.
// --post sends one summary comment (updated in place on later runs) and a commit status
// `agent-review` on the PR head commit.
//   success  no open high or medium finding in a valid verdict for this exact head commit
//   failure  at least one open high or medium finding
//   error    verdict missing, unreadable, invalid, for another commit, or past attempt 2
// A new commit has no status, so it needs a new review. Nothing here calls a model.
// This is a record, not proof: anyone with write access can post the same status.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTEXT = "agent-review";
export const MARKER = "<!-- platform-config:agent-review -->";
const SEVERITIES = ["high", "medium", "low", "info"];
const STATUSES = ["open", "fixed", "answered", "ticketed"];
const MAX_FINDINGS = 50;
const MAX_BODY = 60000; // GitHub limit is 65536

/** Escapes untrusted text for a markdown comment and caps its length. */
export function clean(value, max) {
  let s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([`*_\[\]|#~])/g, "\\$1")
    .replace(/@/g, "@\u200b") // no mentions
    .trim();
  if (s.length > max) s = s.slice(0, max - 3) + "...";
  return s;
}

const fail = (description) => ({ state: "error", description, body: errorBody(description) });
const errorBody = (d) => `${MARKER}\n### ${CONTEXT}: ERROR\n\nNo valid review for this commit: ${clean(d, 300)}\n`;

/** Pure: verdict text and head sha in, { state, description, body } out. */
export function evaluate(text, head) {
  if (text === null || text === undefined) return fail("verdict file missing or unreadable");
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return fail("verdict file is not valid JSON");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail("verdict must be a JSON object");
  if (typeof v.sha !== "string" || !/^[0-9a-f]{40}$/.test(v.sha)) return fail("verdict sha must be a full 40 character commit sha");
  if (v.sha !== head) return fail(`review is for ${v.sha.slice(0, 7)} but the head is ${String(head).slice(0, 7)}; run a new review`);
  if (!Number.isInteger(v.attempt) || v.attempt < 1) return fail("attempt must be a whole number from 1");
  if (v.attempt > 2) return fail("attempt is past 2: stop and report instead of reviewing again");
  if (!Array.isArray(v.findings)) return fail("findings must be a list");
  if (v.findings.length > 500) return fail("too many findings");
  for (const f of v.findings) {
    if (!f || typeof f !== "object") return fail("each finding must be an object");
    if (!SEVERITIES.includes(f.severity)) return fail(`finding severity must be one of ${SEVERITIES.join(", ")}`);
    if (!STATUSES.includes(f.status)) return fail(`finding status must be one of ${STATUSES.join(", ")}`);
  }
  const blocking = v.findings.filter((f) => (f.severity === "high" || f.severity === "medium") && f.status === "open");
  const state = blocking.length ? "failure" : "success";
  const description = blocking.length
    ? `${blocking.length} open high or medium finding${blocking.length > 1 ? "s" : ""}`
    : `no open high or medium findings (${v.findings.length} total)`;
  const lines = v.findings.slice(0, MAX_FINDINGS).map((f) => {
    const note = f.note ? `: ${clean(f.note, 400)}` : "";
    return `- **${f.severity.toUpperCase()}** (${f.status}) ${clean(f.title, 200)}${note}`;
  });
  if (v.findings.length > MAX_FINDINGS) lines.push(`- ... ${v.findings.length - MAX_FINDINGS} more not shown`);
  let body = [
    MARKER,
    `### ${CONTEXT}: ${state.toUpperCase()}`,
    "",
    `Commit \`${v.sha.slice(0, 7)}\`, reviewer ${clean(v.reviewer ?? "unknown", 80)}, model ${clean(v.model ?? "unknown", 80)}, attempt ${v.attempt} of 2.`,
    "",
    clean(v.summary ?? "", 2000),
    "",
    ...(lines.length ? lines : ["No findings."]),
    "",
    "_Recorded by a local review. Anyone with write access can post this status, so it is a record, not proof._",
    "",
  ].join("\n");
  if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY - 20) + "\n...(cut)\n";
  return { state, description: description.slice(0, 140), body };
}

const realGh = (args, input) =>
  execFileSync("gh", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });

/** gh is injected so tests need no network. Returns the evaluation and what was sent. */
export function run({ repo, pr, verdictPath, sha, post }, { gh = realGh, read = (p) => fs.readFileSync(p, "utf8"), log = console.log } = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? "")) throw new Error("--repo must be owner/name");
  if (!/^[0-9]+$/.test(String(pr ?? ""))) throw new Error("--pr must be a number");
  let text = null;
  try {
    text = read(verdictPath);
  } catch {
    text = null;
  }
  let head = sha;
  if (post) {
    head = JSON.parse(gh(["api", `repos/${repo}/pulls/${pr}`])).head.sha;
    if (sha && sha !== head) throw new Error(`--sha ${sha.slice(0, 7)} is not the PR head ${head.slice(0, 7)}; push first or fix --sha`);
  }
  if (!head) throw new Error("--sha is required in a dry run (no network call is made)");
  const result = evaluate(text, head);
  log(`state: ${result.state}\ndescription: ${result.description}\ncommit: ${head}\n\n${result.body}`);
  if (!post) {
    log("Dry run: nothing sent, head not checked against GitHub. Add --post to send.");
    return { ...result, sent: false };
  }
  const me = gh(["api", "user", "--jq", ".login"]).trim();
  const rows = gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments`, "--jq", `.[] | [.id, .user.login, (.body | startswith("${MARKER}"))] | @tsv`])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"));
  const mine = rows.find(([, login, has]) => login === me && has === "true");
  if (mine) gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${mine[0]}`, "--input", "-"], JSON.stringify({ body: result.body }));
  else gh(["api", "-X", "POST", `repos/${repo}/issues/${pr}/comments`, "--input", "-"], JSON.stringify({ body: result.body }));
  gh(["api", "-X", "POST", `repos/${repo}/statuses/${head}`, "--input", "-"], JSON.stringify({ state: result.state, context: CONTEXT, description: result.description }));
  log(`Posted status ${CONTEXT}=${result.state} on ${head.slice(0, 7)} and ${mine ? "updated" : "created"} the comment.`);
  return { ...result, sent: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const o = { post: false };
  try {
    for (let i = 0; i < a.length; i++) {
      if (a[i] === "--post") o.post = true;
      else if (["--repo", "--pr", "--verdict", "--sha"].includes(a[i])) o[a[i] === "--verdict" ? "verdictPath" : a[i].slice(2)] = a[++i];
      else throw new Error(`unknown argument ${a[i]}`);
    }
    if (!o.verdictPath) throw new Error("--verdict <file> is required");
    const r = run(o);
    process.exitCode = r.state === "success" ? 0 : 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
