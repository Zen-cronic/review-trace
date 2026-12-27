// Acceptance tests for fix list round 8, items J1 to J3
// (BUILD_NOTES/fix-list-round8.md). Black-box: acquireLock() and redact() are
// called through their exports; the runner is driven through its CLI and env
// with a fake codex/claude binary (test/fixtures/round8/fake-cli.mjs) and a
// local stand-in for Sentry on 127.0.0.1.
// Signals go only to the runner pids this file spawned (while they still run),
// and in teardown to a fake reviewer only while `ps` shows that pid still runs
// this file's fake (a pid the OS reused is left alone). acquireLock runs in a
// separate node process with a timeout, so a version that spins cannot hang
// this file. Temp folders live under os.tmpdir(). Emails are built by
// concatenation and use example.org.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redact } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const LOCK_MODULE = path.join(WT, "lib", "lock.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "round8", "fake-cli.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const SID = "7b2e4c9a-8888-4444-9555-666677778888";
const TID = "01a29b7b-0000-7000-8000-00000000d00d";
const CODEX_MODEL = "gpt-test-model";
const OPTS = { home: "/home/dev", user: "dev", terms: [] };
const GUARD = "review.lock.guard";
const SIGNO = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
const at = "@";

// Cleanup bookkeeping
const children = new Set();
const fakes = new Map(); // pid -> bin path of the fake it ran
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

// True only while `pid` still runs the fake at `bin` (guards against pid reuse).
function stillOurFake(pid, bin) {
  if (!isAlive(pid)) return false;
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).includes(bin);
  } catch {
    return false;
  }
}

function killOurFake(pid) {
  const bin = fakes.get(pid);
  if (bin && stillOurFake(pid, bin)) {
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
  for (const pid of [...fakes.keys()]) killOurFake(pid);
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

// Fake Sentry (from runner.test.mjs). With `hang: true` it reads each request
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
        bodies.push({ url: req.url, buf });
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
        spans.push({ root: true, op: tr.op, name: p.transaction, id: tr.span_id, parent: tr.parent_span_id, status: tr.status, start: p.start_timestamp, end: p.timestamp, data: { ...(tr.data || {}) } });
        for (const s of p.spans || []) {
          spans.push({ root: false, op: s.op, name: s.description, id: s.span_id, parent: s.parent_span_id, status: s.status, start: s.start_timestamp, end: s.timestamp, data: attrsOf(s) });
        }
      } else if (it.header.type === "span" && p && typeof p === "object") {
        const list = Array.isArray(p.items) ? p.items : [p];
        for (const s of list) {
          const data = attrsOf(s);
          spans.push({ root: !s.parent_span_id, op: s.op ?? data["sentry.op"], name: s.name ?? s.description, id: s.span_id, parent: s.parent_span_id, status: s.status, start: s.start_timestamp, end: s.end_timestamp ?? s.timestamp, data });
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
  if (s.root || s.op === "review.run" || s.name === "review.run") return "run";
  return "other";
};
const brief = (s) => `${kindOf(s)} ${s.op} "${String(s.name).slice(0, 50)}" status=${s.status} interrupted=${s.data["review.interrupted"]}`;
const isError = (s) => typeof s.status === "string" && s.status !== "ok" && s.status !== "unset";

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round8-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "retry.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  const out = path.join(home, "runs", "r1");
  return { home, target, out, lock: path.join(out, "review.lock"), record: path.join(home, "calls.jsonl"), signalLog: path.join(home, "signals.jsonl") };
}

function makeOutside(prefix = "sr-round8-outside-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.add(dir);
  return dir;
}

function writeFake(ctx, kind, steps, extra = {}) {
  const bin = path.join(ctx.home, "bin", `fake-${kind}.mjs`);
  fs.writeFileSync(bin, `#!${process.execPath}\n${fs.readFileSync(FAKE_CLI, "utf8")}`);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(bin + ".json", JSON.stringify({ kind, record: ctx.record, steps, signalLog: ctx.signalLog, ...extra }));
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
const records = (ctx, event) => readJsonl(ctx.record).filter((c) => c.event === event);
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

// Starts the runner and returns { child, bin, done }. `done` waits for the
// runner's `exit` and resolves to { code, signal, tEnd, ... }. `sentry`:
// "ok" (answers), "hang" (never answers) or "none" (no SENTRY_DSN at all).
async function startReview(ctx, { engine, arm = "sibling", run = "T1", briefPath, bin, out = ctx.out, cwd = WT, extraArgs = [], sentry: sentryMode = "ok", killAfterMs = 30000 }) {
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
  const done = (async () => {
    let timedOut = false;
    const [code, signal] = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, killAfterMs);
      child.on("exit", (c, sig) => {
        clearTimeout(timer);
        resolve([c, sig]);
      });
    });
    const tEnd = Date.now();
    children.delete(child);
    // Keep a fake on the kill list only while it still runs; drop it once gone.
    for (const c of records(ctx, "start")) {
      if (stillOurFake(c.pid, bin)) fakes.set(c.pid, bin);
      else fakes.delete(c.pid);
    }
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

const tail = (s) => String(s).slice(-300);
const errLine = (s) => (String(s).match(/^.*(?:Error|error).*$/m)?.[0] ?? tail(s)).slice(0, 300);
const sentAll = (r) => r.bodies.map((b) => b.buf.toString("utf8")).join("\n");
const shortJson = (v, n = 300) => JSON.stringify(v ?? null).slice(0, n);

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

// J1: the lock deadline is checked again after every sleep

const deadPid = () => {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(isAlive(r.pid), false, "setup: the finished process still runs");
  return r.pid;
};

// Live pids that are not this process, owned by this file (killed in teardown).
function livePid() {
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  children.add(c);
  return c.pid;
}

// A folder whose review.lock holds a dead pid, with an old review.lock.guard
// next to it: by I1 acquireLock waits up to waitMs for the guard, retrying,
// then returns null. That retry loop is what J1 is about.
function guardedLockDir() {
  const dir = makeOutside("sr-round8-lock-");
  fs.writeFileSync(path.join(dir, "review.lock"), `${deadPid()}\n`);
  const guard = path.join(dir, GUARD);
  fs.writeFileSync(guard, `${deadPid()}\n`);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(guard, old, old);
  return dir;
}

// Runs acquireLock(dir, opts) in a separate node process and reports every
// filesystem call it made as { k, p, t }: k the fs method, p the path argument
// (null for fd calls), t the time of the call in ms since acquireLock was
// called. `clock`:
//   "real": t from performance.now(). With `stallGuardUntil`, the first call
//           on review.lock.guard first busy-waits until t reaches that value,
//           so the try it belongs to ends just before the deadline.
//   "fake": acquireLock gets now() and sleep(ms) options (J1, DERIVED seam).
//           The clock starts at 1_000_000 and only sleep moves it, by ms plus
//           `over` (an oversleep). t is fake-clock time since the start.
function lockInChild({ dir, pid, waitMs, clock = "real", over = 0, stallGuardUntil, timeoutMs = 5000 }) {
  const script = `
    import fs from "node:fs";
    const { acquireLock } = await import(${JSON.stringify(pathToFileURL(LOCK_MODULE).href)});
    const clock = ${JSON.stringify(clock)};
    const over = ${Number(over)};
    const stall = ${stallGuardUntil === undefined ? "null" : Number(stallGuardUntil)};
    const T0 = 1000000;
    let T = T0;
    let nowCalls = 0;
    const sleeps = [];
    const calls = [];
    let stalled = false;
    let r0 = 0;
    const tNow = () => (clock === "fake" ? T - T0 : performance.now() - r0);
    const pathOf = (a) => (typeof a === "string" ? a : a instanceof URL ? a.pathname : null);
    const double = new Proxy(fs, {
      get(t, k) {
        const v = t[k];
        if (typeof v !== "function") return v;
        return (...args) => {
          const p = pathOf(args[0]);
          if (stall !== null && !stalled && p && p.endsWith("/${GUARD}")) {
            stalled = true;
            while (performance.now() - r0 < stall) {}
          }
          calls.push({ k: String(k), p, t: tNow() });
          if (calls.length > 200000) throw new Error("test double: more than 200000 fs calls");
          return v.apply(t, args);
        };
      },
    });
    const opts = { fs: double, pid: ${Number(pid)}, waitMs: ${Number(waitMs)} };
    if (clock === "fake") {
      opts.now = () => { nowCalls += 1; return T; };
      opts.sleep = (ms) => { sleeps.push({ ms, at: T - T0 }); T += Number(ms) + over; };
    }
    let outcome;
    r0 = performance.now();
    try {
      const h = acquireLock(${JSON.stringify(dir)}, opts);
      outcome = { result: h ? "handle" : "null" };
      if (h) { try { h.release(); } catch {} }
    } catch (e) {
      outcome = { result: "threw", code: e && e.code, message: String(e && e.message).slice(0, 120) };
    }
    outcome.realMs = performance.now() - r0;
    outcome.calls = calls;
    outcome.sleeps = sleeps;
    outcome.nowCalls = nowCalls;
    process.stdout.write(JSON.stringify(outcome));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
  let outcome = null;
  try {
    outcome = JSON.parse(r.stdout);
  } catch {}
  return { outcome, killed: r.signal === "SIGKILL", stderr: String(r.stderr || "").slice(0, 300) };
}

// Calls on review.lock or review.lock.guard: the ones an acquisition try makes.
const lockCalls = (o) => o.calls.filter((c) => c.p && (c.p.endsWith("/review.lock") || c.p.endsWith(`/${GUARD}`)));
const fmtCalls = (list) => list.slice(-4).map((c) => `${c.k} ${path.basename(c.p ?? "fd")} @${Number(c.t).toFixed(1)}`).join("; ");

test("J1: with a real clock, a try that ends 1 ms before waitMs is not followed by another try after the sleep (5 rounds)", () => {
  const waitMs = 150;
  // A deadline kept in whole milliseconds can sit up to 1 ms before ours, so
  // one round can miss a late try; five rounds make a miss very unlikely.
  // On a busy machine the held call itself can wake up past waitMs. That round
  // says nothing about a second try, so it is run again.
  let overran = 0;
  for (let round = 1; round <= 5; round += 1) {
    const dir = guardedLockDir();
    const { outcome, killed, stderr } = lockInChild({ dir, pid: livePid(), waitMs, stallGuardUntil: waitMs - 1 });
    assert.equal(killed, false, `round ${round}: acquireLock did not return within 5 s with waitMs ${waitMs}`);
    assert.ok(outcome, `round ${round}: the child printed no outcome: ${stderr}`);
    assert.notEqual(outcome.result, "handle", `round ${round}: acquireLock got the lock past a guard it did not create`);
    // A second guard call is a second try, and fails below however late it is.
    const guardCalls = lockCalls(outcome).filter((c) => c.p.endsWith(`/${GUARD}`));
    if (guardCalls.length === 1 && guardCalls[0].t > waitMs) {
      overran += 1;
      assert.ok(overran <= 40, "the machine is too busy for this test: the held call woke up late 40 times");
      round -= 1;
      continue;
    }
    // The stalled try has 1 ms left to finish its own calls. Any sleep after
    // it ends at or past the deadline, so a lock or guard call later than
    // waitMs (counted from just before acquireLock was called) is a try that
    // started after the deadline.
    const late = lockCalls(outcome).filter((c) => c.t > waitMs);
    assert.equal(late.length, 0, `round ${round}: ${late.length} lock or guard calls started after waitMs (${waitMs} ms): ${fmtCalls(late)}`);
    assert.ok(fs.existsSync(path.join(dir, GUARD)), `round ${round}: the guard was removed by a runner that did not create it`);
  }
});

test("J1: with waitMs 0 acquireLock makes exactly one try (no lock or guard call after a pause) and returns null", () => {
  const dir = guardedLockDir();
  const { outcome, killed, stderr } = lockInChild({ dir, pid: livePid(), waitMs: 0 });
  assert.equal(killed, false, "acquireLock did not return within 5 s with waitMs 0");
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.equal(outcome.result, "null", `acquireLock with waitMs 0 and a guard next to the lock: ${outcome.result}`);
  const lc = lockCalls(outcome);
  const gaps = lc.slice(1).map((c, i) => c.t - lc[i].t);
  // One try is one burst of calls; a second try comes after a sleep.
  assert.ok(gaps.every((g) => g < 3), `a lock or guard call came after a pause (gaps ${gaps.map((g) => g.toFixed(1)).join(",")} ms): ${fmtCalls(lc)}`);
  const guardCreates = lc.filter((c) => c.p.endsWith(`/${GUARD}`) && /^(open|link|mkdir|writeFile|symlink|rename|copyFile)/.test(c.k));
  assert.ok(guardCreates.length <= 1, `the guard was tried ${guardCreates.length} times with waitMs 0: ${fmtCalls(guardCreates)}`);
});

test("J1 (DERIVED seam now/sleep): when sleeps overrun, no try starts after waitMs on the injected clock, and acquireLock returns null", () => {
  const dir = guardedLockDir();
  const waitMs = 2000;
  const { outcome, killed, stderr } = lockInChild({ dir, pid: livePid(), waitMs, clock: "fake", over: 650 });
  assert.equal(killed, false, "acquireLock did not return within 5 s on the injected clock (it reads now() but never moves past the deadline)");
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.ok(outcome.sleeps.length >= 1, `seam missing: acquireLock never called the sleep(ms) option (now() calls: ${outcome.nowCalls}; real time ${outcome.realMs.toFixed(0)} ms)`);
  assert.equal(outcome.result, "null", `acquireLock: ${outcome.result}`);
  const late = lockCalls(outcome).filter((c) => c.t > waitMs);
  assert.equal(late.length, 0, `${late.length} lock or guard calls at injected time past waitMs ${waitMs}: ${fmtCalls(late)}; sleeps at ${outcome.sleeps.map((s) => s.at).join(",")}`);
  const firstWake = outcome.sleeps[0].at + Number(outcome.sleeps[0].ms) + 650;
  if (firstWake < waitMs) {
    assert.ok(lockCalls(outcome).some((c) => c.t >= firstWake), "acquireLock stopped trying although time was left after its first sleep");
  }
});

test("J1 (DERIVED seam now/sleep): a single sleep that lands far past the deadline ends the wait with no further try", () => {
  const dir = guardedLockDir();
  const { outcome, killed, stderr } = lockInChild({ dir, pid: livePid(), waitMs: 2000, clock: "fake", over: 60000 });
  assert.equal(killed, false, "acquireLock did not return within 5 s on the injected clock");
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.ok(outcome.sleeps.length >= 1, `seam missing: acquireLock never called the sleep(ms) option (now() calls: ${outcome.nowCalls})`);
  assert.equal(outcome.sleeps.length, 1, `acquireLock slept ${outcome.sleeps.length} times after the deadline had passed`);
  assert.equal(outcome.result, "null", `acquireLock: ${outcome.result}`);
  const after1 = lockCalls(outcome).filter((c) => c.t > 0);
  assert.equal(after1.length, 0, `${after1.length} lock or guard calls after the sleep that passed the deadline: ${fmtCalls(after1)}`);
});

test("J1 (DERIVED seam now/sleep): with waitMs 0 and the injected clock, no lock or guard call follows a sleep", () => {
  const dir = guardedLockDir();
  const { outcome, killed, stderr } = lockInChild({ dir, pid: livePid(), waitMs: 0, clock: "fake", over: 5 });
  assert.equal(killed, false, "acquireLock did not return within 5 s with waitMs 0");
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.equal(outcome.result, "null", `acquireLock: ${outcome.result}`);
  const after1 = lockCalls(outcome).filter((c) => c.t > 0);
  assert.equal(after1.length, 0, `a second try after a sleep with waitMs 0: ${fmtCalls(after1)}`);
});

test("J1 (DERIVED seam now/sleep): with no contention, now() and sleep() options still give the lock at once", () => {
  const dir = makeOutside("sr-round8-lock-");
  const pid = livePid();
  const { outcome, killed, stderr } = lockInChild({ dir, pid, waitMs: 2000, clock: "fake" });
  assert.equal(killed, false, "acquireLock did not return within 5 s on an empty folder");
  assert.ok(outcome, `the child printed no outcome: ${stderr}`);
  assert.equal(outcome.result, "handle", `acquireLock on an empty folder: ${outcome.result} ${outcome.message ?? ""}`);
  assert.equal(outcome.sleeps.length, 0, "acquireLock slept although nothing held the lock");
});

// J2: read path spellings that contain an email

const EMAIL_DIR = "client/alex" + at + "example.org";

test("J2: redact() with read-dir 'client/alex@example.org' turns 'see client/alex@example.org/notes.md' into 'see <read-dir>/notes.md'", () => {
  const out = redact(`see ${EMAIL_DIR}/notes.md`, { ...OPTS, paths: [{ path: EMAIL_DIR, label: "<read-dir>" }] });
  assert.equal(out, "see <read-dir>/notes.md", `got: ${out.slice(0, 80)}`);
});

test("J2: redact() with read-file 'client/alex@example.org/notes.md' turns that path into <read-file> with no part left", () => {
  const out = redact(`see ${EMAIL_DIR}/notes.md for rules.`, { ...OPTS, paths: [{ path: `${EMAIL_DIR}/notes.md`, label: "<read-file>" }] });
  assert.equal(out, "see <read-file> for rules.", `got: ${out.slice(0, 80)}`);
});

test("J2 (DERIVED): an absolute read-dir spelling that holds an email is replaced whole too", () => {
  const abs = "/srv/specs/alex" + at + "example.org";
  const out = redact(`read ${abs}/notes.md`, { ...OPTS, paths: [{ path: abs, label: "<read-dir>" }] });
  assert.equal(out, "read <read-dir>/notes.md", `got: ${out.slice(0, 80)}`);
});

test("J2 (DERIVED): an email elsewhere in the same text still becomes <email>", () => {
  const other = "sam" + at + "example.org";
  const out = redact(`see ${EMAIL_DIR}/notes.md or ask ${other}`, { ...OPTS, paths: [{ path: EMAIL_DIR, label: "<read-dir>" }] });
  assert.ok(out.includes("<read-dir>/notes.md"), `the read-dir path was not replaced: ${out.slice(0, 100)}`);
  assert.ok(out.includes("<email>"), `the other address got no email marker: ${out.slice(0, 100)}`);
  for (const part of ["client", "alex", "sam", "example.org"]) assert.equal(out.includes(part), false, `'${part}' survived: ${out.slice(0, 100)}`);
});

test("J2 (DERIVED): with an email-named read-dir and the I3 read-dir 'example.org' together, both rules hold", () => {
  const out = redact(`Ask alex${at}example.org; see ${EMAIL_DIR}/notes.md and example.org/rules.md.`, {
    ...OPTS,
    terms: [at + "example.org"],
    paths: [
      { path: EMAIL_DIR, label: "<read-dir>" },
      { path: "example.org", label: "<read-dir>" },
    ],
  });
  assert.ok(out.includes("<read-dir>/notes.md"), `the email-named read-dir was not replaced: ${out.slice(0, 120)}`);
  assert.ok(out.includes("<read-dir>/rules.md"), `the I3 read-dir was not replaced: ${out.slice(0, 120)}`);
  assert.ok(out.includes("<email>") || out.includes("<private>"), `the standalone address got no marker: ${out.slice(0, 120)}`);
  for (const part of ["client", "alex", "example.org"]) assert.equal(out.includes(part), false, `'${part}' survived: ${out.slice(0, 120)}`);
});

function emailDirCwd() {
  const cwd = makeOutside("sr-round8-cwd-");
  fs.mkdirSync(path.join(cwd, EMAIL_DIR), { recursive: true });
  fs.writeFileSync(path.join(cwd, EMAIL_DIR, "notes.md"), "retry rules\n");
  return cwd;
}

for (const engine of ["claude", "codex"]) {
  for (const [flag, given, marker] of [
    ["--read-dir", EMAIL_DIR, "<read-dir>/notes.md"],
    ["--read-file", `${EMAIL_DIR}/notes.md`, "<read-file>"],
  ]) {
    test(`J2: the CLI with ${flag} ${given.replace(at, "@")} (relative) sends no part of the folder name or address to Sentry (${engine})`, async () => {
      const ctx = makeHome();
      const cwd = emailDirCwd();
      const mention = `${EMAIL_DIR}/notes.md`;
      const report = `## Findings\n\nNone. Checked ${mention}.\n`;
      const events = engine === "claude" ? [claudeInit(ctx), claudeText("msg_1", `Read ${mention}.`), claudeResult(report)] : [...codexStart, codexMessage(report), codexDone];
      const bin = writeFake(ctx, engine, [{ fixture: writeStream(ctx, "j2.jsonl", events), exitCode: 0 }]);
      const r = await runReview(ctx, { engine, arm: "plain", briefPath: writeBrief(ctx, `Rules: see ${mention} before changing retries.\n`), bin, cwd, extraArgs: [flag, given] });
      assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
      assert.ok(r.bodies.length > 0, "nothing was sent to Sentry");
      const all = sentAll(r);
      const leaks = ["client/", "alex", "example.org"].filter((p) => all.includes(p));
      assert.deepEqual(leaks, [], `reached Sentry: ${leaks.join(", ")}`);
      assert.ok(all.includes(marker), `the path did not become ${marker}`);
    });
  }
}

// J3: interrupted runs still reach Sentry

// A pass that opens a tool call and then waits 30 s, so a signal lands while
// review.run, the pass's invoke_agent span and a tool span are all open.
function slowClaudeStream(ctx, name = "j3-claude.jsonl", toolId = "toolu_r8") {
  return writeStream(ctx, name, [claudeInit(ctx), claudeToolUse("msg_r8_1", toolId, path.join(ctx.target, "src", "retry.js")), { __sleep: 30000 }, claudeToolResult(toolId), claudeText("msg_r8_2", "Done."), claudeResult(P1_REPORT)]);
}

function slowCodexStream(ctx) {
  const cmd = "/bin/zsh -lc 'cat src/retry.js'";
  return writeStream(ctx, "j3-codex.jsonl", [
    ...codexStart,
    { type: "item.started", item: { id: "item_r8", type: "command_execution", command: cmd, aggregated_output: "", exit_code: null, status: "in_progress" } },
    { __sleep: 30000 },
    { type: "item.completed", item: { id: "item_r8", type: "command_execution", command: cmd, aggregated_output: "const retry = true;\n", exit_code: 0, status: "completed" } },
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

// Starts a sibling run, waits until the runner has logged the open tool call,
// sends `sig` (and `second` after `secondAfterMs`, if given) and returns the
// result with tSig, the time the first signal was sent.
async function interruptedRun({ engine = "claude", sig, onSignal = "exit", graceMs = 300, sentry = "ok", second, secondAfterMs = 400, inPass = 1 }) {
  const ctx = makeHome();
  let steps;
  let marker;
  if (inPass === 2) {
    steps = [
      { fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 },
      { fixture: slowClaudeStream(ctx, "j3-claude-pass2.jsonl", "toolu_r8p2"), exitCode: 0 },
    ];
    marker = ["pass2.jsonl", "toolu_r8p2"];
  } else if (engine === "claude") {
    steps = [{ fixture: slowClaudeStream(ctx), exitCode: 0 }];
    marker = ["pass1.jsonl", "toolu_r8"];
  } else {
    steps = [{ fixture: slowCodexStream(ctx), exitCode: 0 }];
    marker = ["pass1.jsonl", "item_r8"];
  }
  const bin = writeFake(ctx, engine, steps, { onSignal, graceMs });
  const h = await startReview(ctx, { engine, arm: "sibling", briefPath: writeBrief(ctx), bin, sentry, killAfterMs: 20000 });
  const started = await waitFor(() => records(ctx, "start")[inPass - 1], 15000, `the fake reviewer to start pass ${inPass}`);
  fakes.set(started.pid, bin);
  await waitFor(() => logHas(ctx, ...marker), 10000, `the runner to log the open tool call in ${marker[0]}`);
  await new Promise((r) => setTimeout(r, 300));
  const tSig = Date.now();
  if (h.child.exitCode === null && h.child.signalCode === null) process.kill(h.child.pid, sig);
  if (second) {
    await new Promise((r) => setTimeout(r, secondAfterMs));
    if (h.child.exitCode === null && h.child.signalCode === null) process.kill(h.child.pid, second);
  }
  const r = await h.done;
  return { ctx, r, tSig, bin, fakePid: started.pid };
}

const exitOf = (r) => (r.code === null ? `signal ${r.signal}` : `exit ${r.code}`);

function assertExitCode(res, sig) {
  const { r } = res;
  assert.equal(r.timedOut, false, `the runner was still running 20 s after ${sig} and was killed`);
  assert.equal(r.code, 128 + SIGNO[sig], `${exitOf(r)} after ${sig}, expected ${128 + SIGNO[sig]}: ${errLine(r.stderr)}`);
}

function assertInterruptedSpan(res, kind, sig, pick = (list) => list[0]) {
  const { r } = res;
  assert.ok(r.bodies.length > 0, `nothing reached Sentry after ${sig} (${exitOf(r)})`);
  const list = r.spans.filter((s) => kindOf(s) === kind).sort((a, b) => a.start - b.start);
  const s = pick(list);
  assert.ok(s, `no ${kind} span reached Sentry after ${sig}; spans: ${r.spans.map(brief).join("; ").slice(0, 300)}`);
  assert.ok(isError(s), `the ${kind} span's status is ${s.status}, expected an error: ${brief(s)}`);
  assert.equal(s.data["review.interrupted"], sig, `review.interrupted on the ${kind} span: ${brief(s)}`);
}

function assertSummary(res, sig) {
  const { r, ctx } = res;
  assert.ok(r.summary, `summary.json missing after ${sig} (${exitOf(r)})`);
  assert.equal(r.summary.pass1?.interrupted, sig, `pass1 in summary.json: ${shortJson(r.summary.pass1)}`);
  assert.ok(r.summary.pass2 === undefined || r.summary.pass2 === null, `summary.json has a pass 2: ${shortJson(r.summary.pass2, 150)}`);
  assert.equal(records(ctx, "start").length, 1, "a second pass was started after the signal");
}

const interrupted = new Map();
function getInterrupted(sig) {
  if (!interrupted.has(sig)) interrupted.set(sig, interruptedRun({ sig }));
  return interrupted.get(sig);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`J3: on ${sig} mid-pass the runner exits ${128 + SIGNO[sig]}`, async () => {
    assertExitCode(await getInterrupted(sig), sig);
  });

  test(`J3: on ${sig} the review.run span reaches Sentry with error status and review.interrupted ${sig}`, async () => {
    assertInterruptedSpan(await getInterrupted(sig), "run", sig);
  });

  test(`J3: on ${sig} the pass's invoke_agent span reaches Sentry with error status and review.interrupted ${sig}`, async () => {
    assertInterruptedSpan(await getInterrupted(sig), "agent", sig);
  });

  test(`J3: on ${sig} the open tool span reaches Sentry with error status and review.interrupted ${sig}`, async () => {
    assertInterruptedSpan(await getInterrupted(sig), "tool", sig);
  });

  test(`J3: on ${sig} summary.json marks pass 1 "interrupted": "${sig}" and has no pass 2`, async () => {
    assertSummary(await getInterrupted(sig), sig);
  });

  test(`J3: on ${sig} the whole stop ends within about 8 s of the signal, with the reviewer stopped and the lock removed`, async () => {
    const res = await getInterrupted(sig);
    const elapsed = res.r.tEnd - res.tSig;
    assert.ok(elapsed < 8000, `the runner exited ${elapsed} ms after ${sig}`);
    assert.ok(signalsSeen(res.ctx).some((e) => e.signal === sig), `the reviewer never received ${sig}`);
    assert.equal(stillOurFake(res.fakePid, res.bin), false, "the reviewer is still running after the runner exited");
    assert.equal(fs.existsSync(res.ctx.lock), false, "review.lock is still there after the runner exited");
  });
}

test("J3 (DERIVED): on SIGTERM during a Codex pass with an open command, the agent and tool spans reach Sentry marked interrupted and summary.json says so", async () => {
  const res = await interruptedRun({ engine: "codex", sig: "SIGTERM" });
  assertExitCode(res, "SIGTERM");
  assertInterruptedSpan(res, "run", "SIGTERM");
  assertInterruptedSpan(res, "agent", "SIGTERM");
  assertInterruptedSpan(res, "tool", "SIGTERM");
  assertSummary(res, "SIGTERM");
});

test("J3: a reviewer that ignores SIGTERM is killed after 5 s and the spans still reach Sentry, all within about 8 s", async () => {
  const res = await interruptedRun({ sig: "SIGTERM", onSignal: "ignore" });
  const elapsed = res.r.tEnd - res.tSig;
  assertExitCode(res, "SIGTERM");
  assert.ok(elapsed < 8000, `the runner exited ${elapsed} ms after SIGTERM`);
  assert.equal(records(res.ctx, "end").length, 0, "setup: the reviewer reached its end, so it was never killed");
  assertInterruptedSpan(res, "agent", "SIGTERM");
  assertInterruptedSpan(res, "run", "SIGTERM");
  assertSummary(res, "SIGTERM");
});

test("J3: a second SIGINT kills a reviewer that ignores the first at once, and the spans still reach Sentry", async () => {
  const res = await interruptedRun({ sig: "SIGINT", onSignal: "ignore", second: "SIGINT", secondAfterMs: 400 });
  const elapsed = res.r.tEnd - res.tSig;
  assertExitCode(res, "SIGINT");
  // Well under the 5 s SIGKILL timer: the second signal ended the reviewer.
  assert.ok(elapsed < 4000, `the runner exited ${elapsed} ms after the first SIGINT (a second signal should kill the reviewer at once)`);
  assertInterruptedSpan(res, "agent", "SIGINT");
  assertSummary(res, "SIGINT");
});

test("J3 (DERIVED): with a Sentry that never answers, the flush gives up after about 2 s and the runner still exits 130", async () => {
  const res = await interruptedRun({ sig: "SIGINT", graceMs: 0, sentry: "hang" });
  assertExitCode(res, "SIGINT");
  const exit = records(res.ctx, "exit")[0];
  assert.ok(exit, "setup: the fake recorded no exit");
  const afterReviewer = res.r.tEnd - exit.t;
  assert.ok(afterReviewer < 3500, `the runner exited ${afterReviewer} ms after the reviewer did (flush bound 2 s)`);
  assert.ok(res.r.spans.some((s) => s.data["review.interrupted"] === "SIGINT"), `no interrupted span was even sent; requests: ${res.r.bodies.length}`);
  assertSummary(res, "SIGINT");
});

test("J3 (DERIVED): with no Sentry configured, an interrupted run skips the flush, writes summary.json and exits 130 soon after the reviewer", async () => {
  const res = await interruptedRun({ sig: "SIGINT", graceMs: 0, sentry: "none" });
  assertExitCode(res, "SIGINT");
  const exit = records(res.ctx, "exit")[0];
  assert.ok(exit, "setup: the fake recorded no exit");
  const afterReviewer = res.r.tEnd - exit.t;
  assert.ok(afterReviewer < 1500, `the runner exited ${afterReviewer} ms after the reviewer did with no Sentry configured`);
  assertSummary(res, "SIGINT");
});

test("J3 (DERIVED): SIGTERM during pass 2 marks pass 2 interrupted, keeps pass 1 as it ended, and sends both agent spans", async () => {
  const res = await interruptedRun({ sig: "SIGTERM", inPass: 2 });
  assertExitCode(res, "SIGTERM");
  const { r } = res;
  assert.ok(r.summary, "summary.json missing");
  assert.equal(r.summary.pass2?.interrupted, "SIGTERM", `pass2 in summary.json: ${shortJson(r.summary.pass2)}`);
  assert.ok(!r.summary.pass1?.interrupted, `pass 1 is marked interrupted: ${shortJson(r.summary.pass1)}`);
  assert.equal(r.summary.pass1?.serious, 1, `pass 1 lost its result: ${shortJson(r.summary.pass1)}`);
  assertInterruptedSpan(res, "agent", "SIGTERM", (list) => list[1]);
  const first = r.spans.filter((s) => kindOf(s) === "agent").sort((a, b) => a.start - b.start)[0];
  assert.ok(first && !isError(first) && first.data["review.interrupted"] === undefined, `pass 1's agent span: ${first ? brief(first) : "missing"}`);
});
