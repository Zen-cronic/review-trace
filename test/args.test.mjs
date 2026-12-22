import { test } from "node:test";
import assert from "node:assert/strict";
import { codexArgs, claudeArgs } from "../lib/engine.mjs";

// Codex command line (R1: unchanged)

test("R1: codexArgs for a first pass is exactly the read-only exec command", () => {
  assert.deepEqual(codexArgs({ target: "/home/dev/project", model: "gpt-test", effort: "high" }), [
    "exec",
    "-s",
    "read-only",
    "-C",
    "/home/dev/project",
    "-m",
    "gpt-test",
    "-c",
    'model_reasoning_effort="high"',
  ]);
});

test("R1: codexArgs with resumeId is exactly the read-only resume command", () => {
  assert.deepEqual(
    codexArgs({ target: "/home/dev/project", model: "gpt-test", effort: "medium", resumeId: "thread-123" }),
    ["exec", "resume", "thread-123", "-m", "gpt-test", "-c", 'model_reasoning_effort="medium"', "-c", 'sandbox_mode="read-only"'],
  );
});

// Claude command line (R2, R4)

// Values that follow a flag, up to the next --flag.
function flagValues(args, flag) {
  const i = args.indexOf(flag);
  if (i === -1) return null;
  const out = [];
  for (let j = i + 1; j < args.length && !String(args[j]).startsWith("--"); j++) out.push(String(args[j]));
  return out;
}

// Splits tool lists on commas or spaces that sit outside parentheses.
function toolEntries(values) {
  const entries = [];
  for (const v of values) {
    let depth = 0;
    let cur = "";
    for (const ch of v) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (depth === 0 && (ch === "," || ch === " ")) {
        if (cur.trim()) entries.push(cur.trim());
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) entries.push(cur.trim());
  }
  return entries;
}

const firstPass = () => claudeArgs({ model: "claude-test-model" });
const resumePass = () => claudeArgs({ model: "claude-test-model", resumeId: "sess-abc" });

test("R2: claudeArgs uses print mode with stream-json output and verbose", () => {
  const args = firstPass();
  assert.ok(args.includes("-p"), "missing -p");
  assert.deepEqual(flagValues(args, "--output-format"), ["stream-json"]);
  assert.ok(args.includes("--verbose"), "missing --verbose");
});

test("R2: claudeArgs passes the given model with --model", () => {
  assert.deepEqual(flagValues(firstPass(), "--model"), ["claude-test-model"]);
});

test("R2: claudeArgs loads no MCP servers (--strict-mcp-config)", () => {
  assert.ok(firstPass().includes("--strict-mcp-config"));
});

// R12.6 change request: Read, Grep and Glob are scoped to the target, never bare.
test("R2: claudeArgs allows Read, Grep and Glob inside the target (R12.6: scoped, not bare)", () => {
  const allowed = toolEntries(flagValues(claudeArgs({ target: "/home/dev/project", model: "claude-test-model" }), "--allowedTools") ?? []);
  for (const name of ["Read", "Grep", "Glob"]) {
    assert.ok(allowed.includes(`${name}(//home/dev/project/**)`), `allowedTools lacks ${name}(//home/dev/project/**): ${allowed.join(" | ")}`);
    assert.ok(!allowed.includes(name), `allowedTools has a bare ${name}: ${allowed.join(" | ")}`);
  }
});

const READ_ONLY_TOOLS = new Set(["Read", "Grep", "Glob", "LS"]);
const READ_ONLY_GIT = new Set(["log", "diff", "show", "status", "blame", "grep", "ls-files", "ls-tree", "rev-parse", "cat-file", "shortlog"]);
const READ_ONLY_CMDS = new Set(["ls", "cat", "rg", "grep", "head", "tail", "wc", "nl", "pwd", "file", "stat", "tree"]);

test("R2: claudeArgs allowedTools holds only read/search tools and read-only Bash patterns", () => {
  const allowed = toolEntries(flagValues(firstPass(), "--allowedTools") ?? []);
  assert.ok(allowed.length > 0, "no --allowedTools values");
  for (const entry of allowed) {
    if (READ_ONLY_TOOLS.has(entry)) continue;
    // R12.6 change request: path-scoped Read/Grep/Glob rules are read-only too.
    if (/^(Read|Grep|Glob)\(\/\/[^()]*\)$/.test(entry)) continue;
    const m = /^Bash\((.+)\)$/.exec(entry);
    assert.ok(m, `not a read-only tool or Bash(...) pattern: ${entry}`);
    const words = m[1].replace(/[:*]+$/, "").trim().split(/\s+/);
    if (words[0] === "git") {
      assert.ok(READ_ONLY_GIT.has(words[1]), `git subcommand not read-only: ${entry}`);
    } else if (words[0] === "sed") {
      assert.equal(words[1], "-n", `sed must be sed -n: ${entry}`);
    } else {
      assert.ok(READ_ONLY_CMDS.has(words[0]), `shell command not read-only: ${entry}`);
    }
  }
});

test("R2 DERIVED: claudeArgs allows git diff and git log so the reviewer can read the change", () => {
  const allowed = toolEntries(flagValues(firstPass(), "--allowedTools") ?? []);
  assert.ok(allowed.some((e) => /^Bash\(git diff\b/.test(e)), "no Bash(git diff ...) pattern");
  assert.ok(allowed.some((e) => /^Bash\(git log\b/.test(e)), "no Bash(git log ...) pattern");
});

test("R2: claudeArgs disallows edit, write, web and subagent tools", () => {
  const denied = toolEntries(flagValues(firstPass(), "--disallowedTools") ?? []);
  for (const name of ["Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent"]) {
    assert.ok(denied.includes(name), `disallowedTools lacks ${name}: ${denied.join(" | ")}`);
  }
});

test("R2: claudeArgs does not load user or project settings (--setting-sources)", () => {
  const args = firstPass();
  const i = args.indexOf("--setting-sources");
  assert.notEqual(i, -1, "missing --setting-sources");
  const value = String(args[i + 1] ?? "");
  const sources = value.split(",").map((s) => s.trim());
  assert.ok(!sources.includes("user"), `setting-sources names user: ${value}`);
  assert.ok(!sources.includes("project"), `setting-sources names project: ${value}`);
});

test("R2 DERIVED: claudeArgs never bypasses permissions", () => {
  const args = firstPass();
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.ok(!args.includes("--allow-dangerously-skip-permissions"));
  const mode = flagValues(args, "--permission-mode");
  assert.ok(!mode || !mode.includes("bypassPermissions"), `permission-mode: ${mode}`);
});

test("R2: claudeArgs without resumeId has no --resume", () => {
  assert.ok(!firstPass().includes("--resume"));
});

test("R4: claudeArgs with resumeId resumes that session", () => {
  assert.deepEqual(flagValues(resumePass(), "--resume"), ["sess-abc"]);
});

test("R4: claudeArgs with resumeId stays read-only like the first pass", () => {
  const args = resumePass();
  assert.ok(args.includes("-p"));
  assert.deepEqual(flagValues(args, "--output-format"), ["stream-json"]);
  assert.ok(args.includes("--verbose"));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.deepEqual(
    toolEntries(flagValues(args, "--allowedTools") ?? []),
    toolEntries(flagValues(firstPass(), "--allowedTools") ?? []),
  );
  assert.deepEqual(
    toolEntries(flagValues(args, "--disallowedTools") ?? []),
    toolEntries(flagValues(firstPass(), "--disallowedTools") ?? []),
  );
  assert.equal(args[args.indexOf("--setting-sources") + 1], firstPass()[firstPass().indexOf("--setting-sources") + 1]);
});
