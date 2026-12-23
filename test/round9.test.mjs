// Acceptance tests for fix list round 9, items L1 to L5
// (BUILD_NOTES/fix-list-round9.md). Black-box: acquireLock(), redact() and
// redactArgs() are called through their exports; the runner is driven through
// its CLI and env with a fake codex/claude binary
// (test/fixtures/round9/fake-cli.mjs) and a local stand-in for Sentry on
// 127.0.0.1.
// Signals go only to the runner pids this file spawned (while they still run),
// and in teardown to a fake reviewer or holder only while `ps` shows that pid
// still runs this file's fake (a pid the OS reused is left alone). acquireLock
// runs in a separate node process with a timeout, so a version that spins
// cannot hang this file. Temp folders live under os.tmpdir(). Emails are built
// by concatenation and use example.org.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redact, redactArgs } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const LOCK_MODULE = path.join(WT, "lib", "lock.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "round9", "fake-cli.mjs");
// The L1 tests need a holder that really keeps the pipes open (N5).
const HOLDER_CLI = path.join(HERE, "fixtures", "round10", "fake-cli.mjs");
const HOLDER_MARK = "sr-round9-holder";
const SID = "7b2e4c9a-9999-4444-9555-666677779999";
const TID = "01a29b7b-0000-7000-8000-00000000e00e";
const CODEX_MODEL = "gpt-test-model";
const OPTS = { home: "/home/dev", user: "dev", terms: [] };
const GUARD = "review.lock.guard";
const SIGNO = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
const at = "@";

// Cleanup bookkeeping
const children = new Set();
const fakes = new Map(); // pid -> marker its command line must hold
const servers = new Set();
const tempDirs = new Set();

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// True only while `pid` still runs a command that holds `mark` (guards against pid reuse).
function stillOurs(pid, mark) {
  if (!isAlive(pid)) return false;
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).includes(mark);
  } catch {
    return false;
  }
}

function killOurs(pid) {
  const mark = fakes.get(pid);
  if (mark && stillOurs(pid, mark)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  fakes.delete(pid);
}

after(() => {
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {}
    }
  }
  for (const pid of [...fakes.keys()]) killOurs(pid);
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

// Fake Sentry (from round8.test.mjs). With `hang: true` it reads each request
// in full but never answers, so a flush can only end by its own time limit.

function startSentry({ hang = false } = {}) {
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
        bodies.push({ url: req.url, buf, t: Date.now() });
        if (hang) return;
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
        spans.push({ op: tr.op, name: p.transaction, status: tr.status, data: { ...(tr.data || {}) } });
        for (const s of p.spans || []) spans.push({ op: s.op, name: s.description, status: s.status, data: attrsOf(s) });
      } else if (it.header.type === "span" && p && typeof p === "object") {
        const list = Array.isArray(p.items) ? p.items : [p];
        for (const s of list) spans.push({ op: s.op, name: s.name ?? s.description, status: s.status, data: attrsOf(s) });
      }
    }
  }
  return spans;
}

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round9-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "retry.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  const out = path.join(home, "runs", "r1");
  return {
    home,
    target,
    out,
    lock: path.join(out, "review.lock"),
    guard: path.join(out, GUARD),
    record: path.join(home, "calls.jsonl"),
    signalLog: path.join(home, "signals.jsonl"),
    release: path.join(home, "release-holder"),
  };
}

function makeOutside(prefix = "sr-round9-outside-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.add(dir);
  return dir;
}

function writeFake(ctx, kind, steps, extra = {}, { name = `fake-${kind}`, record = ctx.record, source = FAKE_CLI } = {}) {
  const bin = path.join(ctx.home, "bin", `${name}.mjs`);
  fs.writeFileSync(bin, `#!${process.execPath}\n${fs.readFileSync(source, "utf8")}`);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(bin + ".json", JSON.stringify({ kind, record, steps, signalLog: ctx.signalLog, ...extra }));
  return bin;
}

function writeBrief(ctx, text = "Review the change.\n", name = "brief.txt") {
  const p = path.join(ctx.home, name);
  fs.writeFileSync(p, text);
  return p;
}

function writeStream(ctx, name, events) {
  const p = path.join(ctx.home, name);
  fs.writeFileSync(p, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
}

const readJsonl = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const records = (file, event) => readJsonl(file).filter((c) => c.event === event);
const signalsSeen = (ctx) => readJsonl(ctx.signalLog);

async function waitFor(fn, ms = 10000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out after ${ms} ms waiting for ${what}`);
}

// Busy-waits (no event loop turn) until fn() is true or ms pass, so the moment
// a file disappears is seen within microseconds. Returns true if fn() held.
function spinUntil(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) if (fn()) return true;
  return fn();
}

// Registers every fake and holder pid in `recordFile` for teardown.
function trackFakes(recordFile, bin) {
  for (const c of records(recordFile, "start")) if (!fakes.has(c.pid)) fakes.set(c.pid, bin);
  for (const c of records(recordFile, "holder")) if (!fakes.has(c.pid)) fakes.set(c.pid, HOLDER_MARK);
}

// Starts the runner and returns { child, bin, done }. `done` waits for the
// runner's `exit` and resolves to { code, signal, tEnd, ... }. `sentry`:
// "ok" (answers), "hang" (never answers) or "none" (no SENTRY_DSN at all).
async function startReview(ctx, { engine, arm = "plain", run = "T1", briefPath, bin, record = ctx.record, out = ctx.out, cwd = WT, extraArgs = [], sentry: sentryMode = "ok", killAfterMs = 30000 }) {
  const sentry = sentryMode === "none" ? null : await startSentry({ hang: sentryMode === "hang" });
  const args = [REVIEW, "--engine", engine, "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", out];
  if (engine === "codex") args.push("--model", CODEX_MODEL);
  args.push(...extraArgs);
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ctx.home, SENTRY_ENVIRONMENT: "test" };
  if (sentry) env.SENTRY_DSN = sentry.dsn;
  if (engine === "claude") env.CLAUDE_BIN = bin;
  else env.CODEX_BIN = bin;
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const exited = new Promise((resolve) => child.on("exit", (c, sig) => resolve([c, sig, Date.now()])));
  const done = (async () => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, killAfterMs);
    const [code, signal, tEnd] = await exited;
    clearTimeout(timer);
    children.delete(child);
    trackFakes(record, bin);
    await new Promise((r) => setTimeout(r, 200));
    child.stdout.destroy();
    child.stderr.destroy();
    const bodies = sentry ? sentry.bodies : [];
    if (sentry) await sentry.close();
    let summary = null;
    try {
      summary = JSON.parse(fs.readFileSync(path.join(path.resolve(cwd, out), "summary.json"), "utf8"));
    } catch {}
    return { code, signal, timedOut, tEnd, stdout, stderr, bodies, spans: spansFrom(bodies), summary };
  })();
  return { child, bin, done };
}

const runReview = async (ctx, opts) => (await startReview(ctx, opts)).done;
const running = (child) => child.exitCode === null && child.signalCode === null;

const tail = (s) => String(s).slice(-300);
const errLine = (s) => (String(s).match(/^.*(?:Error|error).*$/m)?.[0] ?? tail(s)).slice(0, 300);
const sentAll = (r) => r.bodies.map((b) => b.buf.toString("utf8")).join("\n");
const shortJson = (v, n = 200) => JSON.stringify(v ?? null).slice(0, n);
const exitOf = (r) => (r.code === null ? `signal ${r.signal}` : `exit ${r.code}`);

const claudeUsage = { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 };
const claudeInit = (ctx) => ({ type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target });
const claudeText = (id, text) => ({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], usage: claudeUsage }, session_id: SID });
const claudeToolUse = (id, toolId, filePath) => ({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: toolId, name: "Read", input: { file_path: filePath } }], usage: claudeUsage }, session_id: SID });
const claudeToolResult = (toolId) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "const retry = true;\n", is_error: false }] }, session_id: SID });
const claudeResult = (report = "## Findings\n\nNone.\n") => ({ type: "result", subtype: "success", is_error: false, session_id: SID, result: report, total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } });
const codexStart = [{ type: "thread.started", thread_id: TID }, { type: "turn.started" }];
const codexMessage = (text) => ({ type: "item.completed", item: { id: "item_msg", type: "agent_message", text } });
const codexDone = { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } };
const P1_REPORT = "## Findings\n\n### P1 - Retry loop drops the auth header\nseverity: P1\n";

// A pass that opens a tool call and then waits 30 s, so a signal lands mid-pass.
function slowClaudeStream(ctx, name = "slow-claude.jsonl", toolId = "toolu_r9") {
  return writeStream(ctx, name, [claudeInit(ctx), claudeToolUse("msg_r9_1", toolId, path.join(ctx.target, "src", "retry.js")), { __sleep: 30000 }, claudeToolResult(toolId), claudeText("msg_r9_2", "Done."), claudeResult(P1_REPORT)]);
}

function slowCodexStream(ctx, name = "slow-codex.jsonl") {
  const cmd = "/bin/zsh -lc 'cat src/retry.js'";
  return writeStream(ctx, name, [
    ...codexStart,
    { type: "item.started", item: { id: "item_r9", type: "command_execution", command: cmd, aggregated_output: "", exit_code: null, status: "in_progress" } },
    { __sleep: 30000 },
    { type: "item.completed", item: { id: "item_r9", type: "command_execution", command: cmd, aggregated_output: "const retry = true;\n", exit_code: 0, status: "completed" } },
    codexMessage(P1_REPORT),
    codexDone,
  ]);
}

const logHas = (ctx, file, marker) => {
  try {
    return fs.readFileSync(path.join(ctx.out, file), "utf8").includes(marker);
  } catch {
    return false;
  }
};

// Every regular file in `dir` with its size, mtime and content.
function snapshot(dir) {
  const snap = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return snap;
  }
  for (const n of names) {
    const p = path.join(dir, n);
    try {
      const st = fs.lstatSync(p);
      if (!st.isFile()) continue;
      snap.set(n, { size: st.size, mtimeMs: st.mtimeMs, content: fs.readFileSync(p) });
    } catch {}
  }
  return snap;
}

// Names of files added, removed or changed (content, size or mtime) between two snapshots.
function changedFiles(before, now, ignore = []) {
  const out = [];
  for (const [n, a] of before) {
    if (ignore.includes(n)) continue;
    const b = now.get(n);
    if (!b) out.push(`${n} removed`);
    else if (!a.content.equals(b.content)) out.push(`${n} content changed (${a.size} -> ${b.size} bytes)`);
    else if (a.mtimeMs !== b.mtimeMs) out.push(`${n} rewritten (same bytes, new mtime)`);
  }
  for (const n of now.keys()) if (!before.has(n) && !ignore.includes(n)) out.push(`${n} added`);
  return out;
}

const summaryIn = (snap) => {
  const s = snap.get("summary.json");
  if (!s) return null;
  try {
    return JSON.parse(s.content.toString("utf8"));
  } catch {
    return { unparsable: s.content.toString("utf8").slice(0, 80) };
  }
};

// L1: no output write after the lock is gone

// One line a late reviewer would print after the stop: an assistant message.
const lateLine = (ctx, kind) => JSON.stringify(kind === "claude" ? claudeText("msg_r9_late", "late text after the stop") : { type: "item.completed", item: { id: "item_late", type: "agent_message", text: "late text after the stop" } });

// Starts run A on ctx.out with a reviewer whose holder keeps the pipes open
// after the reviewer exits on SIGTERM; waits until A has logged the open tool
// call, sends SIGTERM and busy-waits for review.lock to go. The lock must go
// within the stop budget (about 8 s) while the holder still owns the pipes
// (N5): a runner that waits for the pipes to close fails here. The holder is
// released only by the caller, after this. Returns the snapshot taken the
// moment the lock was gone.
const STOP_BUDGET_MS = 8500;
async function interruptWithLatePipes(ctx, engine) {
  const steps = [{ fixture: engine === "claude" ? slowClaudeStream(ctx) : slowCodexStream(ctx), exitCode: 0 }];
  const bin = writeFake(ctx, engine, steps, { onSignal: "exit", graceMs: 0, hold: { release: ctx.release, line: lateLine(ctx, engine), maxMs: 30000 } }, { name: `fake-${engine}-a`, source: HOLDER_CLI });
  const a = await startReview(ctx, { engine, arm: "plain", run: "A", briefPath: writeBrief(ctx, "Review the change.\n", "brief-a.txt"), bin, sentry: "hang", killAfterMs: 40000 });
  const started = await waitFor(() => records(ctx.record, "start")[0], 15000, "run A's reviewer to start");
  trackFakes(ctx.record, bin);
  await waitFor(() => logHas(ctx, "pass1.jsonl", engine === "claude" ? "toolu_r9" : "item_r9"), 10000, "run A to log the open tool call");
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(fs.existsSync(ctx.lock), "setup: run A holds no review.lock while its reviewer runs");
  const tSig = Date.now();
  process.kill(a.child.pid, "SIGTERM");
  const gone = spinUntil(() => !fs.existsSync(ctx.lock), STOP_BUDGET_MS);
  const waited = Date.now() - tSig;
  const snap = snapshot(ctx.out);
  const holder = records(ctx.record, "holder")[0];
  assert.ok(holder && stillOurs(holder.pid, HOLDER_MARK), "setup: the holder no longer owns the reviewer's pipes");
  assert.ok(gone, `run A still holds review.lock ${waited} ms after SIGTERM while a holder keeps its reviewer's pipes open (stop budget about 8 s)`);
  return { a, bin, started, tSig, snap };
}

const release = (ctx) => fs.writeFileSync(ctx.release, "go\n");

test("L1: a late close from interrupted run A after it removed its lock does not change run B's report, event log or summary.json in the same --out folder", async (t) => {
  const ctx = makeHome();
  const { a } = await interruptWithLatePipes(ctx, "claude");

  // Run B takes the folder and finishes with it: its reviewer has exited, its
  // summary.json is in place and its lock is gone. A's pipes are released at
  // that moment (not after B's process exits) to leave A as long as possible.
  const recordB = path.join(ctx.home, "calls-b.jsonl");
  const B_REPORT = "## Findings\n\nNone. Run B checked src/retry.js.\n";
  const binB = writeFake(ctx, "claude", [{ fixture: writeStream(ctx, "b.jsonl", [claudeInit(ctx), claudeText("msg_b_1", "Checked."), claudeResult(B_REPORT)]), exitCode: 0 }], {}, { name: "fake-claude-b", record: recordB });
  const b = await startReview(ctx, { engine: "claude", arm: "plain", run: "B", briefPath: writeBrief(ctx, "Review the change.\n", "brief-b.txt"), bin: binB, record: recordB, sentry: "none" });
  await waitFor(() => records(recordB, "start")[0] || !running(b.child), 15000, "run B's reviewer to start");
  const bDone = () => records(recordB, "exit").length > 0 && !fs.existsSync(ctx.lock) && summaryIn(snapshot(ctx.out))?.pass1 && !summaryIn(snapshot(ctx.out)).pass1.interrupted;
  const finished = spinUntil(() => bDone() || !running(b.child), 15000);
  assert.ok(finished, "setup: run B did not finish with the folder within 15 s");
  const afterB = snapshot(ctx.out);
  const aliveAtRelease = running(a.child);
  const tRelease = Date.now();
  release(ctx);
  const rB = await b.done;
  assert.equal(rB.code, 0, `setup: run B ${exitOf(rB)}: ${errLine(rB.stderr)}`);
  assert.equal(afterB.get("pass1.md")?.content.toString("utf8"), B_REPORT, "setup: run B did not write its own report to pass1.md");
  assert.ok(summaryIn(afterB) && !summaryIn(afterB).pass1?.interrupted, `setup: run B's summary.json: ${shortJson(summaryIn(afterB))}`);

  // A's pipes have now closed (with one late line first); wait for A to exit.
  if (!aliveAtRelease) t.diagnostic("run A had already exited before its pipes closed, so no late close could reach it (this run passes by timing)");
  const rA = await a.done;
  t.diagnostic(`run A exited ${rA.tEnd - tRelease} ms after its pipes were released`);
  assert.equal(rA.timedOut, false, "run A was still running 40 s after SIGTERM");
  assert.equal(rA.code, 143, `run A ${exitOf(rA)} after SIGTERM: ${errLine(rA.stderr)}`);
  await new Promise((r) => setTimeout(r, 300));
  const changed = changedFiles(afterB, snapshot(ctx.out));
  assert.deepEqual(changed, [], `run A wrote to the --out folder after run B had finished: ${changed.join("; ")}`);
});

for (const engine of ["claude", "codex"]) {
  const origin = engine === "claude" ? "" : " (DERIVED)";
  test(`L1${origin}: interrupted run A (${engine}) has written summary.json marked interrupted when its lock disappears, and writes nothing in --out after that, even when its pipes close late`, async (t) => {
    const ctx = makeHome();
    const { a, snap } = await interruptWithLatePipes(ctx, engine);
    const s = summaryIn(snap);
    assert.ok(s, `summary.json did not exist when review.lock was removed (files then: ${[...snap.keys()].join(", ")})`);
    assert.equal(s.pass1?.interrupted, "SIGTERM", `summary.json when review.lock was removed: ${shortJson(s)}`);
    const aliveAtRelease = running(a.child);
    if (!aliveAtRelease) t.diagnostic("run A had already exited before its pipes closed, so no late close could reach it (this run passes by timing)");
    release(ctx);
    const rA = await a.done;
    assert.equal(rA.timedOut, false, "run A was still running 40 s after SIGTERM");
    assert.equal(rA.code, 143, `run A ${exitOf(rA)} after SIGTERM: ${errLine(rA.stderr)}`);
    await new Promise((r) => setTimeout(r, 300));
    const changed = changedFiles(snap, snapshot(ctx.out));
    assert.deepEqual(changed, [], `run A wrote to the --out folder after it removed review.lock: ${changed.join("; ")}`);
  });
}

// L2 and L3: email-named read paths

const ADDR = "alex" + at + "example.org";
const TERM = "Alex <" + ADDR + ">";
const LABELS = ["<read-dir>", "<read-file>"];
const argsText = (v) => (typeof v === "string" ? v : JSON.stringify(v));
const lower = (s) => String(s).toLowerCase();

for (const label of LABELS) {
  const flag = label === "<read-dir>" ? "--read-dir" : "--read-file";
  const paths = [{ path: ADDR, label }];

  test(`L2: redact() with ${flag} ${ADDR.replace(at, "@")} turns 'mail senior.${ADDR.replace(at, "@")}' into 'mail <email>' (or <private>), with no 'senior' left`, () => {
    const out = redact(`mail senior.${ADDR}`, { ...OPTS, paths });
    assert.ok(out === "mail <email>" || out === "mail <private>", `got: ${out.slice(0, 80)}`);
  });

  for (const [what, c] of [
    ["a letter", "x"],
    ["a digit", "7"],
    ['"_"', "_"],
    ['"%"', "%"],
    ['"+"', "+"],
    ['"-"', "-"],
  ]) {
    test(`L2: redact() with ${flag} ${ADDR.replace(at, "@")} does not replace the path inside a longer address when ${what} comes before it`, () => {
      const out = redact(`mail senior${c}${ADDR} today`, { ...OPTS, paths });
      assert.ok(out === "mail <email> today" || out === "mail <private> today", `got: ${out.slice(0, 80)}`);
    });
  }

  test(`L2: redactArgs() with ${flag} ${ADDR.replace(at, "@")} keeps no part of 'senior.${ADDR.replace(at, "@")}' in a tool argument`, () => {
    const out = argsText(redactArgs({ command: `mail senior.${ADDR}` }, { ...OPTS, paths }));
    for (const part of ["senior", "alex", "example.org", label]) assert.equal(out.includes(part), false, `'${part}' in: ${out.slice(0, 100)}`);
    assert.ok(out.includes("<email>") || out.includes("<private>"), `the address got no marker: ${out.slice(0, 100)}`);
  });

  test(`L2 (DERIVED): redact() with ${flag} ${ADDR.replace(at, "@")} keeps no part of an address with a longer local part and a private term '@example.org'`, () => {
    const out = redact(`mail senior.${ADDR}`, { ...OPTS, terms: [at + "example.org"], paths });
    assert.ok(out === "mail <email>" || out === "mail <private>", `got: ${out.slice(0, 80)}`);
  });

  test(`L3: redact() with private term '${TERM.replace(at, "@")}' and ${flag} ${ADDR.replace(at, "@")} hides the whole term in 'Contact ${TERM.replace(at, "@")}'`, () => {
    const out = redact(`Contact ${TERM}`, { ...OPTS, terms: [TERM], paths });
    for (const part of ["alex", "example.org", label]) assert.equal(lower(out).includes(part), false, `'${part}' in: ${out.slice(0, 80)}`);
    assert.ok(out.includes("<private>"), `the term got no <private> marker: ${out.slice(0, 80)}`);
  });

  test(`L3: redactArgs() with private term '${TERM.replace(at, "@")}' and ${flag} ${ADDR.replace(at, "@")} hides the whole term in a tool argument`, () => {
    const out = argsText(redactArgs({ command: `Contact ${TERM}` }, { ...OPTS, terms: [TERM], paths }));
    for (const part of ["alex", "example.org", label]) assert.equal(lower(out).includes(part), false, `'${part}' in: ${out.slice(0, 100)}`);
    assert.ok(out.includes("<private>"), `the term got no <private> marker: ${out.slice(0, 100)}`);
  });

  test(`L3 (DERIVED): redact() with ${flag} ${ADDR.replace(at, "@")} hides the term written in other case ('Contact ALEX <${ADDR.replace(at, "@")}>')`, () => {
    const out = redact(`Contact ALEX <${ADDR}>`, { ...OPTS, terms: [TERM], paths });
    for (const part of ["alex", "example.org", label]) assert.equal(lower(out).includes(part), false, `'${part}' in: ${out.slice(0, 80)}`);
  });
}

test("L2 (DERIVED): redact() still replaces an email-named read-dir where it stands as a whole path ('see alex@example.org/notes.md')", () => {
  const out = redact(`see ${ADDR}/notes.md`, { ...OPTS, paths: [{ path: ADDR, label: "<read-dir>" }] });
  assert.equal(out, "see <read-dir>/notes.md", `got: ${out.slice(0, 80)}`);
});

test("L2 (DERIVED): redact() still replaces an email-named read-file at the start of the text", () => {
  const out = redact(`${ADDR} has the rules.`, { ...OPTS, paths: [{ path: ADDR, label: "<read-file>" }] });
  assert.equal(out, "<read-file> has the rules.", `got: ${out.slice(0, 80)}`);
});

test("L2 (DERIVED): a longer address and the whole read-dir path in one text: the address becomes a marker and the path becomes <read-dir>", () => {
  const out = redact(`mail senior.${ADDR}, notes in ${ADDR}/notes.md`, { ...OPTS, paths: [{ path: ADDR, label: "<read-dir>" }] });
  assert.ok(out.startsWith("mail <email>,") || out.startsWith("mail <private>,"), `the longer address: ${out.slice(0, 100)}`);
  assert.ok(out.endsWith("notes in <read-dir>/notes.md"), `the whole path: ${out.slice(0, 100)}`);
  for (const part of ["senior", "alex", "example.org"]) assert.equal(out.includes(part), false, `'${part}' in: ${out.slice(0, 100)}`);
});

test("L3 (DERIVED): with the L3 term set, the J2 example still holds ('see client/alex@example.org/notes.md' with read-dir 'client/alex@example.org')", () => {
  const dir = "client/" + ADDR;
  const out = redact(`see ${dir}/notes.md`, { ...OPTS, terms: [TERM], paths: [{ path: dir, label: "<read-dir>" }] });
  assert.equal(out, "see <read-dir>/notes.md", `got: ${out.slice(0, 80)}`);
});

test("L3 (DERIVED): the term and the whole read-dir path in one text: neither leaves any part behind", () => {
  const out = redact(`Contact ${TERM}; notes in ${ADDR}/notes.md`, { ...OPTS, terms: [TERM], paths: [{ path: ADDR, label: "<read-dir>" }] });
  assert.ok(out.startsWith("Contact <private>;"), `the term: ${out.slice(0, 100)}`);
  assert.ok(out.endsWith("/notes.md"), `the path tail: ${out.slice(0, 100)}`);
  for (const part of ["alex", "example.org"]) assert.equal(lower(out).includes(part), false, `'${part}' in: ${out.slice(0, 100)}`);
});

// L2 and L3 through the CLI: only what reaches the Sentry stand-in is checked.

function emailPathCwd(flag) {
  const cwd = makeOutside("sr-round9-cwd-");
  if (flag === "--read-dir") {
    fs.mkdirSync(path.join(cwd, ADDR), { recursive: true });
    fs.writeFileSync(path.join(cwd, ADDR, "notes.md"), "retry rules\n");
  } else {
    fs.writeFileSync(path.join(cwd, ADDR), "retry rules\n");
  }
  return cwd;
}

function writeTerms(ctx, line) {
  fs.mkdirSync(path.join(ctx.home, ".config", "agent-harness"), { recursive: true });
  fs.writeFileSync(path.join(ctx.home, ".config", "agent-harness", "private-terms.txt"), line + "\n");
}

for (const engine of ["claude", "codex"]) {
  for (const flag of ["--read-dir", "--read-file"]) {
    for (const [req, text, term] of [
      ["L2", `mail senior.${ADDR} about retries`, null],
      ["L3", `Contact ${TERM} about retries`, TERM],
    ]) {
      const shown = text.replace(at, "@");
      test(`${req}: the CLI (${engine}) with ${flag} ${ADDR.replace(at, "@")}${term ? " and the private term" : ""} sends no part of '${shown}' to Sentry`, async () => {
        const ctx = makeHome();
        const cwd = emailPathCwd(flag);
        if (term) writeTerms(ctx, term);
        const report = `## Findings\n\nNone. Note: ${text}.\n`;
        const events = engine === "claude" ? [claudeInit(ctx), claudeText("msg_1", `Saw: ${text}.`), claudeResult(report)] : [...codexStart, codexMessage(report), codexDone];
        const bin = writeFake(ctx, engine, [{ fixture: writeStream(ctx, "k23.jsonl", events), exitCode: 0 }]);
        const r = await runReview(ctx, { engine, briefPath: writeBrief(ctx, `Rules: ${text}.\n`), bin, cwd, extraArgs: [flag, ADDR] });
        assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
        assert.ok(r.bodies.length > 0, "nothing was sent to Sentry");
        const all = lower(sentAll(r));
        const leaks = ["senior", "alex", "example.org"].filter((p) => all.includes(p));
        assert.deepEqual(leaks, [], `reached Sentry: ${leaks.join(", ")}`);
        assert.ok(all.includes("<email>") || all.includes("<private>"), "the text reached Sentry with no redaction marker");
      });
    }
  }
}

// L4: the deadline is checked before every exclusive create of review.lock

// Runs acquireLock(dir, opts) in a separate node process. The folder holds a
// review.lock with a live pid, so the first exclusive create fails. On the
// first other call on review.lock after that (the inspection), the double
// removes the lock file first, so the inspection meets ENOENT, and with
// `clock: "fake"` it moves the injected clock to `vanishAt` ms after the start
// (no sleep in between). It reports every exclusive create of review.lock.
// `clock`: "real" (no now/sleep options) or "fake" (DERIVED seam: now() starts
// at 1_000_000; only sleep(ms) and the vanish move it).
function vanishingLockInChild({ waitMs, clock = "fake", vanishAt = 0, timeoutMs = 5000 }) {
  const dir = makeOutside("sr-round9-lock-");
  fs.writeFileSync(path.join(dir, "review.lock"), `${livePid()}\n`);
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const { acquireLock } = await import(${JSON.stringify(pathToFileURL(LOCK_MODULE).href)});
    const dir = ${JSON.stringify(dir)};
    const LOCK = path.join(dir, "review.lock");
    const clock = ${JSON.stringify(clock)};
    const T0 = 1000000;
    let T = T0;
    const sleeps = [];
    const creates = [];
    const events = [];
    let failedCreate = false;
    let vanished = false;
    const pathOf = (a) => (typeof a === "string" ? a : a instanceof URL ? a.pathname : Buffer.isBuffer(a) ? a.toString() : null);
    const isLock = (a) => { const p = pathOf(a); return p !== null && path.resolve(p) === LOCK; };
    const exclFlag = (f) => (typeof f === "string" ? f.includes("x") : typeof f === "number" ? (f & fs.constants.O_EXCL) !== 0 : false);
    function createKind(k, args) {
      if ((k === "openSync" || k === "open") && isLock(args[0]) && exclFlag(args[1])) return true;
      if ((k === "writeFileSync" || k === "writeFile" || k === "appendFileSync") && isLock(args[0])) {
        const o = args[2];
        return exclFlag(typeof o === "object" && o ? o.flag : undefined);
      }
      if ((k === "linkSync" || k === "link" || k === "symlinkSync" || k === "symlink" || k === "renameSync" || k === "rename") && isLock(args[1])) return true;
      if ((k === "mkdirSync" || k === "mkdir") && isLock(args[0])) return true;
      if ((k === "copyFileSync" || k === "copyFile") && isLock(args[1])) return true;
      return false;
    }
    const double = new Proxy(fs, {
      get(t, k) {
        const v = t[k];
        if (typeof v !== "function") return v;
        return (...args) => {
          const key = String(k);
          const create = createKind(key, args);
          const touchesLock = create || args.slice(0, 2).some(isLock);
          if (touchesLock && !create && failedCreate && !vanished) {
            vanished = true;
            fs.rmSync(LOCK, { force: true });
            if (clock === "fake") T = T0 + ${Number(vanishAt)};
            events.push("vanish");
          }
          if (create) creates.push({ k: key, t: T - T0 });
          if (events.length > 100000) throw new Error("test double: more than 100000 calls");
          if (touchesLock) events.push(key + (create ? " (create)" : ""));
          try {
            return v.apply(t, args);
          } catch (e) {
            if (create && e && e.code === "EEXIST") failedCreate = true;
            throw e;
          }
        };
      },
    });
    const opts = { fs: double, pid: process.pid, waitMs: ${Number(waitMs)}, onStale: () => {}, onGuardBusy: () => {} };
    if (clock === "fake") {
      opts.now = () => T;
      opts.sleep = (ms) => { sleeps.push(ms); T += Number(ms); };
    }
    let outcome;
    try {
      const h = acquireLock(dir, opts);
      outcome = { result: h ? "handle" : "null" };
      if (h) { try { h.release(); } catch {} }
    } catch (e) {
      outcome = { result: "threw", code: e && e.code, message: String(e && e.message).slice(0, 120) };
    }
    outcome.creates = creates;
    outcome.sleeps = sleeps.length;
    outcome.vanished = vanished;
    outcome.events = events.slice(-12);
    process.stdout.write(JSON.stringify(outcome));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  let outcome = null;
  try {
    outcome = JSON.parse(r.stdout);
  } catch {}
  return { dir, outcome, killed: r.signal === "SIGKILL", stderr: String(r.stderr || "").slice(0, 300) };
}

// Live pids that are not this process, owned by this file (killed in teardown).
function livePid() {
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  children.add(c);
  return c.pid;
}

const fmtEvents = (o) => o.events.join(", ");

function assertOneCreateAndNull(res, what) {
  const { outcome, killed, stderr } = res;
  assert.equal(killed, false, `acquireLock did not return within 5 s (${what})`);
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.equal(outcome.vanished, true, `setup: acquireLock never inspected review.lock after its first create failed (calls: ${fmtEvents(outcome)})`);
  assert.equal(outcome.creates.length, 1, `${outcome.creates.length} exclusive creates of review.lock (${what}): ${fmtEvents(outcome)}`);
  assert.equal(outcome.result, "null", `acquireLock: ${outcome.result} ${outcome.message ?? ""} (${what})`);
}

test("L4 (seam now/sleep): with waitMs 10, a lock that disappears when inspected at 11 ms is not retried and acquireLock returns null", () => {
  const res = vanishingLockInChild({ waitMs: 10, vanishAt: 11 });
  assertOneCreateAndNull(res, "waitMs 10, inspection at 11 ms");
});

test("L4 (DERIVED): after that null, the folder holds no review.lock and no review.lock.guard", () => {
  const res = vanishingLockInChild({ waitMs: 10, vanishAt: 11 });
  assert.ok(res.outcome, `the child printed no outcome: ${res.stderr}`);
  assert.equal(res.outcome.result, "null", `acquireLock: ${res.outcome.result}`);
  const left = ["review.lock", GUARD].filter((n) => fs.existsSync(path.join(res.dir, n)));
  assert.deepEqual(left, [], `left in the folder after acquireLock returned null: ${left.join(", ")}`);
});

test("L4: with waitMs 0 (real clock), a lock that disappears on inspection gives exactly one create attempt and null", () => {
  const res = vanishingLockInChild({ waitMs: 0, clock: "real" });
  assertOneCreateAndNull(res, "waitMs 0, real clock");
});

test("L4 (seam now/sleep): with waitMs 0 and a clock that has not moved, a lock that disappears on inspection gives exactly one create attempt and null", () => {
  const res = vanishingLockInChild({ waitMs: 0, vanishAt: 0 });
  assertOneCreateAndNull(res, "waitMs 0, clock unmoved");
});

test("L4 (DERIVED seam now/sleep): with waitMs 2000, a lock that disappears on inspection at 5 ms is retried and acquireLock gets it", () => {
  const { outcome, killed, stderr } = vanishingLockInChild({ waitMs: 2000, vanishAt: 5 });
  assert.equal(killed, false, "acquireLock did not return within 5 s");
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.equal(outcome.vanished, true, `setup: acquireLock never inspected review.lock after its first create failed (calls: ${fmtEvents(outcome)})`);
  assert.equal(outcome.result, "handle", `acquireLock gave up with time left: ${outcome.result} ${outcome.message ?? ""}; ${fmtEvents(outcome)}`);
  assert.ok(outcome.creates.length >= 2, `only ${outcome.creates.length} create attempt(s): ${fmtEvents(outcome)}`);
});

// L5: the whole stop fits in about 8 s

function writeOldGuard(guardPath) {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(isAlive(r.pid), false, "setup: the finished process still runs");
  fs.mkdirSync(path.dirname(guardPath), { recursive: true });
  const text = `${r.pid}\n`;
  fs.writeFileSync(guardPath, text);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(guardPath, old, old);
  return text;
}

// Starts a claude run (optionally with a lone old guard in --out), waits until
// the runner has logged the open tool call, sends SIGTERM and waits for exit.
async function stopRun({ onSignal, graceMs = 0, loneGuard = false, sentry = "hang" }) {
  const ctx = makeHome();
  const guardText = loneGuard ? writeOldGuard(ctx.guard) : null;
  const bin = writeFake(ctx, "claude", [{ fixture: slowClaudeStream(ctx), exitCode: 0 }], { onSignal, graceMs });
  const h = await startReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin, sentry, killAfterMs: 20000 });
  const started = await waitFor(() => records(ctx.record, "start")[0], 15000, "the fake reviewer to start");
  trackFakes(ctx.record, bin);
  await waitFor(() => logHas(ctx, "pass1.jsonl", "toolu_r9"), 10000, "the runner to log the open tool call");
  await new Promise((r) => setTimeout(r, 300));
  const tSig = Date.now();
  if (running(h.child)) process.kill(h.child.pid, "SIGTERM");
  const r = await h.done;
  const exit = records(ctx.record, "exit")[0];
  return { ctx, r, tSig, bin, fakePid: started.pid, guardText, runnerPid: h.child.pid, reviewerExitT: exit?.t };
}

function assertStopped(res, budgetMs) {
  const { r, tSig } = res;
  const elapsed = r.tEnd - tSig;
  assert.equal(r.timedOut, false, "the runner was still running 20 s after SIGTERM and was killed");
  assert.equal(r.code, 143, `${exitOf(r)} after SIGTERM, expected 143: ${errLine(r.stderr)}`);
  assert.ok(elapsed <= budgetMs, `the runner exited ${elapsed} ms after SIGTERM (budget about 8 s)`);
  assert.equal(stillOurs(res.fakePid, res.bin), false, "the reviewer is still running after the runner exited");
}

const k5 = new Map();
const once = (key, fn) => {
  if (!k5.has(key)) k5.set(key, fn());
  return k5.get(key);
};
const ignoringWithGuard = () => once("ignore+guard", () => stopRun({ onSignal: "ignore", loneGuard: true }));

test("L5: with a lone review.lock.guard, a reviewer that ignores SIGTERM and a Sentry that never answers, the runner exits 143 within about 8 s of SIGTERM", async () => {
  const res = await ignoringWithGuard();
  assert.equal(records(res.ctx.record, "end").length, 0, "setup: the reviewer reached its end, so it was never killed");
  assertStopped(res, 8500);
});

test("L5 (DERIVED): in that stop the lone guard is left as it was, and review.lock is either gone or still names the stopped runner's pid", async () => {
  const res = await ignoringWithGuard();
  assert.equal(fs.existsSync(res.ctx.guard) ? fs.readFileSync(res.ctx.guard, "utf8") : null, res.guardText, "the runner removed or changed a guard it did not create");
  if (fs.existsSync(res.ctx.lock)) {
    const text = fs.readFileSync(res.ctx.lock, "utf8").trim();
    assert.equal(text, String(res.runnerPid), `review.lock left behind holds '${text.slice(0, 20)}', not the stopped runner's pid`);
  }
});

test("L5 (DERIVED): in that stop the interrupted spans still reach the Sentry stand-in and summary.json marks pass 1 interrupted", async () => {
  const res = await ignoringWithGuard();
  assert.ok(res.r.spans.some((s) => s.data["review.interrupted"] === "SIGTERM"), `no span marked review.interrupted reached Sentry; requests: ${res.r.bodies.length}`);
  assert.equal(res.r.summary?.pass1?.interrupted, "SIGTERM", `pass1 in summary.json: ${shortJson(res.r.summary?.pass1)}`);
});

test("L5: a reviewer that exits at once and a Sentry that never answers: the runner still waits about 2 s for the flush (at least 1.5 s after the reviewer exits)", async () => {
  const res = await once("exit+hang", () => stopRun({ onSignal: "exit", graceMs: 0 }));
  assertStopped(res, 8500);
  assert.ok(res.reviewerExitT, "setup: the fake recorded no exit");
  const afterReviewer = res.r.tEnd - res.reviewerExitT;
  assert.ok(afterReviewer >= 1500, `the runner exited ${afterReviewer} ms after the reviewer did, so Sentry got less than the full 2 s`);
  assert.ok(afterReviewer < 3500, `the runner exited ${afterReviewer} ms after the reviewer did (flush bound 2 s)`);
});

test("L5 (DERIVED): with a lone review.lock.guard, a reviewer that exits at once still leaves Sentry about 2 s, and the stop ends within about 8 s", async () => {
  const res = await once("exit+guard", () => stopRun({ onSignal: "exit", graceMs: 0, loneGuard: true }));
  assertStopped(res, 8500);
  assert.ok(res.reviewerExitT, "setup: the fake recorded no exit");
  const afterReviewer = res.r.tEnd - res.reviewerExitT;
  assert.ok(afterReviewer >= 1500, `the runner exited ${afterReviewer} ms after the reviewer did, so Sentry got less than the full 2 s`);
  assert.ok(afterReviewer < 3500, `the runner exited ${afterReviewer} ms after the reviewer did (guard wait at most 0.5 s plus flush 2 s)`);
});

test("L5 (DERIVED): a reviewer that ignores SIGTERM (killed at 5 s) and a Sentry that never answers: the runner still gives Sentry about 2 s and exits within about 8 s", async () => {
  const res = await once("ignore+hang", () => stopRun({ onSignal: "ignore" }));
  assert.equal(records(res.ctx.record, "end").length, 0, "setup: the reviewer reached its end, so it was never killed");
  assertStopped(res, 8500);
  const elapsed = res.r.tEnd - res.tSig;
  assert.ok(elapsed >= 6500, `the runner exited ${elapsed} ms after SIGTERM: with the SIGKILL at 5 s that leaves Sentry less than 1.5 s`);
  assert.ok(signalsSeen(res.ctx).some((e) => e.signal === "SIGTERM"), "the reviewer never received SIGTERM");
});
