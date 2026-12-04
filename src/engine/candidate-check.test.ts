import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { baselineCriteria, baselineMessage, evaluateBaseline, parseCandidateCheckOutput } from "./candidate-check.ts";
import type { AcceptanceCriterion } from "./packet.ts";

const criteria: AcceptanceCriterion[] = [
  { id: "kept", text: "Existing.", source: "s", baseline: "pass" },
  { id: "added", text: "New.", source: "s", baseline: "fail" },
  { id: "plain", text: "Unchecked.", source: "s" },
];

describe("candidate check", () => {
  it("lists only the criteria that declare a baseline", () => {
    assert.deepEqual(baselineCriteria(criteria), [{ id: "kept", baseline: "pass" }, { id: "added", baseline: "fail" }]);
  });

  it("reads the last JSON line, ignoring command noise before it", () => {
    const out = parseCandidateCheckOutput('installing...\nbuilding...\n{"outcome":"checked","results":[{"id":"kept","passed":true}]}\n');
    assert.deepEqual(out, { outcome: "checked", results: [{ id: "kept", passed: true }] });
    assert.deepEqual(parseCandidateCheckOutput('{"outcome":"skipped","reason":"login expired"}'), { outcome: "skipped", reason: "login expired" });
  });

  it("rejects output that is not exactly one of the two shapes", () => {
    for (const bad of [
      "", "not json", "[]", '{"outcome":"checked"}', '{"outcome":"checked","results":[],"extra":1}',
      '{"outcome":"checked","results":[{"id":"a"}]}', '{"outcome":"checked","results":[{"id":"a","passed":"yes"}]}',
      '{"outcome":"checked","results":[{"id":"a","passed":true,"note":"x"}]}',
      '{"outcome":"skipped"}', '{"outcome":"skipped","reason":"  "}', '{"outcome":"passed"}',
    ]) {
      assert.throws(() => parseCandidateCheckOutput(bad), undefined, bad);
    }
  });

  it("accepts a check that behaves as declared", () => {
    const verdict = evaluateBaseline(criteria, { outcome: "checked", results: [{ id: "kept", passed: true }, { id: "added", passed: false }] });
    assert.deepEqual(verdict, { kind: "ok", checked: ["kept", "added"] });
  });

  it("reports each mismatch with the reason for its direction", () => {
    const verdict = evaluateBaseline(criteria, { outcome: "checked", results: [{ id: "kept", passed: false }, { id: "added", passed: true }] });
    assert.equal(verdict.kind, "mismatch");
    if (verdict.kind !== "mismatch") return;
    assert.deepEqual(verdict.mismatches.map((row) => [row.id, row.expected, row.actual]), [["kept", "pass", "fail"], ["added", "fail", "pass"]]);
    assert.equal(verdict.mismatches[0]?.message, baselineMessage("kept", "pass"));
    assert.match(verdict.mismatches[0]!.message, /failed on the app as it is now/);
    assert.match(verdict.mismatches[1]!.message, /cannot detect it/);
  });

  it("passes a skip through and treats an incomplete report as an error", () => {
    assert.deepEqual(evaluateBaseline(criteria, { outcome: "skipped", reason: "target moved" }), { kind: "skipped", reason: "target moved" });
    assert.throws(() => evaluateBaseline(criteria, { outcome: "checked", results: [{ id: "kept", passed: true }] }), /did not report criterion added/);
    assert.throws(() => evaluateBaseline(criteria, { outcome: "checked", results: [{ id: "kept", passed: true }, { id: "kept", passed: true }, { id: "added", passed: false }] }), /twice/);
    assert.throws(() => evaluateBaseline(criteria, { outcome: "checked", results: [{ id: "kept", passed: true }, { id: "added", passed: false }, { id: "plain", passed: true }] }), /declares no baseline/);
  });
});
