import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyBranch, type BranchRecord } from "./branch-hygiene.ts";

const now = Date.parse("2026-12-06T17:00:00.000Z");
const recent = "2026-12-01T17:00:00.000Z";
const old = "2026-10-01T17:00:00.000Z";

function branch(overrides: Partial<BranchRecord> = {}): BranchRecord {
  return {
    name: "cursor/example",
    protected: false,
    isDefault: false,
    pull: null,
    tipAt: old,
    ...overrides,
  };
}

describe("branch hygiene", () => {
  it("keeps the default branch and a protected branch", () => {
    assert.equal(classifyBranch(branch({ name: "main", isDefault: true }), now, 14).action, "keep");
    assert.equal(classifyBranch(branch({ protected: true }), now, 14).action, "keep");
  });

  it("deletes a merged head and leaves a non-cursor branch", () => {
    const merged = classifyBranch(
      branch({
        name: "ship-release-lock",
        pull: { number: 112, state: "closed", merged: true, updatedAt: recent, closedAt: recent },
      }),
      now,
      14,
    );
    assert.deepEqual(merged, { action: "delete", reason: "merged pull request" });
    const closed = classifyBranch(
      branch({
        name: "root/heal-gate-trust",
        pull: { number: 39, state: "closed", merged: false, updatedAt: old, closedAt: old },
        tipAt: old,
      }),
      now,
      14,
    );
    assert.equal(closed.action, "keep");
  });

  it("closes a stale open cursor pull request and keeps an active one", () => {
    const stale = classifyBranch(
      branch({
        pull: { number: 7, state: "open", merged: false, updatedAt: old, closedAt: null },
      }),
      now,
      14,
    );
    assert.equal(stale.action, "close-and-delete");
    const active = classifyBranch(
      branch({
        pull: { number: 8, state: "open", merged: false, updatedAt: recent, closedAt: null },
      }),
      now,
      14,
    );
    assert.equal(active.action, "keep");
    const human = classifyBranch(
      branch({
        name: "root/notes",
        pull: { number: 9, state: "open", merged: false, updatedAt: old, closedAt: null },
      }),
      now,
      14,
    );
    assert.equal(human.action, "keep");
  });

  it("deletes a quiet cursor branch and keeps one whose tip is recent or unreadable", () => {
    assert.equal(classifyBranch(branch(), now, 14).action, "delete");
    assert.equal(classifyBranch(branch({ tipAt: recent }), now, 14).action, "keep");
    assert.equal(classifyBranch(branch({ tipAt: null }), now, 14).action, "keep");
    assert.equal(
      classifyBranch(
        branch({
          pull: { number: 3, state: "closed", merged: false, updatedAt: recent, closedAt: recent },
          tipAt: old,
        }),
        now,
        14,
      ).action,
      "keep",
    );
  });
});
