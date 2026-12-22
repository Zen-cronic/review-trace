import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClaude } from "../lib/engine.mjs";
import { claudeLines, claudeToolStream, CLAUDE_SESSION } from "./fixtures/streams.mjs";

const chats = (r) => r.steps.filter((s) => s.kind === "chat");
const tools = (r) => r.steps.filter((s) => s.kind === "tool");
const brief = (v) => JSON.stringify(v).slice(0, 200);

test("R3: parseClaude reads the session id, model, report, cost and error flag", () => {
  const r = parseClaude(claudeLines);
  assert.equal(r.conversationId, CLAUDE_SESSION);
  assert.equal(r.model, "claude-haiku-5-5");
  assert.equal(r.report, "Done.");
  assert.equal(r.costUsd, 0.0017201900000000001);
  assert.equal(r.isError, false);
});

test("R3: parseClaude makes one chat step per message id, even when the response spans several events", () => {
  const r = parseClaude(claudeLines);
  assert.deepEqual(chats(r).map((s) => s.messageId), ["msg_first", "msg_second"], brief(r.steps));
  assert.equal(chats(r)[0].model, "claude-haiku-5-5");
});

test("R3: parseClaude counts a repeated per-message usage once", () => {
  const first = chats(parseClaude(claudeLines))[0];
  assert.equal(first.usage.input, 2);
  assert.equal(first.usage.cacheRead, 9665);
  assert.equal(first.usage.cacheWrite, 6649);
  assert.equal(first.usage.output, 17);
});

test("R3: parseClaude usage is the sum of the chat steps' usage", () => {
  const { usage } = parseClaude(claudeLines);
  assert.equal(usage.input, 4);
  assert.equal(usage.cacheRead, 9665 + 16314);
  assert.equal(usage.cacheWrite, 6649 + 256);
  assert.equal(usage.output, 22);
});

test("R3: parseClaude makes one tool step per tool_use with name and input args", () => {
  const t = tools(parseClaude(claudeLines));
  assert.deepEqual(t.map((s) => [s.id, s.name]), [["toolu_ls", "Bash"], ["toolu_read", "Read"]]);
  assert.deepEqual(t[0].args, { command: "ls", description: "List files" });
  assert.deepEqual(t[1].args, { file_path: "/home/dev/project/a.txt" });
});

test("R3: parseClaude matches out-of-order tool results by tool_use_id", () => {
  const [ls, read] = tools(parseClaude(claudeLines));
  assert.equal(ls.result, "a.txt\nerr.txt\nsample.jsonl");
  assert.equal(read.result, "1\thello\n2\t");
});

test("R3: parseClaude keeps steps in arrival order", () => {
  const ids = parseClaude(claudeLines).steps.map((s) => s.messageId ?? s.id);
  assert.ok(ids.indexOf("msg_first") < ids.indexOf("msg_second"), brief(ids));
  assert.ok(ids.indexOf("toolu_ls") < ids.indexOf("toolu_read"), brief(ids));
  assert.ok(ids.indexOf("toolu_read") < ids.indexOf("msg_second"), brief(ids));
  assert.equal(ids.length, 4, brief(ids));
});

test("R3: parseClaude marks a tool error when is_error is true", () => {
  const [t] = tools(parseClaude(claudeToolStream({ content: "cat: missing.txt: No such file", is_error: true })));
  assert.equal(t.error, true);
  assert.equal(t.result, "cat: missing.txt: No such file");
});

test("R3: parseClaude treats is_error false, null or missing as not an error", () => {
  for (const fields of [{ is_error: false }, { is_error: null }, {}]) {
    const [t] = tools(parseClaude(claudeToolStream({ content: "ok", ...fields })));
    assert.equal(t.error, false, brief(fields));
  }
});

test("R3: parseClaude reads isError from the result event", () => {
  const r = parseClaude(claudeToolStream({ content: "ok" }, { resultEvent: { is_error: true, result: "failed", total_cost_usd: 0.5 } }));
  assert.equal(r.isError, true);
  assert.equal(r.report, "failed");
  assert.equal(r.costUsd, 0.5);
});

test("R3 DERIVED: parseClaude turns a tool_result given as text blocks into a string", () => {
  // Real Claude Code output sometimes sends tool_result content as an array of blocks.
  const [t] = tools(parseClaude(claudeToolStream({ content: [{ type: "text", text: "block text here" }] })));
  assert.equal(typeof t.result, "string");
  assert.ok(t.result.includes("block text here"), brief(t.result));
});

test("R3: parseClaude ignores other event types such as rate_limit_event", () => {
  const withExtra = [...claudeLines.slice(0, 4), JSON.stringify({ type: "rate_limit_event", session_id: CLAUDE_SESSION }), ...claudeLines.slice(4)];
  assert.deepEqual(parseClaude(withExtra).steps, parseClaude(claudeLines).steps);
});

test("R3: parseClaude skips unparseable lines", () => {
  const noisy = ["not json", "", "{", ...claudeLines.slice(0, 3), "{\"type\":", ...claudeLines.slice(3)];
  const r = parseClaude(noisy);
  assert.deepEqual(r.steps, parseClaude(claudeLines).steps);
  assert.equal(r.report, "Done.");
});

test("R3 DERIVED: parseClaude ignores a tool_result whose tool_use never arrived", () => {
  const stray = JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ tool_use_id: "toolu_unknown", type: "tool_result", content: "x" }] },
  });
  const r = parseClaude([...claudeLines.slice(0, 6), stray, ...claudeLines.slice(6)]);
  assert.equal(tools(r).length, 2);
});

test("R3 DERIVED: parseClaude on no lines returns no steps and no report or cost", () => {
  const r = parseClaude([]);
  assert.deepEqual(r.steps, []);
  assert.equal(r.report, null);
  assert.equal(r.costUsd, null);
});

test("R3 prefix-safe: before the results arrive, tool results are null and report and cost are null", () => {
  const r = parseClaude(claudeLines.slice(0, 3));
  assert.equal(r.conversationId, CLAUDE_SESSION);
  assert.equal(chats(r).length, 1);
  assert.deepEqual(tools(r).map((s) => s.result), [null, null]);
  assert.equal(r.report, null);
  assert.equal(r.costUsd, null);
});

test("R3 prefix-safe: a result that has arrived is matched while the other stays null", () => {
  const [ls, read] = tools(parseClaude(claudeLines.slice(0, 4)));
  assert.equal(ls.result, null);
  assert.equal(read.result, "1\thello\n2\t");
});

test("R3 prefix-safe: every prefix gives the steps seen so far, in the same order as the full parse", () => {
  const full = parseClaude(claudeLines).steps.map((s) => `${s.kind}:${s.messageId ?? s.id}`);
  let prev = 0;
  for (let k = 0; k <= claudeLines.length; k++) {
    const keys = parseClaude(claudeLines.slice(0, k)).steps.map((s) => `${s.kind}:${s.messageId ?? s.id}`);
    assert.deepEqual(keys, full.slice(0, keys.length), `prefix ${k}`);
    assert.ok(keys.length >= prev, `prefix ${k} lost steps`);
    prev = keys.length;
  }
});

test("R3 prefix-safe: parsing a prefix does not count usage twice", () => {
  const r = parseClaude(claudeLines.slice(0, 3));
  assert.equal(r.usage.input, 2);
  assert.equal(r.usage.output, 17);
});
