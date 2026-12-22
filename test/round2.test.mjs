// Regression tests for review round 2, decisions E1 to E9
// (BUILD_NOTES/fix-list-round2.md). Black-box: the runner is driven through
// its CLI and env with fake codex/claude binaries and a local stand-in for
// Sentry on 127.0.0.1; pure functions are called through their exports.
// Secret-looking values are built by concatenation and live only in temp dirs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redact, seriousFindings } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "runner", "fake-cli.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const FIX = path.join(HERE, "fixtures", "round2");
const SID = "5f0c2a7e-1111-4222-8333-444455556666";
const TID = "01a29b7b-0000-7000-8000-00000000abcd";
const CODEX_MODEL = "gpt-test-model";

// Cleanup bookkeeping (copied from runner.test.mjs, which exports nothing)
const children = new Set();
const servers = new Set();
const tempDirs = new Set();
after(() => {
  for (const c of children) {
    try {
      c.kill("SIGKILL");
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
  return "other";
};

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round2-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "client.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  return { home, target, out: path.join(home, "runs", "r1"), record: path.join(home, "calls.jsonl") };
}

function writeFake(ctx, kind, steps, name = `fake-${kind}.mjs`) {
  const bin = path.join(ctx.home, "bin", name);
  fs.writeFileSync(bin, `#!${process.execPath}\n${fs.readFileSync(FAKE_CLI, "utf8")}`);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(bin + ".json", JSON.stringify({ kind, record: ctx.record, steps }));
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

function writeTerms(ctx, lines) {
  const dir = path.join(ctx.home, ".config", "agent-harness");
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, "private-terms.txt");
  fs.writeFileSync(p, lines);
  return p;
}

function calls(ctx) {
  if (!fs.existsSync(ctx.record)) return [];
  return fs.readFileSync(ctx.record, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function runReview(ctx, { engine, arm = "sibling", run = "T1", model, briefPath, bin, out = ctx.out, cwd = WT }) {
  const sentry = await startSentry();
  const args = [REVIEW, "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", out];
  if (engine) args.splice(1, 0, "--engine", engine);
  if (model ?? (engine === "codex" ? CODEX_MODEL : undefined)) args.push("--model", model ?? CODEX_MODEL);
  const env = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: ctx.home,
    SENTRY_DSN: sentry.dsn,
    SENTRY_ENVIRONMENT: "test",
  };
  if (engine === "claude") env.CLAUDE_BIN = bin;
  else env.CODEX_BIN = bin;
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
    child.on("close", (c, sig) => {
      clearTimeout(timer);
      resolve(c ?? (sig ? 128 : 1));
    });
  });
  children.delete(child);
  await new Promise((r) => setTimeout(r, 200));
  await sentry.close();
  const outAbs = path.resolve(cwd, out);
  const summaryPath = path.join(outAbs, "summary.json");
  let summary = null;
  if (fs.existsSync(summaryPath)) {
    try {
      summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    } catch {}
  }
  return { code, stdout, stderr, bodies: sentry.bodies, spans: spansFrom(sentry.bodies), summary };
}

const tail = (s) => String(s).slice(-400);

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

function assertFailedPass(r, { passes = 1 } = {}) {
  assert.notEqual(r.code, 0, "run exited 0 after a failed pass");
  assert.ok(r.summary, `summary.json missing; stderr: ${tail(r.stderr)}`);
  assert.ok(summaryErrors(r.summary).length >= 1, `no error in summary.json: ${JSON.stringify(r.summary).slice(0, 300)}`);
  const agents = r.spans.filter((s) => kindOf(s) === "agent");
  assert.ok(agents.length >= passes, `expected an agent span; got ${agents.length} (Sentry requests: ${r.bodies.length})`);
  assert.ok(agents.some((s) => s.status && s.status !== "ok"), `agent span status: ${agents.map((s) => s.status).join(",")}`);
}

// A synthetic secret value that matches no key-shape prefix (sk-, ghp_, AKIA, xox).
const quotedSecret = () => "Qz7" + "pLmW4rT9" + "xK2vNb8" + "Hd3s";

// E1 (R9): quoted assignment values in tool arguments

test("E1: Claude tool argument with a quoted DEPLOY_TOKEN value does not reach Sentry", async () => {
  const ctx = makeHome();
  const value = quotedSecret();
  const command = "export DEPLOY_TOKEN=\"" + value + "\"";
  const fx = writeStream(ctx, "quoted-claude.jsonl", [
    { type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target },
    { type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command } }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 } }, session_id: SID },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok", is_error: false }] }, session_id: SID },
    { type: "assistant", message: { id: "msg_2", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 } }, session_id: SID },
    { type: "result", subtype: "success", is_error: false, session_id: SID, result: "## Findings\n\nNone.\n", total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } },
  ]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "tool"), "no tool span was sent");
  const all = r.bodies.map((b) => b.buf.toString("utf8")).join("\n");
  assert.equal(all.includes(value), false, "the quoted DEPLOY_TOKEN value reached Sentry");
});

test("E1: Codex command with a quoted DEPLOY_TOKEN value does not reach Sentry", async () => {
  const ctx = makeHome();
  const value = quotedSecret();
  const command = "/bin/zsh -lc 'export DEPLOY_TOKEN=\"" + value + "\" && echo ok'";
  const fx = writeStream(ctx, "quoted-codex.jsonl", [
    { type: "thread.started", thread_id: TID },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command, aggregated_output: "", exit_code: null, status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command, aggregated_output: "ok\n", exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "## Findings\n\nNone.\n" } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } },
  ]);
  const bin = writeFake(ctx, "codex", [{ fixture: fx, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "tool"), "no tool span was sent");
  const all = r.bodies.map((b) => b.buf.toString("utf8")).join("\n");
  assert.equal(all.includes(value), false, "the quoted DEPLOY_TOKEN value reached Sentry");
});

// E2 (R9): a private term cannot break a secret match

function syntheticPem() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lines = [];
  let seed = 11;
  for (let i = 0; i < 20; i++) {
    let line = "";
    for (let j = 0; j < 64; j++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      line += alphabet[seed % 64];
    }
    lines.push(line);
  }
  return { pem: "-----BEGIN " + "PRIVATE KEY-----\n" + lines.join("\n") + "\n-----END " + "PRIVATE KEY-----\n", lines };
}

test("E2: with the private term \"key\", a PEM private-key body is still removed", () => {
  const { pem, lines } = syntheticPem();
  const out = redact("config:\n" + pem + "done\n", { home: "/home/dev", user: "dev", terms: ["key"] });
  const leaked = lines.filter((l) => out.includes(l.slice(8, 40))).length;
  assert.equal(leaked, 0, `${leaked} of ${lines.length} private-key lines survived redaction`);
});

test("E2: with the private term \"token\", the value of an API_TOKEN assignment is still removed", () => {
  const value = "Wr5" + "tYc8Lp2" + "Nq6Jd0Z";
  const out = redact("API_TOKEN=" + value + "\n", { home: "/home/dev", user: "dev", terms: ["token"] });
  assert.equal(out.includes(value), false, "the API_TOKEN value survived redaction");
});

test("E2 (DERIVED): the private term itself is still replaced in ordinary text", () => {
  const out = redact("the Key point is here", { home: "/home/dev", user: "dev", terms: ["key"] });
  assert.equal(out.toLowerCase().includes("key"), false, `term survived: ${out.slice(0, 80)}`);
  assert.ok(out.includes("<private>"), `no <private> marker: ${out.slice(0, 80)}`);
});

// E3 (R9/D3): terms file behind an untraversable folder

for (const engine of ["claude", "codex"]) {
  test(`E3: a private-terms file behind a folder without traverse permission stops the ${engine} run before the reviewer and Sentry`, async () => {
    const ctx = makeHome();
    const p = writeTerms(ctx, "Some-Private-Name\n");
    const dir = path.dirname(p);
    fs.chmodSync(dir, 0o000);
    let reachable = true;
    try {
      fs.statSync(p);
    } catch {
      reachable = false;
    }
    assert.equal(reachable, false, "test setup: chmod 000 on the folder did not block lookup (running as root?)");
    const fx = engine === "claude" ? path.join(FIX1, "claude-pass1-finding.jsonl") : path.join(FIX1, "codex-pass1.jsonl");
    const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }]);
    const r = await runReview(ctx, { engine, arm: "plain", briefPath: writeBrief(ctx), bin });
    fs.chmodSync(dir, 0o700);
    assert.notEqual(r.code, 0, "run exited 0 when the private-terms lookup failed");
    assert.equal(fs.existsSync(ctx.record), false, "the reviewer binary was started");
    assert.equal(r.bodies.length, 0, `${r.bodies.length} requests reached Sentry`);
  });
}

test("E3 (DERIVED): an agent-harness folder without a private-terms file is fine (the run succeeds)", async () => {
  const ctx = makeHome();
  fs.mkdirSync(path.join(ctx.home, ".config", "agent-harness"), { recursive: true });
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 1);
});

// E4 (D7): every usage category reconciles to the result totals

test("E4: per pass, chat-span input, cache read, cache write and output tokens sum to the result totals, none below zero", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const agents = r.spans.filter((s) => kindOf(s) === "agent").sort((a, b) => a.start - b.start);
  assert.equal(agents.length, 2, `expected 2 agent spans, got ${agents.length}`);
  // Both fixtures' result usage: input 9, cache write 3000, cache read 6000; output 420 then 80.
  const expected = [
    { input: 9009, cacheRead: 6000, cacheWrite: 3000, output: 420 },
    { input: 9009, cacheRead: 6000, cacheWrite: 3000, output: 80 },
  ];
  agents.forEach((agent, i) => {
    const chats = r.spans.filter((s) => kindOf(s) === "chat" && s.parent === agent.id);
    assert.ok(chats.length > 0, `pass ${i + 1} has no chat spans`);
    const keys = Object.keys(chats[0].data).filter((k) => k.startsWith("gen_ai.usage."));
    const readKey = keys.find((k) => /cache/.test(k) && /read|cached/.test(k)) ?? keys.find((k) => k === "gen_ai.usage.input_tokens.cached");
    const writeKey = keys.find((k) => /cache/.test(k) && /write|creation/.test(k));
    assert.ok(readKey, `no cache-read usage attribute on chat spans: ${keys.join(",")}`);
    assert.ok(writeKey, `no cache-write usage attribute on chat spans: ${keys.join(",")}`);
    const sum = (k) => chats.reduce((n, s) => n + Number(s.data[k] || 0), 0);
    for (const s of chats) {
      for (const k of keys) assert.ok(Number(s.data[k] || 0) >= 0, `pass ${i + 1}: ${k} is negative on a chat span`);
    }
    const got = { input: sum("gen_ai.usage.input_tokens"), cacheRead: sum(readKey), cacheWrite: sum(writeKey), output: sum("gen_ai.usage.output_tokens") };
    assert.deepEqual(got, expected[i], `pass ${i + 1} chat-span usage sums`);
    if (keys.includes("gen_ai.usage.total_tokens")) {
      assert.equal(sum("gen_ai.usage.total_tokens"), expected[i].input + expected[i].output, `pass ${i + 1} total tokens`);
    }
  });
});

// E5 (D5): Codex success needs a report written by this invocation

test("E5: a Codex pass that exits 0 without writing a report fails, even when the output folder holds an old report with a P1", async () => {
  const ctx = makeHome();
  const binA = writeFake(ctx, "codex", [
    { fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "codex-pass2.jsonl"), exitCode: 0 },
  ]);
  const first = await runReview(ctx, { engine: "codex", arm: "sibling", run: "T1", briefPath: writeBrief(ctx), bin: binA });
  assert.equal(first.code, 0, `setup run exit ${first.code}: ${tail(first.stderr)}`);
  const second = { ...ctx, record: path.join(ctx.home, "calls-2.jsonl") };
  const binB = writeFake(second, "codex", [
    { fixture: path.join(FIX, "codex-no-report.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "codex-pass2.jsonl"), exitCode: 0 },
  ], "fake-codex-2.mjs");
  const r = await runReview(second, { engine: "codex", arm: "sibling", run: "T2", briefPath: writeBrief(ctx), bin: binB });
  assert.equal(calls(second).length, 1, "pass 2 ran on the previous run's report");
  assertFailedPass(r);
});

test("E5: a relative --out is resolved to one absolute report path for the Codex child", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [
    { fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "codex-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "codex", arm: "sibling", briefPath: writeBrief(ctx), bin, out: "runs/rel", cwd: ctx.home });
  const c = calls(ctx);
  assert.ok(c.length >= 1, `codex was not called; exit ${r.code}: ${tail(r.stderr)}`);
  const o = c[0].argv[c[0].argv.indexOf("-o") + 1];
  assert.ok(path.isAbsolute(o), `-o path is not absolute: ${o}`);
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(c.length, 2, "pass 2 did not run after a P1 in pass 1");
  const pass1 = path.join(ctx.home, "runs", "rel", "pass1.md");
  assert.ok(fs.existsSync(pass1), "pass1.md missing under the relative --out folder");
  assert.match(fs.readFileSync(pass1, "utf8"), /severity: P1/);
  assert.equal(fs.existsSync(path.join(ctx.target, "runs")), false, "a report folder was created inside the target");
});

// E6 (D5): a reviewer that fails to start is a recorded failed pass

for (const engine of ["claude", "codex"]) {
  test(`E6: a missing ${engine} binary is a failed pass: error in summary.json, error status on the agent span, flushed, non-zero exit`, async () => {
    const ctx = makeHome();
    const missing = path.join(ctx.home, "bin", `no-such-${engine}`);
    const r = await runReview(ctx, { engine, arm: "sibling", briefPath: writeBrief(ctx), bin: missing });
    assert.ok(r.bodies.length > 0, `nothing was flushed to Sentry; exit ${r.code}`);
    assertFailedPass(r);
  });
}

// E7 (D4): Questions at any heading depth

test("E7: a #### Questions subsection under a P2 finding does not count its P1 question", () => {
  const report = "### P2 — Minor\nseverity: P2\n\n#### Questions\n- severity: P1 if confirmed?\n";
  assert.equal(seriousFindings(report), 0);
});

test("E7: a #### Questions subsection inside a P1 finding keeps that finding as exactly one", () => {
  const report = "### P1 — Real issue\nseverity: P1\n\n#### Questions\n- severity: P0 if this runs in production?\n";
  assert.equal(seriousFindings(report), 1);
});

test("E7: the skipped region ends at the next heading of the same or shallower depth", () => {
  const report = "### P1 — First\nseverity: P1\n\n#### Questions\n- severity: P1 if confirmed?\n##### P0 — still a question\n\n### P1 — Second\nseverity: P1\n";
  assert.equal(seriousFindings(report), 2);
});

test("E7: a sibling run whose report has only a P2 and a nested P1 question runs no pass 2", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX, "claude-nested-questions.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 1, "pass 2 ran for a report with only a P2 and a question");
});

// E8 (D5): Claude success needs is_error === false

for (const [label, fixture] of [
  ["a result event without is_error", "claude-result-no-is-error.jsonl"],
  ["a result event with is_error null (DERIVED)", "claude-result-is-error-null.jsonl"],
]) {
  test(`E8: ${label} fails the run and starts no pass 2`, async () => {
    const ctx = makeHome();
    const bin = writeFake(ctx, "claude", [
      { fixture: path.join(FIX, fixture), exitCode: 0 },
      { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
    ]);
    const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
    assert.equal(calls(ctx).length, 1, "pass 2 ran after a result without is_error false");
    assertFailedPass(r);
  });
}

// E9 (R9): redaction time stays near linear

test("E9: redacting 32,000 letters with no separators takes under 200 ms", () => {
  const text = "a".repeat(32000);
  const opts = { home: "/home/dev", user: "dev", terms: ["Varnhollow"] };
  let best = Infinity;
  let out = "";
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    out = redact(text, opts);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  assert.equal(out, text, "plain letters were changed by redaction");
  assert.ok(best < 200, `best of 3 runs took ${best.toFixed(1)} ms`);
});

test("E9 (DERIVED): an email after 32,000 letters on another line is still redacted quickly", () => {
  const email = "dana.okafor" + "@" + "example.test";
  const text = "a".repeat(32000) + "\ncontact " + email + "\n";
  const t0 = process.hrtime.bigint();
  const out = redact(text, { home: "/home/dev", user: "dev", terms: [] });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(out.includes(email), false, "email survived redaction");
  assert.ok(ms < 400, `took ${ms.toFixed(1)} ms`);
});
