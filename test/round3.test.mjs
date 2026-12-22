// Regression tests for review round 3, decisions F1 to F6
// (BUILD_NOTES/fix-list-round3.md, reproductions in BUILD_NOTES/review-round3.md).
// Black-box: the runner is driven through its CLI and env with fake codex/claude
// binaries and a local stand-in for Sentry on 127.0.0.1; pure functions are
// called through their exports. Helpers are copied from round2.test.mjs.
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
import { redact, seriousFindings, parseClaude, claudeArgs } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "runner", "fake-cli.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const FIX2 = path.join(HERE, "fixtures", "round2");
const FIX = path.join(HERE, "fixtures", "round3");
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
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-round3-")));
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

const sentAll = (r) => r.bodies.map((b) => b.buf.toString("utf8")).join("\n");

// A synthetic secret value that matches no key-shape prefix (sk-, ghp_, AKIA, xox).
const fakeKeyValue = () => "Rv8" + "nKpQ2wX7" + "mJ4tLs9" + "Bc6e";

// F1 (R9, P0): an empty assignment never hides the next line

test("F1: an empty COMMENT= line does not stop redaction of the API_KEY value on the next line", () => {
  const value = fakeKeyValue();
  const out = redact("COMMENT=\nAPI_KEY=" + value + "\n", { home: "/home/dev", user: "dev", terms: [] });
  assert.equal(out.includes(value), false, "the API_KEY value survived redaction");
});

test("F1 (DERIVED): the line after the empty assignment keeps its key name and line break", () => {
  const value = fakeKeyValue();
  const out = redact("COMMENT=\nAPI_KEY=" + value + "\n", { home: "/home/dev", user: "dev", terms: [] });
  assert.match(out, /^COMMENT=\s*\nAPI_KEY=/, `layout changed: ${JSON.stringify(out.slice(0, 60))}`);
});

test("F1 (DERIVED): an empty secret-named assignment followed by another secret line still removes the second value", () => {
  const value = fakeKeyValue();
  const out = redact("DB_PASSWORD=\nDEPLOY_TOKEN=" + value + "\n", { home: "/home/dev", user: "dev", terms: [] });
  assert.equal(out.includes(value), false, "the DEPLOY_TOKEN value survived redaction");
});

test("F1 (DERIVED): an empty assignment followed by a plain line leaves that line as it was", () => {
  const out = redact("API_KEY=\nretry count is 3\n", { home: "/home/dev", user: "dev", terms: [] });
  assert.ok(out.includes("retry count is 3"), `next line changed: ${JSON.stringify(out.slice(0, 60))}`);
});

function claudeToolOutputStream(ctx, output) {
  return writeStream(ctx, "env-claude.jsonl", [
    { type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target },
    { type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "cat config/sample.env" } }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 } }, session_id: SID },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: output, is_error: false }] }, session_id: SID },
    { type: "assistant", message: { id: "msg_2", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 } }, session_id: SID },
    { type: "result", subtype: "success", is_error: false, session_id: SID, result: "## Findings\n\nNone.\n", total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } },
  ]);
}

function codexToolOutputStream(ctx, output) {
  const command = "/bin/zsh -lc 'cat config/sample.env'";
  return writeStream(ctx, "env-codex.jsonl", [
    { type: "thread.started", thread_id: TID },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command, aggregated_output: "", exit_code: null, status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command, aggregated_output: output, exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "## Findings\n\nNone.\n" } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } },
  ]);
}

for (const engine of ["claude", "codex"]) {
  test(`F1: a ${engine} tool output with an empty COMMENT= line before API_KEY=<value> sends no part of the value to Sentry`, async () => {
    const ctx = makeHome();
    const value = fakeKeyValue();
    const output = "COMMENT=\nAPI_KEY=" + value + "\n";
    const fx = engine === "claude" ? claudeToolOutputStream(ctx, output) : codexToolOutputStream(ctx, output);
    const bin = writeFake(ctx, engine, [{ fixture: fx, exitCode: 0 }]);
    const r = await runReview(ctx, { engine, arm: "plain", briefPath: writeBrief(ctx), bin });
    assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
    assert.ok(r.spans.some((s) => kindOf(s) === "tool"), "no tool span was sent");
    const all = sentAll(r);
    assert.equal(all.includes(value), false, "the API_KEY value reached Sentry");
    assert.equal(all.includes(value.slice(0, 10)), false, "part of the API_KEY value reached Sentry");
  });
}

// F2 (D4/E7, P1): questions in the structured report format

test("F2: findings: [] then questions: with an indented '- severity: P1 if retries are enabled?' counts 0", () => {
  const report = "verdict: APPROVE\n\nfindings: []\n\nquestions:\n  - severity: P1 if retries are enabled?\n";
  assert.equal(seriousFindings(report), 0);
});

test("F2: the review's own fenced structured format with findings: [] and a P1 question counts 0", () => {
  const report = "```text\nverdict: APPROVE\n\nfindings: []\n\nquestions:\n  - severity: P1 if retries are enabled?\n\nrule_hits: []\n```\n";
  assert.equal(seriousFindings(report), 0);
});

test("F2: a real structured finding still counts once", () => {
  const report = "findings:\n  - severity: P1\n    title: Retry loop drops the auth header\n    location: src/client.js:1\n\nquestions: []\n";
  assert.equal(seriousFindings(report), 1);
});

test("F2: the questions region ends at the next key of the same indent, so a later finding counts", () => {
  const report = "questions:\n  - severity: P1 if retries are enabled?\nfindings:\n  - severity: P0\n    title: Token written to the log\n";
  assert.equal(seriousFindings(report), 1);
});

test("F2 (DERIVED): a questions key nested inside a P2 finding hides its P1 question", () => {
  const report = "findings:\n  - severity: P2\n    title: Unclear name\n    questions:\n      - severity: P1 if this is public?\n";
  assert.equal(seriousFindings(report), 0);
});

test("F2 (DERIVED): a nested questions key inside a P1 finding keeps that finding and the next one", () => {
  const report = "findings:\n  - severity: P1\n    title: First\n    questions:\n      - severity: P0 if this runs in production?\n  - severity: P1\n    title: Second\n";
  assert.equal(seriousFindings(report), 2);
});

test("F2: a sibling run whose report is findings: [] plus a P1 question runs no pass 2", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX, "claude-structured-questions.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 1, "pass 2 ran for a report with no findings and only a question");
});

test("F2 (DERIVED): a sibling run whose structured report has a real P1 finding does run pass 2", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX, "claude-structured-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 2, "pass 2 did not run after a structured P1 finding");
});

// F3 (E5, P1): one run at a time per --out folder

for (const engine of ["codex", "claude"]) {
  const origin = engine === "codex" ? "" : " (DERIVED)";
  test(`F3${origin}: two ${engine} runs started together on one --out folder: one proceeds, the other stops before its reviewer and sends nothing`, async () => {
    const ctx = makeHome();
    const slow = path.join(FIX, `${engine}-slow-clean.jsonl`);
    const a = { ...ctx, record: path.join(ctx.home, "calls-a.jsonl") };
    const b = { ...ctx, record: path.join(ctx.home, "calls-b.jsonl") };
    const binA = writeFake(a, engine, [{ fixture: slow, exitCode: 0 }], `fake-${engine}-a.mjs`);
    const binB = writeFake(b, engine, [{ fixture: slow, exitCode: 0 }], `fake-${engine}-b.mjs`);
    const brief = writeBrief(ctx);
    const [ra, rb] = await Promise.all([
      runReview(a, { engine, arm: "plain", run: "A", briefPath: brief, bin: binA }),
      runReview(b, { engine, arm: "plain", run: "B", briefPath: brief, bin: binB }),
    ]);
    const started = [calls(a).length, calls(b).length];
    assert.deepEqual(started.slice().sort(), [0, 1], `reviewer starts per run (A, B): ${started.join(", ")}`);
    const [win, lose] = calls(a).length === 1 ? [ra, rb] : [rb, ra];
    assert.equal(win.code, 0, `winning run exit ${win.code}: ${tail(win.stderr)}`);
    assert.notEqual(lose.code, 0, "the second run on a busy --out folder exited 0");
    assert.equal(lose.bodies.length, 0, `the losing run sent ${lose.bodies.length} requests to Sentry`);

    // The lock is gone once the winner has exited: a third run succeeds.
    const c = { ...ctx, record: path.join(ctx.home, "calls-c.jsonl") };
    const binC = writeFake(c, engine, [{ fixture: slow, exitCode: 0 }], `fake-${engine}-c.mjs`);
    const rc = await runReview(c, { engine, arm: "plain", run: "C", briefPath: brief, bin: binC });
    assert.equal(rc.code, 0, `third run exit ${rc.code}: ${tail(rc.stderr)}`);
    assert.equal(calls(c).length, 1, "the third run did not start its reviewer");
  });
}

test("F3 (DERIVED): a run whose reviewer fails to start still releases the --out folder", async () => {
  const ctx = makeHome();
  const missing = path.join(ctx.home, "bin", "no-such-claude");
  const first = await runReview(ctx, { engine: "claude", arm: "plain", run: "A", briefPath: writeBrief(ctx), bin: missing });
  assert.notEqual(first.code, 0, "setup: a missing binary did not fail the run");
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", run: "B", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 1);
});

// F4 (R9, P1): emails go before private terms

test("F4: with the term \"project\", no part of alex@project.example remains, mailbox included", () => {
  const email = "alex" + "@" + "project.example";
  const out = redact("contact " + email + " today", { home: "/home/dev", user: "dev", terms: ["project"] });
  assert.equal(out.includes("alex"), false, `mailbox survived: ${out.slice(0, 80)}`);
  assert.equal(out.toLowerCase().includes("project"), false, `term survived: ${out.slice(0, 80)}`);
  assert.equal(out.includes(".example"), false, `domain survived: ${out.slice(0, 80)}`);
  assert.ok(out.includes("<email>"), `no <email> marker: ${out.slice(0, 80)}`);
});

test("F4: the term is still replaced elsewhere in the same text", () => {
  const email = "alex" + "@" + "project.example";
  const out = redact("the project plan; mail " + email, { home: "/home/dev", user: "dev", terms: ["project"] });
  assert.ok(out.includes("<private>"), `no <private> marker: ${out.slice(0, 80)}`);
  assert.equal(out.toLowerCase().includes("project"), false, `term survived: ${out.slice(0, 80)}`);
  assert.ok(out.includes("plan"), `ordinary text lost: ${out.slice(0, 80)}`);
});

test("F4 (DERIVED): a term that is the mailbox itself leaves no part of the address", () => {
  const email = "Alex" + "@" + "Example.test";
  const out = redact("from " + email, { home: "/home/dev", user: "dev", terms: ["alex"] });
  assert.equal(out.toLowerCase().includes("example.test"), false, `domain survived: ${out.slice(0, 80)}`);
  assert.ok(out.includes("<email>"), `no <email> marker: ${out.slice(0, 80)}`);
});

// F5 (P2): parser totals and synchronous start failures

const fixtureLines = (p) => fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim());

// The fix list says parseClaude "exposes result-event usage as the authoritative
// totals" without naming the field; accept any top-level field holding them.
function exposedTotals(r) {
  return Object.entries(r).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v) && "input" in v && "output" in v);
}

for (const [file, expected] of [
  ["claude-pass1-finding.jsonl", { input: 9, cacheRead: 6000, cacheWrite: 3000, output: 420 }],
  ["claude-pass2.jsonl", { input: 9, cacheRead: 6000, cacheWrite: 3000, output: 80 }],
]) {
  test(`F5: parseClaude totals for ${file} equal the result event's usage`, () => {
    const r = parseClaude(fixtureLines(path.join(FIX1, file)));
    const found = exposedTotals(r);
    const match = found.find(([, v]) => v.input === expected.input && v.cacheRead === expected.cacheRead && v.cacheWrite === expected.cacheWrite && v.output === expected.output);
    assert.ok(match, `no field equals the result usage ${JSON.stringify(expected)}; usage-like fields: ${JSON.stringify(Object.fromEntries(found)).slice(0, 300)}`);
  });
}

test("F5 (DERIVED from E8): parseClaude marks a result without is_error as not a success", () => {
  const r = parseClaude(fixtureLines(path.join(FIX2, "claude-result-no-is-error.jsonl")));
  assert.notEqual(r.isError, false, "a result without is_error parsed as isError false");
});

test("F5 (DERIVED from E8): parseClaude marks a result with is_error null as not a success", () => {
  const r = parseClaude(fixtureLines(path.join(FIX2, "claude-result-is-error-null.jsonl")));
  assert.notEqual(r.isError, false, "a result with is_error null parsed as isError false");
});

test("F5: a CLAUDE_BIN that is a directory is a failed pass: error in summary.json, non-zero exit", async () => {
  const ctx = makeHome();
  const dir = path.join(ctx.home, "bin", "claude-dir");
  fs.mkdirSync(dir);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin: dir });
  assertFailedPass(r);
});

test("F5: a CLAUDE_BIN that is a non-executable file is a failed pass: error in summary.json, non-zero exit", async () => {
  const ctx = makeHome();
  const file = path.join(ctx.home, "bin", "claude-not-exec");
  fs.writeFileSync(file, "#!/bin/sh\necho hello\n");
  fs.chmodSync(file, 0o644);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin: file });
  assertFailedPass(r);
});

test("F5 (DERIVED, review reproduction): a Codex brief too large for one argument (4 MiB) is a failed pass, not a crash", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0 }]);
  const brief = writeBrief(ctx, "Review the change.\n" + "x".repeat(4 * 1024 * 1024) + "\n");
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: brief, bin });
  assertFailedPass(r);
});

test("F5 (DERIVED, review reproduction): a Codex brief holding a NUL character is a failed pass, not a crash", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0 }]);
  const brief = writeBrief(ctx, "Review the change.\u0000\n");
  const r = await runReview(ctx, { engine: "codex", arm: "plain", briefPath: brief, bin });
  assertFailedPass(r);
});

test("F5 (DERIVED): a directory where the Claude event log pass1.jsonl goes is a failed pass, not a crash", async () => {
  const ctx = makeHome();
  fs.mkdirSync(path.join(ctx.out, "pass1.jsonl"), { recursive: true });
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin });
  assertFailedPass(r);
});

// F6 (D1, option b): the Claude sandbox denies writes to the target, home and system folders

function settingsOf(args) {
  const i = args.indexOf("--settings");
  assert.ok(i >= 0, `no --settings flag in claudeArgs: ${args.join(" ").slice(0, 200)}`);
  const v = args[i + 1];
  if (typeof v === "string" && v.trim().startsWith("{")) return JSON.parse(v);
  assert.ok(fs.existsSync(v), `--settings value is neither JSON nor an existing file: ${String(v).slice(0, 80)}`);
  return JSON.parse(fs.readFileSync(v, "utf8"));
}

// Claude Code settings write absolute paths as "//abs" in some places; accept both.
const normPath = (p) => (typeof p === "string" && p.startsWith("//") ? p.slice(1) : p);

function denyWrite(settings) {
  const fsCfg = settings?.sandbox?.filesystem ?? settings?.filesystem;
  assert.ok(fsCfg && Array.isArray(fsCfg.denyWrite), `no filesystem.denyWrite list: ${JSON.stringify(settings).slice(0, 200)}`);
  return fsCfg.denyWrite.map(normPath);
}

const covers = (entry, p) => p === entry || p.startsWith(entry.endsWith("/") ? entry : entry + "/");

function makeTarget() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sr-round3-target-"));
  tempDirs.add(base);
  const real = path.join(base, "checkout");
  fs.mkdirSync(real);
  const link = path.join(base, "link-to-checkout");
  fs.symlinkSync(real, link);
  return { real: fs.realpathSync(real), link };
}

const sandboxFor = (target, resumeId) => denyWrite(settingsOf(claudeArgs({ target, model: "claude-test-model", ...(resumeId ? { resumeId } : {}) })));

test("F6: the sandbox denies writes to the resolved target path", () => {
  const t = makeTarget();
  const deny = sandboxFor(t.link);
  assert.ok(deny.includes(t.real), `resolved target ${t.real} not in denyWrite: ${deny.join(", ").slice(0, 300)}`);
});

test("F6: the sandbox denies writes to the home folder", () => {
  const t = makeTarget();
  const deny = sandboxFor(t.real);
  const home = os.homedir();
  assert.ok(deny.includes(home) || deny.includes(fs.realpathSync(home)), `home folder not in denyWrite: ${deny.length} entries`);
});

test("F6: the sandbox denies writes to /System", () => {
  const deny = sandboxFor(makeTarget().real);
  assert.ok(deny.includes("/System"), `/System not in denyWrite: ${deny.join(", ").slice(0, 300)}`);
});

test("F6: the sandbox does not deny the whole filesystem (\"/\")", () => {
  const deny = sandboxFor(makeTarget().real);
  assert.equal(deny.includes("/"), false, "denyWrite contains /");
});

test("F6: the sandbox leaves /tmp, /private/tmp and the system temp folder writable", () => {
  const deny = sandboxFor(makeTarget().real);
  for (const p of ["/tmp", "/private/tmp", fs.realpathSync(os.tmpdir())]) {
    const hit = deny.filter((e) => covers(e, p));
    assert.deepEqual(hit, [], `${p} is denied by: ${hit.join(", ")}`);
  }
});

test("F6 (SPEC fix list): the sandbox denies the other listed system and user folders", () => {
  const deny = sandboxFor(makeTarget().real);
  const listed = ["/Users", "/Volumes", "/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/opt", "/private/etc", "/private/var/db"];
  const missing = listed.filter((p) => !deny.includes(p));
  assert.deepEqual(missing, [], `missing from denyWrite: ${missing.join(", ")}`);
});

test("F6: pass 2 (resume) arguments carry the same sandbox as pass 1", () => {
  const t = makeTarget();
  const first = settingsOf(claudeArgs({ target: t.real, model: "claude-test-model" }));
  const resume = settingsOf(claudeArgs({ target: t.real, model: "claude-test-model", resumeId: "sess-abc" }));
  assert.deepEqual(resume, first);
  assert.ok(denyWrite(resume).includes(t.real), "resolved target missing from the resume sandbox");
});

test("F6 (DERIVED): through the runner, both Claude passes are started with a sandbox that denies the target", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2, "expected two Claude passes");
  const real = fs.realpathSync(ctx.target);
  c.forEach((call, i) => {
    const deny = denyWrite(settingsOf(call.argv));
    assert.ok(deny.includes(real), `pass ${i + 1} sandbox does not deny the target`);
    assert.equal(deny.includes("/"), false, `pass ${i + 1} sandbox denies /`);
  });
});
