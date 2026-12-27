// The OpenCode engine, with a fake opencode binary and a local stand-in for Sentry.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { opencodeUsage, reviewerEnv } from "../lib/engine.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = "- severity: P1\n  file: a.mjs:1\n  what: wrong sign\n";
const T0 = Date.now() - 60000;
const ev = (type, ms, part = {}) => ({ type, timestamp: T0 + ms, sessionID: "ses_test", part });
const tokens = (input, output, reasoning, read) => ({ input, output, reasoning, cache: { read, write: 0 } });
const steps = [
  ev("step_start", 1000),
  ev("text", 1500, { text: "Reading the change first." }),
  ev("tool_use", 4000, {
    id: "call_1", tool: "shell",
    state: { status: "completed", time: { start: T0 + 2000, end: T0 + 4000 }, input: { command: "npm test" }, output: "1 failed", metadata: { metadata: { exit: 1 } } },
  }),
  ev("step_finish", 4100, { reason: "tool-calls", tokens: tokens(100, 10, 5, 0) }),
  ev("step_start", 5000),
  ev("text", 6000, { text: REPORT }),
];
const finish = ev("step_finish", 6100, { reason: "stop", tokens: tokens(20, 30, 7, 100) });

async function run(events, { exit = 0, arm = "plain", missingBin = false, blocked = null } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rt-oc-")));
  const file = (n, body, mode) => (fs.writeFileSync(path.join(dir, n), body, { mode }), path.join(dir, n));
  fs.mkdirSync(path.join(dir, "app"));
  file("events.jsonl", events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const bin = file("fake.mjs", `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(path.join(dir, "call.json"))}, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env), cwd: process.cwd() }));
process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(dir, "events.jsonl"))}), () => process.exit(${exit}));
`, 0o755);
  // A folder where the runner wants to write a file makes that file unwritable.
  if (blocked) fs.mkdirSync(path.join(dir, "out", blocked, "x"), { recursive: true });
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => {
      const b = Buffer.concat(chunks);
      bodies.push((req.headers["content-encoding"] === "gzip" ? zlib.gunzipSync(b) : b).toString());
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const out = path.join(dir, "out");
  const child = spawn(process.execPath, ["review.mjs", "--engine", "opencode", "--arm", arm, "--run", "t", "--target", path.join(dir, "app"), "--brief", file("brief.txt", "Review it."), "--out", out], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: dir, OPENCODE_BIN: missingBin ? path.join(dir, "none") : bin, SENTRY_DSN: `http://k@127.0.0.1:${server.address().port}/1` },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.resume();
  const code = await new Promise((r) => child.on("close", r));
  server.closeAllConnections();
  server.close();
  const read = (p) => (fs.statSync(p, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(p, "utf8") : null);
  const result = { code, stderr, sent: bodies.join("\n"), call: JSON.parse(read(path.join(dir, "call.json"))), report: read(path.join(out, "pass1.md")), summary: JSON.parse(read(path.join(out, "summary.json"))) };
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

test("a run saves the last step's text as the report and adds up the tokens of every step", async () => {
  const r = await run([...steps, finish]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.report, REPORT);
  assert.deepEqual(r.summary.pass1.usage, { input_tokens: 220, cached_input_tokens: 100, output_tokens: 52, reasoning_output_tokens: 12, complete: true });
  assert.equal(r.summary.pass1.tools, 1);
  assert.equal(r.summary.pass1.serious, 1);
  assert.deepEqual(r.call.argv, ["run", "--standalone", "--format", "json", "--model", "opencode/deepseek-v4.1-flash-free", "Review it."]);
  assert.ok(!r.call.env.some((k) => k.startsWith("SENTRY_")), "Sentry settings reached the reviewer");
  for (const s of ["execute_tool shell", "chat opencode/deepseek-v4.1-flash-free", "ses_test", "tool.exit_code"]) assert.ok(r.sent.includes(s), `missing from the trace: ${s}`);
  assert.ok(!r.sent.includes("review.usage_incomplete"));
});

test("a missing last token count keeps the report and marks the usage incomplete", async () => {
  const r = await run(steps);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.report, REPORT);
  assert.equal(r.summary.pass1.usage.complete, false);
  assert.ok(r.sent.includes("review.usage_incomplete"));
});

test("a failed exit, an error event, a cut-off answer and an empty answer all fail the run", async () => {
  const cases = [
    [[...steps, finish], { exit: 1 }, /opencode exit 1/],
    [[...steps, finish, ev("error", 7000)], {}, /reported an error/],
    [[...steps, { ...finish, part: { ...finish.part, reason: "length" } }], {}, /stopped early \(length\)/],
    [steps.slice(0, 4), {}, /stopped early/],
    [[steps[0], finish], {}, /no report/],
  ];
  const results = await Promise.all(cases.map(([events, opts]) => run(events, opts)));
  results.forEach((r, i) => {
    assert.equal(r.code, 1, `case ${i}`);
    assert.match(r.summary.pass1.error, cases[i][2], `case ${i}`);
    assert.equal(r.summary.pass1.serious, null);
  });
});

test("tool spans keep the times OpenCode recorded", async () => {
  const r = await run([...steps, finish]);
  const spans = r.sent.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).flatMap((o) => o.spans ?? o.items ?? []);
  const tool = spans.find((s) => (s.description ?? s.name) === "execute_tool shell");
  assert.ok(tool, "no tool span");
  assert.equal(Math.round(((tool.timestamp ?? tool.end_timestamp) - tool.start_timestamp) * 1000), 2000);
});

test("a run cut off after a tool call fails, even when it had written some text", async () => {
  const cut = [steps[0], { ...steps[1] }, steps[2]];
  const r = await run(cut);
  assert.equal(r.code, 1);
  assert.match(r.summary.pass1.error, /stopped before its final answer/);
  assert.equal(r.summary.pass1.serious, null);
});

test("a step that ends without token counts keeps the report and marks the usage incomplete", async () => {
  const noTokens = { ...finish, part: { reason: "stop" } };
  const early = { ...steps[3], part: { reason: "tool-calls" } };
  for (const events of [[...steps, noTokens], [...steps.slice(0, 3), early, ...steps.slice(4), finish]]) {
    const r = await run(events);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.report, REPORT);
    assert.equal(r.summary.pass1.usage.complete, false);
    assert.ok(r.sent.includes("review.usage_incomplete"));
  }
});

test("a step replaced before it ended, or a partial count, marks the usage incomplete and keeps the known counts", async () => {
  const replaced = await run([...steps.slice(0, 3), ...steps.slice(4), finish]);
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.equal(replaced.summary.pass1.usage.complete, false);
  assert.equal(replaced.summary.pass1.usage.input_tokens, 120);
  const partial = await run([steps[4], steps[5], { ...finish, part: { reason: "stop", tokens: { input: 22 } } }]);
  assert.equal(partial.code, 0, partial.stderr);
  assert.equal(partial.summary.pass1.usage.complete, false);
  assert.equal(partial.summary.pass1.usage.input_tokens, 22);
});

test("a failed start, an unwritable log and an unwritable report fail the run", async () => {
  const results = await Promise.all([{ missingBin: true }, { blocked: "pass1.jsonl" }, { blocked: "pass1.md" }].map((o) => run([...steps, finish], o)));
  for (const [i, r] of results.entries()) {
    assert.notEqual(r.code, 0, `case ${i}`);
    assert.match(`${r.summary?.pass1?.error} ${r.stderr}`, [/failed to start/, /log|EISDIR/, /report cannot be written|EISDIR/][i], `case ${i}`);
  }
});

test("the two-pass arm is refused before anything starts", async () => {
  const child = spawn(process.execPath, ["review.mjs", "--engine", "opencode", "--arm", "sibling", "--run", "t", "--target", ".", "--brief", "x", "--out", "/nonexistent/x"], { cwd: ROOT });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  assert.notEqual(await new Promise((r) => child.on("close", r)), 0);
  assert.match(stderr, /one pass only/);
});

test("usage and environment helpers", () => {
  assert.deepEqual(opencodeUsage(undefined), { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
  assert.deepEqual(reviewerEnv({ A: "1", SENTRY_DSN: "x", SENTRY_DEBUG: "1" }), { A: "1" });
});
