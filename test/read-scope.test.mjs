// Acceptance tests for R12.6 (BUILD_NOTES/spec-read-dir.md): for the Claude
// engine, Read, Grep and Glob are allowed only inside the resolved target, each
// --read-file and each --read-dir, with no bare Read, Grep or Glob entry, in
// both passes.
// Black-box: the runner is driven through its CLI and env with a fake claude
// binary and a local stand-in for Sentry on 127.0.0.1; claudeArgs is called
// through its export. Helpers are copied from read-dir.test.mjs, which exports
// nothing.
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
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sr-readscope-")));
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

// runReview from round3.test.mjs, plus `readDirs`, `readFiles` and a `target` override.
async function runReview(ctx, { engine, arm = "sibling", run = "T1", model, briefPath, bin, out = ctx.out, cwd = WT, readDirs = [], readFiles = [], target = ctx.target }) {
  const sentry = await startSentry();
  const args = [REVIEW, "--arm", arm, "--run", run, "--target", target, "--brief", briefPath, "--out", out];
  if (engine) args.splice(1, 0, "--engine", engine);
  if (model ?? (engine === "codex" ? CODEX_MODEL : undefined)) args.push("--model", model ?? CODEX_MODEL);
  for (const d of readDirs) args.push("--read-dir", d);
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

const brief = (argv) => argv.join(" ").slice(0, 300);

// R12.6 helpers

// A real folder and a symlink to it, under system temp (outside HOME and the
// existing deny list), so tests can check that resolved real paths are used.
function makeDir(name) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sr-readscope-extra-"));
  tempDirs.add(base);
  const real = path.join(base, name);
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "notes.md"), "Retries must keep the auth header.\n");
  const link = path.join(base, `link-to-${name}`);
  fs.symlinkSync(real, link);
  return { real: fs.realpathSync(real), link };
}

function makeFile(name = "spec.md") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sr-readscope-file-"));
  tempDirs.add(base);
  const real = path.join(base, name);
  fs.writeFileSync(real, "Retries must keep the auth header.\n");
  const link = path.join(base, `link-to-${name}`);
  fs.symlinkSync(real, link);
  return { real: fs.realpathSync(real), link };
}

// Claude Code's allow rule forms from the spec: "Tool(//abs/**)" for a folder,
// "Read(//abs)" for a file (the absolute path without its leading slash).
const strip = (abs) => abs.replace(/^\/+/, "");
const dirRules = (abs) => ["Read", "Grep", "Glob"].map((t) => `${t}(//${strip(abs)}/**)`);
const fileRule = (abs) => `Read(//${strip(abs)})`;

// Every entry of the --allowedTools / --allowed-tools values in an argv (flag
// then value or values, or flag=value), split on commas or spaces that sit
// outside parentheses.
function allowedToolsOf(argv) {
  const values = [];
  argv.forEach((a, i) => {
    const s = String(a);
    if (s === "--allowedTools" || s === "--allowed-tools") {
      for (let j = i + 1; j < argv.length && !String(argv[j]).startsWith("--"); j++) values.push(String(argv[j]));
    } else if (s.startsWith("--allowedTools=") || s.startsWith("--allowed-tools=")) values.push(s.slice(s.indexOf("=") + 1));
  });
  const entries = [];
  for (const v of values) {
    let depth = 0;
    let cur = "";
    for (const ch of v) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (depth === 0 && (ch === "," || /\s/.test(ch))) {
        if (cur.trim()) entries.push(cur.trim());
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) entries.push(cur.trim());
  }
  return entries;
}

// The Read, Grep and Glob entries (bare or scoped), sorted.
const fileToolEntries = (argv) => allowedToolsOf(argv).filter((e) => /^(Read|Grep|Glob)(\(|$)/.test(e)).sort();
const bareEntries = (argv) => allowedToolsOf(argv).filter((e) => e === "Read" || e === "Grep" || e === "Glob");
const show = (list) => list.join(" | ").slice(0, 400);

// A target checkout reached through a symlink.
function makeTarget() {
  return makeDir("checkout");
}

// R12.6: claudeArgs, pure

test("R12.6: claudeArgs with a symlinked target, read file and read dir allows Read/Grep/Glob only on their real paths, with no bare entry", () => {
  const target = makeTarget();
  const f = makeFile();
  const d = makeDir("spec");
  const argv = claudeArgs({ target: target.link, model: "claude-test-model", readFiles: [f.link], readDirs: [d.link] });
  assert.deepEqual(bareEntries(argv), [], `bare entries remain: ${show(allowedToolsOf(argv))}`);
  const expected = [...dirRules(target.real), fileRule(f.real), ...dirRules(d.real)].sort();
  assert.deepEqual(fileToolEntries(argv), expected, `Read/Grep/Glob entries: ${show(fileToolEntries(argv))}`);
});

test("R12.6: claudeArgs with resumeId (pass 2) keeps the same scoped Read/Grep/Glob entries and no bare entry", () => {
  const target = makeTarget();
  const f = makeFile();
  const d = makeDir("spec");
  const argv = claudeArgs({ target: target.link, model: "claude-test-model", resumeId: "sess-abc", readFiles: [f.link], readDirs: [d.link] });
  assert.deepEqual(bareEntries(argv), [], `bare entries remain: ${show(allowedToolsOf(argv))}`);
  const expected = [...dirRules(target.real), fileRule(f.real), ...dirRules(d.real)].sort();
  assert.deepEqual(fileToolEntries(argv), expected, `Read/Grep/Glob entries: ${show(fileToolEntries(argv))}`);
});

test("R12.6: claudeArgs without a read file or read dir allows Read/Grep/Glob only inside the real target", () => {
  const target = makeTarget();
  for (const argv of [
    claudeArgs({ target: target.link, model: "claude-test-model" }),
    claudeArgs({ target: target.link, model: "claude-test-model", readFiles: [], readDirs: [] }),
  ]) {
    assert.deepEqual(bareEntries(argv), [], `bare entries remain: ${show(allowedToolsOf(argv))}`);
    assert.deepEqual(fileToolEntries(argv), dirRules(target.real).sort(), `Read/Grep/Glob entries: ${show(fileToolEntries(argv))}`);
  }
});

test("R12.6 DERIVED: claudeArgs never allows Read/Grep/Glob on the symlink paths themselves", () => {
  const target = makeTarget();
  const f = makeFile();
  const d = makeDir("spec");
  const entries = fileToolEntries(claudeArgs({ target: target.link, model: "claude-test-model", readFiles: [f.link], readDirs: [d.link] }));
  for (const p of [target.link, f.link, d.link]) {
    const hit = entries.filter((e) => e.includes(strip(p)));
    assert.deepEqual(hit, [], `an entry names the symlink ${path.basename(p)}: ${show(hit)}`);
  }
});

// R12.6: through a sibling run with the fake claude, both passes

test("R12.6: a Claude sibling run with a symlinked target, read file and read dir passes only scoped Read/Grep/Glob entries in pass 1 and pass 2 (resume)", async () => {
  const ctx = makeHome();
  const targetLink = path.join(ctx.home, "work", "app-link");
  fs.symlinkSync(ctx.target, targetLink);
  const f = makeFile();
  const d = makeDir("spec");
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin, target: targetLink, readFiles: [f.link], readDirs: [d.link] });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2, "expected two Claude passes");
  assert.ok(c[1].argv.includes("--resume"), `pass 2 is not a resume: ${brief(c[1].argv)}`);
  const expected = [...dirRules(fs.realpathSync(ctx.target)), fileRule(f.real), ...dirRules(d.real)].sort();
  c.forEach((call, i) => {
    assert.deepEqual(bareEntries(call.argv), [], `pass ${i + 1} has bare entries: ${show(allowedToolsOf(call.argv))}`);
    assert.deepEqual(fileToolEntries(call.argv), expected, `pass ${i + 1} Read/Grep/Glob entries: ${show(fileToolEntries(call.argv))}`);
  });
});

test("R12.6: a Claude sibling run without a read file or read dir passes only target-scoped Read/Grep/Glob entries in both passes", async () => {
  const ctx = makeHome();
  const bin = writeFake(ctx, "claude", [
    { fixture: path.join(FIX1, "claude-pass1-finding.jsonl"), exitCode: 0 },
    { fixture: path.join(FIX1, "claude-pass2.jsonl"), exitCode: 0 },
  ]);
  const r = await runReview(ctx, { engine: "claude", arm: "sibling", briefPath: writeBrief(ctx), bin });
  assert.equal(r.code, 0, `exit ${r.code}: ${errLine(r.stderr)}`);
  const c = calls(ctx);
  assert.equal(c.length, 2, "expected two Claude passes");
  const expected = dirRules(fs.realpathSync(ctx.target)).sort();
  c.forEach((call, i) => {
    assert.deepEqual(bareEntries(call.argv), [], `pass ${i + 1} has bare entries: ${show(allowedToolsOf(call.argv))}`);
    assert.deepEqual(fileToolEntries(call.argv), expected, `pass ${i + 1} Read/Grep/Glob entries: ${show(fileToolEntries(call.argv))}`);
  });
});
