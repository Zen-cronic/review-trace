// Acceptance tests for fix list round 6, items H1 to H6 and the two decisions
// (BUILD_NOTES/fix-list-round6.md). Black-box: the runner is driven through its
// CLI and env with a fake codex/claude binary (test/fixtures/round6/fake-cli.mjs)
// and a local stand-in for Sentry on 127.0.0.1; redact() is called through its
// export. Signals go only to runner processes this file spawned, and to fake
// reviewers only after `ps` shows the pid still runs this file's fake.
// Temp folders live under os.tmpdir(). Emails are built by concatenation.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redact } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "round6", "fake-cli.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const SID = "6a1d3b8f-2222-4333-8444-555566667777";
const TID = "01a29b7b-0000-7000-8000-00000000beef";
const CODEX_MODEL = "gpt-test-model";
const OPTS = { home: "/home/dev", user: "dev", terms: [] };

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
  for (const s of servers) s.close();
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

// Fake Sentry (copied from round5.test.mjs)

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
  JSON.parse(readLine() || "{}");
  const items = [];
  while (pos < buf.length) {
    const h = readLine();
    if (!h.trim()) continue;
    const ih = JSON.parse(h);
    let payload;
    if (typeof ih.length === "number") {
      payload = buf.subarray(pos, pos + ih.length).toString("utf8");
      pos += ih.length + 1;
    } else payload = readLine();
    let parsed = payload;
    try {
      parsed = JSON.parse(payload);
    } catch {}
    items.push({ header: ih, payload: parsed });
  }
  return items;
}

function spansFrom(bodies) {
  const spans = [];
  for (const { buf } of bodies) {
    let items;
    try {
      items = parseEnvelope(buf);
    } catch {
      continue;
    }
    for (const it of items) {
      const p = it.payload;
      if (!p || typeof p !== "object") continue;
      if (it.header.type === "transaction") {
        const tr = p.contexts?.trace || {};
        spans.push({ op: tr.op, status: tr.status, data: { ...(tr.data || {}) } });
        for (const s of p.spans || []) spans.push({ op: s.op, status: s.status, data: { ...(s.data || {}) } });
      } else if (it.header.type === "span") {
        for (const s of Array.isArray(p.items) ? p.items : [p]) {
          const data = {};
          for (const [k, v] of Object.entries(s.attributes || {})) data[k] = v && typeof v === "object" && "value" in v ? v.value : v;
          spans.push({ op: s.op ?? data["sentry.op"], status: s.status, data });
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
  if (op.startsWith("gen_ai.execute_tool") || opName === "execute_tool") return "tool";
  return "other";
};

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round6-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "client.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  const out = path.join(home, "runs", "r1");
  return { home, target, out, lock: path.join(out, "review.lock"), record: path.join(home, "calls.jsonl"), signalLog: path.join(home, "signals.jsonl") };
}

function makeOutside(prefix = "sr-round6-outside-") {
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

// Starts the runner and returns { child, fakeBin, done }. `fileLimitKb` runs it
// under `ulimit -f` so event-log writes past that size fail with EFBIG.
// `killAfterMs` bounds a hung run; the result then has `timedOut: true`.
async function startReview(ctx, { engine, arm = "plain", run = "T1", briefPath, bin, out = ctx.out, cwd = WT, extraArgs = [], fileLimitKb, killAfterMs = 30000 }) {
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
  const done = (async () => {
    let timedOut = false;
    const [code, signal] = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, killAfterMs);
      child.on("close", (c, sig) => {
        clearTimeout(timer);
        resolve([c ?? (sig ? 128 : 1), sig]);
      });
    });
    const tEnd = Date.now();
    children.delete(child);
    // The runner has exited. Its fakes are dropped from the kill list once
    // they have exited too; a fake that still runs is ours until it exits.
    for (const c of records(ctx, "start")) {
      if (c.ppid !== child.pid) continue;
      if (stillOurFake(c.pid, bin)) fakes.set(c.pid, bin);
      else fakes.delete(c.pid);
    }
    await new Promise((r) => setTimeout(r, 150));
    await sentry.close();
    const summaryPath = path.join(path.resolve(cwd, out), "summary.json");
    let summary = null;
    try {
      summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    } catch {}
    return { code, signal, timedOut, t0, tEnd, pid: child.pid, stdout, stderr, bodies: sentry.bodies, spans: spansFrom(sentry.bodies), summary };
  })();
  return { child, done };
}

const runReview = async (ctx, opts) => (await startReview(ctx, opts)).done;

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

// H1 and H2: the lock stays exclusive when runners race over a stale lock

// Starts `n` runners on one --out at the same moment. Each fake reviewer sleeps
// `holdMs`, long enough that every runner checks the lock while one holds it.
async function raceRound(n, holdMs) {
  const ctx = makeHome();
  fs.mkdirSync(ctx.out, { recursive: true });
  fs.writeFileSync(ctx.lock, await staleLockText());
  const fx = writeStream(ctx, "hold.jsonl", [claudeInit(ctx), { __sleep: holdMs }, claudeResult()]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const brief = writeBrief(ctx);
  const handles = await Promise.all(Array.from({ length: n }, (_, i) => startReview(ctx, { engine: "claude", run: `R${i}`, briefPath: brief, bin, killAfterMs: 20000 })));
  const results = await Promise.all(handles.map((h) => h.done));
  return { ctx, results, starts: records(ctx, "start"), ends: records(ctx, "end") };
}

function assertExclusive({ ctx, results, starts, ends }, label) {
  const codes = results.map((r) => r.code).sort();
  const winners = results.filter((r) => r.code === 0);
  assert.equal(starts.length, 1, `${label}: ${starts.length} reviewers ran on one --out (exit codes ${codes.join(",")})`);
  assert.equal(winners.length, 1, `${label}: ${winners.length} runners exited 0 (exit codes ${codes.join(",")})`);
  for (const r of results) if (r.code !== 0) assert.equal(r.code, 3, `${label}: a losing runner exited ${r.code}, expected 3: ${errLine(r.stderr)}`);
  const s = starts[0];
  const e = ends.find((x) => x.pid === s.pid);
  assert.ok(s.lock && s.lock.includes(String(s.ppid)), `${label}: when the reviewer started, review.lock did not hold its runner's pid: ${JSON.stringify(String(s.lock).slice(0, 60))}`);
  assert.ok(e, `${label}: the reviewer did not reach its end`);
  assert.ok(e.lock && e.lock.includes(String(s.ppid)), `${label}: while the reviewer ran, its runner's review.lock was removed or replaced: ${JSON.stringify(String(e.lock).slice(0, 60))}`);
  assert.equal(fs.existsSync(ctx.lock), false, `${label}: review.lock is still there after every runner exited`);
}

test("H1: several runners started together on one --out with a stale lock end with exactly one reviewer; the rest exit 3", async () => {
  // Rounds run side by side to give the race more chances in a few seconds.
  const rounds = await Promise.all([raceRound(4, 2500), raceRound(4, 2500), raceRound(4, 2500)]);
  rounds.forEach((r, i) => assertExclusive(r, `round ${i + 1}`));
});

test("H1 (DERIVED): no runner removes the lock of a live runner that won the stale-lock race (lock content checked from inside the reviewer)", async () => {
  const r = await raceRound(3, 2500);
  assertExclusive(r, "round");
});

test("H2: a run that ends while other runners race over its lock removes only its own lock, and no second reviewer starts", async () => {
  // A holds the lock; B and C start while A's reviewer is about to finish, so
  // A's release overlaps their lock attempts. The lock must never be removed
  // by A after B or C replaced it, and at most one reviewer runs at a time.
  const ctx = makeHome();
  fs.mkdirSync(ctx.out, { recursive: true });
  const fxA = writeStream(ctx, "a.jsonl", [claudeInit(ctx), { __sleep: 1200 }, claudeResult()]);
  const fxB = writeStream(ctx, "b.jsonl", [claudeInit(ctx), { __sleep: 1500 }, claudeResult()]);
  const bin = writeFake(ctx, "claude", [{ fixture: fxA, exitCode: 0 }, { fixture: fxB, exitCode: 0 }]);
  const brief = writeBrief(ctx);
  const a = await startReview(ctx, { engine: "claude", run: "A", briefPath: brief, bin });
  const t = Date.now();
  while (!records(ctx, "start").length && Date.now() - t < 10000) await new Promise((r) => setTimeout(r, 20));
  const late = [];
  // Start runners in a burst around A's release.
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    late.push(await startReview(ctx, { engine: "claude", run: `L${i}`, briefPath: brief, bin }));
  }
  const results = await Promise.all([a.done, ...late.map((h) => h.done)]);
  const starts = records(ctx, "start");
  const ends = records(ctx, "end");
  // No two reviewers' run times overlap, and each saw its own runner's lock throughout.
  const spans = starts.map((s) => ({ s, e: ends.find((x) => x.pid === s.pid) }));
  for (const { s, e } of spans) {
    assert.ok(e, "a reviewer did not reach its end");
    assert.ok(s.lock && s.lock.includes(String(s.ppid)), `a reviewer started without its runner's lock: ${JSON.stringify(String(s.lock).slice(0, 60))}`);
    assert.ok(e.lock && e.lock.includes(String(s.ppid)), `a runner's lock was removed or replaced while its reviewer ran: ${JSON.stringify(String(e.lock).slice(0, 60))}`);
  }
  spans.sort((x, y) => x.s.t - y.s.t);
  for (let i = 1; i < spans.length; i += 1) assert.ok(spans[i].s.t >= spans[i - 1].e.t, `two reviewers ran at once on one --out (${spans.length} reviewers)`);
  for (const r of results) assert.ok(r.code === 0 || r.code === 3, `a runner exited ${r.code}: ${errLine(r.stderr)}`);
  assert.equal(fs.existsSync(ctx.lock), false, "review.lock is still there after every runner exited");
});

// Decisions: a lock that is not a regular file, or is larger than 64 bytes, counts as held

async function lockShapeRun(makeLock) {
  const ctx = makeHome();
  fs.mkdirSync(ctx.out, { recursive: true });
  await makeLock(ctx.lock);
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", briefPath: writeBrief(ctx), bin, killAfterMs: 8000 });
  return { ctx, r };
}

function assertHeld({ ctx, r }, label) {
  assert.equal(r.timedOut, false, `${label}: the runner hung on the lock and was killed after 8 s`);
  assert.equal(r.code, 3, `${label}: exit ${r.code}, expected 3: ${errLine(r.stderr)}`);
  assert.equal(records(ctx, "start").length, 0, `${label}: the reviewer ran`);
  assert.equal(r.bodies.length, 0, `${label}: sent ${r.bodies.length} requests to Sentry`);
}

test("H1 decision: a review.lock larger than 64 bytes holding a dead pid counts as held (exit 3) and is left in place", async () => {
  let content;
  const res = await lockShapeRun(async (p) => {
    content = (await staleLockText()).replace(/\n?$/, "\n") + "#".repeat(80) + "\n";
    fs.writeFileSync(p, content);
  });
  assert.ok(Buffer.byteLength(content) > 64, "setup: the lock is not over 64 bytes");
  assertHeld(res, "oversized lock");
  assert.equal(fs.readFileSync(res.ctx.lock, "utf8"), content, "the oversized lock was changed or removed");
});

test("H1 decision: a review.lock that is a named pipe counts as held (exit 3) without blocking on it", async () => {
  const res = await lockShapeRun(async (p) => {
    execFileSync("/usr/bin/mkfifo", [p]);
  });
  assertHeld(res, "named pipe lock");
  assert.ok(fs.lstatSync(res.ctx.lock).isFIFO(), "the named pipe lock was removed");
});

test("H1 decision (DERIVED): a review.lock that is a folder counts as held (exit 3) and is left in place", async () => {
  const res = await lockShapeRun(async (p) => {
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, "pid"), `${deadPid()}\n`);
  });
  assertHeld(res, "folder lock");
  assert.ok(fs.statSync(res.ctx.lock).isDirectory(), "the folder lock was removed");
});

// H3: relative and non-normalized read-path spellings

function claudeReadStream(ctx, name, paths) {
  const events = [claudeInit(ctx)];
  paths.forEach((f, i) => {
    events.push({ type: "assistant", message: { id: `msg_${i}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: `toolu_${i}`, name: "Read", input: { file_path: f } }], usage: claudeUsage }, session_id: SID });
    events.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: `${f}: 1 line`, is_error: false }] }, session_id: SID });
  });
  events.push(claudeText("msg_end", `Read ${paths.join(" and ")}.`));
  events.push(claudeResult(`## Findings\n\nNone. Checked against ${paths.join(" and ")}.\n`));
  return writeStream(ctx, name, events);
}

function codexReadStream(ctx, name, paths) {
  const events = [...codexStart];
  paths.forEach((f, i) => {
    const command = `/bin/zsh -lc 'cat ${f}'`;
    events.push({ type: "item.started", item: { id: `item_${i}`, type: "command_execution", command, aggregated_output: "", exit_code: null, status: "in_progress" } });
    events.push({ type: "item.completed", item: { id: `item_${i}`, type: "command_execution", command, aggregated_output: `${f}: retries keep the auth header\n`, exit_code: 0, status: "completed" } });
  });
  events.push(codexMessage(`## Findings\n\nNone. Checked ${paths.join(" and ")}.\n`));
  events.push(codexDone);
  return writeStream(ctx, name, events);
}

// A working folder outside HOME holding notes/retry-spec.md and h3-specs/notes.md.
function relativeWorkdir() {
  const cwd = makeOutside("sr-round6-cwd-");
  fs.mkdirSync(path.join(cwd, "notes"));
  fs.writeFileSync(path.join(cwd, "notes", "retry-spec.md"), "Retries must keep the auth header.\n");
  fs.mkdirSync(path.join(cwd, "h3-specs"));
  fs.writeFileSync(path.join(cwd, "h3-specs", "notes.md"), "retry rules\n");
  return cwd;
}

async function readPathRun(engine, { cwd, flag, given, mentions }) {
  const ctx = makeHome();
  const fx = engine === "claude" ? claudeReadStream(ctx, "h3.jsonl", mentions) : codexReadStream(ctx, "h3.jsonl", mentions);
  const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }]);
  const brief = writeBrief(ctx, `Review the change against ${mentions.join(" and ")}.\n`);
  const r = await runReview(ctx, { engine, briefPath: brief, bin, cwd, extraArgs: [flag, given] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "tool"), `no tool span was sent (Sentry requests: ${r.bodies.length})`);
  return r;
}

for (const engine of ["claude", "codex"]) {
  test(`H3: --read-file ./notes/retry-spec.md (relative): neither ./notes/retry-spec.md nor notes/retry-spec.md reaches Sentry (${engine})`, async () => {
    const cwd = relativeWorkdir();
    const r = await readPathRun(engine, { cwd, flag: "--read-file", given: "./notes/retry-spec.md", mentions: ["./notes/retry-spec.md", "notes/retry-spec.md"] });
    const all = sentAll(r);
    assert.equal(all.includes("./notes/retry-spec.md"), false, "the read-file path as given (./notes/retry-spec.md) reached Sentry");
    assert.equal(all.includes("notes/retry-spec.md"), false, "the read-file path spelled notes/retry-spec.md reached Sentry");
  });

  test(`H3: --read-file given as /abs/./dir/file reaches Sentry in no spelling (${engine})`, async () => {
    const outside = makeOutside("sr-round6-dotspec-");
    fs.mkdirSync(path.join(outside, "specdir"));
    fs.writeFileSync(path.join(outside, "specdir", "spec.md"), "Retries must keep the auth header.\n");
    const given = `${outside}/./specdir/spec.md`;
    const normal = path.join(outside, "specdir", "spec.md");
    const r = await readPathRun(engine, { cwd: WT, flag: "--read-file", given, mentions: [given, normal] });
    const all = sentAll(r);
    assert.equal(all.includes(given), false, "the read-file path as given (with /./) reached Sentry");
    assert.equal(all.includes(normal), false, "the normalized read-file path reached Sentry");
  });

  test(`H3 (DERIVED): --read-dir ./h3-specs (relative) does not reach Sentry as given or as absolute (${engine})`, async () => {
    const cwd = relativeWorkdir();
    const abs = path.join(cwd, "h3-specs");
    const r = await readPathRun(engine, { cwd, flag: "--read-dir", given: "./h3-specs", mentions: ["./h3-specs/notes.md", `${abs}/notes.md`] });
    const all = sentAll(r);
    assert.equal(all.includes("./h3-specs"), false, "the read-dir path as given (./h3-specs) reached Sentry");
    assert.equal(all.includes(abs), false, "the absolute read-dir path reached Sentry");
  });
}

test("H3: --read-dir . does not use '.' as a match string, but its absolute form is still replaced", async () => {
  const cwd = relativeWorkdir();
  const ctx = makeHome();
  const sentence = "Version 1.2. Keep the dots.";
  const fx = claudeReadStream(ctx, "h3-dot.jsonl", [`${cwd}/h3-specs/notes.md`]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const brief = writeBrief(ctx, `${sentence} Specs live in ${cwd}/h3-specs.\n`);
  const r = await runReview(ctx, { engine: "claude", briefPath: brief, bin, cwd, extraArgs: ["--read-dir", "."] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const all = sentAll(r);
  assert.ok(all.includes(sentence), "a sentence with dots was changed on the way to Sentry ('.' was used as a match string)");
  assert.equal(all.includes(cwd), false, "the absolute form of --read-dir . reached Sentry");
});

test("H3 (DERIVED): --read-dir .. does not use '..' as a match string", async () => {
  const cwd = relativeWorkdir();
  const inner = path.join(cwd, "notes");
  const ctx = makeHome();
  const sentence = "Wait.. then retry... done.";
  const fx = claudeReadStream(ctx, "h3-dotdot.jsonl", [`${cwd}/h3-specs/notes.md`]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const brief = writeBrief(ctx, `${sentence}\n`);
  const r = await runReview(ctx, { engine: "claude", briefPath: brief, bin, cwd: inner, extraArgs: ["--read-dir", ".."] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const all = sentAll(r);
  assert.ok(all.includes(sentence), "a sentence with '..' was changed on the way to Sentry");
  assert.equal(all.includes(cwd), false, "the absolute form of --read-dir .. reached Sentry");
});

test("H3 (DERIVED): redact() with a read path entry replaces it as given, also with a /./ in it", () => {
  const given = "/srv/specs/./retry/spec.md";
  const out = redact(`see ${given} and /srv/specs/retry/spec.md`, { ...OPTS, paths: [{ path: given, label: "<read-file>" }, { path: "/srv/specs/retry/spec.md", label: "<read-file>" }] });
  assert.equal(out.includes("spec.md"), false, `a read path survived: ${out.slice(0, 120)}`);
});

// H4: private terms that hold an at-sign never split an email address

const at = "@";

test("H4: with the term '@example.org', alex@example.org becomes a marker and no part of it survives", () => {
  const out = redact("mail alex" + at + "example.org today", { ...OPTS, terms: [at + "example.org"] });
  assert.ok(out.includes("<email>") || out.includes("<private>"), `no marker: ${out.slice(0, 80)}`);
  assert.equal(out.includes("alex"), false, `the local part survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `the domain survived: ${out.slice(0, 80)}`);
  assert.ok(out.includes("today") && out.startsWith("mail "), `text around the address was lost: ${out.slice(0, 80)}`);
});

test("H4: with the term 'team@', team@example.org leaves no part of the address", () => {
  const out = redact("cc team" + at + "example.org please", { ...OPTS, terms: ["team" + at] });
  assert.ok(out.includes("<email>") || out.includes("<private>"), `no marker: ${out.slice(0, 80)}`);
  assert.equal(out.includes("team"), false, `the local part survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("example.org"), false, `the domain survived: ${out.slice(0, 80)}`);
});

test("H4: a term holding a complete address ('Alex <a@example.org>') is still removed whole next to an '@' term", () => {
  const term = "Alex <a" + at + "example.org>";
  const out = redact("Contact Alex <a" + at + "example.org> or bo" + at + "example.org", { ...OPTS, terms: [term, at + "example.org"] });
  assert.equal(out.includes("Alex"), false, `name survived: ${out.slice(0, 100)}`);
  assert.equal(out.includes("bo"), false, `the second address's local part survived: ${out.slice(0, 100)}`);
  assert.equal(out.includes("example.org"), false, `a domain survived: ${out.slice(0, 100)}`);
});

test("H4 (DERIVED): the '@example.org' term matches an address case-insensitively without splitting it", () => {
  const out = redact("from ALEX" + at + "EXAMPLE.ORG", { ...OPTS, terms: [at + "example.org"] });
  assert.equal(out.toLowerCase().includes("alex"), false, `the local part survived: ${out.slice(0, 80)}`);
  assert.equal(out.toLowerCase().includes("example.org"), false, `the domain survived: ${out.slice(0, 80)}`);
});

test("H4 (DERIVED): a term that spans the at-sign inside an address ('x@exa') leaves no part of it", () => {
  const out = redact("ask alex" + at + "example.org", { ...OPTS, terms: ["x" + at + "exa"] });
  assert.equal(out.includes("ale"), false, `the local part survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes("mple.org"), false, `the domain survived: ${out.slice(0, 80)}`);
});

test("H4 (DERIVED): the '@example.org' term on its own, outside an address, is still replaced", () => {
  const out = redact("our domain is " + at + "example.org.", { ...OPTS, terms: [at + "example.org"] });
  assert.equal(out.includes("example.org"), false, `the term survived: ${out.slice(0, 80)}`);
  assert.ok(out.includes("<private>") || out.includes("<email>"), `no marker: ${out.slice(0, 80)}`);
});

// H5: an event-log failure while the reviewer's output is paused never hangs

for (const engine of ["claude", "codex"]) {
  test(`H5/I5: a ${engine} reviewer that prints a large burst, ignores SIGTERM and stays alive past the 5 s deadline, with an event log that fails, is killed and ends as a failed pass within 8 s`, async () => {
    const ctx = makeHome();
    const burst = { __burst: { lines: 96, kb: 64 } };
    // I5: after its burst the fake sleeps 30 s and ignores SIGTERM, so only
    // the runner's SIGKILL can end it inside the 8 s bound.
    const stay = { __sleep: 30000 };
    const events = engine === "claude" ? [claudeInit(ctx), burst, stay, claudeResult()] : [...codexStart, burst, stay, codexMessage("## Findings\n\nNone.\n"), codexDone];
    const fx = writeStream(ctx, "h5.jsonl", events);
    const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }], { onSignal: "ignore" });
    // 64 blocks is far below one 64 KiB event, so the event log fails at once.
    const r = await runReview(ctx, { engine, briefPath: writeBrief(ctx), bin, fileLimitKb: 64, killAfterMs: 10000 });
    const start = records(ctx, "start")[0];
    assert.ok(start, `setup: the fake reviewer never started (exit ${r.code}: ${errLine(r.stderr)})`);
    const fakeAlive = isAlive(start.pid);
    assert.equal(r.timedOut, false, `the run hung for 10 s after the event log failed (reviewer still running: ${fakeAlive}; signals: ${readJsonl(ctx.signalLog).map((s) => s.signal).join(",") || "none"})`);
    const elapsed = r.tEnd - start.t;
    assert.ok(elapsed < 8000, `the run took ${elapsed} ms after the reviewer started`);
    assert.notEqual(r.code, 0, "the run exited 0 although the event log failed");
    assert.ok(r.summary && summaryErrors(r.summary).length >= 1, `no error in summary.json: ${JSON.stringify(r.summary).slice(0, 200)}`);
    assert.equal(fakeAlive, false, "the reviewer that ignored SIGTERM is still running after the run ended");
    assert.ok(readJsonl(ctx.signalLog).some((s) => s.signal === "SIGTERM"), "the reviewer was never sent SIGTERM");
    assert.equal(records(ctx, "end").length, 0, "the reviewer reached its end, so it was never killed");
  });
}

// H6: an event whose CR and LF arrive in different chunks is one record

for (const engine of ["claude", "codex"]) {
  test(`H6: a ${engine} event ending in CR whose LF arrives 200 ms later gives exactly one record and no blank record`, async () => {
    const ctx = makeHome();
    const evs = engine === "claude" ? [claudeInit(ctx), claudeText("msg_1", "Writing the report."), claudeResult()] : [codexStart[0], codexStart[1], codexMessage("## Findings\n\nNone.\n"), codexDone];
    const [e1, e2, ...rest] = evs;
    const fx = writeStream(ctx, "h6.jsonl", [{ __raw: JSON.stringify(e1) + "\r" }, { __sleep: 200 }, { __raw: "\n" + JSON.stringify(e2) + "\r\n" }, ...rest]);
    const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }]);
    const r = await runReview(ctx, { engine, briefPath: writeBrief(ctx), bin });
    assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
    const text = fs.readFileSync(path.join(ctx.out, "pass1.jsonl"), "utf8");
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const blank = lines.filter((l) => !l.trim()).length;
    assert.equal(blank, 0, `${blank} blank record(s) among ${lines.length} in pass1.jsonl`);
    assert.equal(lines.length, evs.length, `pass1.jsonl has ${lines.length} records for ${evs.length} events`);
    assert.deepEqual(lines.map((l) => JSON.parse(l)), evs);
  });
}

test("H6 (DERIVED): a Claude event ending in CR whose LF arrives 1 s later is still one record", async () => {
  const ctx = makeHome();
  const evs = [claudeInit(ctx), claudeText("msg_1", "Writing the report."), claudeResult()];
  const fx = writeStream(ctx, "h6-slow.jsonl", [{ __raw: JSON.stringify(evs[0]) + "\r" }, { __sleep: 1000 }, { __raw: "\n" }, evs[1], evs[2]]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const lines = fs.readFileSync(path.join(ctx.out, "pass1.jsonl"), "utf8").split("\n").filter((l, i, a) => !(i === a.length - 1 && l === ""));
  assert.equal(lines.filter((l) => !l.trim()).length, 0, "blank record in pass1.jsonl");
  assert.equal(lines.length, 3, `pass1.jsonl has ${lines.length} records for 3 events`);
});

// H1 and H2 seam (DERIVED). Real runners started together almost never hit the
// race windows the review found (the tests above pass on dd2c7be), so the
// builder exposes the lock logic the runner uses:
//   acquireLock(dir, { fs, pid, waitMs }) -> { release(): void } | null
// exported from lib/lock.mjs. It is synchronous and makes every filesystem
// call through `fs` (default node:fs, same API). `pid` (default process.pid)
// is the pid written into the lock and checked for liveness. `waitMs` (default
// about 2000) bounds any wait for another runner's short guard. null means the
// lock is held (the runner exits 3). release() removes the lock only if it is
// still this call's own. The tests wrap node:fs in a Proxy and, right after
// the k-th filesystem call, run another runner's whole acquireLock (real fs),
// for every k, so every interleaving of two or three runners is covered
// without knowing which calls the builder makes.

async function lockSeam() {
  try {
    const m = await import("../lib/lock.mjs");
    if (typeof m.acquireLock === "function") return m.acquireLock;
  } catch {}
  assert.fail("seam missing: no acquireLock(dir, { fs, pid, waitMs }) export in lib/lock.mjs (see the H1 and H2 seam note)");
}

// Live pids that are not this process, owned by this file (killed in teardown).
const sleepers = [];
function livePid() {
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  children.add(c);
  sleepers.push(c);
  return c.pid;
}

// node:fs with `onCall(n)` run after the n-th call (1-based) returns.
function hookedFs(onCall) {
  let n = 0;
  return new Proxy(fs, {
    get(t, k) {
      const v = t[k];
      if (typeof v !== "function") return v;
      return (...args) => {
        const r = v.apply(t, args);
        n += 1;
        onCall(n);
        return r;
      };
    },
  });
}

const lockOf = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, "review.lock"), "utf8");
  } catch {
    return null;
  }
};
const holds = (dir, pid) => new RegExp(`(^|\\D)${pid}(\\D|$)`).test(lockOf(dir) ?? "");

function lockDir(staleText) {
  const dir = makeOutside("sr-round6-lock-");
  if (staleText !== undefined) fs.writeFileSync(path.join(dir, "review.lock"), staleText);
  return dir;
}

// How many fs calls B's acquireLock makes when nothing interferes (its
// release() not counted).
function callCount(acquireLock, setup, pid) {
  const dir = setup();
  let n = 0;
  let acquiring = true;
  const h = acquireLock(dir, { fs: hookedFs((k) => { if (acquiring) n = k; }), pid, waitMs: 20 });
  acquiring = false;
  h?.release();
  return n;
}

test("H1 (DERIVED seam): with a stale lock, a second runner acquiring at any point of the first one's recovery leaves exactly one holder", async () => {
  const acquireLock = await lockSeam();
  const [pidA, pidB] = [livePid(), livePid()];
  const setup = () => lockDir(`${deadPid()}\n`);
  const n = callCount(acquireLock, setup, pidB);
  assert.ok(n >= 1, "setup: acquireLock made no call through opts.fs");
  for (let i = 1; i <= n; i += 1) {
    const dir = setup();
    let a = null;
    let acquiring = true;
    const b = acquireLock(dir, { fs: hookedFs((k) => { if (acquiring && k === i) a = acquireLock(dir, { pid: pidA, waitMs: 20 }); }), pid: pidB, waitMs: 20 });
    acquiring = false;
    const winners = [a && "A", b && "B"].filter(Boolean);
    assert.equal(winners.length, 1, `A acquiring after B's fs call ${i} of ${n}: holders ${winners.join(",") || "none"}`);
    const pid = a ? pidA : pidB;
    assert.ok(holds(dir, pid), `A after B's call ${i}: review.lock does not hold the winner's pid: ${JSON.stringify(String(lockOf(dir)).slice(0, 40))}`);
    (a || b).release();
    assert.equal(lockOf(dir), null, `A after B's call ${i}: the winner's release left review.lock behind`);
  }
});

test("H1 (DERIVED seam): three runners on one stale lock (A and C acquiring at any two points of B's recovery) never end with two holders or a holder without its lock", async () => {
  const acquireLock = await lockSeam();
  const [pidA, pidB, pidC] = [livePid(), livePid(), livePid()];
  const setup = () => lockDir(`${deadPid()}\n`);
  const n = callCount(acquireLock, setup, pidB);
  const t0 = Date.now();
  for (let i = 1; i <= n; i += 1) {
    for (let j = i; j <= n; j += 1) {
      const dir = setup();
      let a = null;
      let c = null;
      let acquiring = true;
      const hook = (k) => {
        if (!acquiring) return;
        if (k === i) a = acquireLock(dir, { pid: pidA, waitMs: 20 });
        if (k === j) c = acquireLock(dir, { pid: pidC, waitMs: 20 });
      };
      const b = acquireLock(dir, { fs: hookedFs(hook), pid: pidB, waitMs: 20 });
      acquiring = false;
      const held = [[a, pidA, "A"], [b, pidB, "B"], [c, pidC, "C"]].filter(([h]) => h);
      const label = `A after B's call ${i}, C after call ${j} (of ${n})`;
      assert.equal(held.length, 1, `${label}: holders ${held.map((x) => x[2]).join(",") || "none"}`);
      assert.ok(holds(dir, held[0][1]), `${label}: holder ${held[0][2]} lost its review.lock: ${JSON.stringify(String(lockOf(dir)).slice(0, 40))}`);
      held[0][0].release();
      assert.equal(lockOf(dir), null, `${label}: the holder's release left review.lock behind`);
    }
  }
  assert.ok(Date.now() - t0 < 25000, "setup: the interleavings took over 25 s (waitMs not honoured?)");
});

test("H2 (DERIVED seam): a runner acquiring at any point of the holder's release is never left without its lock", async () => {
  const acquireLock = await lockSeam();
  const [pidA, pidB] = [livePid(), livePid()];
  // Count only the release's calls.
  let seen = 0;
  const counted = acquireLock(lockDir(), { fs: hookedFs((k) => (seen = k)), pid: pidA, waitMs: 20 });
  assert.ok(counted, "setup: acquireLock on an empty folder returned null");
  const atAcquire = seen;
  counted.release();
  const n = seen - atAcquire;
  assert.ok(n >= 1, "setup: release() made no call through opts.fs");
  for (let i = 0; i <= n; i += 1) {
    const dir = lockDir();
    let releasing = false;
    let start = 0;
    let b = null;
    const hook = (k) => {
      if (releasing && k - start === i) b = acquireLock(dir, { pid: pidB, waitMs: 20 });
    };
    const a = acquireLock(dir, { fs: hookedFs((k) => { if (!releasing) start = k; hook(k); }), pid: pidA, waitMs: 20 });
    assert.ok(a, "setup: A could not take a free lock");
    releasing = true;
    if (i === 0) b = acquireLock(dir, { pid: pidB, waitMs: 20 });
    a.release();
    if (b) {
      assert.ok(holds(dir, pidB), `B acquired during A's release (call ${i} of ${n}) and then lost its review.lock: ${JSON.stringify(String(lockOf(dir)).slice(0, 40))}`);
      b.release();
    }
    assert.equal(lockOf(dir), null, `B ${b ? "acquired" : "was refused"} during A's release (call ${i} of ${n}); review.lock is left behind`);
  }
});

test("H2 (DERIVED seam): release() leaves alone a lock that another runner replaced after the holder took it", async () => {
  const acquireLock = await lockSeam();
  const [pidA, pidB] = [livePid(), livePid()];
  const dir = lockDir();
  const a = acquireLock(dir, { pid: pidA, waitMs: 20 });
  assert.ok(a, "setup: A could not take a free lock");
  fs.unlinkSync(path.join(dir, "review.lock"));
  const b = acquireLock(dir, { pid: pidB, waitMs: 20 });
  assert.ok(b, "setup: B could not take the freed lock");
  a.release();
  assert.ok(holds(dir, pidB), "A's release removed or changed B's lock");
  b.release();
  assert.equal(lockOf(dir), null, "B's release left review.lock behind");
});

test("H2 (DERIVED seam): a runner paused in stale recovery while another takes and releases the lock, and a third acquires during that release, never leaves two holders or a holder without its lock", async () => {
  const acquireLock = await lockSeam();
  const [pidA, pidX, pidY] = [livePid(), livePid(), livePid()];
  const setup = () => lockDir(`${deadPid()}\n`);
  const nx = callCount(acquireLock, setup, pidX);
  // Calls A's release makes, so Y can be injected at each of them.
  let seen = 0;
  const probe = acquireLock(lockDir(), { fs: hookedFs((k) => (seen = k)), pid: pidA, waitMs: 20 });
  const atAcquire = seen;
  probe.release();
  const nr = seen - atAcquire;
  for (let i = 1; i <= nx; i += 1) {
    for (let j = 0; j <= nr; j += 1) {
      const dir = setup();
      let a = null;
      let y = null;
      let xAcquiring = true;
      const onX = (k) => {
        if (!xAcquiring || k !== i) return;
        let releasing = false;
        let start = 0;
        a = acquireLock(dir, { fs: hookedFs((m) => { if (!releasing) start = m; else if (m - start === j) y = acquireLock(dir, { pid: pidY, waitMs: 20 }); }), pid: pidA, waitMs: 20 });
        if (a) {
          releasing = true;
          if (j === 0) y = acquireLock(dir, { pid: pidY, waitMs: 20 });
          a.release();
        }
      };
      const x = acquireLock(dir, { fs: hookedFs(onX), pid: pidX, waitMs: 20 });
      xAcquiring = false;
      const held = [[x, pidX, "X"], [y, pidY, "Y"]].filter(([h]) => h);
      const label = `A in after X's call ${i} of ${nx}, Y in at A's release call ${j} of ${nr}`;
      assert.ok(held.length <= 1, `${label}: holders ${held.map((h) => h[2]).join(",")}`);
      if (held.length) {
        assert.ok(holds(dir, held[0][1]), `${label}: holder ${held[0][2]} lost its review.lock: ${JSON.stringify(String(lockOf(dir)).slice(0, 40))}`);
        held[0][0].release();
      }
      // No check for a leftover lock here: while X is paused holding any guard,
      // A's release may have to give up, which real concurrency would not force.
    }
  }
});
