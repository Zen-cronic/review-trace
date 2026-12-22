// D4 (R6): what counts as a finding marker in seriousFindings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { seriousFindings } from "../lib/engine.mjs";

test("D4: severity lines inside a Questions section do not count", () => {
  const report =
    "## Findings\n\nNothing serious.\n\n## Questions\n- severity: P1 if the token is ever logged?\n- **Severity:** P0 if this runs in production?\nSeverity: P1 or P2, your call.\n";
  assert.equal(seriousFindings(report), 0);
});

test("D4: a severity word in prose does not count", () => {
  assert.equal(seriousFindings("## Findings\n\nNo items with severity: P1 were found.\n"), 0);
});

test("D4: prose mentioning P0 and P1 inside a sentence does not count", () => {
  assert.equal(seriousFindings("I checked for P0 and P1 issues and the severity: P0 bar was not met.\n"), 0);
});

test("D4: a list item '- **Severity:** P1' counts as a finding", () => {
  assert.equal(seriousFindings("1. Token leaks into logs\n- **Severity:** P1\n- File: src/log.js\n"), 1);
});

test("D4: a nested #### Details heading under ### P1 does not close the finding (its Severity line counts once)", () => {
  const report = "## Findings\n\n### P1 — x\n\nSummary.\n\n#### Details\nSeverity: P1\nMore text.\n";
  assert.equal(seriousFindings(report), 1);
});

test("D4 (DERIVED): two findings, each with a nested Details subsection and a Severity line, count twice", () => {
  const report =
    "### P1 — First\n#### Details\nSeverity: P1\n\n### P0 — Second\n#### Details\n**Severity:** P0\n";
  assert.equal(seriousFindings(report), 2);
});

test("D4 (DERIVED): a Findings section after a Questions section counts again", () => {
  const report =
    "## Questions\n- severity: P1 maybe?\n\n## Findings\n\n### P1 — Retry drops the auth header\nseverity: P1\n";
  assert.equal(seriousFindings(report), 1);
});
