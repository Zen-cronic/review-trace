import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCodex } from "../lib/engine.mjs";
import { codexLines, CODEX_THREAD } from "./fixtures/streams.mjs";

const brief = (v) => JSON.stringify(v).slice(0, 200);

test("R8: parseCodex reads the thread id as the conversation id", () => {
  assert.equal(parseCodex(codexLines).conversationId, CODEX_THREAD);
});

test("R8: parseCodex makes one shell step per command_execution, ignoring tool_call wrappers and warnings", () => {
  const { steps } = parseCodex(codexLines);
  assert.deepEqual(steps.map((s) => s.id), ["item_2", "item_3"], brief(steps));
  for (const s of steps) {
    assert.equal(s.kind, "tool");
    assert.equal(s.name, "shell");
  }
});

test("R8: parseCodex gives a completed command its output and exit code", () => {
  const [ok] = parseCodex(codexLines).steps;
  assert.deepEqual(ok.args, { command: "/bin/zsh -lc 'git log --oneline -3'" });
  assert.equal(ok.result, "abc123 first\n");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.error, false);
});

test("R8: parseCodex marks a command with a non-zero exit code as an error", () => {
  const [, bad] = parseCodex(codexLines).steps;
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.error, true);
  assert.equal(bad.result, "cat: missing.txt: No such file or directory\n");
});

test("R8: parseCodex report is the agent message and usage is turn.completed usage", () => {
  const r = parseCodex(codexLines);
  assert.equal(r.report, "## Findings\n\n### P1 — Example finding\nseverity: P1\n");
  assert.deepEqual(r.usage, { input_tokens: 120000, cached_input_tokens: 100000, output_tokens: 3000, reasoning_output_tokens: 200 });
});

test("R8: parseCodex report is the last agent message", () => {
  const extra = JSON.stringify({ type: "item.completed", item: { id: "item_9", type: "agent_message", text: "final report" } });
  assert.equal(parseCodex([...codexLines, extra]).report, "final report");
});

test("R8: parseCodex usage is the last turn.completed usage", () => {
  const second = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } });
  assert.equal(parseCodex([...codexLines, second]).usage.input_tokens, 5);
});

test("R8 DERIVED: parseCodex does not turn a non-warning error item into a tool step", () => {
  const err = JSON.stringify({ type: "item.completed", item: { id: "item_8", type: "error", message: "boom" } });
  assert.equal(parseCodex([...codexLines, err]).steps.length, 2);
});

test("R8 DERIVED: parseCodex skips unparseable lines", () => {
  const noisy = ["not json", "", ...codexLines.slice(0, 5), "{", ...codexLines.slice(5)];
  const r = parseCodex(noisy);
  assert.deepEqual(r.steps, parseCodex(codexLines).steps);
  assert.equal(r.conversationId, CODEX_THREAD);
});

test("R8 prefix-safe: a started command has a null result before it completes, and report and usage are null", () => {
  const r = parseCodex(codexLines.slice(0, 5));
  assert.equal(r.steps.length, 1, brief(r.steps));
  assert.equal(r.steps[0].id, "item_2");
  assert.equal(r.steps[0].result, null);
  assert.equal(r.report, null);
  assert.equal(r.usage, null);
});

test("R8 DERIVED: parseCodex on no lines returns no steps and nulls", () => {
  const r = parseCodex([]);
  assert.deepEqual(r.steps, []);
  assert.equal(r.report, null);
  assert.equal(r.usage, null);
});

test("R8 prefix-safe: every prefix gives the steps seen so far, in the same order as the full parse", () => {
  const full = parseCodex(codexLines).steps.map((s) => s.id);
  for (let k = 0; k <= codexLines.length; k++) {
    const ids = parseCodex(codexLines.slice(0, k)).steps.map((s) => s.id);
    assert.deepEqual(ids, full.slice(0, ids.length), `prefix ${k}`);
  }
});
