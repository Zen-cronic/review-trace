// Acceptance tests for fix list round 5, items G1 to G11
// (BUILD_NOTES/fix-list-round5.md). Black-box: the runner is driven through its
// CLI and env with a fake codex/claude binary (test/fixtures/round5/fake-cli.mjs)
// and a local stand-in for Sentry on 127.0.0.1; pure functions are called
// through their exports. Sentry helpers are copied from round3.test.mjs.
// Signals go only to the runner pid each test spawned, and in teardown to a
// fake reviewer only while `ps` shows that pid still runs that test's fake
// (a pid the OS reused is left alone). Temp folders live under
// os.tmpdir(). Secret-looking values are built by concatenation.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { redact, seriousFindings } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "round5", "fake-cli.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const SID = "5f0c2a7e-1111-4222-8333-444455556666";
const TID = "01a29b7b-0000-7000-8000-00000000abcd";
const CODEX_MODEL = "gpt-test-model";
const OPTS = { home: "/home/dev", user: "dev", terms: [] };

// Cleanup bookkeeping
const children = new Set();
const fakePids = new Map(); // pid -> bin path of the fake it ran
const servers = new Set();
const tempDirs = new Set();
after(() => {
  for (const c of children) {
    try {
      c.kill("SIGKILL");
    } catch {}
  }
  for (const [pid, bin] of fakePids) {
    if (!stillOurFake(pid, bin)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const s of servers) s.close();
  for (const d of tempDirs) {
    try {
      chmodAll(d);
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function chmodAll(dir) {
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    try {
      fs.chmodSync(p, 0o700);
    } catch {}
    if (e.isDirectory()) chmodAll(p);
  }
}

// True only while `pid` still runs the fake at `bin`, so teardown never
// signals a process that reused the pid of a fake that already exited.
function stillOurFake(pid, bin) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return false;
  }
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).includes(bin);
  } catch {
    return false;
  }
}

// Fake Sentry

function startSentry() {
  return new Promise((resolve) => {
    const bodies = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let buf = Buffer.concat(chunks);
        const enc = (req.headers["content-encoding"] || "").toLowerCase();
        try {
          if (enc === "gzip") buf = zlib.gunzipSync(buf);
          else if (enc === "deflate") buf = zlib.inflateSync(buf);
          else if (enc === "br") buf = zlib.brotliDecompressSync(buf);
        } catch {}
        bodies.push({ url: req.url, buf });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    servers.add(server);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        bodies,
        dsn: `http://publickey@127.0.0.1:${server.address().port}/1`,
        close: () =>
          new Promise((r) => {
            servers.delete(server);
            server.close(() => r());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

function parseEnvelope(buf) {
  let pos = 0;
  const readLine = () => {
    let end = buf.indexOf(0x0a, pos);
    if (end === -1) end = buf.length;
    const line = buf.subarray(pos, end).toString("utf8");
    pos = end + 1;
    return line;
  };
  const header = JSON.parse(readLine() || "{}");
  const items = [];
  while (pos < buf.length) {
    const h = readLine();
    if (!h.trim()) continue;
    const ih = JSON.parse(h);
    let payload;
    if (typeof ih.length === "number") {
      payload = buf.subarray(pos, pos + ih.length).toString("utf8");
      pos += ih.length + 1;
    } else {
      payload = readLine();
    }
    let parsed = payload;
    try {
      parsed = JSON.parse(payload);
    } catch {}
    items.push({ header: ih, payload: parsed });
  }
  return { header, items };
}

function attrsOf(obj) {
  const out = { ...(obj.data || {}) };
  for (const [k, v] of Object.entries(obj.attributes || {})) {
    out[k] = v && typeof v === "object" && "value" in v ? v.value : v;
  }
  return out;
}

function spansFrom(bodies) {
  const spans = [];
  for (const { buf } of bodies) {
    let env;
    try {
      env = parseEnvelope(buf);
    } catch {
      continue;
    }
    for (const it of env.items) {
      const p = it.payload;
      if (it.header.type === "transaction" && p && typeof p === "object") {
        const tr = p.contexts?.trace || {};
        spans.push({ root: true, op: tr.op, name: p.transaction, id: tr.span_id, parent: tr.parent_span_id, status: tr.status, data: { ...(tr.data || {}) } });
        for (const s of p.spans || []) {
          spans.push({ root: false, op: s.op, name: s.description, id: s.span_id, parent: s.parent_span_id, status: s.status, data: attrsOf(s) });
        }
      } else if (it.header.type === "span" && p && typeof p === "object") {
        const list = Array.isArray(p.items) ? p.items : [p];
        for (const s of list) {
          const data = attrsOf(s);
          spans.push({ root: !s.parent_span_id, op: s.op ?? data["sentry.op"], name: s.name ?? s.description, id: s.span_id, parent: s.parent_span_id, status: s.status, data });
        }
      }
    }
  }
  return spans;
}

const kindOf = (s) => {
  const op = s.op || s.data["sentry.op"] || "";
  const opName = s.data["gen_ai.operation.name"] || "";
  if (op.startsWith("gen_ai.invoke_agent") || opName === "invoke_agent") return "agent";
  if (op.startsWith("gen_ai.chat") || opName === "chat") return "chat";
  if (op.startsWith("gen_ai.execute_tool") || opName === "execute_tool") return "tool";
  return "other";
};

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round5-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "client.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  const out = path.join(home, "runs", "r1");
  return { home, target, out, lock: path.join(out, "review.lock"), record: path.join(home, "calls.jsonl"), signalLog: path.join(home, "signals.jsonl") };
}

// A folder under the system temp folder, outside every test HOME.
function makeOutside(prefix = "sr-round5-outside-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.add(dir);
  return dir;
}

function writeFake(ctx, kind, steps, extra = {}, name = `fake-${kind}.mjs`) {
  const bin = path.join(ctx.home, "bin", name);
  fs.writeFileSync(bin, `#!${process.execPath}\n${fs.readFileSync(FAKE_CLI, "utf8")}`);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(bin + ".json", JSON.stringify({ kind, record: ctx.record, steps, lockPath: ctx.lock, signalLog: ctx.signalLog, ...extra }));
  return bin;
}

function writeBrief(ctx, text = "Review the change.\n") {
  const p = path.join(ctx.home, "brief.txt");
  fs.writeFileSync(p, text);
  return p;
}

function writeStream(ctx, name, events) {
  const p = path.join(ctx.home, name);
  fs.writeFileSync(p, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
}

const readJsonl = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const calls = (ctx) => readJsonl(ctx.record).filter((c) => c.event === "start");
const signals = (ctx) => readJsonl(ctx.signalLog);

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// Starts the runner and returns { child, done }; `done` resolves to the result.
// `extraArgs` go after the usual flags. `fileLimitKb` runs the runner under
// `ulimit -f`, so writes past that size fail with EFBIG (Node ignores SIGXFSZ).
async function startReview(ctx, { engine, arm = "sibling", run = "T1", model, briefPath, bin, out = ctx.out, cwd = WT, extraArgs = [], fileLimitKb }) {
  const sentry = await startSentry();
  const args = [REVIEW, "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", out];
  if (engine) args.splice(1, 0, "--engine", engine);
  if (model ?? (engine === "codex" ? CODEX_MODEL : undefined)) args.push("--model", model ?? CODEX_MODEL);
  args.push(...extraArgs);
  const env = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: ctx.home,
    SENTRY_DSN: sentry.dsn,
    SENTRY_ENVIRONMENT: "test",
  };
  if (engine === "claude") env.CLAUDE_BIN = bin;
  else env.CODEX_BIN = bin;
  const child = fileLimitKb
    ? spawn("/bin/sh", ["-c", `ulimit -f ${fileLimitKb}; exec "$0" "$@"`, process.execPath, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const done = (async () => {
    const [code, signal] = await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
      child.on("close", (c, sig) => {
        clearTimeout(timer);
        resolve([c ?? (sig ? 128 : 1), sig]);
      });
    });
    children.delete(child);
    // Keep a fake on the kill list only while it still runs; drop it once gone.
    for (const c of calls(ctx)) {
      if (stillOurFake(c.pid, bin)) fakePids.set(c.pid, bin);
      else fakePids.delete(c.pid);
    }
    await new Promise((r) => setTimeout(r, 200));
    await sentry.close();
    const summaryPath = path.join(path.resolve(cwd, out), "summary.json");
    let summary = null;
    if (fs.existsSync(summaryPath)) {
      try {
        summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
      } catch {}
    }
    return { code, signal, stdout, stderr, bodies: sentry.bodies, spans: spansFrom(sentry.bodies), summary };
  })();
  return { child, done };
}

const runReview = async (ctx, opts) => (await startReview(ctx, opts)).done;

async function waitFor(fn, ms = 10000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out after ${ms} ms waiting for ${what}`);
}

const tail = (s) => String(s).slice(-400);
const errLine = (s) => (String(s).match(/^.*(?:Error|error).*$/m)?.[0] ?? tail(s)).slice(0, 300);
const sentAll = (r) => r.bodies.map((b) => b.buf.toString("utf8")).join("\n");

function findKey(obj, key, out = []) {
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === key) out.push(v);
      findKey(v, key, out);
    }
  }
  return out;
}

const summaryErrors = (summary) => findKey(summary, "error").filter((e) => e !== null && e !== undefined && e !== false && e !== "");

function assertFailedPass(r) {
  assert.notEqual(r.code, 0, `run exited 0 after a failed pass; stderr: ${tail(r.stderr)}`);
  assert.ok(r.summary, `summary.json missing; stderr: ${tail(r.stderr)}`);
  assert.ok(summaryErrors(r.summary).length >= 1, `no error in summary.json: ${JSON.stringify(r.summary).slice(0, 300)}`);
  const agents = r.spans.filter((s) => kindOf(s) === "agent");
  assert.ok(agents.length >= 1, `expected an agent span; got ${agents.length} (Sentry requests: ${r.bodies.length})`);
  assert.ok(agents.some((s) => s.status && s.status !== "ok"), `agent span status: ${agents.map((s) => s.status).join(",")}`);
}

const claudeUsage = { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 };
const claudeResult = (report = "## Findings\n\nNone.\n") => ({ type: "result", subtype: "success", is_error: false, session_id: SID, result: report, total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } });
const claudeInit = (ctx) => ({ type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target });
const P1_REPORT = "## Findings\n\n### P1 - Retry loop drops the auth header\nseverity: P1\n";

// G1: a failed write to the event log fails the pass, the last write included

// A big event of a type both parsers ignore, so it only reaches the event log.
const bigEvent = (kb) => ({ type: "debug_note", note: "x".repeat(kb * 1024) });

function claudeWithBigEvent(ctx, { last }) {
  const events = [
    claudeInit(ctx),
    { type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "Writing the report." }], usage: claudeUsage }, session_id: SID },
    claudeResult(P1_REPORT),
  ];
  if (last) events.push(bigEvent(256));
  else events.splice(1, 0, bigEvent(256));
  return writeStream(ctx, "g1-claude.jsonl", events);
}

function codexWithBigEvent(ctx, { last }) {
  const events = [
    { type: "thread.started", thread_id: TID },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_1", type: "agent_message", text: P1_REPORT } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } },
  ];
  if (last) events.push(bigEvent(256));
  else events.splice(1, 0, bigEvent(256));
  return writeStream(ctx, "g1-codex.jsonl", events);
}

// These CLI cases already pass on 867185d (the OS reports EFBIG through the
// write callback before 'error'); they stay as regression guards.
for (const engine of ["claude", "codex"]) {
  test(`G1: a ${engine} pass whose last event-log write fails (file size limit) after the reviewer exits 0 is a failed pass with no pass 2`, async () => {
    const ctx = makeHome();
    const fx = engine === "claude" ? claudeWithBigEvent(ctx, { last: true }) : codexWithBigEvent(ctx, { last: true });
    const pass2 = engine === "claude" ? path.join(FIX1, "claude-pass2.jsonl") : path.join(FIX1, "codex-pass2.jsonl");
    const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }, { fixture: pass2, exitCode: 0 }]);
    // 64 KiB is enough for summary.json, the report and the fake's call record,
    // not for the 256 KiB event at the end of the stream.
    const r = await runReview(ctx, { engine, arm: "sibling", briefPath: writeBrief(ctx), bin, fileLimitKb: 64 });
    const log = path.join(ctx.out, "pass1.jsonl");
    assert.ok(fs.existsSync(log) && fs.statSync(log).size < 256 * 1024, "setup: the event log was not cut short by the file size limit");
    assertFailedPass(r);
    assert.equal(calls(ctx).length, 1, "pass 2 ran after pass 1's event log failed");
  });
}

test("G1 (DERIVED): a Claude pass whose event-log write fails in the middle of the stream is a failed pass", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [{ fixture: claudeWithBigEvent(ctx, { last: false }), exitCode: 0 }, { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin, fileLimitKb: 64 });
  assertFailedPass(r);
  assert.equal(calls(ctx).length, 1, "pass 2 ran after pass 1's event log failed");
});

test("G1 (DERIVED control): the same Claude stream with no file size limit passes and runs pass 2", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [{ fixture: claudeWithBigEvent(ctx, { last: true }), exitCode: 0 }, { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(calls(ctx).length, 2, "pass 2 did not run");
});

// G1 seam (DERIVED). The CLI tests above can only fail the log the way the OS
// does it here (write error, then end callback, then 'error'). To cover every
// order the fix list names, the builder exposes the event-log writer:
//   createEventLog(stream) -> { write(line: string), end(): Promise<void> }
// exported from lib/event-log.mjs or lib/engine.mjs. `write` takes one event
// line without its newline; `end()` resolves once the stream has closed with no
// error and rejects if any write, the final flush or the close failed, in any
// order relative to the end callback. These tests use stream doubles only.

async function eventLogSeam() {
  for (const mod of ["../lib/event-log.mjs", "../lib/engine.mjs"]) {
    try {
      const m = await import(mod);
      if (typeof m.createEventLog === "function") return m.createEventLog;
    } catch {}
  }
  assert.fail("seam missing: no createEventLog(stream) export in lib/event-log.mjs or lib/engine.mjs (see the G1 seam note)");
}

// A Writable double. `failWrite(n)` fails the n-th write (1-based) after a tick;
// `failClose` makes the stream report an error only after 'finish'.
function streamDouble({ failWrite, failClose } = {}) {
  const chunks = [];
  let n = 0;
  const s = new Writable({
    write(chunk, _enc, cb) {
      n += 1;
      const mine = n;
      setImmediate(() => {
        if (mine === failWrite) cb(Object.assign(new Error("write failed"), { code: "EFBIG" }));
        else {
          chunks.push(chunk.toString("utf8"));
          cb();
        }
      });
    },
    destroy(err, cb) {
      if (failClose && !err) setImmediate(() => cb(Object.assign(new Error("close failed"), { code: "EIO" })));
      else cb(err);
    },
  });
  return { s, text: () => chunks.join("") };
}

const sampleLines = ['{"type":"a","n":1}', '{"type":"b","n":2}', '{"type":"c","n":3}'];

async function settle(p) {
  try {
    await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("end() did not settle within 3 s"), { timeout: true })), 3000))]);
    return { ok: true };
  } catch (e) {
    return { ok: false, timeout: !!e.timeout };
  }
}

test("G1 (DERIVED seam): end() rejects when the last write fails after end was called", async () => {
  const createEventLog = await eventLogSeam();
  const d = streamDouble({ failWrite: sampleLines.length });
  const log = createEventLog(d.s);
  d.s.on("error", () => {});
  for (const l of sampleLines) log.write(l);
  const r = await settle(log.end());
  assert.equal(r.timeout, false, "end() never settled");
  assert.equal(r.ok, false, "end() resolved although the last write failed");
});

test("G1 (DERIVED seam): end() rejects when the stream errors only after its end callback ('finish' first)", async () => {
  const createEventLog = await eventLogSeam();
  const d = streamDouble({ failClose: true });
  const log = createEventLog(d.s);
  d.s.on("error", () => {});
  for (const l of sampleLines) log.write(l);
  const r = await settle(log.end());
  assert.equal(r.timeout, false, "end() never settled");
  assert.equal(r.ok, false, "end() resolved although the stream reported an error after finishing");
});

test("G1 (DERIVED seam): end() rejects when an early write fails while later writes are queued", async () => {
  const createEventLog = await eventLogSeam();
  const d = streamDouble({ failWrite: 1 });
  const log = createEventLog(d.s);
  d.s.on("error", () => {});
  for (const l of sampleLines) log.write(l);
  const r = await settle(log.end());
  assert.equal(r.timeout, false, "end() never settled");
  assert.equal(r.ok, false, "end() resolved although a write failed");
});

test("G1 and G5 (DERIVED seam): with no failure end() resolves and the stream holds one line per event", async () => {
  const createEventLog = await eventLogSeam();
  const d = streamDouble();
  const log = createEventLog(d.s);
  for (const l of sampleLines) log.write(l);
  const r = await settle(log.end());
  assert.equal(r.ok, true, `end() did not resolve (timeout: ${r.timeout})`);
  assert.equal(d.text(), sampleLines.join("\n") + "\n");
});

// G2: signals and the lock

// A Claude stream that waits 30 s before its result, so a signal lands mid-pass.
function slowClaude(ctx, ms = 30000) {
  return writeStream(ctx, "slow-claude.jsonl", [claudeInit(ctx), { __sleep: ms }, claudeResult()]);
}

async function startSlow(ctx, { onSignal = "exit", graceMs = 800, engine = "claude", sleepMs = 30000 } = {}) {
  const fx = engine === "claude" ? slowClaude(ctx, sleepMs) : writeStream(ctx, "slow-codex.jsonl", [{ type: "thread.started", thread_id: TID }, { __sleep: sleepMs }, { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "## Findings\n\nNone.\n" } }, { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } }]);
  const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }], { onSignal, graceMs });
  const h = await startReview(ctx, { engine, arm: "plain", briefPath: writeBrief(ctx), bin });
  const started = await waitFor(() => calls(ctx)[0], 15000, "the fake reviewer to start");
  fakePids.set(started.pid, bin);
  return { ...h, fakePid: started.pid };
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  test(`G2: on ${sig} the runner forwards it to the reviewer, keeps review.lock until the reviewer exits, then removes it and exits non-zero`, async () => {
    const ctx = makeHome();
    const h = await startSlow(ctx, { onSignal: "exit", graceMs: 800 });
    assert.ok(fs.existsSync(ctx.lock), "setup: no review.lock while the run is going");
    process.kill(h.child.pid, sig);
    const r = await h.done;
    const s = signals(ctx);
    const got = s.find((e) => e.event === "signal");
    assert.ok(got, `the reviewer never received a signal (runner exit ${r.code}, signal ${r.signal})`);
    assert.equal(got.signal, sig, `the reviewer received ${got.signal}`);
    assert.equal(got.lockExists, true, "review.lock was gone when the reviewer received the signal");
    const exiting = s.find((e) => e.event === "exiting");
    assert.ok(exiting, "the reviewer did not get to exit on its own");
    assert.equal(exiting.lockExists, true, "review.lock was removed while the reviewer was still running");
    assert.notEqual(r.code, 0, "the runner exited 0 after a signal");
    assert.equal(fs.existsSync(ctx.lock), false, "review.lock is still there after the runner exited");
    assert.equal(isAlive(h.fakePid), false, "the reviewer is still running after the runner exited");
  });
}

test("G2: a reviewer that ignores SIGTERM is killed (SIGKILL) within about 5 s; the lock stays until then and is removed after", async () => {
  const ctx = makeHome();
  const h = await startSlow(ctx, { onSignal: "ignore" });
  const t0 = Date.now();
  process.kill(h.child.pid, "SIGTERM");
  await waitFor(() => signals(ctx).find((e) => e.event === "signal"), 3000, "the reviewer to receive SIGTERM");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(isAlive(h.fakePid), true, "setup: the reviewer ignoring SIGTERM is not running");
  assert.equal(fs.existsSync(ctx.lock), true, "review.lock was removed while the reviewer was still running");
  const r = await h.done;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 12000, `the runner took ${elapsed} ms to exit after SIGTERM`);
  assert.equal(isAlive(h.fakePid), false, "the reviewer that ignored SIGTERM is still running");
  assert.notEqual(r.code, 0, "the runner exited 0 after a signal");
  assert.equal(fs.existsSync(ctx.lock), false, "review.lock is still there after the runner exited");
});

test("G2: on SIGTERM the runner leaves alone a review.lock it did not create (its own was removed and another run made a new one)", async () => {
  const ctx = makeHome();
  const h = await startSlow(ctx, { onSignal: "exit", graceMs: 300 });
  fs.unlinkSync(ctx.lock);
  const foreign = `${process.pid}\n`;
  fs.writeFileSync(ctx.lock, foreign);
  process.kill(h.child.pid, "SIGTERM");
  const r = await h.done;
  assert.ok(signals(ctx).some((e) => e.event === "signal"), `the reviewer never received a signal (runner exit ${r.code}, signal ${r.signal})`);
  assert.ok(fs.existsSync(ctx.lock), "the runner removed a review.lock it did not create");
  assert.equal(fs.readFileSync(ctx.lock, "utf8"), foreign, "the other run's review.lock was changed");
});

test("G2 (DERIVED): a run that ends normally leaves alone a review.lock it did not create", async () => {
  const ctx = makeHome();
  const h = await startSlow(ctx, { sleepMs: 1500 });
  fs.unlinkSync(ctx.lock);
  const foreign = `${process.pid}\n`;
  fs.writeFileSync(ctx.lock, foreign);
  const r = await h.done;
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(fs.existsSync(ctx.lock), "the runner removed a review.lock it did not create");
  assert.equal(fs.readFileSync(ctx.lock, "utf8"), foreign, "the other run's review.lock was changed");
});

test("G2 (DERIVED): on SIGTERM during a Codex pass the runner forwards the signal and removes its lock", async () => {
  const ctx = makeHome();
  const h = await startSlow(ctx, { engine: "codex", onSignal: "exit", graceMs: 300 });
  process.kill(h.child.pid, "SIGTERM");
  const r = await h.done;
  assert.ok(signals(ctx).some((e) => e.event === "signal" && e.signal === "SIGTERM"), `the Codex reviewer never received SIGTERM (runner exit ${r.code}, signal ${r.signal})`);
  assert.notEqual(r.code, 0, "the runner exited 0 after a signal");
  assert.equal(fs.existsSync(ctx.lock), false, "review.lock is still there after the runner exited");
});

// G3: a questions key that starts a list item skips only its own value

test("G3: '- questions: []' as a list item's first key skips only its value, so the report counts 2", () => {
  const report = "findings:\n  - questions: []\n    severity: P1\n  - severity: P0\n";
  assert.equal(seriousFindings(report), 2);
});

test("G3 (DERIVED): '- questions:' with a nested list under it as a list item's first key still counts that item's severity", () => {
  const report = "findings:\n  - questions:\n      - severity: P0 if this is public?\n    severity: P1\n  - severity: P2\n";
  assert.equal(seriousFindings(report), 1);
});

test("G3 (regression): a top-level questions: block with a list at the same indent is still skipped", () => {
  const report = "findings: []\nquestions:\n- severity: P1 if retries are enabled?\n";
  assert.equal(seriousFindings(report), 0);
});

test("G3 (regression): a questions: key with an indented list under it is still skipped", () => {
  const report = "findings: []\n\nquestions:\n  - severity: P1 if retries are enabled?\n";
  assert.equal(seriousFindings(report), 0);
});

// G4: a private term that contains an email

const at = "@";

test("G4: with the term 'Alex <a@example.org>', redact removes both the name and the address", () => {
  const term = "Alex <a" + at + "example.org>";
  const out = redact("Contact Alex <a" + at + "example.org>", { ...OPTS, terms: [term] });
  assert.equal(out.includes("Alex"), false, `name survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("a" + at + "example.org"), false, `address survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `domain survived: ${out.slice(0, 80)}`);
});

test("G4 (DERIVED): the same term matches case-insensitively", () => {
  const term = "Alex <a" + at + "example.org>";
  const out = redact("cc: ALEX <A" + at + "EXAMPLE.ORG>", { ...OPTS, terms: [term] });
  assert.equal(out.toLowerCase().includes("alex"), false, `name survived: ${out.slice(0, 80)}`);
  assert.equal(out.toLowerCase().includes("example.org"), false, `address survived: ${out.slice(0, 80)}`);
});

test("G4: an email on its own still becomes <email>", () => {
  const term = "Alex <a" + at + "example.org>";
  const out = redact("mail b" + at + "example.net now", { ...OPTS, terms: [term] });
  assert.ok(out.includes("<email>"), `no <email> marker: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.net"), false, `address survived: ${out.slice(0, 80)}`);
});

test("G4: an email that equals a term still becomes <private>", () => {
  const email = "a" + at + "example.org";
  const out = redact("reply to " + email, { ...OPTS, terms: [email] });
  assert.ok(out.includes("<private>"), `no <private> marker: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `address survived: ${out.slice(0, 80)}`);
});

test("G4: a secret shape is removed before a term inside it can split it", () => {
  const secret = "sk-" + "proj" + "Abc123Def456Ghi789Jkl012";
  const out = redact("key " + secret, { ...OPTS, terms: ["Abc123", "Alex <a" + at + "example.org>"] });
  assert.equal(out.includes("Def456"), false, `part of the secret survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("Jkl012"), false, `part of the secret survived: ${out.slice(0, 80)}`);
});

// G5: one event, one line, in pass1.jsonl

const fixtureEvents = (p) => fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((e) => !e.__sleep && e.__raw === undefined);

function logRecords(file) {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

for (const [engine, fixture] of [
  ["claude", "claude-pass1-finding.jsonl"],
  ["codex", "codex-pass1.jsonl"],
]) {
  test(`G5: each ${engine} event becomes exactly one line in pass1.jsonl, with no blank lines between records`, async () => {
    const ctx = makeHome();
    const fx = path.join(FIX1, fixture);
    const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }]);
    const r = await runReview(ctx, { engine, arm: "plain", briefPath: writeBrief(ctx), bin });
    assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
    const lines = logRecords(path.join(ctx.out, "pass1.jsonl"));
    const blank = lines.filter((l) => !l.trim()).length;
    assert.equal(blank, 0, `${blank} blank line(s) among ${lines.length} in pass1.jsonl`);
    const expected = fixtureEvents(fx);
    assert.equal(lines.length, expected.length, `pass1.jsonl has ${lines.length} lines for ${expected.length} events`);
    assert.deepEqual(lines.map((l) => JSON.parse(l)), expected);
  });
}

test("G5 (DERIVED): an event the reviewer prints in two pieces is still one line, and two events printed together are two lines", async () => {
  const ctx = makeHome();
  const e1 = claudeInit(ctx);
  const e2 = { type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "Writing the report." }], usage: claudeUsage }, session_id: SID };
  const e3 = claudeResult();
  const s2 = JSON.stringify(e2);
  const fx = writeStream(ctx, "g5-chunks.jsonl", [
    { __raw: JSON.stringify(e1) + "\n" + s2.slice(0, 40) },
    { __sleep: 150 },
    { __raw: s2.slice(40) + "\n" },
    e3,
  ]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const lines = logRecords(path.join(ctx.out, "pass1.jsonl"));
  assert.equal(lines.filter((l) => !l.trim()).length, 0, "blank lines in pass1.jsonl");
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [e1, e2, e3]);
});

test("G5 (DERIVED): pass2.jsonl of a Claude sibling run has one line per event and no blank lines", async () => {
  const ctx = makeHome();
  const fx2 = path.join(FIX1, "claude-pass2.jsonl");
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }, { fixture: fx2, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const lines = logRecords(path.join(ctx.out, "pass2.jsonl"));
  assert.equal(lines.filter((l) => !l.trim()).length, 0, "blank lines in pass2.jsonl");
  assert.equal(lines.length, fixtureEvents(fx2).length);
});

// G6: Codex report freshness, to the whole second

test("G6: a Codex report whose mtime is about 1.6 s before the pass start is refused (failed pass)", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0, reportAgeMs: 1600 }]);
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: writeBrief(ctx), bin });
  assertFailedPass(r);
});

test("G6 (DERIVED): a Codex report whose mtime is truncated to the whole second it was written in is accepted", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0, reportFloorSecond: true }]);
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(summaryErrors(r.summary).length, 0, `error in summary.json: ${JSON.stringify(r.summary).slice(0, 300)}`);
});

test("G6: a Codex report written during the pass is accepted", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
});

// G7: NAME=value stays within one line for LF, CRLF and lone CR

test("G7: redact('KEY=\\rplain text\\rNEXT=ok') keeps 'plain text' and 'NEXT=ok'", () => {
  const out = redact("KEY=\rplain text\rNEXT=ok", OPTS);
  assert.ok(out.includes("plain text"), `plain text lost: ${JSON.stringify(out.slice(0, 80))}`);
  assert.ok(out.includes("NEXT=ok"), `NEXT=ok lost: ${JSON.stringify(out.slice(0, 80))}`);
});

test("G7: an empty KEY= line with CRLF endings keeps the next line", () => {
  const out = redact("KEY=\r\nplain text\r\nNEXT=ok\r\n", OPTS);
  assert.ok(out.includes("plain text"), `plain text lost: ${JSON.stringify(out.slice(0, 80))}`);
  assert.ok(out.includes("NEXT=ok"), `NEXT=ok lost: ${JSON.stringify(out.slice(0, 80))}`);
});

test("G7 (DERIVED): with lone CR endings, an empty assignment does not hide the API_KEY value on the next line", () => {
  const value = "Rv8" + "nKpQ2wX7" + "mJ4tLs9" + "Bc6e";
  const out = redact("COMMENT=\rAPI_KEY=" + value + "\rdone", OPTS);
  assert.equal(out.includes(value), false, "the API_KEY value survived redaction");
  assert.ok(out.includes("done"), `the line after the secret was lost: ${JSON.stringify(out.slice(0, 80))}`);
});

test("G7 (DERIVED): a secret value ends at a lone CR, so the next line stays", () => {
  const value = "Rv8" + "nKpQ2wX7" + "mJ4tLs9" + "Bc6e";
  const out = redact("API_KEY=" + value + "\rplain text", OPTS);
  assert.equal(out.includes(value), false, "the API_KEY value survived redaction");
  assert.ok(out.includes("plain text"), `the next line was lost: ${JSON.stringify(out.slice(0, 80))}`);
});

// G8: stale lock

const deadPid = () => {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(isAlive(r.pid), false, "setup: the finished process still runs");
  return r.pid;
};

test("G8: review.lock holds the pid of the runner that created it", async () => {
  const ctx = makeHome();
  const h = await startSlow(ctx, { onSignal: "exit", graceMs: 0, sleepMs: 1500 });
  const text = fs.readFileSync(ctx.lock, "utf8");
  const r = await h.done;
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(new RegExp(`(^|\\D)${h.child.pid}(\\D|$)`).test(text), `review.lock does not hold the runner pid ${h.child.pid}: ${JSON.stringify(text.slice(0, 80))}`);
});

test("G8: a review.lock whose pid is not running is removed with one stderr line, and the run proceeds", async () => {
  const ctx = makeHome();
  // Learn the lock format from a run, then write the same lock with a dead pid.
  const first = await startSlow(ctx, { onSignal: "exit", graceMs: 0, sleepMs: 1500 });
  const template = fs.readFileSync(ctx.lock, "utf8");
  await first.done;
  assert.ok(template.includes(String(first.child.pid)), `review.lock does not hold the runner pid: ${JSON.stringify(template.slice(0, 80))}`);
  const stale = template.split(String(first.child.pid)).join(String(deadPid()));
  fs.writeFileSync(ctx.lock, stale);
  fs.rmSync(ctx.record, { force: true });

  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }], {}, "fake-claude-2.mjs");
  const r = await runReview(ctx, { engine: "claude", arm: "plain", run: "T2", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `a stale lock stopped the run: exit ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(calls(ctx).length, 1, "the reviewer did not run");
  const lockLines = r.stderr.split("\n").filter((l) => /lock/i.test(l));
  assert.equal(lockLines.length, 1, `expected one stderr line about the stale lock, got ${lockLines.length}`);
  assert.equal(fs.existsSync(ctx.lock), false, "review.lock is still there after the run");
});

async function heldLockRun(content, { mode } = {}) {
  const ctx = makeHome();
  fs.mkdirSync(ctx.out, { recursive: true });
  fs.writeFileSync(ctx.lock, content);
  if (mode !== undefined) fs.chmodSync(ctx.lock, mode);
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin });
  return { ctx, r };
}

test("G8: a review.lock whose pid is running stops the run with exit 3, before any reviewer or Sentry", async () => {
  const { ctx, r } = await heldLockRun(`${process.pid}\n`);
  assert.equal(r.code, 3, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(calls(ctx).length, 0, "the reviewer ran despite a held lock");
  assert.equal(r.bodies.length, 0, `sent ${r.bodies.length} requests to Sentry`);
  assert.equal(fs.readFileSync(ctx.lock, "utf8"), `${process.pid}\n`, "the held lock was changed");
});

test("G8: an empty review.lock is treated as held (exit 3), not as stale", async () => {
  const { ctx, r } = await heldLockRun("");
  assert.equal(r.code, 3, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(calls(ctx).length, 0, "the reviewer ran despite an empty lock");
  assert.ok(fs.existsSync(ctx.lock), "the empty lock was removed");
});

test("G8: an unreadable review.lock is treated as held (exit 3), not as stale", async () => {
  const { ctx, r } = await heldLockRun(`${deadPid()}\n`, { mode: 0o000 });
  let readable = true;
  try {
    fs.readFileSync(ctx.lock);
  } catch {
    readable = false;
  }
  assert.equal(readable, false, "setup: chmod 000 did not make the lock unreadable (running as root?)");
  assert.equal(r.code, 3, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(calls(ctx).length, 0, "the reviewer ran despite an unreadable lock");
  assert.ok(fs.existsSync(ctx.lock), "the unreadable lock was removed");
});

// G9: read paths outside home are replaced on every span attribute

function readPathStream(ctx, name, { filePaths = [], dirPaths = [] }) {
  const mention = [...filePaths, ...dirPaths].join(" and ");
  const events = [claudeInit(ctx)];
  let n = 0;
  for (const f of filePaths) {
    n += 1;
    events.push({ type: "assistant", message: { id: `msg_${n}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Read", input: { file_path: f } }], usage: claudeUsage }, session_id: SID });
    events.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: `${f}: 1 line`, is_error: false }] }, session_id: SID });
  }
  for (const d of dirPaths) {
    n += 1;
    events.push({ type: "assistant", message: { id: `msg_${n}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Grep", input: { pattern: "retry", path: d } }], usage: claudeUsage }, session_id: SID });
    events.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: `${d}/notes.md:1:retry`, is_error: false }] }, session_id: SID });
  }
  events.push({ type: "assistant", message: { id: "msg_end", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: `Read ${mention}.` }], usage: claudeUsage }, session_id: SID });
  events.push(claudeResult(`## Findings\n\nNone. Checked against ${mention}.\n`));
  return writeStream(ctx, name, events);
}

test("G9: a --read-file outside HOME, given through a symlink, never reaches Sentry as given or as resolved", async () => {
  const ctx = makeHome();
  const realDir = makeOutside("sr-round5-spec-");
  const real = path.join(realDir, "spec.md");
  fs.writeFileSync(real, "Retries must keep the auth header.\n");
  const linkDir = makeOutside("sr-round5-link-");
  const link = path.join(linkDir, "spec-link.md");
  fs.symlinkSync(real, link);
  const fx = readPathStream(ctx, "g9-file.jsonl", { filePaths: [link, real] });
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const brief = writeBrief(ctx, `Review the change against ${link} (also at ${real}).\n`);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: brief, bin, extraArgs: ["--read-file", link] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "tool"), `no tool span was sent (Sentry requests: ${r.bodies.length})`);
  const all = sentAll(r);
  assert.equal(all.includes(real), false, "the resolved read-file path reached Sentry");
  assert.equal(all.includes(link), false, "the read-file path as given reached Sentry");
});

test("G9: a --read-dir outside HOME, given through a symlink, never reaches Sentry as given or as resolved", async () => {
  const ctx = makeHome();
  const real = makeOutside("sr-round5-specdir-");
  fs.writeFileSync(path.join(real, "notes.md"), "retry rules\n");
  const linkDir = makeOutside("sr-round5-dirlink-");
  const link = path.join(linkDir, "specs-link");
  fs.symlinkSync(real, link);
  const fx = readPathStream(ctx, "g9-dir.jsonl", { filePaths: [path.join(real, "notes.md"), path.join(link, "notes.md")], dirPaths: [link, real] });
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const brief = writeBrief(ctx, `Review the change against the specs in ${link} (also at ${real}).\n`);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: brief, bin, extraArgs: ["--read-dir", link] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "tool"), `no tool span was sent (Sentry requests: ${r.bodies.length})`);
  const all = sentAll(r);
  assert.equal(all.includes(real), false, "the resolved read-dir path reached Sentry");
  assert.equal(all.includes(link), false, "the read-dir path as given reached Sentry");
});

test("G9 (DERIVED): a --read-file outside HOME is replaced on a Codex run's spans too", async () => {
  const ctx = makeHome();
  const dir = makeOutside("sr-round5-codexspec-");
  const file = path.join(dir, "spec.md");
  fs.writeFileSync(file, "Retries must keep the auth header.\n");
  const command = `/bin/zsh -lc 'cat ${file}'`;
  const fx = writeStream(ctx, "g9-codex.jsonl", [
    { type: "thread.started", thread_id: TID },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command, aggregated_output: "", exit_code: null, status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command, aggregated_output: `${file}: Retries must keep the auth header.\n`, exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: `## Findings\n\nNone. Checked ${file}.\n` } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } },
  ]);
  const bin = writeFake(ctx, "codex", [{ fixture: fx, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: writeBrief(ctx, `Use ${file}.\n`), bin, extraArgs: ["--read-file", file] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "tool"), `no tool span was sent (Sentry requests: ${r.bodies.length})`);
  assert.equal(sentAll(r).includes(file), false, "the read-file path reached Sentry on a Codex run");
});

// G10 and G11: bad read paths stop the run with exit 2 before anything starts

async function badArgsRun(extraArgs, { heldLock = false } = {}) {
  const ctx = makeHome();
  if (heldLock) {
    fs.mkdirSync(ctx.out, { recursive: true });
    fs.writeFileSync(ctx.lock, `${process.pid}\n`);
  }
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin, extraArgs });
  return { ctx, r };
}

function assertStoppedEarly({ ctx, r }, flag, label) {
  assert.equal(r.code, 2, `${label}: exit ${r.code}, expected 2: ${errLine(r.stderr)}`);
  assert.equal(calls(ctx).length, 0, `${label}: the reviewer ran`);
  assert.equal(r.bodies.length, 0, `${label}: sent ${r.bodies.length} requests to Sentry`);
  assert.ok(r.stderr.includes(flag), `${label}: the error does not name ${flag}: ${tail(r.stderr)}`);
}

for (const [label, args, flag] of [
  ['--read-dir ""', ["--read-dir", ""], "--read-dir"],
  ["--read-dir=", ["--read-dir="], "--read-dir"],
  ['--read-file ""', ["--read-file", ""], "--read-file"],
]) {
  test(`G10: ${label} exits 2 with an error naming ${flag}, before the lock, Sentry or any reviewer`, async () => {
    const res = await badArgsRun(args);
    assertStoppedEarly(res, flag, label);
    assert.equal(fs.existsSync(res.ctx.lock), false, `${label}: review.lock was left behind`);
  });
}

test("G10 (DERIVED): --read-file= exits 2 with an error naming --read-file", async () => {
  assertStoppedEarly(await badArgsRun(["--read-file="]), "--read-file", "--read-file=");
});

test("G10 (DERIVED): an empty --read-dir is checked before the lock: with a held lock the exit is 2, not 3", async () => {
  assertStoppedEarly(await badArgsRun(["--read-dir", ""], { heldLock: true }), "--read-dir", '--read-dir "" with a held lock');
});

test("G10 (DERIVED): an empty --read-dir after a valid one still exits 2", async () => {
  const good = makeOutside("sr-round5-gooddir-");
  assertStoppedEarly(await badArgsRun(["--read-dir", good, "--read-dir", ""]), "--read-dir", 'valid --read-dir then --read-dir ""');
});

test("G11: a --read-dir that is a regular file exits 2 before the lock, Sentry or any reviewer", async () => {
  const dir = makeOutside("sr-round5-notdir-");
  const file = path.join(dir, "spec.md");
  fs.writeFileSync(file, "not a folder\n");
  const res = await badArgsRun(["--read-dir", file]);
  assertStoppedEarly(res, "--read-dir", "--read-dir <regular file>");
  assert.equal(fs.existsSync(res.ctx.lock), false, "review.lock was left behind");
});

test("G11 (DERIVED): a --read-dir symlink that points at a regular file exits 2", async () => {
  const dir = makeOutside("sr-round5-notdirlink-");
  const file = path.join(dir, "spec.md");
  fs.writeFileSync(file, "not a folder\n");
  const link = path.join(dir, "spec-link");
  fs.symlinkSync(file, link);
  assertStoppedEarly(await badArgsRun(["--read-dir", link]), "--read-dir", "--read-dir <symlink to a file>");
});

test("G11 (DERIVED): a --read-dir that is a regular file is checked before the lock: with a held lock the exit is 2, not 3", async () => {
  const dir = makeOutside("sr-round5-notdir2-");
  const file = path.join(dir, "spec.md");
  fs.writeFileSync(file, "not a folder\n");
  assertStoppedEarly(await badArgsRun(["--read-dir", file], { heldLock: true }), "--read-dir", "--read-dir <regular file> with a held lock");
});
