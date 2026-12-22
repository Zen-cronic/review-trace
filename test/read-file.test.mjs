// Acceptance tests for R12 (BUILD_NOTES/spec-read-dir.md): single read-only
// files for the Claude reviewer via --read-file.
// Black-box: the runner is driven through its CLI and env with fake codex/claude
// binaries and a local stand-in for Sentry on 127.0.0.1; pure functions are
// called through their exports. Helpers are copied from read-dir.test.mjs,
// which exports nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claudeArgs } from "../lib/engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(HERE, "..");
const REVIEW = path.join(WT, "review.mjs");
const FAKE_CLI = path.join(HERE, "fixtures", "runner", "fake-cli.mjs");
const FIX1 = path.join(HERE, "fixtures", "runner");
const SID = "5f0c2a7e-1111-4222-8333-444455556666";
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
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-readfile-")));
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

function calls(ctx) {
  if (!fs.existsSync(ctx.record)) return [];
  return fs.readFileSync(ctx.record, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// runReview from round3.test.mjs, plus `readFiles` (each becomes a --read-file flag).
async function runReview(ctx, { engine, arm = "sibling", run = "T1", model, briefPath, bin, out = ctx.out, cwd = WT, readFiles = [] }) {
  const sentry = await startSentry();
  const args = [REVIEW, "--arm", arm, "--run", run, "--target", ctx.target, "--brief", briefPath, "--out", out];
  if (engine) args.splice(1, 0, "--engine", engine);
  if (model ?? (engine === "codex" ? CODEX_MODEL : undefined)) args.push("--model", model ?? CODEX_MODEL);
  for (const f of readFiles) args.push("--read-file", f);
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

// The first error line of stderr (e.g. an unknown-option message), else its tail.
const errLine = (s) => (String(s).match(/^.*(?:Error|error).*$/m)?.[0] ?? tail(s)).slice(0, 300);

const sentAll = (r) => r.bodies.map((b) => b.buf.toString("utf8")).join("\n");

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

// R12 helpers

// A file outside the target and outside the existing deny list (system temp),
// plus a symlink to it, so tests can check that the resolved real path is used.
function makeReadFile(name = "spec.md") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sr-readfile-extra-"));
  tempDirs.add(base);
  const real = path.join(base, name);
  fs.writeFileSync(real, "Retries must keep the auth header.\n");
  const link = path.join(base, `link-to-${name}`);
  fs.symlinkSync(real, link);
  return { real: fs.realpathSync(real), link, dir: fs.realpathSync(base) };
}

// Claude Code's allow rule for reading one absolute file: "Read(//abs/path)".
const readRule = (absPath) => `Read(//${absPath.replace(/^\/+/, "")})`;

// Every entry of the --allowedTools / --allowed-tools values in an argv
// (flag then value, or flag=value; the list split on commas or whitespace).
function allowedToolsOf(argv) {
  const out = [];
  argv.forEach((a, i) => {
    let v;
    if (a === "--allowedTools" || a === "--allowed-tools") v = argv[i + 1];
    else if (a.startsWith("--allowedTools=") || a.startsWith("--allowed-tools=")) v = a.slice(a.indexOf("=") + 1);
    if (typeof v === "string") out.push(...v.split(/[\s,]+/).filter(Boolean));
  });
  return out;
}

// Values that follow each --add-dir flag in an argv.
function addDirsOf(argv) {
  const out = [];
  argv.forEach((a, i) => {
    if (a === "--add-dir") out.push(argv[i + 1]);
    else if (a.startsWith("--add-dir=")) out.push(a.slice("--add-dir=".length));
  });
  return out;
}

const brief = (argv) => argv.join(" ").slice(0, 300);

// R12.1: a read file that is missing or not a regular file stops the run early

test("R12.1: a --read-file path that does not exist, or is a directory, exits non-zero before any reviewer runs or anything reaches Sentry", async () => {
  // Control: the same run with an existing read file succeeds, so the failures
  // below are about the bad path, not an unknown flag.
  const ok = makeHome();
  const okBin = writeFake(ok, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
  const good = await runReview(ok, { engine: "claude", arm: "plain", briefPath: writeBrief(ok), bin: okBin, readFiles: [makeReadFile().real] });
  assert.equal(good.code, 0, `control run with an existing --read-file exited ${good.code}: ${errLine(good.stderr)}`);

  const missingCtx = makeHome();
  const missing = path.join(missingCtx.home, "no-such-file.md");
  const dirCtx = makeHome();
  const aDir = makeReadFile().dir;
  for (const [label, ctx, bad] of [
    ["missing", missingCtx, missing],
    ["directory", dirCtx, aDir],
  ]) {
    const bin = writeFake(ctx, "claude", [{ fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 }]);
    const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin, readFiles: [makeReadFile().real, bad] });
    assert.notEqual(r.code, 0, `a ${label} --read-file path exited 0`);
    assert.equal(calls(ctx).length, 0, `the reviewer ran despite a ${label} --read-file path`);
    assert.equal(r.bodies.length, 0, `a ${label} --read-file path: the run sent ${r.bodies.length} requests to Sentry`);
  }
});

// R12.2: a Read allow rule for exactly that file, in both passes, no --add-dir

test("R12.2: a Claude sibling run allows Read(//<real path>) for a read file given through a symlink in pass 1 and pass 2, with no --add-dir", async () => {
  const ctx = makeHome();
  const f = makeReadFile();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin, readFiles: [f.link] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2, "expected two Claude passes");
  assert.ok(c[1].argv.includes("--resume"), `pass 2 is not a resume: ${brief(c[1].argv)}`);
  c.forEach((call, i) => {
    const tools = allowedToolsOf(call.argv);
    assert.ok(tools.includes(readRule(f.real)), `pass ${i + 1} allowed tools lack ${readRule(f.real)}: ${tools.join(",").slice(0, 300)}`);
    assert.equal(tools.includes(readRule(f.link)), false, `pass ${i + 1} allows the symlink path instead of the real path`);
    // No other absolute path outside the target is opened to Read.
    const others = tools.filter((t) => t.startsWith("Read(//") && t !== readRule(f.real) && !t.slice("Read(/".length, -1).startsWith(ctx.target));
    assert.deepEqual(others, [], `pass ${i + 1} allows other Read paths: ${others.join(",").slice(0, 300)}`);
    const dirs = addDirsOf(call.argv);
    assert.deepEqual(dirs, [], `pass ${i + 1} has --add-dir values: ${JSON.stringify(dirs).slice(0, 300)}`);
  });
});

// R12.3: each read file is in the sandbox's denyWrite

test("R12.3: claudeArgs with a read file given through a symlink puts its resolved real path in filesystem.denyWrite", () => {
  const target = makeReadFile("checkout.md");
  const f = makeReadFile("spec.md");
  const deny = denyWrite(settingsOf(claudeArgs({ target: target.dir, model: "claude-test-model", readFiles: [f.link] })));
  assert.ok(deny.includes(f.real), `resolved read file ${f.real} not in denyWrite: ${deny.join(", ").slice(0, 300)}`);
  assert.ok(deny.includes(target.dir), "the target dropped out of denyWrite");
});

// R12.4: Codex ignores --read-file

test("R12.4: a Codex run with --read-file starts codex with the same argv as the run without it", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "codex", [{ fixture: path.join(FIX1, "codex-pass1.jsonl"), exitCode: 0 }]);
  const briefPath = writeBrief(ctx);
  const without = await runReview(ctx, { engine: "codex", arm: "plain", briefPath, bin });
  assert.equal(without.code, 0, `run without --read-file exited ${without.code}: ${errLine(without.stderr)}`);
  fs.rmSync(ctx.out, { recursive: true, force: true });
  const withFile = await runReview(ctx, { engine: "codex", arm: "plain", briefPath, bin, readFiles: [makeReadFile().link] });
  assert.equal(withFile.code, 0, `run with --read-file exited ${withFile.code}: ${errLine(withFile.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2, `expected one codex call per run, got ${c.length}`);
  assert.deepEqual(c[1].argv, c[0].argv, `codex argv changed:\n  without: ${brief(c[0].argv)}\n  with:    ${brief(c[1].argv)}`);
});

// R12.5: read-file paths are redacted on spans

test("R12.5: a read file under HOME never appears verbatim in anything sent to Sentry", async () => {
  const ctx = makeHome();
  const dir = path.join(ctx.home, "notes");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "spec.md");
  fs.writeFileSync(file, "Retries must keep the auth header.\n");
  const usage = { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 5 };
  const fx = writeStream(ctx, "readfile-claude.jsonl", [
    { type: "system", subtype: "init", session_id: SID, model: "claude-opus-5-5", cwd: ctx.target },
    { type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: file } }], usage }, session_id: SID },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: `${file}: 1 line`, is_error: false }] }, session_id: SID },
    { type: "assistant", message: { id: "msg_2", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: `Read ${file}.` }], usage }, session_id: SID },
    { type: "result", subtype: "success", is_error: false, session_id: SID, result: "## Findings\n\nNone.\n", total_cost_usd: 0.001, usage: { input_tokens: 6, cache_creation_input_tokens: 20, cache_read_input_tokens: 20, output_tokens: 10 } },
  ]);
  const bin = writeFake(ctx, "claude", [{ fixture: fx, exitCode: 0 }]);
  const r = await runReview(ctx, { engine: "claude", arm: "plain", briefPath: writeBrief(ctx), bin, readFiles: [file] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  assert.ok(r.spans.some((s) => kindOf(s) === "agent"), `no agent span was sent (Sentry requests: ${r.bodies.length})`);
  const all = sentAll(r);
  assert.equal(all.includes(file), false, "the read-file path reached Sentry unredacted");
  assert.equal(all.includes(ctx.home), false, "the home path reached Sentry unredacted");
});
