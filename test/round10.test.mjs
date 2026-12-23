// Acceptance tests for fix list round 10, items N1 to N4 and N6 to N8
// (BUILD_NOTES/fix-list-round10.md; N5 is a change to round9.test.mjs).
// Black-box: redact(), redactArgs() and acquireLock() are called through their
// exports; the runner is driven through its CLI and env with a fake
// codex/claude binary (test/fixtures/round10/fake-cli.mjs) and a local stand-in
// for Sentry on 127.0.0.1. For N2 the runner also preloads
// test/fixtures/round10/slow-log.mjs, which holds the end of its event log open
// until the signal has been delivered.
// Signals go only to the runner pids this file spawned (while they still run),
// and in teardown to a fake reviewer only while `ps` shows that pid still runs
// this file's fake. acquireLock runs in a separate node process with a timeout.
// Temp folders live under os.tmpdir(). Emails are built by concatenation and
// use example.org.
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
const FAKE_CLI = path.join(HERE, "fixtures", "round10", "fake-cli.mjs");
const SLOW_LOG = path.join(HERE, "fixtures", "round10", "slow-log.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const SID = "7b2e4c9a-1010-4444-9555-666677771010";
const TID = "01a29b7b-0000-7000-8000-00000000f00f";
const CODEX_MODEL = "gpt-test-model";
const OPTS = { home: "/home/dev", user: "dev", terms: [] };
const GUARD = "review.lock.guard";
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
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round10-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "retry.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  const out = path.join(home, "runs", "r1");
  return { home, target, out, lock: path.join(out, "review.lock"), record: path.join(home, "calls.jsonl"), signalLog: path.join(home, "signals.jsonl") };
}

function makeOutside(prefix = "sr-round10-outside-") {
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
async function startReview(ctx, { engine, arm = "sibling", run = "T1", briefPath, bin, out = ctx.out, cwd = WT, extraArgs = [], sentry: sentryMode = "ok", killAfterMs = 30000, nodeArgs = [], extraEnv = {} }) {
  const sentry = sentryMode === "none" ? null : await startSentry({ hang: sentryMode === "hang" });
  const args = [...nodeArgs, REVIEW, "--engine", engine, "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", out];
  if (engine === "codex") args.push("--model", CODEX_MODEL);
  args.push(...extraArgs);
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ctx.home, SENTRY_ENVIRONMENT: "test", ...extraEnv };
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

const tail = (s) => String(s).slice(-300);
const errLine = (s) => (String(s).match(/^.*(?:Error|error).*$/m)?.[0] ?? tail(s)).slice(0, 300);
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

// N1: overlapping private text goes whole

const ADDR = "alex" + at + "example.org";
const DIR = "<read-dir>";
const FILE = "<read-file>";
const shown = (s) => String(s).slice(0, 120);

// Both exported redactors on the same text: [name, output text].
function bothRedactors(text, opts) {
  const args = redactArgs({ command: text }, opts);
  return [
    ["redact()", redact(text, opts)],
    ["redactArgs()", typeof args === "string" ? args : JSON.stringify(args)],
  ];
}

const N1_CASES = [
  // [origin, what, options, text, parts that must not survive, exact redact() output or null]
  ["", "a read-dir and a longer term that share an address", { terms: [`${ADDR} (Engineering)`], paths: [{ path: `/var/Orchid/${ADDR}`, label: DIR }] }, `see /var/Orchid/${ADDR} (Engineering)`, ["Orchid", "alex", "example.org", "Engineering"], "see <private>"],
  ["", "a read-dir and a shorter term that share an address", { terms: [`${ADDR} (Ops)`], paths: [{ path: `/var/Orchid/${ADDR}`, label: DIR }] }, `see /var/Orchid/${ADDR} (Ops)`, ["Orchid", "alex", "example.org", "Ops"], "see <private>"],
  [" (DERIVED)", "a read-file and a term that share an address", { terms: [`${ADDR} (Ops)`], paths: [{ path: `/var/Orchid/${ADDR}`, label: FILE }] }, `see /var/Orchid/${ADDR} (Ops) now`, ["Orchid", "alex", "example.org", "Ops"], "see <private> now"],
  ["", "a term that starts inside a longer address, next to an email-named read-dir", { terms: [`${ADDR} (Ops)`], paths: [{ path: ADDR, label: DIR }] }, `mail senior.${ADDR} (Ops)`, ["senior", "alex", "example.org", "Ops"], "mail <private>"],
  [" (DERIVED)", "a term that starts inside a longer address, with no read path", { terms: [`${ADDR} (Ops)`] }, `mail senior.${ADDR} (Ops)`, ["senior", "alex", "example.org", "Ops"], "mail <private>"],
  ["", "a term that ends inside a longer address", { terms: [`Contact ${ADDR}`] }, `Contact ${ADDR}.uk`, ["Contact", "alex", "example.org", ".uk"], "<private>"],
  ["", "two terms that overlap each other", { terms: ["Blue Orchid", "Orchid Lane"] }, "at Blue Orchid Lane now", ["Blue", "Orchid", "Lane"], "at <private> now"],
  [" (DERIVED)", "the same two terms given in the other order", { terms: ["Orchid Lane", "Blue Orchid"] }, "at Blue Orchid Lane now", ["Blue", "Orchid", "Lane"], "at <private> now"],
  [" (DERIVED)", "two overlapping terms in other case", { terms: ["Blue Orchid", "Orchid Lane"] }, "at BLUE orchid LANE now", ["BLUE", "orchid", "LANE"], "at <private> now"],
  [" (DERIVED)", "a chain of three overlapping terms", { terms: ["Blue Orchid", "Orchid Lane", "Lane Nine"] }, "at Blue Orchid Lane Nine now", ["Blue", "Orchid", "Lane", "Nine"], "at <private> now"],
  [" (DERIVED)", "a term that starts with the last part of the home path", { terms: ["dev Orchid"] }, "/home/dev Orchid now", ["home", "dev", "Orchid"], "<private> now"],
  [" (DERIVED)", "a term that ends inside the home path", { terms: ["plans /home"] }, "see plans /home/dev/a.txt", ["plans", "home", "dev"], "see <private>/a.txt"],
  [" (DERIVED)", "a term that overlaps the end of a read-dir path", { terms: ["Orchid Lane"], paths: [{ path: "/var/Blue Orchid", label: DIR }] }, "in /var/Blue Orchid Lane now", ["var", "Blue", "Orchid", "Lane"], "in <private> now"],
];

for (const [origin, what, extra, text, parts, exact] of N1_CASES) {
  test(`N1${origin}: ${what}: no part survives in redact() or redactArgs() ('${text.replace(at, "@")}')`, () => {
    for (const [name, out] of bothRedactors(text, { ...OPTS, ...extra })) {
      const left = parts.filter((p) => out.toLowerCase().includes(p.toLowerCase()));
      assert.deepEqual(left, [], `${name} left ${left.join(", ")} in: ${shown(out)}`);
    }
  });
  test(`N1${origin}: ${what}: redact() gives '${exact}'`, () => {
    assert.equal(redact(text, { ...OPTS, ...extra }), exact);
  });
}

test("N1 (DERIVED): overlapping matches with no private term take the marker of the longest one (a read-dir that holds an address, and an address longer than the path)", () => {
  const paths = [{ path: `/var/Orchid/${ADDR}`, label: DIR }];
  assert.equal(redact(`see /var/Orchid/${ADDR}/notes.md`, { ...OPTS, paths }), "see <read-dir>/notes.md");
  assert.equal(redact("see /home/dev/plans/a.md", { ...OPTS, paths: [{ path: "/home/dev/plans", label: DIR }] }), "see <read-dir>/a.md");
});

test("N1: matches that only touch are not merged", () => {
  assert.equal(redact("at Blue OrchidLane Nine now", { ...OPTS, terms: ["Blue Orchid", "Lane Nine"] }), "at <private><private> now");
});

test("N1: matches that are apart are not merged, and the text between them stays", () => {
  const opts = { ...OPTS, terms: ["Blue Orchid"], paths: [{ path: "/var/plans", label: DIR }] };
  assert.equal(redact(`Blue Orchid, ${ADDR} and /var/plans/a.md by dev in /home/dev/x`, opts), "<private>, <email> and <read-dir>/a.md by <user> in ~/x");
});

test("N1 (DERIVED): a key inside overlapping text is still gone, and a term cannot bring part of it back", () => {
  const key = "sk-" + "projAb12Cd34" + "Ef56Gh78Ij90Kl12Mn34";
  const out = redact(`Blue Orchid Lane ${key} Lane`, { ...OPTS, terms: ["Blue Orchid", "Orchid Lane", "Cd34"] });
  assert.equal(out, "<private> <redacted> Lane");
});

test("N1 (DERIVED): 200,000 characters of overlapping matches are redacted in under 2 s", () => {
  const text = `Blue Orchid Lane, /var/Orchid/${ADDR} (Ops) `.repeat(5000).slice(0, 200000);
  const opts = { ...OPTS, terms: ["Blue Orchid", "Orchid Lane", `${ADDR} (Ops)`], paths: [{ path: `/var/Orchid/${ADDR}`, label: DIR }] };
  const t0 = process.hrtime.bigint();
  redact(text, opts);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
});

// N6 and N7: key shapes join the merge; a hidden neighbour is no boundary failure

const KEY = "sk-" + "projAb12Cd34" + "Ef56Gh78Ij90Kl12Mn34";
const PEM_BODY = "MIIEv" + "QIBADANBgkqhkiG9w0BAQEFAASC";
const PEM = "-----BEGIN " + "PRIVATE KEY-----\n" + PEM_BODY + "\n-----END " + "PRIVATE KEY-----";
const PLANS = [{ path: "plans", label: DIR }];

const N67_CASES = [
  // [id and origin, what, options, text, exact output]
  ["N6", "a term that starts in a NAME=value value and runs past it", { terms: ["Blue Orchid"] }, "x TOKEN=Blue Orchid", "x TOKEN=<redacted>"],
  ["N6 (DERIVED)", "the same with text after it", { terms: ["Blue Orchid"] }, "x TOKEN=Blue Orchid now", "x TOKEN=<redacted> now"],
  ["N6 (DERIVED)", "a term that ends inside a key", { terms: ["key " + KEY.slice(0, 9)] }, `use key ${KEY} now`, "use <redacted> now"],
  ["N6 (DERIVED)", "a term that starts inside a key", { terms: [KEY.slice(-4) + " now"] }, `use ${KEY} now then`, "use <redacted> then"],
  ["N6 (DERIVED)", "a term that covers the middle of a key", { terms: ["Cd34"] }, `use ${KEY} now`, "use <redacted> now"],
  ["N6 (DERIVED)", "a term that covers the middle of a NAME=value value", { terms: ["Cd34"] }, "x TOKEN=abcCd34xyz now", "x TOKEN=<redacted> now"],
  ["N6 (DERIVED)", "a term that covers part of the name in NAME=value", { terms: ["token"] }, "x API_TOKEN=abc123 now", "x API_<private>=<redacted> now"],
  ["N6 (DERIVED)", "a term that covers the name and the start of the value", { terms: ["TOKEN=Blue"] }, "x TOKEN=Blue42 now", "x <redacted> now"],
  ["N6 (DERIVED)", "a read-dir path that starts in a value and runs past it", { paths: [{ path: "/srv/Blue Orchid", label: DIR }] }, "x API_KEY=/srv/Blue Orchid/a.md now", "x API_KEY=<redacted>/a.md now"],
  ["N6 (DERIVED)", "an address whose first part is a key", {}, `mail ${KEY}${at}example.org now`, "mail <redacted> now"],
  ["N6 (DERIVED)", "a term that starts inside a PEM block", { terms: ["PRIVATE KEY----- Orchid"] }, `before\n${PEM} Orchid now`, "before\n<redacted> now"],
  ["N7", "a home path right before a term", { terms: ["Orchid"] }, "/home/devOrchid", "~<private>"],
  ["N7", "a username right after a term", { terms: ["Blue Orchid"] }, "Blue Orchiddev", "<private><user>"],
  ["N7", "a longer folder name than the home path (unchanged)", { terms: ["Orchid"] }, "/home/devices", "/home/devices"],
  ["N7", "a longer word than the username after a term (unchanged)", { terms: ["Orchid"] }, "Orchiddevice", "<private>device"],
  ["N7 (DERIVED)", "a username right before a term", { terms: ["Orchid"] }, "see devOrchid now", "see <user><private> now"],
  ["N7 (DERIVED)", "a username between two terms", { terms: ["Orchid"] }, "OrchiddevOrchid", "<private><user><private>"],
  ["N7 (DERIVED)", "a username with a hidden neighbour on one side only (unchanged)", { terms: ["Orchid"] }, "xdevOrchid", "xdev<private>"],
  ["N7 (DERIVED)", "a read-dir path right before a term", { terms: ["Orchid"], paths: [{ path: "/var/plans", label: DIR }] }, "see /var/plansOrchid now", "see <read-dir><private> now"],
  ["N7 (DERIVED)", "a read-file path right before a term", { terms: ["Orchid"], paths: [{ path: "/var/rules", label: FILE }] }, "see /var/rulesOrchid now", "see <read-file><private> now"],
  ["N7 (DERIVED)", "a hidden neighbour that is itself followed by a letter", { terms: ["Orchid"] }, "/home/devOrchids", "~<private>s"],
  ["N7 (DERIVED)", "home, then username, then term", { terms: ["Orchid"] }, "/home/dev/devOrchid", "~/<user><private>"],
  ["N7 (DERIVED)", "a chain where the home path counts only once the read path after it does", { terms: ["Orchid"], paths: PLANS }, "/home/devplansOrchid", "~<read-dir><private>"],
  ["N7 (DERIVED)", "a chain of term, username, read path and term", { terms: ["Orchid"], paths: PLANS }, "OrchiddevplansOrchid", "<private><user><read-dir><private>"],
  ["N7 (DERIVED)", "a home path whose next character belongs to an address", {}, `see /home/dev${ADDR} now`, "see <email> now"],
  ["N7 (DERIVED)", "an email-named read-dir after a hidden 'senior.' is still no match inside the longer address (L2 unchanged)", { terms: ["senior."], paths: [{ path: ADDR, label: DIR }] }, `mail senior.${ADDR} now`, "mail <email> now"],
];

// N7 for key shapes: a hidden neighbour before a key is no boundary failure.
const LETTERS = "abcdefghijkl" + "mnopqrstuvwx";
const SK = ["sk", LETTERS].join("-");
const TOKENS = [
  ["ghp_", ["ghp", "A1b2C3d4E5f6G7h8I9j0" + "M2l2M3n4O5p6Q7r8"].join("_")],
  ["AKIA", ["AK", "IA", "ABCDEFGH", "IJKLMNOP"].join("")],
  ["xoxb-", ["xoxb", "123456789012", "abcdef" + "ABCDEF123456"].join("-")],
];
N67_CASES.push(
  ["N7", "a key right after a term", { terms: ["Blue Orchid"] }, `Blue Orchid${SK}`, "<private><redacted>"],
  ["N7", "24 letters after 'task-' are no key (unchanged)", { terms: ["Orchid"] }, `see ta${SK} now`, `see ta${SK} now`],
  ["N7 (DERIVED)", "a key right after an address", {}, `mail ${ADDR}${SK} now`, "mail <redacted> now"],
  ["N7 (DERIVED)", "a key after a term and one visible letter (unchanged)", { terms: ["Orchid"] }, `Orchids${SK} now`, `<private>s${SK} now`],
  ["N7 (DERIVED)", "a chain where a key counts only once the home path before it does (a term covers the key's first letters)", { terms: [SK.slice(0, 5)] }, `see /home/dev${SK} now`, "see ~<redacted> now"],
  ["N7 (DERIVED)", "a chain of term, username and key", { terms: ["Orchid", SK.slice(0, 5)] }, `Orchiddev${SK} now`, "<private><user><redacted> now"],
  ...TOKENS.flatMap(([name, token]) => [
    ["N7 (DERIVED)", `a token starting ${name}, right after a term`, { terms: ["Orchid"] }, `Orchid${token} now`, "<private><redacted> now"],
    ["N7 (DERIVED)", `a token starting ${name}, glued to a visible word (unchanged)`, {}, `see ta${token} now`, `see ta${token} now`],
  ]),
);

// N7 restated: matches that need each other all count, and one is dropped only
// because of text that stays visible.
N67_CASES.push(
  ["N7 restated", "a home path directly followed by a key", {}, `see /home/dev${SK} now`, "see ~<redacted> now"],
  ["N7 restated", "a username directly followed by a key", {}, `see dev${SK} now`, "see <user><redacted> now"],
  ["N7 restated", "a read-dir path directly followed by a key", { paths: [{ path: "/var/plans", label: DIR }] }, `see /var/plans${SK} now`, "see <read-dir><redacted> now"],
  ["N7 restated", "a read-file path directly followed by a key", { paths: [{ path: "/var/rules", label: FILE }] }, `see /var/rules${SK} now`, "see <read-file><redacted> now"],
  ["N7 restated", "home path, username and term, each needing the next", { terms: ["Orchid"] }, "/home/devdevOrchid", "~<user><private>"],
  ["N7 restated", "the username twice in a row, standing alone", {}, "devdev", "<user><user>"],
  ["N7 restated (DERIVED)", "home path, username and key, each needing the next", {}, `see /home/devdev${SK} now`, "see ~<user><redacted> now"],
  ["N7 restated (DERIVED)", "a home path and a username dropped because of the visible letters after them", {}, "see /home/devdevices now", "see /home/devdevices now"],
  ["N7 restated (DERIVED)", "the username twice with a visible letter after it", {}, "see devdevs now", "see devdevs now"],
  ["N7 restated (DERIVED)", "the username twice with a visible letter before it", {}, "see xdevdev now", "see xdevdev now"],
  ["N7 restated (DERIVED)", "a username and a key dropped because of the visible letter before them", {}, `see xdev${SK} now`, `see xdev${SK} now`],
  ...TOKENS.map(([name, token]) => ["N7 restated (DERIVED)", `a home path directly followed by a token starting ${name}`, {}, `see /home/dev${token} now`, "see ~<redacted> now"]),
);

const shownKey = (s) => TOKENS.reduce((o, [name, token]) => o.replaceAll(token, `[${name} token]`), String(s).replaceAll(SK, "sk-[24 letters]")).replaceAll(KEY, "[key]").replaceAll(PEM_BODY, "[body]").replaceAll(at, "@");

for (const [id, what, extra, text, exact] of N67_CASES) {
  const opts = { ...OPTS, ...extra };
  test(`${id}: ${what}: redact() gives '${shownKey(exact).replaceAll("\n", " ")}'`, () => {
    const out = redact(text, opts);
    assert.ok(out === exact, `got: ${shown(shownKey(out))}`);
  });
  test(`${id}: ${what}: redactArgs() gives '${shownKey(exact).replaceAll("\n", " ")}'`, () => {
    const args = redactArgs({ command: text }, opts);
    const out = (typeof args === "string" ? JSON.parse(args) : args).command;
    assert.ok(out === exact, `got: ${shown(shownKey(out))}`);
  });
}

test("N7 (DERIVED): a chain of 8,000 touching read paths that ends in a term is hidden whole in under 2 s", () => {
  const n = 8000;
  const t0 = process.hrtime.bigint();
  const out = redact("plans".repeat(n) + "Orchid", { ...OPTS, terms: ["Orchid"], paths: PLANS });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(out === DIR.repeat(n) + "<private>", `got ${out.length} characters: ${shown(out)}`);
  assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
});

// Long chains: [origin, what, options, text, exact output]
const CHAIN = 8000;
const CHAIN_CASES = [
  ["", "touching usernames that ends in one visible letter is left as it is", {}, "dev".repeat(CHAIN) + "x", null],
  ["", "touching usernames that starts with one visible letter is left as it is", {}, "x" + "dev".repeat(CHAIN), null],
  [" (DERIVED)", "touching read paths that ends in one visible letter is left as it is", { paths: PLANS }, "plans".repeat(CHAIN) + "x", null],
  [" (DERIVED)", "touching usernames that ends in a visible letter keeps only the term before it hidden", { terms: ["Orchid"] }, "Orchid" + "dev".repeat(CHAIN) + "x", "<private>" + "dev".repeat(CHAIN) + "x"],
  [" (DERIVED)", "touching usernames with no visible letter at either end is hidden whole", {}, "dev".repeat(CHAIN), "<user>".repeat(CHAIN)],
];

for (const [origin, what, extra, text, exact] of CHAIN_CASES) {
  for (const name of ["redact()", "redactArgs()"]) {
    test(`N7 restated${origin}: a chain of 8,000 ${what}, in under 2 s: ${name}`, () => {
      const opts = { ...OPTS, ...extra };
      const t0 = process.hrtime.bigint();
      let out = name === "redact()" ? redact(text, opts) : redactArgs({ command: text }, opts);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (name !== "redact()") out = (typeof out === "string" ? JSON.parse(out) : out).command;
      assert.ok(out === (exact ?? text), `got ${out.length} characters: ${out.slice(0, 40)} ... ${out.slice(-40)}`);
      assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
    });
  }
}

// N1, N6 and N7 property test. Texts are glued together from overlapping pieces; the check
// finds every match itself, from the written rules only:
//   email      local@domain.tld, longest run of address characters
//   term       the literal text, any case, anywhere
//   read path  the literal text; one that starts like an address does not count
//              right after a character that can belong to an address (L2)
//   home       the literal path
//   username   the literal name
//   key        an sk- shape, or the value of an API_KEY=value inside a line
// Neighbour rules: a read path or home path is not followed by a word
// character, a username neither followed nor preceded by one, and an sk- key
// not preceded by one. "-" and "_" count as word characters, except "-" before
// a key. Every candidate counts at first; one whose neighbour rule is broken by
// a character that no remaining candidate covers is dropped, until nothing more
// is dropped (N7 restated). So matches that need each other all stay.
// Where the written rules leave it open whether something is a match (say a
// path followed by "."), the text is thrown away rather than judged.

const LOCAL = /[A-Za-z0-9._%+-]/;
const PROP_PATHS = [`/var/Orchid/${ADDR}`, ADDR, `client/${ADDR}`, "/var/Orchid", "/home/dev/plans", "/srv/Blue Orchid", `/home/dev/${ADDR}`, "plans"];
const PROP_TERMS = [`${ADDR} (Ops)`, `Contact ${ADDR}`, `Alex <${ADDR}>`, "Blue Orchid", "Orchid Lane", `${at}example.org`, "Lane dev", "dev plans", "Orchid/alex", "plans /home", "org (Ops) Blue", "see /var", "API_KEY=Blue", "Mn34 now", KEY.slice(0, 9)];
const PROP_FILL = ["senior.", "x", ".uk", " (Ops)", "(Ops)", "Contact ", "Orchid", "Blue ", " Lane", "see ", "mail ", "dev", " dev ", "/home/dev", "/home/dev/", "/notes.md", "/", " ", " ", ", ", " now ", "client/", "ORCHID LANE", "/var", ADDR, `senior.${ADDR}`, `${ADDR}.uk`, KEY, ` ${KEY}`, "see x API_KEY=", "see x API_KEY=Blue", "plans", "-", "_"];

// mulberry32: a small seeded generator, so every run builds the same texts.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function occurrences(text, needle) {
  const out = [];
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) out.push([i, i + needle.length]);
  return out;
}

// Every match in `text`, or null when the written rules do not settle one.
function findMatches(text, { terms, paths }) {
  if (/\.\.|@[A-Za-z0-9._%+-]*@|@(?![A-Za-z0-9])/.test(text)) return null;
  const found = [];
  const open = [];
  const add = (s, e, kind) => found.push({ s, e, kind });
  for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    const e = m.index + m[0].length;
    if (/^[.%+-]/.test(m[0]) || /^(?:[\w-]|\.\w)/.test(text.slice(e))) return null;
    add(m.index, e, "<email>");
  }
  const low = text.toLowerCase();
  for (const t of terms) for (const [s, e] of occurrences(low, t.toLowerCase())) add(s, e, "<private>");
  // At the start of a line a value runs to the end of the line; only values
  // inside a line are judged here.
  if (/API_KEY=(?:\s|$)|^\s*[\w-]*API_KEY=/.test(text)) return null;
  for (const m of text.matchAll(/API_KEY=(\S+)/g)) add(m.index + 8, m.index + m[0].length, "<redacted>");

  // Candidates whose neighbours decide: `sides` lists the neighbour positions.
  const waiting = [];
  for (const [s] of occurrences(text, "sk-")) {
    const run = /^sk-[A-Za-z0-9_-]*/.exec(text.slice(s));
    // The rules do not say how short a key may be: 24 characters after "sk-" is
    // enough, fewer than 10 is taken as no key, and in between is not judged.
    const length = run[0].length - 3;
    if (length >= 10 && length < 24) return null;
    if (length >= 24) waiting.push({ s, e: s + run[0].length, kind: "<redacted>", sides: [s - 1], key: true });
  }
  for (const { path: p, label } of paths) {
    for (const [s, e] of occurrences(low, p.toLowerCase())) {
      if (p === ADDR && s > 0 && LOCAL.test(text[s - 1])) continue;
      if (text.slice(s, e) === p) waiting.push({ s, e, kind: label, sides: [e] });
      else open.push([s, e]);
    }
  }
  for (const [s, e] of occurrences(text, OPTS.home)) waiting.push({ s, e, kind: "~", sides: [e] });
  for (const [s, e] of occurrences(text, OPTS.user)) waiting.push({ s, e, kind: "<user>", sides: [s - 1, e] });
  const word = (c, i) => (c.key ? /^[A-Za-z0-9_]$/ : /^[A-Za-z0-9_-]$/).test(text[i] ?? "");
  const free = (c, i) => (c.key ? !word(c, i) : /^[ ,/()<>]?$/.test(text[i] ?? ""));
  // The candidates left when `passes(c, i)` says which visible neighbours are fine.
  const remaining = (passes) => {
    let list = waiting;
    for (let before = -1; before !== list.length; ) {
      before = list.length;
      const all = [...found, ...list];
      list = list.filter((c) => c.sides.every((i) => passes(c, i) || all.some((f) => f.s <= i && f.e > i)));
    }
    return list;
  };
  // A neighbour such as "." is unsettled: judge it both ways. A candidate that
  // stays only when "." is fine is open.
  const strict = remaining(free);
  for (const c of remaining((c, i) => !word(c, i))) if (!strict.includes(c)) open.push([c.s, c.e]);
  for (const c of strict) add(c.s, c.e, c.kind);
  // An unsettled candidate inside one settled match makes no difference.
  if (open.some(([s, e]) => !found.some((f) => f.s <= s && f.e >= e))) return null;
  return found;
}

function mergeStretches(found) {
  const out = [];
  for (const f of [...found].sort((a, b) => a.s - b.s || b.e - a.e)) {
    const last = out[out.length - 1];
    if (last && f.s < last.e) {
      last.e = Math.max(last.e, f.e);
      last.matches.push(f);
    } else out.push({ s: f.s, e: f.e, matches: [f] });
  }
  return out;
}

const MARKERS = /<(?:redacted|private|email|user|read-dir|read-file)>|~/g;

// True if every literal piece of `out` can be placed, in order, in the parts of
// `text` that no match covers. A piece that cannot holds a covered character.
function onlyUncoveredTextLeft(out, text, stretches) {
  const gaps = [];
  let pos = 0;
  for (const st of stretches) {
    gaps.push(text.slice(pos, st.s));
    pos = st.e;
  }
  gaps.push(text.slice(pos));
  let g = 0;
  let from = 0;
  for (const piece of out.split(MARKERS)) {
    if (!piece) continue;
    let i = -1;
    while (g < gaps.length && (i = gaps[g].indexOf(piece, from)) < 0) {
      g += 1;
      from = 0;
    }
    if (g >= gaps.length) return false;
    from = i + piece.length;
  }
  return true;
}

// The markers a merged stretch may get. A term that lies strictly inside an
// address keeps the older rule (F4, H4), where <email> is also right.
// A key shape in the stretch always gives <redacted> (N6).
function allowedMarkers(st) {
  if (st.matches.some((m) => m.kind === "<redacted>")) return ["<redacted>"];
  const longest = Math.max(...st.matches.map((m) => m.e - m.s));
  const byLength = st.matches.filter((m) => m.e - m.s === longest).map((m) => m.kind);
  const terms = st.matches.filter((m) => m.kind === "<private>");
  if (!terms.length) return byLength;
  const inAddress = terms.every((t) => st.matches.some((m) => m.kind === "<email>" && m.s <= t.s && m.e >= t.e && m.e - m.s > t.e - t.s));
  return inAddress ? ["<private>", "<email>", ...byLength] : ["<private>"];
}

// True if `out` is the uncovered text with exactly one allowed marker per stretch.
function hasExpectedShape(out, text, stretches) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let re = "^";
  let pos = 0;
  for (const st of stretches) {
    re += `${esc(text.slice(pos, st.s))}(?:${allowedMarkers(st).join("|")})`;
    pos = st.e;
  }
  return new RegExp(`${re}${esc(text.slice(pos))}$`).test(out);
}

const PROP_SEED = 20261222;
const PROP_COUNT = 4000;

// The judged cases, built once: { n, text, opts, stretches }.
let propCases = null;
function propertyCases() {
  if (propCases) return propCases;
  const rand = rng(PROP_SEED);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  propCases = [];
  for (let n = 0; propCases.length < PROP_COUNT && n < PROP_COUNT * 20; n += 1) {
    const terms = [...new Set([pick(PROP_TERMS), pick(PROP_TERMS), pick(PROP_TERMS)])];
    const paths = [...new Set([pick(PROP_PATHS), pick(PROP_PATHS)])].map((p) => ({ path: p, label: rand() < 0.5 ? DIR : FILE }));
    const sources = [...terms, ...paths.map((p) => p.path)];
    let text = "";
    for (let k = 2 + Math.floor(rand() * 5); k > 0; k -= 1) {
      const r = rand();
      if (r < 0.4) {
        // Overlap: append a source minus the part the text already ends with.
        const src = pick(sources);
        let shared = Math.min(src.length - 1, text.length);
        while (shared > 0 && !text.endsWith(src.slice(0, shared))) shared -= 1;
        text += src.slice(shared);
      } else if (r < 0.5) text += pick(sources).slice(0, 3 + Math.floor(rand() * 12));
      else text += pick(PROP_FILL);
    }
    const found = findMatches(text, { terms, paths });
    if (!found || !found.length) continue;
    propCases.push({ n, text, opts: { ...OPTS, terms, paths }, stretches: mergeStretches(found) });
  }
  return propCases;
}

const showCase = (c, name, out) => shownKey(`seed ${PROP_SEED}, case ${c.n}, ${name}\n  text:  ${JSON.stringify(c.text)}\n  terms: ${JSON.stringify(c.opts.terms)}\n  paths: ${JSON.stringify(c.opts.paths)}\n  got:   ${JSON.stringify(out)}`);

function runProperty(check) {
  const cases = propertyCases();
  assert.equal(cases.length, PROP_COUNT, "setup: too few usable texts were built");
  const overlapping = cases.filter((c) => c.stretches.some((s) => s.matches.length > 1)).length;
  assert.ok(overlapping > PROP_COUNT / 4, `setup: only ${overlapping} texts hold overlapping matches`);
  const keyed = cases.filter((c) => c.stretches.some((s) => s.matches.length > 1 && s.matches.some((m) => m.kind === "<redacted>"))).length;
  assert.ok(keyed > PROP_COUNT / 40, `setup: only ${keyed} texts hold a key shape that overlaps another match`);
  let bad = 0;
  let first = null;
  for (const c of cases) {
    const r = check(c);
    if (!r) continue;
    bad += 1;
    if (!first || c.text.length < first.c.text.length) first = { c, ...r };
  }
  assert.equal(bad, 0, bad ? `${bad} of ${cases.length} texts failed; shortest: ${showCase(first.c, first.name, first.out)}` : "");
}

test(`N1, N6, N7 (property, seed ${PROP_SEED}): no character covered by any match survives redact()`, () => {
  runProperty((c) => {
    const out = redact(c.text, c.opts);
    return onlyUncoveredTextLeft(out, c.text, c.stretches) ? null : { name: "redact()", out };
  });
});

test(`N1, N6, N7 (property, seed ${PROP_SEED}): no character covered by any match survives redactArgs()`, () => {
  runProperty((c) => {
    const args = redactArgs({ command: c.text }, c.opts);
    const parsed = typeof args === "string" ? JSON.parse(args) : args;
    return onlyUncoveredTextLeft(parsed.command, c.text, c.stretches) ? null : { name: "redactArgs()", out: parsed.command };
  });
});

test(`N1, N6, N7 (DERIVED, property, seed ${PROP_SEED}): redact() gives each merged stretch exactly one marker of the right kind and keeps all other text`, () => {
  runProperty((c) => {
    const out = redact(c.text, c.opts);
    return hasExpectedShape(out, c.text, c.stretches) ? null : { name: "redact()", out };
  });
});

// N8: common ways a secret is passed. The value goes, the name stays.
// VAL is a harmless made-up value; nothing in it looks like a real key.

const VAL = ["Vq7", "Lm2", "Xz9"].join("");
const R = "<redacted>";
const TERM8 = { terms: ["Blue Orchid"] };
const parseArgs = (args) => (typeof args === "string" ? JSON.parse(args) : args);

// The rules do not say whether the quotes around a hidden value stay, so a
// marker between a matching pair of quotes counts as the bare marker. A single
// leftover quote does not.
const bareMarkers = (s) => s.replace(/(\\?["'])<redacted>\1/g, R);

const N8_HIDDEN = [
  // [letter and origin, what, text, expected redact() output, options]
  ["a", "--env=NAME=value", `x --env=API_KEY=${VAL}`, `x --env=API_KEY=${R}`],
  ["a", "-e=NAME=value", `x -e=API_KEY=${VAL}`, `x -e=API_KEY=${R}`],
  ["a", "an assignment inside another", `FOO=API_KEY=${VAL}`, `FOO=API_KEY=${R}`],
  ["a", "a chain of assignments", `x A=B=C=D=API_KEY=${VAL} now`, `x A=B=C=D=API_KEY=${R} now`],
  ["a (DERIVED)", "a name with '-' and small letters inside another assignment", `x --set=api-key=${VAL} now`, `x --set=api-key=${R} now`],
  ["a (DERIVED)", "docker run with several settings", `docker run --rm --env=API_KEY=${VAL} --env=MODE=fast -p 80:80 app`, `docker run --rm --env=API_KEY=${R} --env=MODE=fast -p 80:80 app`],
  ["a", "docker build with --build-arg=NAME=value", `docker build --build-arg=NPM_TOKEN=${VAL} -t app .`, `docker build --build-arg=NPM_TOKEN=${R} -t app .`],
  ["a", "a quoted URL whose query ends in a secret", `curl "https://x.example/?a=1&api_key=${VAL}"`, `curl "https://x.example/?a=1&api_key=${R}"`],
  ["a", "a quoted URL with other parameters around the secret", `curl -s "https://x.example/v1?a=1&api_key=${VAL}&b=2" -o out.json`, `curl -s "https://x.example/v1?a=1&api_key=${R}&b=2" -o out.json`],
  ["a", "a URL query value that ends at '#'", `open "https://x.example/?api_key=${VAL}#top" now`, `open "https://x.example/?api_key=${R}#top" now`],
  ["a", "a URL without quotes keeps its other parameters", `see https://x.example/?api_key=${VAL}&page=2 now`, `see https://x.example/?api_key=${R}&page=2 now`],
  ["a (DERIVED)", "two secrets in one URL query", `see 'https://x.example/?token=${VAL}&page=2&client_secret=${VAL}' now`, `see 'https://x.example/?token=${R}&page=2&client_secret=${R}' now`],
  ["a (DERIVED)", "a value that runs into a private term", "x --env=API_KEY=Blue Orchid now", `x --env=API_KEY=${R} now`, TERM8],
  ["b", "an open quote at the start of a line", `API_KEY="${VAL} def`, `API_KEY=${R}`],
  ["b", "an open quote inside a line", `x API_KEY="${VAL} def ghi`, `x API_KEY=${R}`],
  ["b", "an open quote hides to the end of its own line only", `x API_KEY="${VAL} def\nnext line`, `x API_KEY=${R}\nnext line`],
  ["b (DERIVED)", "an open single quote", `x API_KEY='${VAL} def`, `x API_KEY=${R}`],
  ["c", "--api-key and a word", `cli --api-key ${VAL} go`, `cli --api-key ${R} go`],
  ["c", "--token and a word at the end", `cli --token ${VAL}`, `cli --token ${R}`],
  ["c", "--password and a quoted value with a space", `cli --password "${VAL} b" go`, `cli --password ${R} go`],
  ["c (DERIVED)", "--password and a value in single quotes", `cli --password '${VAL} b' go`, `cli --password ${R} go`],
  ["c (DERIVED)", "two secret flags", `cli --token ${VAL} --region us --client-secret ${VAL} go`, `cli --token ${R} --region us --client-secret ${R} go`],
  ["c (DERIVED)", "a flag inside a quoted command", `bash -c "cli --token ${VAL}" now`, `bash -c "cli --token ${R}" now`],
  ["c (DERIVED)", "a value that runs into a private term", "cli --token Blue Orchid go", `cli --token ${R} go`, TERM8],
  ["c (DERIVED)", "a value that holds the home path", "cli --token /home/dev/a go", `cli --token ${R} go`],
  ["d", "Bearer", `Authorization: Bearer ${VAL}`, `Authorization: Bearer ${R}`],
  ["d", "Basic in small letters", `authorization: basic ${VAL}`, `authorization: basic ${R}`],
  ["d", "token", `Authorization: token ${VAL}`, `Authorization: token ${R}`],
  ["d", "capital letters", `AUTHORIZATION: BEARER ${VAL}`, `AUTHORIZATION: BEARER ${R}`],
  ["d", "curl with the header in double quotes", `curl -H "Authorization: Bearer ${VAL}" https://x.example/a`, `curl -H "Authorization: Bearer ${R}" https://x.example/a`],
  ["d", "curl with the header in single quotes and a second header", `curl -H 'Authorization: Basic ${VAL}' -H 'Accept: text/html' https://x.example/a`, `curl -H 'Authorization: Basic ${R}' -H 'Accept: text/html' https://x.example/a`],
  ["d (DERIVED)", "a value that runs into a private term", 'curl -H "Authorization: Bearer Blue Orchid" x', `curl -H "Authorization: Bearer ${R}" x`, TERM8],
  ["e", "a JSON member", `{"api_key":"${VAL}"}`, `{"api_key":${R}}`],
  ["e", "a JSON member with a space, next to a number", `{"apiKey": "${VAL}", "b": 1}`, `{"apiKey": ${R}, "b": 1}`],
  ["e", "single quotes", `{'token': '${VAL}'}`, `{'token': ${R}}`],
  ["e", "escaped quotes", `{\\"api_key\\":\\"${VAL}\\",\\"b\\":2}`, `{\\"api_key\\":${R},\\"b\\":2}`],
  ["e (DERIVED)", "a value with a space", `{"password":"${VAL} b","c":"d"}`, `{"password":${R},"c":"d"}`],
  ["e (DERIVED)", "a value that holds an escaped quote", `{"password":"aa\\"${VAL}","c":"d"}`, `{"password":${R},"c":"d"}`],
  ["e (DERIVED)", "a value that is a private term", '{"api_key":"Blue Orchid","c":"Blue Orchid"}', `{"api_key":${R},"c":"<private>"}`, TERM8],
  ["e (DERIVED)", "curl with a JSON body", `curl -X POST https://x.example/v1 -d '{"model":"m1","api_key":"${VAL}","max_tokens":4000}'`, `curl -X POST https://x.example/v1 -d '{"model":"m1","api_key":${R},"max_tokens":4000}'`],
  ["f", "a key shape as the name before an assignment", `${SK}=API_KEY=abc`, `${R}=API_KEY=${R}`],
  ["f (DERIVED)", "the same inside a line", `see ${SK}=API_KEY=${VAL} now`, `see ${R}=API_KEY=${R} now`],
];

// Texts redact() leaves as they are today (checked on f4f37e7) and must still.
// The token counts added below are the exception: they are hidden on f4f37e7.
const N8_VISIBLE = [
  ["prose with a secret word", "the token was refused"],
  ["prose with 'key'", "the key point is that a password is required"],
  ["a plain 'key: value'", "key: value"],
  ["a plain 'token: word'", "token: expired"],
  ["a count after a colon", "tokens: 12"],
  ["a name with no value", "export API_KEY"],
  ["a name with '=' and no value", "API_KEY="],
  ["a code line that reads a variable", "return process.env.API_KEY;"],
  ["typed parameters", "function send(token: string, key: number) {}"],
  ["a type with a secret name", "type A = { apiKey: string }"],
  ["a loop over keys", "for (const key of keys) show(key)"],
  ["a switch case", "case 'token': return 1"],
  ["a ternary with quoted words", "token ? 'a' : 'b'"],
  ["ordinary settings", "PORT=4321 NODE_ENV=test npm start"],
  ["ordinary nested settings", "docker run --env=MODE=fast --env=PORT=80 app"],
  ["an ordinary docker build", "docker build --build-arg=NODE_VERSION=22 -t app ."],
  ["an ordinary URL query", 'curl "https://x.example/?page=2&sort=asc#top" -o out.json'],
  ["a secret word as a query value", "see https://x.example/?q=token&page=2 now"],
  ["a flag followed by another flag", "cli --token --verbose go"],
  ["a flag followed by a short flag", "cli --token -v go"],
  ["a flag at the end", "cli --token"],
  ["a flag at the end of its line (DERIVED)", "cli --token\nnext line"],
  ["a name after one '-'", "cli -token abc go"],
  ["an ordinary flag and its value", "cli --region us --verbose go"],
  ["a search for a secret word", 'grep -rn "api_key" src/ --include token.js'],
  ["prose about authorization", "the authorization was refused"],
  ["an authorization header with no scheme", "Authorization: none"],
  ["another header", 'curl -H "Accept: text/html" https://x.example/a'],
  ["prose about a bearer", "the bearer of this note"],
  ["token counts in JSON", '{"input_tokens":123,"output_tokens": 45}'],
  ["true, false and null in JSON", '{"token":null,"key":true,"password": false}'],
  ["an array in JSON", '{"keys":["a","b"]}'],
  ["an object in JSON", '{"token":{"count":3}}'],
  ["counts in escaped JSON", '{\\"input_tokens\\":123,\\"token\\":null}'],
  ["a secret word as a JSON value", '{"type":"token","name":"key"}'],
  ["a JSON member with an ordinary name", '{"model":"m1","path":"src/token.js"}'],
];

// Token counts: a value of digits only stays when the name ends in "tokens".
N8_VISIBLE.push(
  ["a token count as an assignment", "max_tokens=4000"],
  ["a token count inside a line", "run max_tokens=4000 now"],
  ["a token count as a flag with '='", "cli --max-tokens=4000 go"],
  ["a token count as a flag and a word", "cli --max-tokens 4000 go"],
  ["a token count as a JSON string", '{"max_tokens":"4000","model":"m1"}'],
  ["a token count in capital letters (DERIVED)", "run MAX_TOKENS=4000 now"],
  ["a token count inside another assignment (DERIVED)", "docker run --env=MAX_TOKENS=4000 app"],
  ["a token count in a URL query (DERIVED)", "see https://x.example/?max_tokens=4000&page=2 now"],
  ["a token count as an escaped JSON string (DERIVED)", '{\\"max_tokens\\":\\"4000\\"}'],
);
N8_HIDDEN.push(
  ["-count", "a name that ends in 'tokens' with letters in the value", "API_TOKENS=abc123", `API_TOKENS=${R}`],
  ["-count", "a digits-only value whose name ends in 'token'", "API_TOKEN=4000", `API_TOKEN=${R}`],
  ["-count (DERIVED)", "the same two as flags", "cli --api-tokens abc123 --api-token 4000 go", `cli --api-tokens ${R} --api-token ${R} go`],
  ["-count (DERIVED)", "the same two as JSON strings", '{"api_tokens":"abc123","api_token":"4000"}', `{"api_tokens":${R},"api_token":${R}}`],
  // The authorization header as an object member.
  ["d", "an authorization member in JSON", `{"Authorization":"Bearer ${VAL}"}`, `{"Authorization":"Bearer ${R}"}`],
  ["d", "an authorization member with a space, next to another header", `{"Authorization": "Bearer ${VAL}", "Accept": "text/html"}`, `{"Authorization": "Bearer ${R}", "Accept": "text/html"}`],
  ["d", "an authorization member in single quotes and small letters", `{'authorization': 'basic ${VAL}'}`, `{'authorization': 'basic ${R}'}`],
  ["d", "an authorization member in escaped quotes", `{\\"Authorization\\":\\"token ${VAL}\\",\\"b\\":2}`, `{\\"Authorization\\":\\"token ${R}\\",\\"b\\":2}`],
  ["d", "an authorization member with no known scheme goes whole", `{"Authorization":"${VAL} x","b":1}`, `{"Authorization":${R},"b":1}`],
  ["d (DERIVED)", "an authorization member that runs into a private term", '{"Authorization":"Bearer Blue Orchid","b":1}', `{"Authorization":"Bearer ${R}","b":1}`, TERM8],
);

for (const [id, what, text, expected, extra] of N8_HIDDEN) {
  const opts = { ...OPTS, ...extra };
  test(`N8${id}: ${what}: redact() hides the value and keeps the rest`, () => {
    const out = bareMarkers(redact(text, opts));
    assert.ok(out === bareMarkers(expected), `got: ${shown(shownKey(out))}`);
  });
  test(`N8${id}: ${what}: redactArgs() does the same and gives valid JSON`, () => {
    const out = bareMarkers(parseArgs(redactArgs({ command: text }, opts)).command);
    assert.ok(out === bareMarkers(expected), `got: ${shown(shownKey(out))}`);
  });
}

for (const [what, text] of N8_VISIBLE) {
  test(`N8 stays visible: ${what}, in redact() and redactArgs()`, () => {
    assert.equal(redact(text, OPTS), text);
    assert.equal(parseArgs(redactArgs({ command: text }, OPTS)).command, text);
  });
}

test("N8e: redactArgs() hides a string argument whose own key is a secret name, and only that", () => {
  const out = parseArgs(redactArgs({ api_key: VAL, apiKey: `${VAL} b`, "client-secret": VAL, url: "https://x.example/a" }, OPTS));
  assert.deepEqual(out, { api_key: R, apiKey: R, "client-secret": R, url: "https://x.example/a" });
});

test("N8e: redactArgs() keeps numbers, true, false and null under a secret name", () => {
  const args = { max_tokens: 4000, token: null, key: true, password: false, pattern: "token" };
  assert.deepEqual(parseArgs(redactArgs(args, OPTS)), args);
});

test("N8e (DERIVED): redactArgs() hides a string under a secret name inside a nested object", () => {
  const out = parseArgs(redactArgs({ env: { API_KEY: VAL, MODE: "fast" }, list: [{ token: VAL, n: 1 }] }, OPTS));
  assert.deepEqual(out, { env: { API_KEY: R, MODE: "fast" }, list: [{ token: R, n: 1 }] });
});

test("N8e (DERIVED): a secret argument that holds quotes, a line break and a private term is hidden whole and the output is valid JSON", () => {
  const out = parseArgs(redactArgs({ token: `a"${VAL}\n' Blue Orchid`, note: "Blue Orchid" }, { ...OPTS, ...TERM8 }));
  assert.deepEqual(out, { token: R, note: "<private>" });
});

test("N8-count: redactArgs() keeps a digits-only string under a name that ends in 'tokens', and hides the other two", () => {
  const out = parseArgs(redactArgs({ max_tokens: "4000", api_tokens: "abc123", api_token: "4000" }, OPTS));
  assert.deepEqual(out, { max_tokens: "4000", api_tokens: R, api_token: R });
});

test("N8d: redactArgs() hides a string under a key named Authorization, in any case, and keeps a known scheme word", () => {
  const args = { headers: { Authorization: `Bearer ${VAL}`, Accept: "text/html" }, authorization: `basic ${VAL}`, AUTHORIZATION: `${VAL} x` };
  const out = parseArgs(redactArgs(args, OPTS));
  assert.deepEqual(out, { headers: { Authorization: `Bearer ${R}`, Accept: "text/html" }, authorization: `basic ${R}`, AUTHORIZATION: R });
});

// Time: 200,000 characters of each shape, in a separate process with a time
// limit, so a version that is not linear cannot hang this file.
function timedRedaction(unit) {
  const script = `
    import { redact, redactArgs } from ${JSON.stringify(pathToFileURL(path.join(WT, "lib", "engine.mjs")).href)};
    const unit = ${JSON.stringify(unit)};
    const text = unit.repeat(Math.ceil(200000 / unit.length));
    const opts = ${JSON.stringify({ ...OPTS, ...TERM8 })};
    const t0 = performance.now();
    const out = redact(text, opts);
    const t1 = performance.now();
    const args = redactArgs({ command: text }, opts);
    const t2 = performance.now();
    let valid = true;
    try { if (typeof args === "string") JSON.parse(args); } catch { valid = false; }
    process.stdout.write(JSON.stringify({ redactMs: t1 - t0, argsMs: t2 - t1, valid, left: out.includes(${JSON.stringify(VAL)}) }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" });
  assert.notEqual(r.signal, "SIGKILL", "not finished after 10 s");
  let o = null;
  try {
    o = JSON.parse(r.stdout);
  } catch {}
  assert.ok(o, `the child printed no result: ${String(r.stderr).slice(0, 200)}`);
  return o;
}

for (const [id, what, unit] of [
  ["a", "nested assignments", `x --env=API_KEY=${VAL} app `],
  ["a", "URL queries", `"https://x.example/?a=1&api_key=${VAL}&b=2" `],
  ["b", "open quotes, one per line", `x API_KEY="${VAL} def\n`],
  ["c", "flags", `cli --api-key ${VAL} --password "${VAL} b" `],
  ["d", "authorization headers", `-H "Authorization: Bearer ${VAL}" `],
  ["e", "JSON members", `{"api_key":"${VAL}","n":1},`],
  ["e", "escaped JSON members", `{\\"api_key\\":\\"${VAL}\\"},`],
  ["f", "key shapes before assignments", `${SK}=API_KEY=${VAL} `],
]) {
  test(`N8${id}: 200,000 characters of ${what} are hidden in under 2 s, by redact() and by redactArgs()`, () => {
    const o = timedRedaction(unit);
    assert.ok(o.redactMs < 2000 && o.argsMs < 2000, `took ${o.redactMs.toFixed(0)} ms and ${o.argsMs.toFixed(0)} ms`);
    assert.equal(o.valid, true, "redactArgs() output is not valid JSON");
    assert.equal(o.left, false, "a value is still in the output");
  });
}

for (const [what, unit] of [
  ["one endless chain of assignments", "A="],
  ["one endless chain of secret names", "API_KEY="],
  ["open quotes on one line", 'x API_KEY="a '],
  ["flags with no value", "--token "],
  ["JSON names with an open value", '"api_key":"'],
  ["backslashes", "\\"],
  ["quotes", '"'],
  ["letters of a long name", "key_"],
  ["scheme words with no value", "Authorization: Bearer "],
]) {
  test(`N8 (DERIVED): 200,000 characters of ${what} take under 2 s and give valid JSON`, () => {
    const o = timedRedaction(unit);
    assert.ok(o.redactMs < 2000 && o.argsMs < 2000, `took ${o.redactMs.toFixed(0)} ms and ${o.argsMs.toFixed(0)} ms`);
    assert.equal(o.valid, true, "redactArgs() output is not valid JSON");
  });
}

// N2: a signal while the event log is still closing

const okClaude = (ctx, name) => writeStream(ctx, name, [claudeInit(ctx), claudeText("msg_n2_1", "Checked."), claudeResult(P1_REPORT)]);
const okCodex = (ctx, name) => writeStream(ctx, name, [...codexStart, codexMessage(P1_REPORT), codexDone]);

// Runs a review whose reviewer finishes normally while slow-log.mjs holds the
// end of the pass's event log. Once the hold is on and the reviewer has exited,
// sends SIGTERM; the held call goes on `afterMs` after the signal's delivery.
async function signalDuringLogClose({ engine, on = "close", afterMs = 50, inPass = 1 }) {
  const ctx = makeHome();
  const mark = path.join(ctx.home, "slow-log.jsonl");
  const last = engine === "claude" ? okClaude(ctx, "ok.jsonl") : okCodex(ctx, "ok.jsonl");
  const steps = [{ fixture: last, exitCode: 0 }];
  if (inPass === 2) steps.unshift({ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 });
  const bin = writeFake(ctx, engine, steps, { onSignal: "exit", graceMs: 0 });
  const h = await startReview(ctx, {
    engine,
    briefPath: writeBrief(ctx),
    bin,
    killAfterMs: 25000,
    nodeArgs: ["--import", pathToFileURL(SLOW_LOG).href],
    extraEnv: {
      SR_SLOW_LOG: `pass${inPass}.jsonl`,
      SR_SLOW_ON: on,
      SR_SLOW_TEXT: engine === "claude" ? '"type":"result"' : '"type":"turn.completed"',
      SR_SLOW_MARK: mark,
      SR_SLOW_AFTER: String(afterMs),
    },
  });
  const held = await waitFor(() => readJsonl(mark).find((e) => e.event === "held"), 15000, `the runner to ${on} pass${inPass}.jsonl`);
  const exited = await waitFor(() => records(ctx, "exit")[inPass - 1], 5000, "the reviewer to exit");
  await new Promise((r) => setTimeout(r, 200));
  const early = readJsonl(mark).some((e) => e.event === "released");
  const tSig = Date.now();
  if (h.child.exitCode === null && h.child.signalCode === null) process.kill(h.child.pid, "SIGTERM");
  const r = await h.done;
  return { ctx, r, tSig, held, exited, early, released: readJsonl(mark).find((e) => e.event === "released") };
}

const n2runs = new Map();
const n2 = (key, opts) => {
  if (!n2runs.has(key)) n2runs.set(key, signalDuringLogClose(opts));
  return n2runs.get(key);
};

function assertN2Setup(res) {
  assert.equal(res.early, false, "setup: the event log was finished before the signal");
  assert.ok(res.exited.t <= res.tSig, "setup: the reviewer exited after the signal");
  assert.equal(readJsonl(res.ctx.signalLog).length, 0, "setup: the reviewer got a signal, so it had not exited normally");
}

const agentSpans = (r) => r.spans.filter((s) => kindOf(s) === "agent").sort((a, b) => a.start - b.start);

function assertAgentInterrupted(r, index = 0) {
  const agents = agentSpans(r);
  assert.equal(agents.length, index + 1, `${agents.length} agent spans reached Sentry; spans: ${r.spans.map(brief).join("; ").slice(0, 300)}`);
  const s = agents[index];
  assert.ok(isError(s), `the agent span's status is ${s.status}, expected an error: ${brief(s)}`);
  assert.equal(s.data["review.interrupted"], "SIGTERM", `review.interrupted on the agent span: ${brief(s)}`);
}

function assertStopEnded(res) {
  const { r } = res;
  assert.equal(r.timedOut, false, "the runner was still running and was killed");
  assert.equal(r.code, 143, `${r.code === null ? `signal ${r.signal}` : `exit ${r.code}`} after SIGTERM, expected 143: ${errLine(r.stderr)}`);
  assert.ok(r.tEnd - res.tSig <= 8500, `the runner exited ${r.tEnd - res.tSig} ms after SIGTERM (budget about 8 s)`);
}

for (const engine of ["claude", "codex"]) {
  const opts = { engine };
  test(`N2 (seam: preloaded slow close): SIGTERM after the ${engine} reviewer exited normally but before its event log closed ends the agent span with error status and review.interrupted`, async () => {
    const res = await n2(engine, opts);
    assertN2Setup(res);
    assertAgentInterrupted(res.r);
  });

  test(`N2 (seam: preloaded slow close): in that ${engine} run summary.json marks pass 1 interrupted, no pass 2 starts and the runner exits 143`, async () => {
    const res = await n2(engine, opts);
    assertN2Setup(res);
    assertStopEnded(res);
    assert.equal(res.r.summary?.pass1?.interrupted, "SIGTERM", `pass1 in summary.json: ${shortJson(res.r.summary?.pass1)}`);
    assert.ok(!res.r.summary.pass2, `summary.json has a pass 2: ${shortJson(res.r.summary.pass2)}`);
    assert.equal(records(res.ctx, "start").length, 1, "a second pass was started after the signal");
  });

  test(`N2 (DERIVED, seam: preloaded slow write): the same when the ${engine} log's last write, not its close, is still pending at the signal`, async () => {
    const res = await n2(`${engine}+write`, { engine, on: "write" });
    assertN2Setup(res);
    assertStopEnded(res);
    assertAgentInterrupted(res.r);
    assert.equal(res.r.summary?.pass1?.interrupted, "SIGTERM", `pass1 in summary.json: ${shortJson(res.r.summary?.pass1)}`);
  });
}

test("N2 (DERIVED, seam: preloaded slow close): a log that closes 1.5 s after the signal, past the stop's 0.5 s wait, still leaves the agent span and summary.json interrupted", async () => {
  const res = await n2("late", { engine: "claude", afterMs: 1500 });
  assertN2Setup(res);
  assertStopEnded(res);
  assertAgentInterrupted(res.r);
  assert.equal(res.r.summary?.pass1?.interrupted, "SIGTERM", `pass1 in summary.json: ${shortJson(res.r.summary?.pass1)}`);
});

test("N2 (DERIVED, seam: preloaded slow close): SIGTERM while pass 2's log is closing marks pass 2's agent span interrupted and leaves pass 1's as it ended", async () => {
  const res = await n2("pass2", { engine: "claude", inPass: 2 });
  assertN2Setup(res);
  assertStopEnded(res);
  assertAgentInterrupted(res.r, 1);
  const first = agentSpans(res.r)[0];
  assert.ok(!isError(first) && first.data["review.interrupted"] === undefined, `pass 1's agent span: ${brief(first)}`);
  assert.equal(res.r.summary?.pass2?.interrupted, "SIGTERM", `pass2 in summary.json: ${shortJson(res.r.summary?.pass2)}`);
  assert.ok(!res.r.summary.pass1?.interrupted, `pass 1 is marked interrupted: ${shortJson(res.r.summary.pass1)}`);
});

for (const engine of ["claude", "codex"]) {
  test(`N2 (DERIVED): a ${engine} reviewer that answers SIGTERM by exiting 0 still leaves the agent span interrupted, in line with summary.json`, async () => {
    const ctx = makeHome();
    const events = engine === "claude" ? [claudeInit(ctx), claudeText("msg_n2_1", "Checked."), claudeResult(P1_REPORT), { __sleep: 30000 }] : [...codexStart, codexMessage(P1_REPORT), codexDone, { __sleep: 30000 }];
    const bin = writeFake(ctx, engine, [{ fixture: writeStream(ctx, "exit0.jsonl", events), exitCode: 0 }], { onSignal: "exit", graceMs: 0, signalExitCode: 0 });
    const h = await startReview(ctx, { engine, briefPath: writeBrief(ctx), bin, killAfterMs: 20000 });
    const started = await waitFor(() => records(ctx, "start")[0], 15000, "the fake reviewer to start");
    fakes.set(started.pid, bin);
    const lastType = engine === "claude" ? '"result"' : '"turn.completed"';
    await waitFor(() => {
      try {
        return fs.readFileSync(path.join(ctx.out, "pass1.jsonl"), "utf8").includes(lastType);
      } catch {
        return false;
      }
    }, 10000, "the runner to log the last event");
    const tSig = Date.now();
    process.kill(h.child.pid, "SIGTERM");
    const r = await h.done;
    assertStopEnded({ r, tSig });
    assertAgentInterrupted(r);
    assert.equal(r.summary?.pass1?.interrupted, "SIGTERM", `pass1 in summary.json: ${shortJson(r.summary?.pass1)}`);
  });
}

// N3 and N4: the lock

const deadPid = () => {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(isAlive(r.pid), false, "setup: the finished process still runs");
  return r.pid;
};

// Runs acquireLock(dir, opts) in a separate node process, with an fs double
// that records every call that changed the folder as { k, names, ok, code }.
// The clock is injected: it starts at 0 and only sleep(ms) and the hook move it.
//   renameError   from release() on, every rename throws this code (N3)
//   staleLock     the folder starts with a review.lock holding a dead pid
//   underGuard    what happens at the first touch of review.lock after this
//                 runner has created its guard (N4):
//                 { vanish: true|false, at: ms }  the lock is removed as if by
//                 another runner (or left), and the clock moves to `at`
function lockRun({ waitMs = 2000, renameError = null, staleLock = false, underGuard = null, keep = false }) {
  const dir = makeOutside("sr-round10-lock-");
  if (staleLock) fs.writeFileSync(path.join(dir, "review.lock"), `${deadPid()}\n`);
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const { acquireLock } = await import(${JSON.stringify(pathToFileURL(LOCK_MODULE).href)});
    const dir = ${JSON.stringify(dir)};
    const underGuard = ${JSON.stringify(underGuard)};
    const renameError = ${JSON.stringify(renameError)};
    const LOCK = "review.lock";
    const GUARD = ${JSON.stringify(GUARD)};
    let T = 0;
    let phase = "acquire";
    let guardMade = false;
    let hooked = false;
    let calls = 0;
    const changes = [];
    const nameOf = (a) => {
      const p = typeof a === "string" ? a : a instanceof URL ? a.pathname : null;
      return p !== null && path.dirname(path.resolve(p)) === dir ? path.basename(p) : null;
    };
    const writes = (f) => (typeof f === "number" ? (f & (fs.constants.O_CREAT | fs.constants.O_TRUNC)) !== 0 : typeof f === "string" && /[wa]/.test(f));
    const CHANGES = /^(writeFile|appendFile|unlink|rm|rmdir|rename|link|symlink|mkdir|copyFile|truncate|utimes|lutimes|chmod)(Sync)?$/;
    const double = new Proxy(fs, {
      get(t, k) {
        const v = t[k];
        if (typeof v !== "function") return v;
        return (...args) => {
          if ((calls += 1) > 100000) throw new Error("test double: more than 100000 fs calls");
          const key = String(k);
          const names = args.slice(0, 2).map(nameOf).filter((n) => n !== null);
          if (underGuard && guardMade && !hooked && names.includes(LOCK)) {
            hooked = true;
            if (underGuard.vanish) fs.rmSync(path.join(dir, LOCK), { force: true });
            T = underGuard.at;
          }
          const change = names.length > 0 && (CHANGES.test(key) || (/^open(Sync)?$/.test(key) && writes(args[1])));
          try {
            if (renameError && phase === "release" && /^rename/.test(key)) throw Object.assign(new Error(renameError + ": rename refused by the test"), { code: renameError });
            const out = v.apply(t, args);
            if (change) changes.push({ phase, k: key, names, ok: true });
            if (change && names.includes(GUARD) && fs.existsSync(path.join(dir, GUARD))) guardMade = true;
            return out;
          } catch (e) {
            if (change) changes.push({ phase, k: key, names, ok: false, code: e && e.code });
            throw e;
          }
        };
      },
    });
    const outcome = { stale: 0 };
    try {
      const h = acquireLock(dir, { fs: double, pid: process.pid, waitMs: ${Number(waitMs)}, now: () => T, sleep: (ms) => { T += Number(ms); }, onStale: () => { outcome.stale += 1; }, onGuardBusy: () => {} });
      outcome.result = h ? "handle" : "null";
      outcome.pid = process.pid;
      outcome.held = fs.existsSync(path.join(dir, LOCK)) ? fs.readFileSync(path.join(dir, LOCK), "utf8").trim() : null;
      outcome.afterAcquire = fs.readdirSync(dir).sort();
      phase = "release";
      if (h && !${keep}) { try { h.release(); } catch (e) { outcome.releaseThrew = String(e && e.code); } }
    } catch (e) {
      outcome.result = "threw";
      outcome.message = String(e && e.message).slice(0, 120);
    }
    outcome.hooked = hooked;
    outcome.changes = changes;
    outcome.left = fs.readdirSync(dir).sort();
    process.stdout.write(JSON.stringify(outcome));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  assert.notEqual(r.signal, "SIGKILL", "acquireLock or release() did not return within 5 s");
  let o = null;
  try {
    o = JSON.parse(r.stdout);
  } catch {}
  assert.ok(o, `the child printed no outcome: ${String(r.stderr).slice(0, 300)}`);
  return o;
}

const fmtChanges = (list) => list.map((c) => `${c.k} ${c.names.join(" to ")}${c.ok ? "" : ` (${c.code})`}`).join(", ");

for (const code of ["EIO", "EPERM", "EACCES"]) {
  const origin = code === "EIO" ? "" : " (DERIVED)";
  test(`N3${origin}: when release()'s rename fails with ${code}, nothing in the folder changes after review.lock is removed`, () => {
    const o = lockRun({ renameError: code });
    assert.equal(o.result, "handle", `setup: acquireLock: ${o.result} ${o.message ?? ""}`);
    const rel = o.changes.filter((c) => c.phase === "release");
    const removed = rel.findIndex((c) => c.ok && /^(unlink|rm)/.test(c.k) && c.names[0] === "review.lock");
    if (removed < 0) {
      assert.ok(o.left.includes("review.lock"), `review.lock went away by an unseen call: ${fmtChanges(rel)}`);
      return;
    }
    const later = rel.slice(removed + 1).filter((c) => c.ok);
    assert.deepEqual(fmtChanges(later), "", `after review.lock was removed the folder still changed; all calls in release(): ${fmtChanges(rel)}`);
  });

  test(`N3${origin}: after a release() whose rename failed with ${code}, its own guard is gone`, () => {
    const o = lockRun({ renameError: code });
    assert.equal(o.result, "handle", `setup: acquireLock: ${o.result} ${o.message ?? ""}`);
    assert.equal(o.left.includes(GUARD), false, `left in the folder: ${o.left.join(", ")}; calls in release(): ${fmtChanges(o.changes.filter((c) => c.phase === "release"))}`);
  });
}

test("N3 (DERIVED): with a working rename, review.lock is the last name release() removes and the folder ends empty", () => {
  const o = lockRun({});
  assert.equal(o.result, "handle", `setup: acquireLock: ${o.result} ${o.message ?? ""}`);
  const rel = o.changes.filter((c) => c.phase === "release" && c.ok);
  assert.ok(rel.length > 0 && rel[rel.length - 1].names[0] === "review.lock", `calls in release(): ${fmtChanges(rel)}`);
  assert.deepEqual(o.left, []);
});

const locksCreated = (o) => o.changes.filter((c) => c.phase === "acquire" && c.ok && c.names[c.names.length - 1] === "review.lock" && !/^(unlink|rm)/.test(c.k));

test("N4 (seam now/sleep): a stale lock that is already gone when inspected under the guard at 11 ms is not created with waitMs 10; acquireLock returns null", () => {
  const o = lockRun({ waitMs: 10, staleLock: true, underGuard: { vanish: true, at: 11 }, keep: true });
  assert.equal(o.hooked, true, `setup: review.lock was never looked at under the guard: ${fmtChanges(o.changes)}`);
  assert.equal(o.result, "null", `acquireLock: ${o.result} ${o.message ?? ""}; calls: ${fmtChanges(o.changes)}`);
  assert.equal(locksCreated(o).length, 0, `review.lock was created past the deadline: ${fmtChanges(o.changes)}`);
});

test("N4 (seam now/sleep): after that null the runner has removed its own guard and left no lock", () => {
  const o = lockRun({ waitMs: 10, staleLock: true, underGuard: { vanish: true, at: 11 }, keep: true });
  assert.equal(o.hooked, true, `setup: review.lock was never looked at under the guard: ${fmtChanges(o.changes)}`);
  assert.deepEqual(o.left, [], `left in the folder: ${o.left.join(", ")}; calls: ${fmtChanges(o.changes)}`);
});

test("N4 (seam now/sleep): a runner that itself removes the stale lock under the guard still gets the lock when the clock has passed waitMs (recorded exception)", () => {
  const o = lockRun({ waitMs: 10, staleLock: true, underGuard: { vanish: false, at: 11 }, keep: true });
  assert.equal(o.hooked, true, `setup: review.lock was never looked at under the guard: ${fmtChanges(o.changes)}`);
  assert.equal(o.result, "handle", `acquireLock: ${o.result} ${o.message ?? ""}; calls: ${fmtChanges(o.changes)}`);
  assert.equal(o.held, String(o.pid), "review.lock does not hold this runner's pid");
  assert.deepEqual(o.afterAcquire, ["review.lock"], "the guard was left behind");
});

test("N4 (DERIVED, seam now/sleep): a lock that is gone under the guard with time left is still acquired", () => {
  const o = lockRun({ waitMs: 2000, staleLock: true, underGuard: { vanish: true, at: 5 }, keep: true });
  assert.equal(o.hooked, true, `setup: review.lock was never looked at under the guard: ${fmtChanges(o.changes)}`);
  assert.equal(o.result, "handle", `acquireLock gave up with time left: ${o.result} ${o.message ?? ""}; calls: ${fmtChanges(o.changes)}`);
  assert.equal(o.held, String(o.pid), "review.lock does not hold this runner's pid");
  assert.deepEqual(o.afterAcquire, ["review.lock"], "the guard was left behind");
});
