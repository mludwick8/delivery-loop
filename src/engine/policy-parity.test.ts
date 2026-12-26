import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { holdStatus, unblockingStates, type ProjectPack } from "../schema/pack.ts";
import {
  parksFromMilestoneCopy,
  evaluateGraphReady,
  formatGroundingCommentSample,
  landingShaNeedsRebuild,
  latestDeliveryLeaseStamp,
  unscheduledQualityDue,
  shouldStealDeliveryLease,
  shouldStopForPageReserve,
  pageBudgetRemainingMs,
  isSweepIntakeState,
} from "./policy.ts";
import { interpretQualityActions, qualityWorkflowSwallowsFailure } from "./linear-harness-policy.ts";
import { isAgentCapacityRefusal } from "../adapters/cursor-runtime.ts";

describe("ported policy", () => {
  it("treats a prepaid balance refusal as capacity and leaves other failures alone", () => {
    assert.equal(
      isAgentCapacityRefusal("[usage_limit_exceeded] Your team's prepaid balance is used up"),
      true,
    );
    assert.equal(isAgentCapacityRefusal("[rate_limit_exceeded] Too many requests"), false);
    assert.equal(isAgentCapacityRefusal("[unauthenticated] Invalid API key"), false);
    assert.equal(isAgentCapacityRefusal("getaddrinfo ENOTFOUND api.cursor.com"), false);
  });

  it("parks a milestone only when the install named that rule", () => {
    assert.deepEqual(parksFromMilestoneCopy("Stage 5 — CRM Depth (Later)", ""), []);
    assert.deepEqual(
      parksFromMilestoneCopy("Stage 5 — CRM Depth (Later)", "", [
        { match: "later", kind: "later", where: "name" },
      ]),
      [{ kind: "later", before: "intake" }],
    );
    assert.deepEqual(
      parksFromMilestoneCopy("Crew", "design partner trial", [
        { match: "design-partner", kind: "design-partner", where: "text" },
      ]),
      [{ kind: "design-partner", before: "intake" }],
    );
  });

  it("keeps Todo as the only intake state", () => {
    assert.equal(isSweepIntakeState("Todo"), true);
    assert.equal(isSweepIntakeState("In Progress"), false);
  });

  it("accepts pack completion and shipped statuses as unblocking", () => {
    const blocked = evaluateGraphReady(
      "APP-1",
      [{ identifier: "APP-2", stateName: "Shipped" }],
      ["Shipped", "Live", "Canceled", "Duplicate"],
    );
    assert.equal(blocked.ready, true);
    const waiting = evaluateGraphReady(
      "APP-1",
      [{ identifier: "APP-2", stateName: "Todo" }],
      ["Shipped", "Live", "Canceled", "Duplicate"],
    );
    assert.equal(waiting.ready, false);
    const pack = { status: { intake: "Todo", complete: "Delivery Complete", shipped: "Shipped", hold: "Waiting" } } as ProjectPack;
    assert.equal(holdStatus(pack), "Waiting");
    assert.throws(
      () => holdStatus({ status: { intake: "Todo", complete: "Delivery Complete" } } as ProjectPack),
      /status\.hold returned nothing/,
    );
    assert.deepEqual(unblockingStates(pack), ["Delivery Complete", "Shipped", "Canceled", "Duplicate"]);
  });

  it("counts only the quality workflow", () => {
    const result = interpretQualityActions(
      [
        {
          name: "lint",
          status: "completed",
          conclusion: "success",
          headSha: "abc",
          url: "https://example.test/lint",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      "abc",
    );
    assert.equal(result.state, "pending");
    assert.match(result.detail, /no quality run/);
  });

  it("names a quality workflow that continues after a failed command", () => {
    assert.equal(qualityWorkflowSwallowsFailure("steps:\n  - run: npm test\n"), null);
    assert.equal(qualityWorkflowSwallowsFailure("continue-on-error: true\n"), "continue-on-error");
    assert.equal(qualityWorkflowSwallowsFailure("npm test || echo \"::warning::failed\"\n"), "warning after failure");
    assert.equal(qualityWorkflowSwallowsFailure("npm test || true\n"), "true after failure");
    assert.equal(qualityWorkflowSwallowsFailure("npm test || exit 0\n"), "exit 0 after failure");
  });

  it("treats skipped and neutral quality conclusions as failures", () => {
    for (const conclusion of ["skipped", "neutral"]) {
      const result = interpretQualityActions(
        [
          {
            name: "quality",
            status: "completed",
            conclusion,
            headSha: "abc",
            url: "https://example.test/quality",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
        "abc",
      );
      assert.equal(result.state, "failure");
    }
  });

  it("keeps a red landing for the fix loop and requests a stale missing run", () => {
    assert.equal(landingShaNeedsRebuild({ state: "failure" }), false);
    assert.equal(landingShaNeedsRebuild({ state: "pending" }), false);
    assert.equal(
      unscheduledQualityDue({
        detail: "no Actions runs yet for abc1234",
        committedAt: "2020-01-01T00:00:00.000Z",
        observedAtMs: Date.parse("2026-10-25T17:09:00.000Z"),
        nowMs: Date.parse("2026-10-25T17:09:00.000Z"),
        noRunMs: 8 * 60 * 1000,
      }),
      true,
    );
    assert.equal(
      unscheduledQualityDue({
        detail: "quality in_progress https://example.test/run",
        observedAtMs: Date.parse("2026-10-25T17:09:00.000Z"),
        nowMs: Date.parse("2026-10-25T17:09:00.000Z"),
        noRunMs: 8 * 60 * 1000,
      }),
      false,
    );
  });

  it("steals an expired worker lease and keeps a live one", () => {
    const markers = [{
      kind: "delivery-lease",
      body: JSON.stringify({ schemaVersion: 3, expiresAt: "2026-01-01T00:00:00.000Z", hostRunId: null, workerRunId: "run-1", workerPhase: "ground" }),
      createdAt: "2025-12-01T00:00:00.000Z",
    }];
    const stamp = latestDeliveryLeaseStamp(markers);
    assert.equal(stamp.expiresAt, Date.parse("2026-01-01T00:00:00.000Z"));
    assert.equal(stamp.workerRunId, "run-1");
    assert.equal(
      shouldStealDeliveryLease({
        hasLeaseLabel: true,
        expiresAt: stamp.expiresAt,
        nowMs: Date.parse("2025-12-01T00:00:00.000Z"),
        previousGhaRunActive: true,
      }),
      false,
    );
    assert.equal(
      shouldStealDeliveryLease({
        hasLeaseLabel: true,
        expiresAt: stamp.expiresAt,
        nowMs: Date.parse("2026-02-01T00:00:00.000Z"),
        previousGhaRunActive: true,
      }),
      true,
    );
  });

  it("marks a provider-shaped v2 lease for reconciliation instead of resuming it", () => {
    const stamp = latestDeliveryLeaseStamp([
      { kind: "delivery-lease", body: JSON.stringify({ schemaVersion: 2, expiresAt: "2026-06-01T00:00:00.000Z", cursorRunId: "run-1", cursorPhase: "ground" }), createdAt: "2026-01-01T00:00:00.000Z" },
    ]);
    assert.equal(stamp.legacyProviderShaped, true);
    assert.equal(stamp.workerRunId, null);
    assert.equal(stamp.workerPhase, null);
  });

  it("lets a release marker supersede a longer lease", () => {
    const stamp = latestDeliveryLeaseStamp([
      { kind: "delivery-lease", body: JSON.stringify({ schemaVersion: 3, expiresAt: "2026-06-01T00:00:00.000Z", workerRunId: "run-1", workerPhase: "ground" }), createdAt: "2026-01-01T00:00:00.000Z" },
      { kind: "delivery-lease", body: JSON.stringify({ schemaVersion: 3, released: true }), createdAt: "2026-02-01T00:00:00.000Z" },
    ]);
    assert.equal(stamp.expiresAt, null);
  });

  it("stops a page inside the reserve window", () => {
    const started = 0;
    const remaining = pageBudgetRemainingMs({
      nowMs: (360 - 10) * 60 * 1000,
      startedAtMs: started,
    });
    assert.equal(shouldStopForPageReserve({ remainingMs: remaining }), true);
  });

  it("labels comments older than the latest handoff as historical", () => {
    const sample = formatGroundingCommentSample([
      { createdAt: "2025-12-01T00:00:00Z", body: "OLD PACKET" },
      { createdAt: "2026-01-01T00:00:00Z", body: "**Codebase audit:** BUILDABLE" },
      { createdAt: "2026-02-01T00:00:00Z", body: "A later note" },
    ]);
    assert.match(sample, /\[HISTORICAL\] 2025-12-01/);
    assert.match(sample, /\[CURRENT\] 2026-01-01/);
    assert.match(sample, /\[CURRENT\] 2026-02-01/);
    assert.match(sample, /Do not reuse those work orders/);
  });
});
