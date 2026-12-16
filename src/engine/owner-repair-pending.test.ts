import assert from "node:assert/strict";
import { it } from "node:test";

import type { DeliveryState, Ticket } from "../adapters/types.ts";
import type { ProjectPack } from "../schema/pack.ts";
import { applyOwnerHeal, type LoopDeps } from "./loop.ts";

const repoUrl = "https://github.com/example/skyline";
const repo = { name: "skyline", url: repoUrl, trunk: "main" };
const healKey = "heal:quality:owner-repair";
const criteriaRevision = "a".repeat(64);
const pendingBase = "b".repeat(40);
const pendingHead = "c".repeat(40);
const movedTrunk = "d".repeat(40);

const ticket: Ticket = {
  id: "1",
  identifier: "TEST-1",
  title: "Owner repair pending",
  body: "",
  stateName: "Todo",
  labels: [],
  issueType: null,
  assigneeId: null,
  fieldValues: {},
  attachments: [],
  criteriaRevision,
  blockedBy: [],
  comments: [],
};

const pack: ProjectPack = {
  schemaVersion: 2,
  tracker: "github",
  worker: "http",
  repos: [repo],
  agent: { url: repoUrl, trunk: repo.trunk },
  qualityCommand: "quality",
  qualityWorkflow: "quality",
  invariantsFile: "invariants.md",
  eligibility: { mode: "none" },
  landingStrategy: "fast-forward",
  promotionStages: [],
  status: { intake: "Todo", complete: "Dev Complete", hold: "Shaping" },
  connectors: [],
};

function pendingState(): DeliveryState {
  return {
    schemaVersion: 2,
    markers: [
      {
        kind: "owner-repair-pending",
        body: JSON.stringify({
          key: healKey,
          revision: criteriaRevision,
          base: pendingBase,
          candidate: { repoUrl, branch: "owner-repair", head: pendingHead },
        }),
        createdAt: new Date(0).toISOString(),
      },
    ],
    stageReceipts: [],
  };
}

function harness(initial: DeliveryState) {
  let state = structuredClone(initial);
  let writes = 0;
  const deps: LoopDeps = {
    pack,
    report() {},
    tracker: {
      kind: "github",
      async listIntake() {
        return [ticket];
      },
      async get() {
        return ticket;
      },
      async comment() {},
      async setState() {
        assert.fail("Healing is not completion");
      },
      async addLabel() {},
      async removeLabel() {},
      stateStore: {
        async readDeliveryState() {
          return structuredClone(state);
        },
        async writeDeliveryState(_identifier, value) {
          writes += 1;
          state = structuredClone(value);
        },
      },
    },
    worker: {
      kind: "http",
      contractFor: () => ({ lease: "none", publication: "worker", scope: "test" }),
      async start() {
        assert.fail("A mocked owner heal must not start a worker adapter");
      },
      async join() {
        assert.fail("A mocked owner heal must not join a worker adapter");
      },
    },
    forge: {
      async openPullRequest() {
        assert.fail("A stale pending candidate must not open a pull request");
      },
      async quality() {
        assert.fail("A stale pending candidate must not read a check");
      },
      async requestQualityRun() {
        assert.fail("A stale pending candidate must not request a check");
      },
      async mergeability() {
        assert.fail("A stale pending candidate must not be checked for mergeability");
      },
      async compare() {
        assert.fail("A stale pending candidate must not be compared");
      },
      async directLand() {
        assert.fail("A stale pending candidate must not land");
      },
      async updateBranch() {
        assert.fail("A stale pending candidate must not update a branch");
      },
      async squashMerge() {
        assert.fail("A stale pending candidate must not merge");
      },
      async dispatch() {},
    },
  };
  return { deps, state: () => state, writes: () => writes };
}

it("discards a pending candidate built on an older trunk and starts a fresh heal", async () => {
  const run = harness(pendingState());
  const branches: string[] = [];
  let heals = 0;
  run.deps.lookupHead = (_url, branch) => {
    branches.push(branch);
    return branch === repo.trunk ? movedTrunk : null;
  };
  run.deps.ownerHeal = async (input) => {
    heals += 1;
    assert.equal(input.repoUrl, repoUrl);
    assert.equal(input.baseRef, repo.trunk);
    return { verdict: "wait" };
  };

  const verdict = await applyOwnerHeal(run.deps, ticket, healKey, "quality returned no");

  assert.equal(verdict, "wait");
  assert.equal(heals, 1, "A stale pending candidate must not replace a fresh worker");
  assert.deepEqual(branches, [repo.trunk], "The stale candidate branch must not be inspected");
  assert(
    !run.state().markers.some((marker) => marker.kind === "owner-repair-pending"),
    "The stale pending marker must be removed",
  );
  const heal = run
    .state()
    .markers.find((marker) => marker.kind === "owner-heal" && marker.body.includes(healKey));
  assert(heal, "The fresh heal attempt must be recorded");
  assert.equal(JSON.parse(heal.body).verdict, "wait");
});

it("clears the pending marker when the trunk moves before the candidate lands", async () => {
  const run = harness(pendingState());
  let trunkLookups = 0;
  run.deps.lookupHead = (_url, branch) => {
    if (branch === repo.trunk) {
      trunkLookups += 1;
      return trunkLookups === 1 ? pendingBase : movedTrunk;
    }
    return branch === "owner-repair" ? pendingHead : null;
  };
  run.deps.ownerHeal = async () => {
    assert.fail("A candidate built on the current trunk must be reused");
  };

  await assert.rejects(
    applyOwnerHeal(run.deps, ticket, healKey, "quality returned no"),
    { message: "Owner trunk moved; candidate must be rebuilt before landing" },
  );

  assert.equal(trunkLookups, 2);
  assert(
    !run.state().markers.some((marker) => marker.kind === "owner-repair-pending"),
    "The next page must rebuild instead of repeating the stale candidate",
  );
});

it("keeps a pending candidate whose head is already the actual trunk", async () => {
  const run = harness(pendingState());
  let heals = 0;
  run.deps.lookupHead = (_url, branch) =>
    branch === repo.trunk ? pendingHead : null;
  run.deps.ownerHeal = async () => {
    heals += 1;
    assert.fail("A candidate already on the trunk must be reused");
  };

  await assert.rejects(
    applyOwnerHeal(run.deps, ticket, healKey, "quality returned no"),
    { message: "Published owner candidate moved" },
  );

  assert.equal(heals, 0);
  assert(
    run.state().markers.some((marker) => marker.kind === "owner-repair-pending"),
    "A pending candidate that already matches the trunk must not be discarded",
  );
});
