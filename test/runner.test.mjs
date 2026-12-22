// Black-box tests of the runner (review.mjs) with fake codex/claude binaries
// and a local HTTP server standing in for Sentry. No real CLI, no network
// beyond 127.0.0.1, no real home folder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const FIX = path.join(HERE, "fixtures", "runner");
const SID = "5f0c2a7e-1111-4222-8333-444455556666";
const TID = "01a29b7b-0000-7000-8000-00000000abcd";

// Cleanup bookkeeping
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

// Parse a Sentry envelope buffer into { header, items: [{ header, payload }] }.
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
  // Span v2 attributes are { key: { type, value } }; transaction spans use data.
  const out = { ...(obj.data || {}) };
  for (const [k, v] of Object.entries(obj.attributes || {})) {
    out[k] = v && typeof v === "object" && "value" in v ? v.value : v;
  }
  return out;
}

// All spans in all captured envelopes, normalised.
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
        spans.push({
          root: true,
          op: tr.op,
          name: p.transaction,
          id: tr.span_id,
          parent: tr.parent_span_id,
          status: tr.status,
          start: p.start_timestamp,
          end: p.timestamp,
          data: { ...(tr.data || {}) },
        });
        for (const s of p.spans || []) {
          spans.push({
            root: false,
            op: s.op,
            name: s.description,
            id: s.span_id,
            parent: s.parent_span_id,
            status: s.status,
            start: s.start_timestamp,
            end: s.timestamp,
            data: attrsOf(s),
          });
        }
      } else if (it.header.type === "span" && p && typeof p === "object") {
        const list = Array.isArray(p.items) ? p.items : [p];
        for (const s of list) {
          const data = attrsOf(s);
          spans.push({
            root: !s.parent_span_id,
            op: s.op ?? data["sentry.op"],
            name: s.name ?? s.description,
            id: s.span_id,
            parent: s.parent_span_id,
            status: s.status,
            start: s.start_timestamp,
            end: s.end_timestamp ?? s.timestamp,
            data,
          });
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

const brief = (s) => `${kindOf(s)} ${s.op} "${String(s.name).slice(0, 60)}"`;

// Run scaffolding

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-runner-")));
  tempDirs.add(home);
  const target = path.join(home, "work", "app");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "client.js"), "const retry = true;\n");
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "runs"), { recursive: true });
  return { home, target, out: path.join(home, "runs", "r1"), record: path.join(home, "calls.jsonl") };
}

function writeFake(ctx, kind, steps) {
  const bin = path.join(ctx.home, "bin", `fake-${kind}.mjs`);
  const src = fs.readFileSync(path.join(FIX, "fake-cli.mjs"), "utf8");
  fs.writeFileSync(bin, `#!${process.execPath}\n${src}`);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(bin + ".json", JSON.stringify({ kind, record: ctx.record, steps }));
  return bin;
}

function writeBrief(ctx, text) {
  const p = path.join(ctx.home, "brief.txt");
  fs.writeFileSync(p, text);
  return p;
}

function calls(ctx) {
  if (!fs.existsSync(ctx.record)) return [];
  return fs
    .readFileSync(ctx.record, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function runReview(ctx, { engine, arm = "sibling", run = "T1", model, briefPath, bin, extraEnv = {} }) {
  const sentry = await startSentry();
  const args = ["review.mjs", "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", ctx.out];
  if (engine) args.splice(1, 0, "--engine", engine);
  if (model) args.push("--model", model);
  const env = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: ctx.home,
    SENTRY_DSN: sentry.dsn,
    SENTRY_ENVIRONMENT: "test",
    ...extraEnv,
  };
  if (engine === "claude") env.CLAUDE_BIN = bin;
  else env.CODEX_BIN = bin;
  const child = spawn(process.execPath, args, { cwd: WT, env, stdio: ["ignore", "pipe", "pipe"] });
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
  const summaryPath = path.join(ctx.out, "summary.json");
  const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, "utf8")) : null;
  return { code, stdout, stderr, bodies: sentry.bodies, spans: spansFrom(sentry.bodies), summary };
}

const tail = (s) => String(s).slice(-400);

// Find every value of a key anywhere in a JSON value.
function findKey(obj, key, out = []) {
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === key) out.push(v);
      findKey(v, key, out);
    }
  }
  return out;
}

// R1: Codex command line

const CODEX_MODEL = "gpt-test-model";
const codexPass1Args = (target) => ["exec", "-s", "read-only", "-C", target, "-m", CODEX_MODEL, "-c", 'model_reasoning_effort="high"'];
const codexPass2Args = (id) => ["exec", "resume", id, "-m", CODEX_MODEL, "-c", 'model_reasoning_effort="high"', "-c", 'sandbox_mode="read-only"'];

// Accepts [...base, "--json", "-o", report, prompt] or the prompt on stdin
// (argv then ends at the report path, optionally followed by "-").
function assertCodexCall(call, base, prompt) {
  const a = call.argv;
  assert.deepEqual(a.slice(0, base.length), base, `base args: ${JSON.stringify(a).slice(0, 300)}`);
  const rest = a.slice(base.length);
  assert.equal(rest[0], "--json", `rest: ${JSON.stringify(rest).slice(0, 200)}`);
  assert.equal(rest[1], "-o");
  assert.equal(typeof rest[2], "string");
  assert.ok(rest[2].length > 0, "report path is empty");
  if (rest.length === 4 && rest[3] !== "-") {
    assert.equal(rest[3].trim(), prompt.trim(), "prompt argument differs from the expected prompt");
  } else {
    assert.ok(rest.length === 3 || (rest.length === 4 && rest[3] === "-"), `unexpected extra args: ${JSON.stringify(rest.slice(3)).slice(0, 200)}`);
    assert.equal(call.stdin.trim(), prompt.trim(), "prompt on stdin differs from the expected prompt");
  }
}

test("R1: --engine codex passes codexArgs then --json, -o <report>, <prompt>; sibling pass 2 resumes the thread", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [
    { fixture: path.join(FIX, "codex-pass1.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX, "codex-pass2.jsonl"), exitCode: 0 },
  ]);
  const briefText = "Review the change in this checkout. Report findings with severity.\n";
  const briefPath = writeBrief(ctx, briefText);
  const r = await runReview(ctx, { engine: "codex", arm: "sibling", model: CODEX_MODEL, briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2, `codex called ${c.length} times`);
  assertCodexCall(c[0], codexPass1Args(ctx.target), briefText);
  const a2 = c[1].argv;
  const base2 = codexPass2Args(TID);
  assert.deepEqual(a2.slice(0, base2.length), base2, `pass 2 args: ${JSON.stringify(a2).slice(0, 300)}`);
  assert.equal(a2[base2.length], "--json");
  assert.equal(a2[base2.length + 1], "-o");
  assert.ok(fs.existsSync(path.join(ctx.out, "pass1.md")), "pass1.md missing");
  assert.ok(fs.existsSync(path.join(ctx.out, "pass2.md")), "pass2.md missing");
});

test("R1: with no --engine flag the runner uses Codex with the same command line", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX, "codex-pass1.jsonl"), exitCode: 0 }]);
  const briefText = "Review the change.\n";
  const briefPath = writeBrief(ctx, briefText);
  const r = await runReview(ctx, { engine: undefined, arm: "plain", model: CODEX_MODEL, briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 1);
  assertCodexCall(c[0], codexPass1Args(ctx.target), briefText);
});

// D2 / R9: redaction before Sentry

function secretsFor(ctx) {
  const term = "Varn" + "hollow-Atlas";
  const email = "dana.okafor" + "@" + "example.test";
  const runEmail = "run.owner" + "@" + "example.test";
  // A long PEM block, made of deterministic base64-looking lines.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bodyLines = [];
  let seed = 7;
  for (let i = 0; i < 140; i++) {
    let line = "";
    for (let j = 0; j < 64; j++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      line += alphabet[seed % 64];
    }
    bodyLines.push(line);
  }
  const pem = "-----BEGIN " + "PRIVATE KEY-----\n" + bodyLines.join("\n") + "\n-----END " + "PRIVATE KEY-----\n";
  return { term, email, runEmail, pem, body: bodyLines.join("") };
}

function writeTerms(ctx, lines) {
  const dir = path.join(ctx.home, ".config", "agent-harness");
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, "private-terms.txt");
  fs.writeFileSync(p, lines);
  return p;
}

function assertNoLeak(r, ctx, s) {
  assert.ok(r.bodies.length > 0, "no envelopes were captured");
  const all = r.bodies.map((b) => b.buf.toString("utf8")).join("\n");
  const lower = all.toLowerCase();
  const leaks = [];
  if (lower.includes(s.term.toLowerCase())) leaks.push("private term");
  if (all.includes(ctx.home)) leaks.push("home folder path");
  if (lower.includes(s.email.toLowerCase())) leaks.push("email address");
  if (lower.includes(s.runEmail.toLowerCase())) leaks.push("--run email");
  let leaked = 0;
  for (let i = 0; i + 24 <= s.body.length; i += 24) {
    if (all.includes(s.body.slice(i, i + 24))) leaked++;
  }
  if (leaked) leaks.push(`${leaked} private-key fragments`);
  assert.deepEqual(leaks, [], `reached Sentry: ${leaks.join(", ")}`);
}

test("D2/R9: Claude run sends no private term, home path, email or private-key fragment to Sentry", async () => {
  const ctx = makeHome();
  const s = secretsFor(ctx);
  writeTerms(ctx, "# private names\n\n" + s.term + "\n");
  const secretFile = path.join(ctx.home, "work", "app", "config", "deploy.txt");
  const toolOut = s.pem + "owner: " + s.email + "\nproject: " + s.term.toUpperCase() + "\npath: " + secretFile + "\n";
  const report = "## Findings\n\nNone for " + s.term + ". Contact " + s.email + ".\nKey seen at " + secretFile + ":\n" + s.pem;
  const evs = [
    { type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target },
    { type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: secretFile } }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 } }, session_id: SID },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: toolOut, is_error: false }] }, session_id: SID },
    { type: "assistant", message: { id: "msg_2", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 } }, session_id: SID },
    { type: "result", subtype: "success", is_error: false, session_id: SID, result: report, total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } },
  ];
  const fx = path.join(ctx.home, "secret-stream.jsonl");
  fs.writeFileSync(fx, evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const briefPath = writeBrief(ctx, s.pem + "Review for " + s.term + ", owner " + s.email + ", repo at " + ctx.target + "\n");
  const r = await runReview(ctx, { engine: "claude", arm: "plain", run: s.runEmail, briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assertNoLeak(r, ctx, s);
});

test("D2/R9: Codex run sends no private term, home path, email or private-key fragment to Sentry", async () => {
  const ctx = makeHome();
  const s = secretsFor(ctx);
  writeTerms(ctx, s.term + "\n");
  const secretFile = path.join(ctx.target, "config", "deploy.txt");
  const toolOut = s.pem + "owner: " + s.email + "\nproject: " + s.term.toLowerCase() + "\npath: " + secretFile + "\n";
  const report = "## Findings\n\nNone for " + s.term + ". Contact " + s.email + ".\nKey seen at " + secretFile + ":\n" + s.pem;
  const cmd = "/bin/zsh -lc 'cat " + secretFile + "'";
  const evs = [
    { type: "thread.started", thread_id: TID },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command: cmd, aggregated_output: "", exit_code: null, status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command: cmd, aggregated_output: toolOut, exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: report } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 10 } },
  ];
  const fx = path.join(ctx.home, "secret-stream.jsonl");
  fs.writeFileSync(fx, evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const bin = writeFake(ctx, "codex", [{ fixture: fx, exitCode: 0 }]);
  const briefPath = writeBrief(ctx, s.pem + "Review for " + s.term + ", owner " + s.email + ", repo at " + ctx.target + "\n");
  const r = await runReview(ctx, { engine: "codex", arm: "plain", run: s.runEmail, model: CODEX_MODEL, briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assertNoLeak(r, ctx, s);
});

// D3: unreadable private-terms file

for (const engine of ["claude", "codex"]) {
  test(`D3: an unreadable private-terms file stops the ${engine} run before the reviewer starts, and nothing is sent`, async () => {
    const ctx = makeHome();
    const p = writeTerms(ctx, "Some-Private-Name\n");
    fs.chmodSync(p, 0o000);
    let readable = true;
    try {
      fs.readFileSync(p);
    } catch {
      readable = false;
    }
    assert.equal(readable, false, "test setup: chmod 000 did not make the file unreadable (running as root?)");
    const fx = engine === "claude" ? "claude-pass1-finding.jsonl" : "codex-pass1.jsonl";
    const bin = writeFake(ctx, engine, [{ fixture: path.join(FIX, fx), exitCode: 0 }]);
    const briefPath = writeBrief(ctx, "Review the change.\n");
    const r = await runReview(ctx, { engine, arm: "plain", model: engine === "codex" ? CODEX_MODEL : undefined, briefPath, bin });
    assert.notEqual(r.code, 0, "run exited 0 with an unreadable private-terms file");
    assert.equal(fs.existsSync(ctx.record), false, "the reviewer binary was started");
    assert.equal(r.bodies.length, 0, `${r.bodies.length} requests reached Sentry`);
  });
}

test("D3: an absent private-terms file is fine (the run succeeds)", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const briefPath = writeBrief(ctx, "Review the change.\n");
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 1);
});

// D4: severity words in Questions or prose do not trigger pass 2

test("D4: a pass-1 report whose only severity mentions are in prose and a Questions section runs no pass 2", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX, "claude-questions-only.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const briefPath = writeBrief(ctx, "Review the change.\n");
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(calls(ctx).length, 1, "pass 2 ran on a report with no real P0/P1 finding");
  assert.equal(fs.existsSync(path.join(ctx.out, "pass2.md")), false, "pass2.md was written");
});

test("D4 (DERIVED): a real P1 finding in pass 1 does start pass 2 with --resume <session id>", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const briefPath = writeBrief(ctx, "Review the change.\n");
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2);
  const i = c[1].argv.indexOf("--resume");
  assert.ok(i >= 0, "pass 2 has no --resume");
  assert.equal(c[1].argv[i + 1], SID);
});

// D5: failed Claude passes

for (const [label, fixture] of [
  ["a stream without a result event (exit 0)", "claude-no-result.jsonl"],
  ["a result event with is_error true", "claude-result-error.jsonl"],
]) {
  test(`D5: ${label} fails the run, records an error for pass 1 and runs no pass 2`, async () => {
    const ctx = makeHome();
    const bin = writeFake(ctx, "claude", [
      { fixture: path.join(FIX, fixture), exitCode: 0 },
      { fixture: path.join(FIX, "claude-pass2.jsonl"), exitCode: 0 },
    ]);
    const briefPath = writeBrief(ctx, "Review the change.\n");
    const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath, bin });
    assert.notEqual(r.code, 0, "run exited 0 after a failed pass");
    assert.equal(calls(ctx).length, 1, "pass 2 ran after a failed pass 1");
    assert.ok(r.summary, "summary.json missing");
    const errors = findKey(r.summary, "error").filter((e) => e !== null && e !== undefined && e !== false && e !== "");
    assert.ok(errors.length >= 1, `no error in summary.json: ${JSON.stringify(r.summary).slice(0, 300)}`);
    assert.ok(fs.existsSync(path.join(ctx.out, "pass1.jsonl")), "pass1.jsonl was not kept");
    const agents = r.spans.filter((s) => kindOf(s) === "agent");
    assert.ok(agents.length >= 1, "no agent span was sent");
    assert.ok(agents.some((s) => s.status && s.status !== "ok"), `agent span status: ${agents.map((s) => s.status).join(",")}`);
  });
}

// D6, D7, D8, R5, R10, R7 on Claude runs

test("D6: a chat span ends when its response is complete, not when a delayed tool result arrives", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX, "claude-delayed-tool.jsonl"), exitCode: 0 }]);
  const briefPath = writeBrief(ctx, "Review the change.\n");
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const tool = r.spans.find((s) => kindOf(s) === "tool");
  assert.ok(tool, `no tool span; spans: ${r.spans.map(brief).join("; ").slice(0, 300)}`);
  const chats = r.spans.filter((s) => kindOf(s) === "chat").sort((a, b) => a.start - b.start);
  assert.ok(chats.length >= 2, `expected 2 chat spans, got ${chats.length}`);
  const first = chats[0];
  // 0.1 s slack for clock reads within one event; the fake waits 1.5 s.
  assert.ok(first.end <= tool.start + 0.1, `chat ended ${(first.end - tool.start).toFixed(3)} s after the tool span started`);
});

async function claudeTwoPass() {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const briefPath = writeBrief(ctx, "Review the change.\n");
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", run: "T7", briefPath, bin });
  return { ctx, r };
}

let twoPass;
async function getTwoPass() {
  if (!twoPass) twoPass = await claudeTwoPass();
  return twoPass;
}

function agentsInOrder(spans) {
  return spans.filter((s) => kindOf(s) === "agent").sort((a, b) => a.start - b.start);
}

test("D7: chat-span output tokens summed over each pass equal the result event's output_tokens", async () => {
  const { r } = await getTwoPass();
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  const agents = agentsInOrder(r.spans);
  assert.equal(agents.length, 2, `expected 2 agent spans, got ${agents.length}`);
  const expected = [420, 80];
  agents.forEach((agent, i) => {
    const chats = r.spans.filter((s) => kindOf(s) === "chat" && s.parent === agent.id);
    assert.ok(chats.length > 0, `pass ${i + 1} has no chat spans under its agent span`);
    const sum = chats.reduce((n, s) => n + Number(s.data["gen_ai.usage.output_tokens"] || 0), 0);
    assert.equal(sum, expected[i], `pass ${i + 1} chat output tokens`);
  });
});

test("D8/R5/R10: every span has review.arm, review.run, review.engine; one conversation id across both passes", async () => {
  const { r } = await getTwoPass();
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.ok(r.spans.length > 0, "no spans captured");
  for (const s of r.spans) {
    assert.equal(s.data["review.arm"], "sibling", `review.arm on ${brief(s)}`);
    assert.equal(s.data["review.run"], "T7", `review.run on ${brief(s)}`);
    assert.equal(s.data["review.engine"], "claude", `review.engine on ${brief(s)}`);
  }
  const genAi = r.spans.filter((s) => kindOf(s) !== "other");
  assert.ok(genAi.some((s) => kindOf(s) === "tool"), "no tool spans");
  for (const s of genAi) {
    assert.equal(s.data["gen_ai.conversation.id"], SID, `gen_ai.conversation.id on ${brief(s)}`);
  }
  const ids = new Set(r.spans.map((s) => s.data["gen_ai.conversation.id"]).filter((v) => v !== undefined));
  assert.equal(ids.size, 1, `conversation ids: ${[...ids].join(",")}`);
});

test("D8: Claude agent spans carry gen_ai.provider.name anthropic", async () => {
  const { r } = await getTwoPass();
  const agents = agentsInOrder(r.spans);
  assert.equal(agents.length, 2);
  for (const a of agents) assert.equal(a.data["gen_ai.provider.name"], "anthropic", `provider on ${brief(a)}`);
});

test("R7: summary.json names the engine and has each Claude pass's cost_usd", async () => {
  const { r } = await getTwoPass();
  assert.ok(r.summary, "summary.json missing");
  assert.equal(r.summary.engine, "claude");
  const costs = findKey(r.summary, "cost_usd").map(Number);
  assert.ok(costs.includes(0.0123), `pass 1 cost missing: ${JSON.stringify(costs)}`);
  assert.ok(costs.includes(0.0045), `pass 2 cost missing: ${JSON.stringify(costs)}`);
});

test("R2 (DERIVED): Claude runs in the target folder with the brief on stdin", async () => {
  const { ctx } = await getTwoPass();
  const c = calls(ctx);
  assert.ok(c.length >= 1);
  assert.equal(fs.realpathSync(c[0].cwd), ctx.target);
  assert.equal(c[0].stdin.trim(), "Review the change.");
  for (const flag of ["-p", "--verbose"]) assert.ok(c[0].argv.includes(flag), `missing ${flag}`);
  const i = c[0].argv.indexOf("--model");
  assert.equal(c[0].argv[i + 1], "claude-opus-5-5", "default Claude model");
});

test("D8/R5/R10: Codex spans carry review.engine codex, provider openai and one conversation id", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [
    { fixture: path.join(FIX, "codex-pass1.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX, "codex-pass2.jsonl"), exitCode: 0 },
  ]);
  const briefPath = writeBrief(ctx, "Review the change.\n");
  const r = await runReview(ctx, { engine: "codex", arm: "sibling", run: "T8", model: CODEX_MODEL, briefPath, bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${tail(r.stderr)}`);
  assert.equal(r.summary?.engine, "codex");
  assert.ok(r.spans.length > 0, "no spans captured");
  for (const s of r.spans) {
    assert.equal(s.data["review.engine"], "codex", `review.engine on ${brief(s)}`);
    assert.equal(s.data["review.arm"], "sibling", `review.arm on ${brief(s)}`);
    assert.equal(s.data["review.run"], "T8", `review.run on ${brief(s)}`);
  }
  for (const s of r.spans.filter((x) => kindOf(x) !== "other")) {
    assert.equal(s.data["gen_ai.conversation.id"], TID, `gen_ai.conversation.id on ${brief(s)}`);
  }
  const agents = agentsInOrder(r.spans);
  assert.equal(agents.length, 2);
  for (const a of agents) assert.equal(a.data["gen_ai.provider.name"], "openai");
});
