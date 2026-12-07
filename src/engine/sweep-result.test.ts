import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  parseSweepResults,
  sweepNeedsAnotherPass,
  sweepStatus,
} from "./sweep-result.ts";

describe("sweep result contract", () => {
  it("reads the final JSON array and rejects malformed rows", () => {
    const rows = [{ identifier: "T-1", outcome: "landed", detail: "branch" }];
    assert.deepEqual(parseSweepResults(`log\n[\n${JSON.stringify(rows, null, 2)}\n`), rows);
    assert.deepEqual(parseSweepResults(`log\n[\n${JSON.stringify(rows, null, 2)}`), rows);
    assert.equal(parseSweepResults("log without a result"), null);
    assert.equal(parseSweepResults("[\nnot json"), null);
    assert.equal(parseSweepResults('[\n{"outcome": 4}]'), null);
  });

  it("resumes known work and never retries an uncertain worker", () => {
    assert.equal(sweepNeedsAnotherPass([{ outcome: "worker-running" }]), true);
    assert.equal(sweepNeedsAnotherPass([{ outcome: "skipped-lease" }]), true);
    assert.equal(sweepNeedsAnotherPass([{ outcome: "quality-pending" }]), true);
    assert.equal(sweepNeedsAnotherPass([{ outcome: "land-blocked" }]), true);
    assert.equal(sweepNeedsAnotherPass([{ outcome: "worker-uncertain" }]), false);
    assert.equal(sweepStatus([{ outcome: "worker-uncertain" }]), "blocked");
    assert.equal(sweepStatus([{ outcome: "worker-failed" }]), "blocked");
    assert.equal(sweepStatus([{ outcome: "landed" }]), "completed");
    assert.equal(sweepStatus([]), "completed");
  });

  it("does not report a failed delivery as completed", () => {
    assert.equal(sweepStatus([{ outcome: "quality-failed" }]), "failed");
    assert.equal(sweepStatus([{ outcome: "land-blocked" }]), "blocked");
    assert.equal(sweepStatus([{ outcome: "journey-missing" }]), "blocked");
    assert.equal(sweepStatus([{ outcome: "quality-pending" }]), "blocked");
    assert.equal(
      sweepStatus([{ outcome: "landed" }, { outcome: "already-complete" }]),
      "completed",
    );
  });
});
