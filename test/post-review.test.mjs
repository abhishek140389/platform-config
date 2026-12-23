import test from "node:test";
import assert from "node:assert/strict";
import { evaluate, clean, run, CONTEXT, MARKER } from "../scripts/post-review.mjs";

const HEAD = "a".repeat(40);
const verdict = (over = {}, findings = []) =>
  JSON.stringify({ sha: HEAD, reviewer: "r", model: "m", attempt: 1, summary: "ok", findings, ...over });
const f = (severity, status, extra = {}) => ({ severity, status, title: "t", ...extra });

test("success only when no open high or medium finding", () => {
  assert.equal(evaluate(verdict(), HEAD).state, "success");
  assert.equal(evaluate(verdict({}, [f("low", "open"), f("info", "open"), f("high", "fixed"), f("medium", "answered")]), HEAD).state, "success");
  assert.equal(evaluate(verdict({}, [f("high", "open")]), HEAD).state, "failure");
  assert.equal(evaluate(verdict({}, [f("medium", "open"), f("low", "fixed")]), HEAD).state, "failure");
});

test("fails closed: missing, bad, stale or malformed verdict is error", () => {
  const cases = [
    null,
    "",
    "not json",
    "[]",
    "null",
    verdict({ sha: "b".repeat(40) }),
    verdict({ sha: "abc" }),
    verdict({ attempt: 3 }),
    verdict({ attempt: 0 }),
    verdict({ findings: "none" }),
    verdict({}, [f("critical", "open")]),
    verdict({}, [f("high", "maybe")]),
    verdict({}, [null]),
  ];
  for (const c of cases) assert.equal(evaluate(c, HEAD).state, "error", String(c));
});

test("escapes and caps untrusted text", () => {
  const evil = "<script>alert(1)</script> @everyone [x](http://e) `rm` | # **b**";
  const r = evaluate(verdict({ summary: evil }, [f("low", "open", { title: evil, note: "x".repeat(5000) })]), HEAD);
  assert.ok(!r.body.includes("<script>"));
  assert.ok(!r.body.includes("@everyone"));
  assert.ok(!r.body.includes("[x]("));
  assert.ok(r.body.length < 5000);
  assert.equal(clean("a\nb\u0000c", 10), "a b c");
  assert.equal(clean("x".repeat(50), 10).length, 10);
  const many = evaluate(verdict({}, Array.from({ length: 400 }, () => f("info", "open", { note: "n".repeat(400) }))), HEAD);
  assert.ok(many.body.length < 60001);
  assert.ok(many.description.length <= 140);
});

function fakeGh({ prHead = HEAD, existing = [] } = {}) {
  const calls = [];
  const gh = (args, input) => {
    calls.push({ args, input });
    const p = args.join(" ");
    if (p === `api repos/o/r/pulls/7`) return JSON.stringify({ head: { sha: prHead } });
    if (p === "api user --jq .login") return "me\n";
    if (p.includes("/issues/7/comments") && args.includes("--paginate")) return existing.join("\n");
    return "";
  };
  return { gh, calls };
}
const base = { repo: "o/r", pr: "7", verdictPath: "v.json" };
const quiet = { log: () => {} };

test("dry run makes no gh call and sends nothing", () => {
  const { gh, calls } = fakeGh();
  const r = run({ ...base, sha: HEAD, post: false }, { gh, read: () => verdict(), ...quiet });
  assert.equal(r.sent, false);
  assert.equal(calls.length, 0);
  assert.throws(() => run({ ...base, post: false }, { gh, read: () => verdict(), ...quiet }), /--sha is required/);
});

test("post creates one comment and a status on the head sha", () => {
  const { gh, calls } = fakeGh();
  run({ ...base, post: true }, { gh, read: () => verdict(), ...quiet });
  const status = calls.find((c) => c.args.includes(`repos/o/r/statuses/${HEAD}`));
  assert.deepEqual(JSON.parse(status.input), { state: "success", context: CONTEXT, description: "no open high or medium findings (0 total)" });
  assert.ok(calls.some((c) => c.args.join(" ").includes("POST repos/o/r/issues/7/comments")));
});

test("second post updates the same comment instead of adding one", () => {
  const { gh, calls } = fakeGh({ existing: ["55\tme\ttrue", "56\tother\ttrue", "57\tme\tfalse"] });
  run({ ...base, post: true }, { gh, read: () => verdict(), ...quiet });
  assert.ok(calls.some((c) => c.args.join(" ").includes("PATCH repos/o/r/issues/comments/55")));
  assert.ok(!calls.some((c) => c.args.join(" ").includes("POST repos/o/r/issues/7/comments")));
  assert.ok(JSON.parse(calls.find((c) => c.args.includes("PATCH")).input).body.startsWith(MARKER));
});

test("post with a missing file sets error; a stale verdict sets error; a wrong --sha stops", () => {
  let { gh, calls } = fakeGh();
  run({ ...base, post: true }, { gh, read: () => { throw new Error("ENOENT"); }, ...quiet });
  assert.equal(JSON.parse(calls.find((c) => c.args.some((a) => a.includes("/statuses/"))).input).state, "error");

  ({ gh, calls } = fakeGh({ prHead: "c".repeat(40) }));
  run({ ...base, post: true }, { gh, read: () => verdict(), ...quiet });
  assert.equal(JSON.parse(calls.find((c) => c.args.some((a) => a.includes("/statuses/"))).input).state, "error");

  ({ gh, calls } = fakeGh());
  assert.throws(() => run({ ...base, sha: "d".repeat(40), post: true }, { gh, read: () => verdict(), ...quiet }), /not the PR head/);
  assert.ok(!calls.some((c) => c.args.some((a) => a.includes("/statuses/"))));
});

test("rejects a bad repo or pr argument before any call", () => {
  const { gh, calls } = fakeGh();
  assert.throws(() => run({ ...base, repo: "o/r; rm", post: true }, { gh, ...quiet }), /owner\/name/);
  assert.throws(() => run({ ...base, pr: "7/../x", post: true }, { gh, ...quiet }), /number/);
  assert.equal(calls.length, 0);
});
