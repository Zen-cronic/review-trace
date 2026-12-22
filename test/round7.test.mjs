// Acceptance tests for fix list round 7, items I1 to I4
// (BUILD_NOTES/fix-list-round7.md; I5 lives in round6.test.mjs). Black-box: the
// runner is driven through its CLI and env with a fake codex/claude binary
// (test/fixtures/round7/fake-cli.mjs) and a local stand-in for Sentry on
// 127.0.0.1; acquireLock() and redact() are called through their exports.
// Signals go only to processes this file spawned: runners, node sleepers, and
// the fakes' `/bin/sleep` grandchildren after `ps` shows the pid still runs it.
// Temp folders live under os.tmpdir(). Emails are built by concatenation.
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
const FAKE_CLI = path.join(HERE, "fixtures", "round7", "fake-cli.mjs");
const SID = "6a1d3b8f-7777-4333-8444-555566667777";
const TID = "01a29b7b-0000-7000-8000-00000000c0de";
const CODEX_MODEL = "gpt-test-model";
const OPTS = { home: "/home/dev", user: "dev", terms: [] };
const GUARD = "review.lock.guard";
const GRANDCHILD_SECONDS = 47;

// Cleanup bookkeeping
const children = new Set();
const grandchildren = new Set();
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

// Kills a fake's grandchild only while `pid` still runs our `/bin/sleep 47`.
function killGrandchild(pid) {
  if (!isAlive(pid)) return;
  let cmd = "";
  try {
    cmd = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  } catch {
    return;
  }
  if (cmd.includes(`sleep ${GRANDCHILD_SECONDS}`)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  grandchildren.delete(pid);
}

after(() => {
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {}
    }
  }
  for (const pid of [...grandchildren]) killGrandchild(pid);
  for (const s of servers) s.close();
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

// Fake Sentry (copied from round6.test.mjs)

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

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round7-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "client.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  const out = path.join(home, "runs", "r1");
  return { home, target, out, lock: path.join(out, "review.lock"), guard: path.join(out, GUARD), record: path.join(home, "calls.jsonl"), signalLog: path.join(home, "signals.jsonl") };
}

function makeOutside(prefix = "sr-round7-outside-") {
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
const records = (ctx, event) => readJsonl(ctx.record).filter((c) => c.event === event);

// Starts the runner and waits for its `exit` (not `close`: a fake's grandchild
// may hold a pipe the runner shares). `fileLimitKb` runs it under `ulimit -f`
// so event-log writes past that size fail with EFBIG. `killAfterMs` bounds a
// hung run; the result then has `timedOut: true`.
async function runReview(ctx, { engine, arm = "plain", run = "T1", briefPath, bin, out = ctx.out, cwd = WT, extraArgs = [], fileLimitKb, killAfterMs = 30000 }) {
  const sentry = await startSentry();
  const args = [REVIEW, "--engine", engine, "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", out];
  if (engine === "codex") args.push("--model", CODEX_MODEL);
  args.push(...extraArgs);
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ctx.home, SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "test" };
  if (engine === "claude") env.CLAUDE_BIN = bin;
  else env.CODEX_BIN = bin;
  const child = fileLimitKb
    ? spawn("/bin/sh", ["-c", `ulimit -f ${fileLimitKb}; exec "$0" "$@"`, process.execPath, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  const t0 = Date.now();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  let timedOut = false;
  const [code, signal] = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, killAfterMs);
    child.on("exit", (c, sig) => {
      clearTimeout(timer);
      resolve([c ?? (sig ? 128 : 1), sig]);
    });
  });
  const tEnd = Date.now();
  children.delete(child);
  for (const g of records(ctx, "grandchild")) grandchildren.add(g.gpid);
  await new Promise((r) => setTimeout(r, 150));
  child.stdout.destroy();
  child.stderr.destroy();
  await sentry.close();
  let summary = null;
  try {
    summary = JSON.parse(fs.readFileSync(path.join(path.resolve(cwd, out), "summary.json"), "utf8"));
  } catch {}
  return { code, signal, timedOut, t0, tEnd, pid: child.pid, stdout, stderr, bodies: sentry.bodies, summary };
}

const tail = (s) => String(s).slice(-300);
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

const claudeUsage = { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 };
const claudeInit = (ctx) => ({ type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target });
const claudeText = (id, text) => ({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], usage: claudeUsage }, session_id: SID });
const claudeResult = (report = "## Findings\n\nNone.\n") => ({ type: "result", subtype: "success", is_error: false, session_id: SID, result: report, total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } });
const codexStart = [{ type: "thread.started", thread_id: TID }, { type: "turn.started" }];
const codexMessage = (text) => ({ type: "item.completed", item: { id: "item_msg", type: "agent_message", text } });
const codexDone = { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } };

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

// The lock format, learned once from a real run (its pid swapped for a marker),
// so a stale lock matches what the runner itself writes.
let lockTemplate = null;
async function staleLockText() {
  if (!lockTemplate) {
    const ctx = makeHome();
    const fx = writeStream(ctx, "template.jsonl", [claudeInit(ctx), { __sleep: 800 }, claudeResult()]);
    const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
    const r = await runReview(ctx, { engine: "claude", briefPath: writeBrief(ctx), bin });
    assert.equal(r.code, 0, `setup: the template run failed: exit ${r.code}: ${errLine(r.stderr)}`);
    const seen = records(ctx, "start")[0]?.lock;
    assert.ok(seen && seen.includes(String(r.pid)), `setup: review.lock did not hold the runner pid: ${JSON.stringify(String(seen).slice(0, 80))}`);
    lockTemplate = seen.split(String(r.pid)).join("@PID@");
  }
  return lockTemplate.split("@PID@").join(String(deadPid()));
}

// A guard left behind long ago: its mtime is set two minutes back, well past
// the 30 s expiry that round 6 used.
function writeOldGuard(guardPath, content) {
  fs.writeFileSync(guardPath, content);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(guardPath, old, old);
}

// Lock seam (see round6.test.mjs): acquireLock(dir, { fs, pid, waitMs }) from
// lib/lock.mjs, synchronous, every filesystem call through `fs`, returns
// { release() } or null when the lock is held.

async function lockSeam() {
  try {
    const m = await import("../lib/lock.mjs");
    if (typeof m.acquireLock === "function") return m.acquireLock;
  } catch {}
  assert.fail("seam missing: no acquireLock(dir, { fs, pid, waitMs }) export in lib/lock.mjs");
}

const lockOf = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, "review.lock"), "utf8");
  } catch {
    return null;
  }
};
const guardOf = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, GUARD), "utf8");
  } catch {
    return null;
  }
};
const holds = (dir, pid) => new RegExp(`(^|\\D)${pid}(\\D|$)`).test(lockOf(dir) ?? "");

// Runs acquireLock in a separate node process, so a version that spins forever
// cannot hang this file. `eio` names which path's inspection throws EIO
// ("guard" or "lock"): every stat, lstat, read, readlink, realpath and access
// call on that path throws, while open, write and unlink stay real.
function acquireInChild({ dir, pid, waitMs, eio, timeoutMs = 3000 }) {
  const script = `
    import fs from "node:fs";
    const { acquireLock } = await import(${JSON.stringify(pathToFileURL(LOCK_MODULE).href)});
    const target = ${JSON.stringify(eio === "guard" ? GUARD : "review.lock")};
    const inspect = /^(l?stat|readFile|readlink|realpath|access)(Sync)?$/;
    let calls = 0;
    const isTarget = (p) => typeof p === "string" && p.endsWith("/" + target);
    const double = new Proxy(fs, {
      get(t, k) {
        const v = t[k];
        if (typeof v !== "function") return v;
        return (...args) => {
          calls += 1;
          if (typeof k === "string" && inspect.test(k) && (isTarget(args[0]) || (args[0] instanceof URL && isTarget(args[0].pathname)))) {
            const e = new Error("EIO: i/o error, " + k + " '" + args[0] + "'");
            e.code = "EIO";
            e.errno = -5;
            e.syscall = k.replace(/Sync$/, "");
            throw e;
          }
          return v.apply(t, args);
        };
      },
    });
    const t0 = Date.now();
    let outcome;
    try {
      const h = acquireLock(${JSON.stringify(dir)}, { fs: double, pid: ${pid}, waitMs: ${waitMs} });
      outcome = { result: h ? "handle" : "null", ms: Date.now() - t0, calls };
      if (h) { try { h.release(); } catch {} }
    } catch (e) {
      outcome = { result: "threw", code: e && e.code, ms: Date.now() - t0, calls };
    }
    process.stdout.write(JSON.stringify(outcome));
  `;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
  const wall = Date.now() - t0;
  let outcome = null;
  try {
    outcome = JSON.parse(r.stdout);
  } catch {}
  return { outcome, wall, killed: r.signal === "SIGKILL", stderr: String(r.stderr || "").slice(0, 300) };
}

// I1: no automatic guard recovery

for (const [label, content] of [["a dead pid", null], ["no pid (empty)", ""]]) {
  test(`I1: an old review.lock.guard holding ${label}, with a stale lock, makes acquireLock return null after about waitMs and stays in place`, async () => {
    const acquireLock = await lockSeam();
    const dir = makeOutside("sr-round7-lock-");
    const lockText = `${deadPid()}\n`;
    fs.writeFileSync(path.join(dir, "review.lock"), lockText);
    const guardText = content ?? `${deadPid()}\n`;
    writeOldGuard(path.join(dir, GUARD), guardText);
    const waitMs = 300;
    const t0 = Date.now();
    const h = acquireLock(dir, { pid: livePid(), waitMs });
    const ms = Date.now() - t0;
    if (h) h.release();
    assert.equal(h, null, `acquireLock got the lock past a guard it did not create (guard after: ${JSON.stringify(String(guardOf(dir)).slice(0, 40))})`);
    assert.ok(ms >= waitMs - 50, `acquireLock gave up after ${ms} ms without waiting about waitMs (${waitMs} ms) for the guard`);
    assert.ok(ms < waitMs + 1500, `acquireLock took ${ms} ms with waitMs ${waitMs}`);
    assert.equal(guardOf(dir), guardText, "the guard was removed or changed by a runner that did not create it");
    assert.equal(lockOf(dir), lockText, "the stale lock was removed or changed although the guard was never taken");
  });
}

test("I1: an old review.lock.guard with a dead pid and no review.lock does not block: acquireLock takes the lock and leaves the guard untouched", async () => {
  const acquireLock = await lockSeam();
  const dir = makeOutside("sr-round7-lock-");
  const guardText = `${deadPid()}\n`;
  writeOldGuard(path.join(dir, GUARD), guardText);
  const pid = livePid();
  const h = acquireLock(dir, { pid, waitMs: 300 });
  assert.ok(h, "acquireLock returned null although no review.lock existed (a lone guard must not block creating the lock)");
  assert.ok(holds(dir, pid), `review.lock was not created with the holder's pid: ${JSON.stringify(String(lockOf(dir)).slice(0, 40))}`);
  assert.equal(guardOf(dir), guardText, "acquireLock removed or changed a guard it did not create");
  try {
    h.release();
  } catch {}
  assert.equal(guardOf(dir), guardText, "release() removed or changed a guard it did not create");
});

test("I1 (DERIVED): release() never removes an old review.lock.guard it did not create", async () => {
  const acquireLock = await lockSeam();
  const dir = makeOutside("sr-round7-lock-");
  const pid = livePid();
  const h = acquireLock(dir, { pid, waitMs: 300 });
  assert.ok(h, "setup: acquireLock on an empty folder returned null");
  const guardText = `${deadPid()}\n`;
  writeOldGuard(path.join(dir, GUARD), guardText);
  try {
    h.release();
  } catch {}
  assert.equal(guardOf(dir), guardText, "release() removed or changed a guard it did not create");
});

test("I1 (DERIVED): a guard its owner removes during the wait lets acquireLock take the stale lock", async () => {
  const acquireLock = await lockSeam();
  const dir = makeOutside("sr-round7-lock-");
  fs.writeFileSync(path.join(dir, "review.lock"), `${deadPid()}\n`);
  writeOldGuard(path.join(dir, GUARD), `${livePid()}\n`);
  const pid = livePid();
  let n = 0;
  const hooked = new Proxy(fs, {
    get(t, k) {
      const v = t[k];
      if (typeof v !== "function") return v;
      return (...args) => {
        const r = v.apply(t, args);
        n += 1;
        // The guard's owner finishes its removal after our third call.
        if (n === 3) fs.rmSync(path.join(dir, GUARD), { force: true });
        return r;
      };
    },
  });
  const h = acquireLock(dir, { fs: hooked, pid, waitMs: 2000 });
  assert.ok(h, `acquireLock returned null although the guard went away inside waitMs (fs calls: ${n})`);
  assert.ok(holds(dir, pid), `review.lock does not hold the new holder's pid: ${JSON.stringify(String(lockOf(dir)).slice(0, 40))}`);
  h.release();
  assert.equal(lockOf(dir), null, "release left review.lock behind");
});

for (const [label, content] of [["a dead pid", null], ["no pid (empty)", ""]]) {
  test(`I1: the CLI with a stale lock and an old review.lock.guard holding ${label} exits 3, names review.lock.guard and says to remove it by hand, and leaves both files`, async () => {
    const ctx = makeHome();
    fs.mkdirSync(ctx.out, { recursive: true });
    const lockText = await staleLockText();
    fs.writeFileSync(ctx.lock, lockText);
    const guardText = content ?? `${deadPid()}\n`;
    writeOldGuard(ctx.guard, guardText);
    const fx = writeStream(ctx, "i1.jsonl", [claudeInit(ctx), claudeResult()]);
    const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
    const r = await runReview(ctx, { engine: "claude", briefPath: writeBrief(ctx), bin, killAfterMs: 15000 });
    assert.equal(r.timedOut, false, "the runner hung on the guard and was killed after 15 s");
    assert.equal(r.code, 3, `exit ${r.code}, expected 3: ${errLine(r.stderr)}`);
    assert.ok(r.tEnd - r.t0 < 8000, `the runner took ${r.tEnd - r.t0} ms to give up on the guard`);
    assert.ok(r.stderr.includes(GUARD), `stderr does not name review.lock.guard: ${tail(r.stderr)}`);
    assert.match(r.stderr, /remove/i, `stderr does not say to remove the guard by hand: ${tail(r.stderr)}`);
    assert.equal(records(ctx, "start").length, 0, "the reviewer ran");
    assert.equal(r.bodies.length, 0, `sent ${r.bodies.length} requests to Sentry`);
    assert.equal(fs.existsSync(ctx.guard) ? fs.readFileSync(ctx.guard, "utf8") : null, guardText, "the guard was removed or changed");
    assert.equal(fs.existsSync(ctx.lock) ? fs.readFileSync(ctx.lock, "utf8") : null, lockText, "the stale lock was removed or changed without the guard");
  });
}

// I2: every retry honours the waitMs deadline, also when inspection fails

for (const which of ["guard", "lock"]) {
  test(`I2: an EIO on every inspection of the ${which === "guard" ? "guard" : "lock"} ends acquireLock (null or a throw) within waitMs plus a margin, without spinning`, () => {
    const dir = makeOutside("sr-round7-eio-");
    fs.writeFileSync(path.join(dir, "review.lock"), `${deadPid()}\n`);
    if (which === "guard") writeOldGuard(path.join(dir, GUARD), `${deadPid()}\n`);
    const waitMs = 300;
    const { outcome, wall, killed, stderr } = acquireInChild({ dir, pid: livePid(), waitMs, eio: which });
    assert.equal(killed, false, `acquireLock did not return within 3 s with waitMs ${waitMs} (it spins on the ${which} EIO)`);
    assert.ok(outcome, `the child printed no outcome: ${stderr}`);
    assert.notEqual(outcome.result, "handle", `acquireLock got the lock although the ${which} could not be inspected`);
    assert.ok(outcome.ms < waitMs + 1500, `acquireLock took ${outcome.ms} ms with waitMs ${waitMs} (wall ${wall} ms)`);
    assert.ok(outcome.calls < 2000, `acquireLock made ${outcome.calls} fs calls in ${outcome.ms} ms; it retries without sleeping`);
    if (which === "guard") assert.ok(fs.existsSync(path.join(dir, GUARD)), "the guard that could not be inspected was removed");
  });
}

// I3: read-path spellings never split an email

const at = "@";

test("I3: redact() with read-dir 'example.org' and the term '@example.org' leaves no part of alex@example.org", () => {
  const out = redact("Ask alex" + at + "example.org today.", { ...OPTS, terms: [at + "example.org"], paths: [{ path: "example.org", label: "<read-dir>" }] });
  assert.ok(out.includes("<email>") || out.includes("<private>"), `no email or private marker: ${out.slice(0, 80)}`);
  assert.equal(out.includes("alex"), false, `the local part survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `the domain survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("<read-dir>"), false, `the address was split by the read-dir marker: ${out.slice(0, 80)}`);
});

test("I3: redact() with read-dir 'example.org' still turns a standalone example.org/notes.md into the read-dir marker", () => {
  const out = redact("See example.org/notes.md for rules.", { ...OPTS, terms: [at + "example.org"], paths: [{ path: "example.org", label: "<read-dir>" }] });
  assert.ok(out.includes("<read-dir>/notes.md"), `the read-dir path was not replaced: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `the read-dir path survived: ${out.slice(0, 80)}`);
});

test("I3 (DERIVED): redact() with read-dir 'example.org' and no terms makes alex@example.org an email marker, not alex@<read-dir>", () => {
  const out = redact("Ask alex" + at + "example.org and read example.org/notes.md.", { ...OPTS, paths: [{ path: "example.org", label: "<read-dir>" }] });
  assert.ok(out.includes("<email>"), `no email marker: ${out.slice(0, 100)}`);
  assert.equal(out.includes("alex"), false, `the local part survived: ${out.slice(0, 100)}`);
  assert.ok(out.includes("<read-dir>/notes.md"), `the read-dir path was not replaced: ${out.slice(0, 100)}`);
  assert.equal(out.includes("example.org"), false, `the domain or read-dir path survived: ${out.slice(0, 100)}`);
});

test("I3 (DERIVED): redact() with read-dir './example.org' (normalizes to example.org) leaves no part of alex@example.org", () => {
  const out = redact("Ask alex" + at + "example.org today.", { ...OPTS, paths: [{ path: "./example.org", label: "<read-dir>" }, { path: "example.org", label: "<read-dir>" }] });
  assert.equal(out.includes("alex"), false, `the local part survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `the domain survived: ${out.slice(0, 80)}`);
});

for (const engine of ["claude", "codex"]) {
  test(`I3: the CLI with --read-dir example.org (relative), private term '@example.org' and alex@example.org in the brief sends no part of the address (${engine})`, async () => {
    const ctx = makeHome();
    const cwd = makeOutside("sr-round7-cwd-");
    fs.mkdirSync(path.join(cwd, "example.org"));
    fs.writeFileSync(path.join(cwd, "example.org", "notes.md"), "retry rules\n");
    fs.mkdirSync(path.join(ctx.home, ".config", "agent-harness"), { recursive: true });
    fs.writeFileSync(path.join(ctx.home, ".config", "agent-harness", "private-terms.txt"), at + "example.org\n");
    const report = "## Findings\n\nNone. Checked example.org/notes.md.\n";
    const events = engine === "claude" ? [claudeInit(ctx), claudeText("msg_1", "Read example.org/notes.md."), claudeResult(report)] : [...codexStart, codexMessage(report), codexDone];
    const bin = writeFake(ctx, engine, [{ fixture: writeStream(ctx, "i3.jsonl", events), exitCode: 0 }]);
    const brief = writeBrief(ctx, "Ask alex" + at + "example.org before changing example.org/notes.md.\n");
    const r = await runReview(ctx, { engine, briefPath: brief, bin, cwd, extraArgs: ["--read-dir", "example.org"] });
    assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
    assert.ok(r.bodies.length > 0, "nothing was sent to Sentry");
    const all = sentAll(r);
    assert.equal(all.includes("alex"), false, "the address's local part reached Sentry");
    assert.equal(all.includes("example.org"), false, "the domain or the read-dir path reached Sentry");
    assert.ok(all.includes("<read-dir>/notes.md"), "the standalone example.org/notes.md did not become the read-dir marker");
  });
}

// I4: the pass settles once the reviewer exits, even when a descendant holds a pipe

// `route`: "own" (ignores SIGTERM, ends after its burst), "sigterm" (exits on
// SIGTERM) or "sigkill" (ignores SIGTERM and sleeps on, so only SIGKILL ends it).
async function inheritedPipeRun(engine, route, stdio = "stdout") {
  const ctx = makeHome();
  const burst = { __burst: { lines: 96, kb: 64 } };
  const spawnLine = { __spawn: { stdio, seconds: GRANDCHILD_SECONDS } };
  const middle = route === "sigkill" ? [burst, { __sleep: 30000 }] : [burst];
  const events = engine === "claude" ? [claudeInit(ctx), spawnLine, ...middle, claudeResult()] : [...codexStart, spawnLine, ...middle, codexMessage("## Findings\n\nNone.\n"), codexDone];
  const fx = writeStream(ctx, "i4.jsonl", events);
  const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }], { onSignal: route === "sigterm" ? "exit" : "ignore" });
  // 64 blocks is far below one 64 KiB event, so the event log fails at once.
  const r = await runReview(ctx, { engine, briefPath: writeBrief(ctx), bin, fileLimitKb: 64, killAfterMs: 15000 });
  const start = records(ctx, "start")[0];
  const g = records(ctx, "grandchild")[0];
  const exit = records(ctx, "exit")[0];
  const gAlive = g ? isAlive(g.gpid) : false;
  if (g) killGrandchild(g.gpid);
  assert.ok(start, `setup: the fake reviewer never started (exit ${r.code}: ${errLine(r.stderr)})`);
  assert.ok(g, "setup: the fake reviewer did not start its grandchild");
  return { ctx, r, start, g, exit, gAlive };
}

function assertSettled({ ctx, r, start, exit, gAlive }, route, boundMs) {
  const fakeAlive = isAlive(start.pid);
  assert.equal(r.timedOut, false, `the run hung for 15 s after the event log failed (reviewer running: ${fakeAlive}; grandchild holding the pipe running: ${gAlive}; signals: ${readJsonl(ctx.signalLog).map((s) => s.signal).join(",") || "none"})`);
  const elapsed = r.tEnd - start.t;
  assert.ok(elapsed < boundMs, `the run took ${elapsed} ms after the reviewer started (bound ${boundMs} ms)`);
  if (exit) assert.ok(r.tEnd - exit.t < 2500, `the run ended ${r.tEnd - exit.t} ms after the reviewer exited (${route})`);
  assert.notEqual(r.code, 0, "the run exited 0 although the event log failed");
  assert.ok(r.summary && summaryErrors(r.summary).length >= 1, `no error in summary.json: ${JSON.stringify(r.summary).slice(0, 200)}`);
  assert.equal(fakeAlive, false, "the reviewer is still running after the run ended");
}

for (const engine of ["claude", "codex"]) {
  test(`I4: a ${engine} reviewer that exits on SIGTERM after the event log fails, with a grandchild holding its stdout, ends as a failed pass within about 1 s of its exit`, async () => {
    const res = await inheritedPipeRun(engine, "sigterm");
    assert.ok(res.exit, "setup: the fake recorded no exit");
    assertSettled(res, "SIGTERM", 6000);
  });

  test(`I4: a ${engine} reviewer that ends on its own after the event log fails, with a grandchild holding its stdout, ends as a failed pass within about 1 s of its exit`, async () => {
    const res = await inheritedPipeRun(engine, "own");
    assert.ok(res.exit, "setup: the fake recorded no exit");
    assertSettled(res, "own exit", 6000);
  });

  test(`I4: a ${engine} reviewer that ignores SIGTERM after the event log fails, with a grandchild holding its stdout, is killed and the pass fails within 8 s`, async () => {
    const res = await inheritedPipeRun(engine, "sigkill");
    assert.equal(records(res.ctx, "end").length, 0, "the reviewer reached its end, so SIGKILL was never needed");
    assertSettled(res, "SIGKILL", 8000);
  });
}

test("I4 (DERIVED): a claude reviewer that exits on SIGTERM, with a grandchild holding its stderr, ends as a failed pass within about 1 s of its exit", async () => {
  const res = await inheritedPipeRun("claude", "sigterm", "stderr");
  assert.ok(res.exit, "setup: the fake recorded no exit");
  assertSettled(res, "SIGTERM, stderr held", 6000);
});
