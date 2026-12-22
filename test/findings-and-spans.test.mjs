import { test } from "node:test";
import assert from "node:assert/strict";
import { seriousFindings, spanAttributes } from "../lib/engine.mjs";

// seriousFindings (R6)

test("R6: counts a severity: P1 line", () => {
  assert.equal(seriousFindings("1. Null check missing\nseverity: P1\n"), 1);
});

test("R6: severity line is case-insensitive", () => {
  assert.equal(seriousFindings("Some finding\nSEVERITY: p0\n"), 1);
});

test("R6: severity line may use markdown emphasis", () => {
  assert.equal(seriousFindings("Some finding\n**Severity:** P1\n"), 1);
});

test("R6: counts a heading that starts with the severity (### P1 — title)", () => {
  assert.equal(seriousFindings("### P1 — Token leaks into logs\nDetails here.\n"), 1);
});

test("R6: counts a heading that starts with the severity (## P0: title)", () => {
  assert.equal(seriousFindings("## P0: Data loss on retry\nDetails here.\n"), 1);
});

test("R6: a finding with both a heading and a severity line counts once", () => {
  assert.equal(seriousFindings("## Findings\n\n### P1 — Example finding\nseverity: P1\n"), 1);
});

test("R6: two findings with heading and severity line each count once", () => {
  const report = "### P1 — First\nseverity: P1\nbody\n\n### P0 — Second\n**Severity:** P0\nbody\n";
  assert.equal(seriousFindings(report), 2);
});

test("R6: several severity-line findings without headings are each counted", () => {
  const report = "1. First issue\n   severity: P1\n2. Second issue\n   severity: P0\n3. Minor\n   severity: P2\n";
  assert.equal(seriousFindings(report), 2);
});

test("R6: P2 findings and questions are not counted", () => {
  const report = "### P2 — Style nit\nseverity: P2\n\n### Question — is this intended?\nseverity: question\n";
  assert.equal(seriousFindings(report), 0);
});

test("R6 DERIVED: separate headed findings without severity lines are each counted", () => {
  assert.equal(seriousFindings("### P1 — A\ntext\n\n### P1 — B\ntext\n\n### P2 — C\ntext\n"), 2);
});

test("R6 DERIVED: a P1 mentioned in prose is not a finding", () => {
  assert.equal(seriousFindings("No P1 or P0 issues found. The P1 fix from last week holds.\n"), 0);
});

test("R6 DERIVED: a heading that does not start with the severity is not counted on its own", () => {
  assert.equal(seriousFindings("### Notes about P1 handling\ntext\n"), 0);
});

test("R6 DERIVED: findings with neutral headings and severity lines count once each", () => {
  assert.equal(seriousFindings("### Finding 1\nseverity: P1\n\n### Finding 2\nseverity: P0\n"), 2);
});

test("R6 DERIVED: empty report counts zero", () => {
  assert.equal(seriousFindings(""), 0);
});

// spanAttributes (R5, R10)

test("R5 R10: spanAttributes returns arm, run, engine and conversation id", () => {
  assert.deepEqual(spanAttributes({ arm: "sibling", run: 2, engine: "claude", conversationId: "sess-1" }), {
    "review.arm": "sibling",
    "review.run": 2,
    "review.engine": "claude",
    "gen_ai.conversation.id": "sess-1",
  });
});

test("R5 R10: spanAttributes works the same for the codex engine", () => {
  assert.deepEqual(spanAttributes({ arm: "plain", run: 1, engine: "codex", conversationId: "thread-9" }), {
    "review.arm": "plain",
    "review.run": 1,
    "review.engine": "codex",
    "gen_ai.conversation.id": "thread-9",
  });
});

test("R10: spanAttributes leaves out the conversation id when it is null", () => {
  const attrs = spanAttributes({ arm: "plain", run: 1, engine: "codex", conversationId: null });
  assert.ok(!("gen_ai.conversation.id" in attrs), JSON.stringify(attrs));
  assert.deepEqual(attrs, { "review.arm": "plain", "review.run": 1, "review.engine": "codex" });
});

test("R10: spanAttributes leaves out the conversation id when it is undefined", () => {
  const attrs = spanAttributes({ arm: "oneprompt", run: 3, engine: "claude" });
  assert.ok(!("gen_ai.conversation.id" in attrs), JSON.stringify(attrs));
  assert.deepEqual(attrs, { "review.arm": "oneprompt", "review.run": 3, "review.engine": "claude" });
});
