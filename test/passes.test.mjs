// More than two passes, with a fake codex binary and a local stand-in for Sentry.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const finding = (n) => Array.from({ length: n }, (_, i) => `- severity: P1\n  file: a.mjs:${i + 1}\n  what: bug ${i + 1}\n`).join("");

// reports[i] is what the fake writes on call i; null makes the call exit 1.
// silent lists what a call leaves out of its events, such as { 2: ["usage"] }.
async function run(reports, extra = [], { signalOn = null, silent = {}, terms = null } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rt-passes-")));
  const p = (...n) => path.join(dir, ...n);
  fs.mkdirSync(p("app"));
  fs.writeFileSync(p("brief.txt"), "Review it.");
  if (terms) {
    fs.mkdirSync(p(".config", "agent-harness"), { recursive: true });
    fs.writeFileSync(p(".config", "agent-harness", "private-terms.txt"), terms);
  }
  fs.writeFileSync(p("reports.json"), JSON.stringify(reports));
  fs.writeFileSync(p("fake.mjs"), `#!${process.execPath}
import fs from "node:fs";
const argv = process.argv.slice(2);
const calls = fs.existsSync(${JSON.stringify(p("calls.json"))}) ? JSON.parse(fs.readFileSync(${JSON.stringify(p("calls.json"))}, "utf8")) : [];
const report = JSON.parse(fs.readFileSync(${JSON.stringify(p("reports.json"))}, "utf8"))[calls.length];
calls.push(argv);
fs.writeFileSync(${JSON.stringify(p("calls.json"))}, JSON.stringify(calls));
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const silent = (${JSON.stringify(silent)})[calls.length] ?? [];
if (!silent.includes("thread")) say({ type: "thread.started", thread_id: "thread-" + calls.length });
say({ type: "turn.started" });
if (calls.length === ${JSON.stringify(signalOn)}) { process.kill(process.ppid, "SIGTERM"); setTimeout(() => {}, 20000); }
else {
  if (report === null) process.exit(1);
  fs.writeFileSync(argv[argv.indexOf("-o") + 1], report);
  say({ type: "item.completed", item: { id: "m", type: "agent_message", text: report } });
  if (!silent.includes("usage")) say({ type: "turn.completed", usage: silent.includes("counts") ? {} : silent.includes("output") ? { input_tokens: 100 * calls.length } : { input_tokens: 100 * calls.length, cached_input_tokens: 0, output_tokens: 10 * calls.length } });
}
`, { mode: 0o755 });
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
  const child = spawn(process.execPath, ["review.mjs", "--arm", "sibling", "--run", "t", "--target", p("app"), "--brief", p("brief.txt"), "--out", p("out"), ...extra], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: dir, CODEX_BIN: p("fake.mjs"), SENTRY_DSN: `http://k@127.0.0.1:${server.address().port}/1` },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.resume();
  const code = await new Promise((r) => child.on("close", r));
  server.closeAllConnections();
  server.close();
  const json = (f) => (fs.existsSync(p(f)) ? JSON.parse(fs.readFileSync(p(f), "utf8")) : null);
  const result = { code, stderr, sent: bodies.join("\n"), calls: json("calls.json") ?? [], summary: json("out/summary.json"), files: fs.existsSync(p("out")) ? fs.readdirSync(p("out")).sort() : [] };
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

// The attributes of each agent span that reached Sentry, in start order. The
// SDK sends spans either inside a transaction or as a list of their own.
const agentSpans = (r) => spanData(r).filter((d) => d["gen_ai.operation.name"] === "invoke_agent");
const spanData = (r) =>
  r.sent.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))
    .flatMap((o) => o.spans ?? (Array.isArray(o.items) ? o.items : []))
    .map((s) => ({ start: s.start_timestamp, data: s.data ?? Object.fromEntries(Object.entries(s.attributes ?? {}).map(([k, v]) => [k, v?.value ?? v])) }))
    .sort((x, y) => x.start - y.start)
    .map((s) => s.data);

test("without --passes the sibling arm still runs two passes", async () => {
  const r = await run([finding(1), finding(2), finding(3)]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.calls.length, 2);
  assert.ok(!("pass3" in r.summary));
});

test("--passes 4 resumes the session with the same prompt each time and keeps every report", async () => {
  const r = await run([finding(1), finding(2), finding(3), finding(4)], ["--passes", "4"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.calls.length, 4);
  for (const [i, argv] of r.calls.slice(1).entries()) {
    assert.deepEqual(argv.slice(0, 3), ["exec", "resume", `thread-${i + 1}`]);
    assert.equal(argv.at(-1), r.calls[1].at(-1));
  }
  for (const n of [1, 2, 3, 4]) {
    assert.equal(r.summary[`pass${n}`].serious, n);
    // Codex reports the session total so far, so each pass is that minus the passes before it.
    assert.equal(r.summary[`pass${n}`].usage.input_tokens, 100);
    assert.equal(r.summary[`pass${n}`].usage.output_tokens, 10);
    assert.ok(r.files.includes(`pass${n}.md`) && r.files.includes(`pass${n}.jsonl`));
  }
  assert.deepEqual(agentSpans(r).map((d) => d["review.pass"]), [1, 2, 3, 4]);
  assert.deepEqual(spanData(r).map((d) => d["gen_ai.usage.input_tokens"]).filter((n) => n !== undefined), [100, 100, 100, 100]);
});

test("a failed pass or one with nothing serious stops the run there", async () => {
  const failed = await run([finding(1), null, finding(3)], ["--passes", "4"]);
  assert.equal(failed.code, 1);
  assert.equal(failed.calls.length, 2);
  assert.ok(failed.summary.pass2.error);
  assert.match(failed.stderr, /pass 2 failed/);
  const quiet = await run([finding(1), "No findings.", finding(3)], ["--passes", "4"]);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.calls.length, 2);
});

test("a stop signal during pass 3 keeps passes 1 and 2 and marks pass 3", async () => {
  const r = await run([finding(1), finding(2), finding(3)], ["--passes", "4"], { signalOn: 3 });
  assert.notEqual(r.code, 0);
  assert.equal(r.summary.interrupted, "SIGTERM");
  assert.equal(r.summary.pass1.serious, 1);
  assert.equal(r.summary.pass2.serious, 2);
  assert.equal(r.summary.pass3.interrupted, "SIGTERM");
});

test("--passes takes a whole number from 2 to 9, and only with the sibling arm", async () => {
  for (const extra of [["--passes", "1"], ["--passes", "10"], ["--passes", "2.5"], ["--passes", "x"], ["--passes", "3", "--arm", "plain"]]) {
    const r = await run([finding(1)], extra);
    assert.notEqual(r.code, 0, extra.join(" "));
    assert.equal(r.calls.length, 0);
    assert.match(r.stderr, /--passes/);
  }
});

test("--spec puts the spec's name and fingerprint on the trace and in the summary, not its text", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-spec-"));
  const spec = path.join(dir, "spec.md");
  const seen = [];
  for (const text of ["Rule A. UNIQUE-SPEC-TEXT", "Rule A. UNIQUE-SPEC-TEXT", "Rule B. UNIQUE-SPEC-TEXT"]) {
    fs.writeFileSync(spec, text);
    const r = await run(["No findings."], ["--spec", spec]);
    assert.equal(r.code, 0, r.stderr);
    const sha = createHash("sha256").update(text).digest("hex").slice(0, 12);
    assert.deepEqual(r.summary.spec, { name: "spec.md", sha });
    assert.ok(spanData(r).length >= 2);
    for (const d of spanData(r)) assert.deepEqual([d["review.spec"], d["review.spec_sha"]], ["spec.md", sha]);
    assert.ok(!r.sent.includes("UNIQUE-SPEC-TEXT"), "the spec's text does not");
    seen.push(sha);
  }
  assert.equal(seen[0], seen[1]);
  assert.notEqual(seen[1], seen[2]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a --spec that cannot be read stops the run before any reviewer starts", async () => {
  const big = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rt-spec-")), "big.md");
  fs.writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1));
  for (const bad of ["/no/such/spec.md", os.tmpdir(), "/dev/zero", big]) {
    const r = await run([finding(1)], ["--spec", bad]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--spec/);
    assert.equal(r.calls.length, 0);
  }
});

test("without --spec nothing about a spec is recorded", async () => {
  const r = await run(["No findings."]);
  assert.ok(!("spec" in r.summary));
  assert.ok(!r.sent.includes("review.spec"));
});

test("a pass that prints no session id leaves the newest known one in use", async () => {
  const r = await run([finding(1), finding(2), finding(3), finding(4)], ["--passes", "4"], { silent: { 3: ["thread"] } });
  assert.deepEqual(r.calls.slice(1).map((argv) => argv[2]), ["thread-1", "thread-2", "thread-2"]);
});

test("after a pass with no token count, the next pass's tokens are marked unknown, not counted again", async () => {
  const r = await run([finding(1), finding(2), finding(3), finding(4)], ["--passes", "4"], { silent: { 2: ["usage"] } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([1, 2, 3, 4].map((n) => r.summary[`pass${n}`].usage?.input_tokens ?? null), [100, null, null, 100]);
  assert.deepEqual(agentSpans(r).map((d) => d["review.usage_incomplete"] ?? false), [false, true, true, false]);
});

test("an empty token count is treated as a missing one", async () => {
  const r = await run([finding(1), finding(2), finding(3), finding(4)], ["--passes", "4"], { silent: { 2: ["counts"] } });
  assert.deepEqual([1, 2, 3, 4].map((n) => r.summary[`pass${n}`].usage?.input_tokens ?? null), [100, null, null, 100]);
  assert.deepEqual(agentSpans(r).map((d) => d["review.usage_incomplete"] ?? false), [false, true, true, false]);
});

test("a token count with no output figure is treated as a missing one", async () => {
  const r = await run([finding(1), finding(2), finding(3), finding(4)], ["--passes", "4"], { silent: { 2: ["output"] } });
  assert.deepEqual([1, 2, 3, 4].map((n) => r.summary[`pass${n}`].usage?.output_tokens ?? null), [10, null, null, 10]);
});

test("a private term in the spec's file name is hidden in the summary too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-spec-"));
  const spec = path.join(dir, "Orchid.md");
  fs.writeFileSync(spec, "Rule A.");
  const r = await run(["No findings."], ["--spec", spec], { terms: "Orchid\n" });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!JSON.stringify(r.summary).includes("Orchid"));
  assert.ok(!r.sent.includes("Orchid"));
  fs.rmSync(dir, { recursive: true, force: true });
});
