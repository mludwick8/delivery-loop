import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { DeliveryState, ForgeAdapter, Ticket, TrackerAdapter, WorkerAdapter } from "../adapters/types.ts";
import { compileDeliveryProgramFromLinear } from "../adapters/linear-program.ts";
import { httpWorker } from "../adapters/workers.ts";
import { devinApi } from "../adapters/devin-api.ts";
import { devinWorker } from "../adapters/devin-worker.ts";
import { workerJournal } from "../adapters/worker-journal.ts";
import type { ContractEdge, ProjectPack, PromotionStage, RepoSpec } from "../schema/pack.ts";
import type { CompileProgramResult } from "./policy.ts";
import { proofLinesFor } from "../../scripts/journey-proof.mjs";
import { gitAskpassPath } from "./credentials.ts";
import { auditEligibility, candidateFetchEnvironment, ciFixLimit, deleteLandedBranches, deliver, deliveryExitCode, formatTicketProgress, repoCheckoutDir, runTicket, ship, shipSweep, sortByPack, sweep, needsNextPage, stageCommandFailure, type LoopDeps, type StageVerifyInput } from "./loop.ts";
import { classifyQualityCause } from "./quality-cause.ts";

const pack: ProjectPack = {
  schemaVersion: 2,
  tracker: "github",
  worker: "http",
  repos: [{ name: "api", url: "https://github.com/acme/api", trunk: "main" }],
  qualityCommand: "npm test",
  qualityWorkflow: "quality",
  invariantsFile: "invariants.md",
  eligibility: { mode: "none" },
  landingStrategy: "pull-request",
  promotionStages: [],
  status: { intake: "Todo", complete: "Dev Complete", hold: "Shaping" },
  connectors: ["sentry"],
};

const invariants = "## charges-are-idempotent\n";

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "1",
    identifier: "API-1",
    title: "Double charge",
    body: "The charge ran twice.",
    stateName: "Todo",
    labels: [],
    issueType: null,
    assigneeId: null,
    fieldValues: {},
    attachments: [],
    criteriaRevision: "a".repeat(64),
    blockedBy: [],
    comments: [],
    ...overrides,
  };
}

function harness(text: string, opts?: { quality?: "success" | "failure" | "pending"; branch?: string }) {
  const comments: string[] = [];
  const labels: string[] = [];
  const statusRevisions: string[] = [];
  let state = "Todo";
  let deliveryState: DeliveryState = { schemaVersion: 2, markers: [], stageReceipts: [] };
  const tracker: TrackerAdapter = {
    kind: "github",
    async listIntake() {
      return [ticket({ stateName: state })];
    },
    async get(id) {
      return ticket({ identifier: id, stateName: state, comments: comments.map((body) => ({ body })) });
    },
    async comment(_id, body) {
      comments.push(body);
    },
    async setState(_id, next, expectedCriteriaRevision) {
      statusRevisions.push(expectedCriteriaRevision);
      state = next;
    },
    async addLabel(_id, label) {
      labels.push(label);
    },
    async removeLabel() {},
    stateStore: {
      async readDeliveryState() {
        return deliveryState;
      },
      async writeDeliveryState(_id, next) {
        deliveryState = next;
      },
    },
  };
  let workerPrompt = "";
  const worker: WorkerAdapter = {
    kind: "http",
    contractFor: () => ({ lease: "none", publication: "worker", scope: "test" }),
    async start(input) {
      workerPrompt = input.prompt;
      return { runId: "run-1" };
    },
    async join() {
      if (workerPrompt.startsWith("A required step returned no.")) return { status: "finished", text: "**Heal:** wait" };
      return { status: "finished", branch: opts?.branch ?? "delivery/api-1", head: "abc", text };
    },
  };
  let merged = false;
  const forge: ForgeAdapter = {
    credentialEnvironment: {
      deploymentNames: ["GH_TOKEN", "GITHUB_TOKEN"],
    },
    async directLand({ expectedHeadSha }) { return expectedHeadSha; },
    async openPullRequest() {
      return {
        number: 4,
        url: "https://github.com/acme/api/pull/4",
        headSha: "abc",
        branch: "delivery/api-1",
        created: true,
      };
    },
    async quality() {
      const state = opts?.quality ?? "success";
      return {
        state,
        detail:
          state === "pending"
            ? "quality in_progress https://example.test/run"
            : `quality ${state}`,
      };
    },
    async requestQualityRun() {
      return null;
    },
    async mergeability() {
      return { state: "clean", headSha: "abc" };
    },
    async updateBranch() {},
    async compare() {
      return "ahead";
    },
    async squashMerge() {
      merged = true;
      return "trunk";
    },
    async dispatch() {},
  };
  const deps: LoopDeps = {
    pack,
    tracker,
    worker,
    forge,
    invariantsMarkdown: invariants,
    maxQualityPolls: 1,
    sleep: async () => {},
    report() {},
  };
  // Tests simulate restarts inside one process. An ambient CI run id must
  // not make the lease written by an earlier test look live.
  deps.hostedRunActive = () => false;
  return {
    comments,
    labels,
    merged: () => merged,
    state: () => state,
    deliveryState: () => deliveryState,
    statusRevisions,
    deps,
  };
}

const ownerTestDirectories: string[] = [];
afterEach(() => {
  for (const directory of ownerTestDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function committedOwnerRepair(env: { deps: LoopDeps }) {
  const directory = mkdtempSync(join(tmpdir(), "delivery-loop-owner-handoff-"));
  ownerTestDirectories.push(directory);
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Owner contract test");
  git("config", "user.email", "owner@example.test");
  writeFileSync(join(directory, "owner-contract.txt"), "base\n");
  git("add", "owner-contract.txt");
  git("commit", "-m", "Owner base");
  const base = git("rev-parse", "HEAD");
  const branch = "engine-heal/API-1";
  git("checkout", "-b", branch);
  writeFileSync(join(directory, "owner-contract.txt"), "repair\n");
  git("commit", "-am", "Owner repair");
  const head = git("rev-parse", "HEAD");
  const repo = env.deps.pack.repos[0];
  env.deps.cwd = directory;
  env.deps.pack = { ...env.deps.pack, agent: { url: repo.url, trunk: repo.trunk }, qualityCommand: "test -f owner-contract.txt && git diff --exit-code" };
  const previousLookup = env.deps.lookupHead;
  env.deps.lookupHead = (url, ref) => url === repo.url && (ref === repo.trunk || ref === branch)
    ? git("rev-parse", ref)
    : previousLookup?.(url, ref) ?? "abc";
  env.deps.ownerHeal = async () => ({ verdict: "edit", candidate: { repoUrl: repo.url, branch, head } });
  env.deps.forge.directLand = async (input) => {
    assert.equal(input.expectedBaseSha, base);
    assert.equal(input.expectedHeadSha, head);
    git("update-ref", `refs/heads/${repo.trunk}`, head, base);
    return head;
  };
  return { base, head };
}

async function seedLandResume(
  env: { deps: { tracker: TrackerAdapter } },
  hold: boolean,
  rows: { repo: string; sha: string }[],
  ground = BUILDABLE,
  receipt = "",
): Promise<void> {
  const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
  const createdAt = new Date(0).toISOString();
  await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
    ...state,
    markers: [
      ...state.markers.filter((marker) => marker.kind !== "work-order" && marker.kind !== "land-resume"),
      { kind: "work-order", body: JSON.stringify({ ground, receipt, criteriaRevision: ticket().criteriaRevision }), createdAt },
      { kind: "land-resume", body: JSON.stringify({ kind: "wait", hold, rows, declared: ground, receipt }), createdAt },
    ],
  });
}

async function seedWorkOrder(
  env: { deps: { tracker: TrackerAdapter } },
  ground: string,
  receipt = "",
): Promise<void> {
  const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
  await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
    ...state,
    markers: [
      ...state.markers.filter((marker) => marker.kind !== "work-order"),
      { kind: "work-order", body: JSON.stringify({ ground, receipt, criteriaRevision: ticket().criteriaRevision }), createdAt: new Date(0).toISOString() },
    ],
  });
}

const MERGED_SHA = "m".repeat(40);
const OPEN_SHA = "o".repeat(40);

function audit(repos: string, journey = "**Journey evidence:** not-applicable"): string {
  return BUILDABLE.replace("**Repos:** `api`", `**Repos:** \`${repos}\``).replace(
    "**Journey evidence:** not-applicable",
    journey,
  );
}

function listedPull(input: {
  number: number;
  branch: string;
  base: string;
  state: "open" | "merged";
  headSha?: string;
}) {
  return {
    number: input.number,
    url: `https://github.com/acme/repo/pull/${input.number}`,
    headSha: input.headSha ?? "h".repeat(40),
    branch: input.branch,
    base: input.base,
    state: input.state,
    mergedSha: input.state === "merged" ? MERGED_SHA : null,
  };
}

function surfaceBoard(env: { deps: LoopDeps }) {
  const api = { name: "api", url: "https://github.com/acme/api", trunk: "main" };
  const mobile = { name: "mobile", url: "https://github.com/acme/mobile", trunk: "main" };
  env.deps.pack = {
    ...pack,
    repos: [api, mobile],
    branchTemplate: "cursor/{issue}-{repo}",
  };
  env.deps.lookupHead = () => MERGED_SHA;
  env.deps.sleep = async () => {};
  return {
    api,
    mobile,
    watch(events: string[]) {
      const setState = env.deps.tracker.setState.bind(env.deps.tracker);
      env.deps.tracker.setState = async (id, next, revision) => {
        events.push(`state:${next}`);
        await setState(id, next, revision);
      };
    },
  };
}

const BUILDABLE = `
**Verdict:** BUILDABLE
**Prior request:** none
**Outside grant:** none
**Journey evidence:** not-applicable
<!-- BUILD_PACKET
**Repos:** \`api\`
**Allowlist:** \`api/src/pay.ts\`
**Invariant:** \`charges-are-idempotent\`
**Decision:** Extend the charge handler.
**Symbols:** \`api/src/pay.ts#charge\`
**Validation:** \`npm test\`
**Stop:** One charge path remains.
## Acceptance criteria
| ID | Text | Source |
| --- | --- | --- |
| single-charge | Preserve one charge path. | Issue description |
BUILD_PACKET -->
`;

function shipPlan(stdin: string, carries = ["API-1"], untracked: string[] = []): { status: 0; stdout: string } | null {
  try {
    const input = JSON.parse(stdin) as { phase?: string };
    if (input.phase !== "plan") return null;
  } catch {
    return null;
  }
  return { status: 0, stdout: JSON.stringify({ carries, untracked }) };
}

function receiptFor(input: {
  stageId: string;
  target: string;
  criteriaRevision: string;
  deployed: { repo: string; sha: string }[];
  outcome?: "passed" | "blocked" | "parked";
  reason?: string;
  criteria?: { id: string }[];
}): string {
  const outcome = input.outcome ?? "passed";
  const rows = input.criteria ?? [{ id: "single-charge" }];
  return JSON.stringify({
    stageId: input.stageId,
    target: input.target,
    outcome,
    reason: input.reason ?? "",
    criteriaRevision: input.criteriaRevision,
    deployed: input.deployed,
    criteria: rows.map((row) => ({
      id: row.id,
      outcome: outcome === "passed" ? "verified" : "blocked",
      evidence: outcome === "passed" ? [`verified ${row.id}`] : [],
    })),
  });
}

function commitCheckout(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  spawnSync("git", ["init", dir], { encoding: "utf8" });
  git("config", "user.email", "dev@example.test");
  git("config", "user.name", "Dev");
  writeFileSync(join(dir, "README.md"), "hi\n");
  git("add", ".");
  const committed = git("commit", "-m", "init");
  if (committed.status !== 0) throw new Error(committed.stderr || "git commit failed");
  git("branch", "-M", "main");
  return git("rev-parse", "HEAD").stdout.trim();
}

function routeGround(): string {
  return BUILDABLE.replace(
    "**Journey evidence:** not-applicable",
    "**Journey evidence:** recorded\n**Journey proof:** `api/e2e/signup.spec.ts`",
  );
}

describe("loop", () => {
  it("records a malformed owner reply as an attempt and keeps the ticket in the loop", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, check: "command", runner: "local", heal: { maxAttempts: 2 } };
    env.deps.ciFixMax = 1;
    env.deps.lookupHead = () => null;
    env.deps.runCommand = () => ({ status: 1 });
    let dispatches = 0;
    env.deps.ownerHeal = async () => { dispatches += 1; return undefined; };
    for (let attempt = 0; attempt < 3; attempt++) {
      const invalid = await runTicket(env.deps, ticket());
      assert.match(invalid.detail, /no outcome/, JSON.stringify({ invalid, dispatches }));
      const reservations = env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal");
      assert.equal(reservations.length, attempt + 1, "each attempt is recorded before dispatch");
      assert(reservations.every((marker) => JSON.parse(marker.body).status === "started"));
      assert.equal(env.merged(), false);
      assert.equal(env.state(), "Todo");
    }
    assert.equal(dispatches, 3, "the count is a record and never takes the ticket out of the loop");
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "heal-exhausted"), false);
  });

  it("reuses a durable owner candidate without another model and updates the native cached release", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, landingStrategy: "fast-forward", promotionStages: [{ id: "first", target: "alpha", authorization: "deliver", promoteCommand: "promote-first", repos: ["api"], verifyCommand: "verify-first" }] };
    const repair = committedOwnerRepair(env);
    await seedLandResume(env, false, [{ repo: "api", sha: repair.base }]);
    const response = env.deps.ownerHeal!;
    let dispatches = 0;
    env.deps.ownerHeal = async (input) => { dispatches += 1; return response(input); };
    let qualityFails = true;
    env.deps.runCommand = () => ({ status: qualityFails ? 1 : 0 });
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify-first") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin);
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision, deployed: input.landedShas, outcome: "blocked", reason: "live evidence is unavailable" }) };
    };
    await assert.rejects(runTicket(env.deps, ticket()), /owner candidate quality returned no/);
    assert.equal(dispatches, 1);
    assert(env.deliveryState().markers.some((marker) => marker.kind === "owner-repair-pending"));
    qualityFails = false;
    const resumed = await runTicket(env.deps, ticket());
    assert.equal(resumed.outcome, "land-blocked");
    assert.match(resumed.detail, /owner was edited/);
    assert.equal(dispatches, 1);
    assert(!env.deliveryState().markers.some((marker) => marker.kind === "owner-repair-pending"));
    const landed = JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "landed-commits")!.body);
    assert.deepEqual(landed, [{ repo: "api", sha: repair.head }]);
    const resume = JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "land-resume")!.body);
    assert.deepEqual(resume.rows, landed);
    assert.equal(env.state(), "Todo");
  });

  it("runs policy with normalized input but no mutation credentials before the lease and worker", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.pack = {
      ...pack,
      eligibility: { mode: "command", command: "node policy.mjs" },
      workerKeys: { primary: "CURSOR_API_KEY", fallback: "CURSOR_API_KEY_FALLBACK" },
      jira: { apiBaseUrl: "https://jira.example", authHeaderEnv: "JIRA_AUTH_HEADER", intakeJql: "project = APP", approvalFieldId: "customfield_1" },
    };
    const secretNames = ["GH_TOKEN", "GITHUB_TOKEN", "LINEAR_API_KEY", "JIRA_AUTH_HEADER", "CURSOR_API_KEY", "CURSOR_API_KEY_FALLBACK", "WORKER_HTTP_TOKEN", "AWS_ACCESS_KEY_ID"];
    const previous = new Map(secretNames.map((name) => [name, process.env[name]]));
    for (const name of secretNames) process.env[name] = "must-not-leak";
    try {
      const events: string[] = [];
      env.deps.runPackCommand = (command, _cwd, stdin, childEnv) => {
        events.push("policy");
        assert.equal(command, "node policy.mjs");
        assert.deepEqual(JSON.parse(stdin), ticket());
        for (const name of secretNames) assert.equal(childEnv?.[name], undefined);
        assert.ok(childEnv?.PATH);
        return {
          status: 0,
          stdout: JSON.stringify({ outcome: "eligible", reasonCode: "approved", reason: "approved" }),
        };
      };
      const writeState = env.deps.tracker.stateStore.writeDeliveryState.bind(env.deps.tracker.stateStore);
      env.deps.tracker.stateStore.writeDeliveryState = async (id, state) => {
        if (state.markers.some((marker) => marker.kind === "delivery-lease")) events.push("lease");
        await writeState(id, state);
      };
      const start = env.deps.worker.start.bind(env.deps.worker);
      env.deps.worker.start = async (input) => {
        events.push("worker");
        return start(input);
      };
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "verdict");
      assert.deepEqual(events.slice(0, 3), ["policy", "lease", "worker"]);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("does not lease or start a worker for blocked and complete decisions", async () => {
    for (const decision of [
      { outcome: "blocked", reasonCode: "off-lane", reason: "ticket is off lane" },
      { outcome: "already-complete", reasonCode: "done", reason: "ticket is complete" },
    ]) {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      env.deps.pack = { ...pack, eligibility: { mode: "command", command: "policy" } };
      env.deps.runPackCommand = () => ({ status: 0, stdout: JSON.stringify(decision) });
      let starts = 0;
      env.deps.worker.start = async () => {
        starts += 1;
        return { runId: "run-1" };
      };

      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, decision.outcome);
      assert.equal(result.reasonCode, decision.reasonCode);
      assert.equal(starts, 0);
      assert.deepEqual(env.comments, []);
    }
  });

  it("fails closed on malformed, nonzero, or reasonless policy output", async () => {
    const failures = [
      { status: 0, stdout: "not json" },
      { status: 2, stdout: JSON.stringify({ outcome: "eligible", reasonCode: "ok", reason: "ok" }) },
      { status: 0, stdout: JSON.stringify({ outcome: "eligible", reasonCode: "ok" }) },
      { status: 0, stdout: JSON.stringify({ outcome: "eligible", reasonCode: "ok", reason: "ok", extra: true }) },
    ];
    for (const failure of failures) {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      env.deps.pack = { ...pack, eligibility: { mode: "command", command: "policy" } };
      env.deps.runPackCommand = () => failure;
      let starts = 0;
      env.deps.worker.start = async () => {
        starts += 1;
        return { runId: "run-1" };
      };

      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "policy-error");
      assert.equal(result.reasonCode, "policy-error");
      assert.equal(starts, 0);
      assert.deepEqual(env.comments, []);
    }
  });

  it("audits intake without calling tracker writes, state, or workers", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.pack = { ...pack, eligibility: { mode: "command", command: "policy" } };
    const tickets = [ticket(), ticket({ id: "2", identifier: "API-2" })];
    let intakeReads = 0;
    let policyRuns = 0;
    let trackerReads = 0;
    let trackerWrites = 0;
    let workerStarts = 0;
    let stateStoreCalls = 0;
    env.deps.tracker.listIntake = async () => {
      intakeReads += 1;
      return tickets;
    };
    env.deps.tracker.get = async (identifier) => {
      trackerReads += 1;
      return ticket({ identifier });
    };
    env.deps.tracker.comment = async () => { trackerWrites += 1; };
    env.deps.tracker.setState = async () => { trackerWrites += 1; };
    env.deps.tracker.addLabel = async () => { trackerWrites += 1; };
    env.deps.tracker.removeLabel = async () => { trackerWrites += 1; };
    env.deps.tracker.stateStore.readDeliveryState = async () => {
      stateStoreCalls += 1;
      return { schemaVersion: 2, markers: [], stageReceipts: [] };
    };
    env.deps.tracker.stateStore.writeDeliveryState = async () => { stateStoreCalls += 1; };
    env.deps.worker.start = async () => {
      workerStarts += 1;
      return { runId: "run-1" };
    };
    env.deps.runPackCommand = (_command: string, _cwd: string, stdin: string) => {
      policyRuns += 1;
      const identifier = (JSON.parse(stdin) as Ticket).identifier;
      const result = identifier === "API-1"
        ? { outcome: "eligible", reasonCode: "ok", reason: "ready" }
        : { outcome: "blocked", reasonCode: "off-lane", reason: "off lane" };
      return { status: 0, stdout: JSON.stringify(result) };
    };

    const results = await auditEligibility({
      pack: env.deps.pack,
      tracker: env.deps.tracker,
      runPackCommand: env.deps.runPackCommand,
    });
    assert.deepEqual(results, [
      { identifier: "API-1", outcome: "eligible", reasonCode: "ok", reason: "ready" },
      { identifier: "API-2", outcome: "blocked", reasonCode: "off-lane", reason: "off lane" },
    ]);
    assert.equal(intakeReads, 1);
    assert.equal(policyRuns, 2);
    assert.equal(trackerReads, 0);
    assert.equal(trackerWrites, 0);
    assert.equal(stateStoreCalls, 0);
    assert.equal(workerStarts, 0);
  });

  it("treats explicit mode none as eligible without running a command", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.pack = { ...pack, eligibility: { mode: "none" } };
    env.deps.tracker.listIntake = async () => [ticket()];
    let commands = 0;
    env.deps.runPackCommand = () => {
      commands += 1;
      return { status: 1, stdout: "" };
    };

    const results = await auditEligibility(env.deps);
    assert.deepEqual(results, [{
      identifier: "API-1",
      outcome: "eligible",
      reasonCode: "explicit-none",
      reason: "Eligibility policy is explicitly disabled by the project pack.",
    }]);
    assert.equal(commands, 0);
  });
  it("uses the checkout root for the agent repo and a subdirectory for the others", () => {
    const home = { name: "workspace", url: "https://github.com/acme/workspace", trunk: "main" };
    const child = { name: "api", url: "https://github.com/acme/api", trunk: "main" };
    const board = { ...pack, agent: { url: home.url, trunk: "main" }, repos: [home, child] };
    assert.equal(repoCheckoutDir("/work", home, board), "/work");
    assert.equal(repoCheckoutDir("/work", child, board), join("/work", "api"));
  });

  it("sends the install's prompt files and does not name a project's prefixes", async () => {
    const root = mkdtempSync(join(tmpdir(), "delivery-loop-"));
    writeFileSync(join(root, "ground.md"), "INSTALL GROUND DOC");
    writeFileSync(join(root, "build.md"), "INSTALL BUILD DOC");
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.cwd = root;
    env.deps.pack = {
      ...pack,
      prompts: { ground: ["ground.md"], build: ["build.md"] },
      invariantHeadings: [],
    };
    let prompt = "";
    env.deps.worker.start = async (input) => {
      prompt = input.prompt;
      return { runId: "run-1" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.match(prompt, /INSTALL GROUND DOC/);
    assert.doesNotMatch(prompt, /INSTALL BUILD DOC/);
    assert.match(prompt, /prefix\/slug/);
    assert.match(prompt, /every caller uses that owner/);
    assert.match(prompt, /Prior request/);
    assert.match(prompt, /Normalize every acceptance criterion into one table/);
    assert.match(prompt, /Build and stage verification reuse the same IDs and text/);
    assert.match(prompt, /Journey evidence/);
    assert.match(prompt, /A criterion is an outcome a person finishes on that journey/);
    assert.match(prompt, /Showing that the reported symptom is gone is not that proof/);
    assert.match(prompt, /Land repos: api/);
    assert.match(prompt, /directory the agent was started in is not a land repo/);
    assert.match(prompt, /The install owns the concrete proof/);
    assert.ok(
      prompt.indexOf("The install owns the concrete proof") < prompt.indexOf("INSTALL GROUND DOC"),
    );
  });

  it("runs the quality command in the checkout instead of a workflow", async () => {
    const env = harness(BUILDABLE);
    let workflow = false;
    env.deps.forge.quality = async () => {
      workflow = true;
      return { state: "failure", detail: "workflow should not be polled" };
    };
    env.deps.pack = { ...pack, check: "command", runner: "local", forge: "git" };
    let ran = "";
    env.deps.runCommand = (command) => {
      ran = command;
      return { status: 0 };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(ran, "npm test");
    assert.equal(workflow, false);
    assert.equal(env.merged(), true);
    assert.equal(env.comments.some((body) => body.includes("Extend the charge handler.")), true);
  });

  it("stops the land when the quality command fails", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 1;
    env.deps.lookupHead = () => null;
    env.deps.pack = { ...pack, check: "command", runner: "local" };
    env.deps.runCommand = () => ({ status: 1 });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /still returning no.*next page heals again/i);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.merged(), false);
  });

  it("resolves a conflict on the same branch and merges", async () => {
    const env = harness(BUILDABLE);
    env.deps.sleep = async () => {};
    let moved = false;
    env.deps.lookupHead = () => (moved ? "def" : "abc");
    let reads = 0;
    env.deps.forge.mergeability = async () => {
      reads += 1;
      if (reads === 1) return { state: "conflict", headSha: "abc" };
      return { state: "clean", headSha: "def" };
    };
    let conflicts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      if (input.prompt.includes("Fix that owner") && input.prompt.includes("conflicts with")) {
        conflicts += 1;
        moved = true;
      }
      return start(input);
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(conflicts, 0);
    assert.equal(env.merged(), true);
  });

  it("resolves a dirty pull request instead of healing a missing design check", async () => {
    const env = harness(BUILDABLE);
    env.deps.sleep = async () => {};
    env.deps.qualityNoRunMs = 0;
    env.deps.pack = {
      ...pack,
      design: {
        repos: [
          {
            name: "api",
            check: "npm test",
            checkName: "ui-primitives",
            tokenFile: "tokens.css",
          },
        ],
      },
    };
    let moved = false;
    env.deps.lookupHead = () => (moved ? "def" : "abc");
    const prompts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      if (input.prompt.includes("Resolve the merge conflict")) {
        assert.equal(input.phase, "repair");
        assert.equal(input.targetBranch, "delivery/api-1");
        moved = true;
      }
      return start(input);
    };
    env.deps.forge.quality = async (input) =>
      input.headSha === "def"
        ? { state: "success", detail: "quality success" }
        : { state: "pending", detail: "no Actions runs yet" };
    env.deps.forge.designCheck = async (input) =>
      input.headSha === "def"
        ? { state: "success", detail: "ui-primitives success", headSha: input.headSha }
        : {
            state: "missing",
            detail: `design check ui-primitives missing on ${input.headSha}`,
            headSha: null,
          };
    env.deps.forge.mergeability = async () =>
      moved
        ? { state: "clean", headSha: "def" }
        : { state: "conflict", headSha: "abc" };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(prompts.some((prompt) => prompt.includes("Resolve the merge conflict")), true);
    assert.equal(prompts.some((prompt) => prompt.includes("Design check returned no")), false);
  });

  it("resumes a conflict on the next page when this page's budget is spent", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 1;
    env.deps.sleep = async () => {};
    env.deps.forge.mergeability = async () => ({ state: "conflict", headSha: "abc" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /returned wait; no owner edit was landed/i);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("updates a behind branch and waits for quality on the new head", async () => {
    const env = harness(BUILDABLE);
    env.deps.sleep = async () => {};
    let reads = 0;
    env.deps.forge.mergeability = async () => {
      reads += 1;
      if (reads === 1) return { state: "behind", headSha: "abc" };
      return { state: "clean", headSha: "def" };
    };
    let updated = false;
    env.deps.forge.updateBranch = async () => {
      updated = true;
    };
    const shas: string[] = [];
    env.deps.forge.quality = async (input) => {
      shas.push(input.headSha);
      return { state: "success", detail: "quality success" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(updated, true);
    assert.ok(shas.includes("def"));
    assert.equal(env.merged(), true);
  });

  it("pauses the ticket when the merge is refused", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 1;
    env.deps.forge.squashMerge = async () => {
      throw new Error(
        'GitHub /repos/acme/api/pulls/4/merge failed: 405 {"message":"Pull Request has merge conflicts"}',
      );
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /next page resumes/);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("does not bypass a pull-request-only owner route after a refused merge", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 1;
    env.deps.tracker.listIntake = async () => [ticket(), ticket({ identifier: "API-2", id: "2" })];
    let opened = 0;
    env.deps.forge.openPullRequest = async (input) => {
      opened += 1;
      return {
        number: opened,
        url: `https://github.com/acme/api/pull/${opened}`,
        headSha: "abc",
        branch: input.head,
        created: true,
      };
    };
    let merged = 0;
    env.deps.forge.squashMerge = async (input) => {
      if (input.number === 1) {
        throw new Error("405 Pull Request has merge conflicts");
      }
      merged += 1;
      return "trunk";
    };
    committedOwnerRepair(env);
    const results = await sweep(env.deps);
    assert.deepEqual(
      results.map((row) => row.outcome),
      ["worker-failed", "landed"],
    );
    assert.match(results[0].detail, /cannot bypass the configured pull-request landing route/);
    assert.notEqual(env.deps.pageControl?.stop, true);
    assert.equal(merged, 1);
    assert.equal(needsNextPage(results), false);
  });

  describe("artifacts the ticket names", () => {
    const attachment = { id: "1", filename: "mockup.png", mimeType: "image/png", sourceUrl: "https://example.test/mockup.png" };
    const withArtifacts = (line: string) => BUILDABLE.replace("**Journey evidence:** not-applicable", `**Journey evidence:** not-applicable\n${line}`);

    function grounding(text: string, tickets = [ticket({ attachments: [attachment] })]) {
      const env = harness(text);
      let starts = 0;
      const start = env.deps.worker.start.bind(env.deps.worker);
      env.deps.worker.start = async (input) => {
        starts += 1;
        return start(input);
      };
      env.deps.tracker.get = async () => tickets[0]!;
      return { env, starts: () => starts, tickets };
    }

    it("keeps a BUILDABLE handoff in intake when the ticket has attachments it does not account for", async () => {
      const { env } = grounding(BUILDABLE);
      const result = await runTicket(env.deps, ticket({ attachments: [attachment] }));
      assert.equal(result.outcome, "invalid-packet");
      assert.equal(result.detail, "artifacts-missing");
      assert.ok(env.comments.some((body) => body.includes("because the ticket has attachments")));
    });

    it("keeps it in intake when it says there are none and the tracker says there are some", async () => {
      const { env } = grounding(withArtifacts("**Artifacts:** none"));
      const result = await runTicket(env.deps, ticket({ attachments: [attachment] }));
      assert.equal(result.detail, "artifacts-contradicted");
    });

    it("builds when the artifacts were inspected, and does not ask a ticket with none to say so", async () => {
      const inspected = grounding(withArtifacts("**Artifacts:** inspected"));
      const built = await runTicket(inspected.env.deps, ticket({ attachments: [attachment] }));
      assert.notEqual(built.outcome, "invalid-packet");
      const plain = grounding(BUILDABLE);
      const none = await runTicket(plain.env.deps, ticket());
      assert.notEqual(none.outcome, "invalid-packet", "a ticket with no attachments needs no line");
    });

    it("parks a ticket whose artifact could not be opened, names it, and spends nothing on a second page", async () => {
      const { env, starts } = grounding(
        "**Verdict:** NEEDS RESCOPE\n**Artifacts:** blocked https://claude.ai/artifact/abc cannot be opened; no export stands for it",
      );
      const first = await runTicket(env.deps, ticket({ attachments: [attachment] }));
      assert.equal(first.outcome, "blocked");
      assert.match(first.detail, /artifacts: https:\/\/claude\.ai\/artifact\/abc cannot be opened/);
      assert.ok(env.comments.some((body) => body.includes("Grounding could not inspect: https://claude.ai/artifact/abc")));
      assert.equal(starts(), 1);
      const again = await runTicket(env.deps, ticket({ attachments: [attachment] }));
      assert.equal(again.outcome, "blocked");
      assert.equal(starts(), 1, "the recorded blocker stops a second grounding run for the same requirements");
      const changed = await runTicket(env.deps, ticket({ attachments: [attachment], criteriaRevision: "b".repeat(64) }));
      assert.equal(starts(), 2, "changed requirements ground again");
      assert.equal(changed.outcome, "blocked");
    });
  });

  describe("services", () => {
    function withDatabase() {
      const env = harness(BUILDABLE);
      const events: string[] = [];
      let up = false;
      env.deps.pack = { ...env.deps.pack, services: [{ name: "db", check: { host: "127.0.0.1", port: 5432 }, start: "start-db" }] };
      env.deps.serviceRuntime = {
        open: async () => up,
        logDirectory: () => "/tmp",
        wait: async () => undefined,
        spawn: (command) => {
          events.push(`start:${command}`);
          up = true;
          return { pid: 7, once: () => undefined };
        },
        stop: () => {
          events.push("stop");
        },
      };
      return { env, events };
    }

    it("brings services up before the first ticket of a sweep and stops them when it ends", async () => {
      const { env, events } = withDatabase();
      env.deps.tracker.listIntake = async () => {
        events.push("intake");
        return [];
      };
      await sweep(env.deps);
      assert.deepEqual(events, ["start:start-db", "intake", "stop"]);
    });

    it("does the same around a delivered ticket, and stops them even when the run fails", async () => {
      const { env, events } = withDatabase();
      env.deps.tracker.get = async () => {
        events.push("get");
        throw new Error("tracker unavailable");
      };
      await assert.rejects(deliver(env.deps, "API-1"), /tracker unavailable/);
      assert.deepEqual(events, ["start:start-db", "get", "stop"]);
    });

    it("fails the run before any ticket when a service cannot start, and runs nothing", async () => {
      const { env, events } = withDatabase();
      env.deps.serviceRuntime = { ...env.deps.serviceRuntime, spawn: () => ({ pid: 8, once: (_event, listener) => void listener() }) , open: async () => false };
      env.deps.tracker.listIntake = async () => {
        events.push("intake");
        return [];
      };
      await assert.rejects(sweep(env.deps), /service db exited before it came up/);
      assert.equal(events.includes("intake"), false, "no ticket work happened");
    });

    it("leaves a run without services, and a grounding-only run, alone", async () => {
      const plain = harness(BUILDABLE);
      plain.deps.serviceRuntime = { spawn: () => { throw new Error("must not start anything"); } };
      plain.deps.tracker.listIntake = async () => [];
      await sweep(plain.deps);
      const { env, events } = withDatabase();
      env.deps.tracker.get = async () => {
        throw new Error("stop here");
      };
      await assert.rejects(deliver(env.deps, "API-1", { until: "ground" }), /stop here/);
      assert.deepEqual(events, [], "grounding verifies nothing, so it starts no service");
    });
  });

  it("probes configured credentials once at the start of a sweep", async () => {
    const env = harness(BUILDABLE);
    let probes = 0;
    env.deps.forge.probeCredentials = async () => {
      probes += 1;
    };
    env.deps.tracker.listIntake = async () => [];
    await sweep(env.deps);
    assert.equal(probes, 1);
  });

  it("runs a dependent in the same sweep after its blocker lands", async () => {
    const env = harness(BUILDABLE);
    let reads = 0;
    env.deps.tracker.listIntake = async () => {
      reads += 1;
      const blocker = ticket({ identifier: "API-1" });
      const waiting = ticket({
        identifier: "API-2",
        id: "2",
        blockedBy: [{ identifier: "API-1", stateName: reads === 1 ? "Todo" : "Dev Complete" }],
      });
      return reads === 1 ? [waiting, blocker] : [waiting];
    };
    const results = await sweep(env.deps);
    assert.deepEqual(
      results.map((row) => `${row.identifier}:${row.outcome}`),
      ["API-2:skipped-graph", "API-1:landed", "API-2:landed"],
    );
    assert.ok(reads >= 2);
  });

  it("puts universal conduct ahead of the install build doc", async () => {
    const root = mkdtempSync(join(tmpdir(), "delivery-loop-"));
    writeFileSync(join(root, "build.md"), "INSTALL BUILD DOC");
    const env = harness(BUILDABLE);
    env.deps.cwd = root;
    env.deps.pack = { ...pack, prompts: { build: ["build.md"] } };
    const prompts: string[] = [];
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return { runId: "run-1" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    const build = prompts.find((text) => text.includes("INSTALL BUILD DOC"));
    assert.ok(build);
    assert.match(build, /Acceptance matrix for implementation/);
    assert.match(build, /\| single-charge \| Preserve one charge path\. \| Issue description \|/);
    assert.match(build, /Push a branch and report the branch name and commit/);
    assert.match(build, /The install owns the concrete proof/);
    assert.ok(build.indexOf("The install owns the concrete proof") < build.indexOf("INSTALL BUILD DOC"));
  });

  it("gives runner-published workers the same conduct without telling them to push", async () => {
    for (const branchTemplate of [undefined, "worker/{identifier}"]) {
      const env = harness(BUILDABLE);
      env.deps.pack = { ...env.deps.pack, branchTemplate };
      env.deps.worker.contractFor = () => ({ lease: "none", publication: "runner", scope: "test" });
      const requests: Array<{ phase?: string; prompt: string }> = [];
      env.deps.worker.start = async (input) => {
        requests.push(input);
        return { runId: "run-1" };
      };
      assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
      const ground = requests.find((request) => request.phase === "ground")?.prompt;
      const build = requests.find((request) => request.phase === "build")?.prompt;
      assert.ok(ground);
      assert.ok(build);
      for (const prompt of [ground, build]) assert.match(prompt, /The install owns the concrete proof/);
      assert.match(build, /Acceptance matrix for implementation/);
      assert.match(build, /runner.*publish/i);
      assert.doesNotMatch(build, /push (a branch|these branches)/i);
    }
  });

  it("marks comments before the latest handoff as historical and includes the program", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    const program: CompileProgramResult = {
      warnings: [],
      states: { "API-1": "Todo", "API-2": "Dev Complete" },
      program: {
        id: "billing",
        spec: "https://example.test/project",
        projectName: "Billing",
        slices: [
          {
            id: "stage-1",
            title: "Stage 1",
            afkTo: "complete",
            intake: "auto",
            park: [],
            issues: [
              { id: "API-1", blockedBy: [] },
              { id: "API-2", blockedBy: ["API-1"] },
            ],
          },
        ],
      },
    };
    env.deps.program = program;
    let prompt = "";
    env.deps.worker.start = async (input) => {
      prompt = input.prompt;
      return { runId: "run-1" };
    };
    await runTicket(
      env.deps,
      ticket({
        comments: [
          { createdAt: "2025-12-01T00:00:00Z", body: "OLD PACKET from a canceled sweep" },
          {
            createdAt: "2026-01-01T00:00:00Z",
            body: "<!-- GROUNDING_HANDOFF\nVERDICT: BUILDABLE\nGROUNDING_HANDOFF -->",
          },
          { createdAt: "2026-02-01T00:00:00Z", body: "Please look again." },
        ],
      }),
    );
    assert.match(prompt, /\[HISTORICAL\] 2025-12-01T00:00:00Z/);
    assert.match(prompt, /\[CURRENT\] 2026-01-01T00:00:00Z/);
    assert.match(prompt, /\[CURRENT\] 2026-02-01T00:00:00Z/);
    assert.match(prompt, /## Delivery program \(full project\)/);
    assert.match(prompt, /API-2/);
    assert.match(prompt, /\*\*Program graph:\*\*/);
  });

  it("lands a branch the install named when it is already on origin", async () => {
    const env = harness(BUILDABLE, { branch: "" });
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    let builds = 0;
    env.deps.worker.start = async (input) => {
      if (input.prompt.includes("Push these branches")) builds += 1;
      return { runId: "run-1" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(builds, 0);
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
  });

  it("waits out a pending quality check and then merges", async () => {
    const env = harness(BUILDABLE);
    const seen = ["pending", "success"] as const;
    let n = 0;
    env.deps.forge.quality = async () => {
      const state = seen[Math.min(n++, seen.length - 1)];
      return {
        state,
        detail:
          state === "pending"
            ? "quality in_progress https://example.test/run"
            : "quality success",
      };
    };
    env.deps.maxQualityPolls = 4;
    env.deps.qualityPollMs = 1;
    env.deps.sleep = async () => {};
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(n, 3);
    assert.equal(needsNextPage([result]), false);
  });

  it("hands a still-pending quality check to the next page", async () => {
    const env = harness(BUILDABLE, { quality: "pending" });
    let healing = false;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      healing = input.prompt.includes("Fix that owner");
      return start(input);
    };
    env.deps.worker.join = async () => healing
      ? { status: "finished", text: "**Heal:** wait" }
      : { status: "finished", branch: "delivery/api-1", head: "abc", text: BUILDABLE };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "quality-pending");
    assert.equal(env.comments.some((body) => /still running/.test(body)), true);
    assert.equal(env.merged(), false);
    assert.equal(needsNextPage([result]), true);
  });

  it("fixes a red landing on the same branch and does not rebuild from trunk", async () => {
    const env = harness(BUILDABLE, { quality: "failure" });
    env.deps.ciFixMax = 1;
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    const prompts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return start(input);
    };
    const result = await runTicket(env.deps, ticket());
    const fix = prompts.find((text) => text.includes("Fix that owner"));
    assert.ok(fix);
    assert.match(fix ?? "", /cursor\/api-1-api/);
    assert.equal(prompts.some((text) => text.includes("Push these branches")), false);
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /still returning no.*next page heals again/i);
    assert.equal(env.merged(), false);
  });

  it("does not claim an owner edit merely because an unverified branch head moved", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 2;
    let head = "abc";
    env.deps.lookupHead = () => head;
    env.deps.forge.mergeability = async () => ({ state: "clean", headSha: "" });
    env.deps.forge.quality = async (input) => {
      const state = input.headSha === "def" || input.headSha === "trunk" ? "success" : "failure";
      return { state, detail: `quality ${state}` };
    };
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      if (input.prompt.includes("Fix that owner")) head = "def";
      return start(input);
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.notEqual(env.deps.pageControl?.stop, true);
    assert.equal(env.merged(), false);
  });

  it("keeps a running check on the install branch for the next page", async () => {
    const env = harness(BUILDABLE, { quality: "pending" });
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    let builds = 0;
    let healing = false;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      healing = input.prompt.includes("Fix that owner");
      if (input.prompt.includes("Push these branches")) builds += 1;
      return start(input);
    };
    env.deps.worker.join = async () => healing
      ? { status: "finished", text: "**Heal:** wait" }
      : { status: "finished", branch: "delivery/api-1", head: "abc", text: BUILDABLE };
    const result = await runTicket(env.deps, ticket());
    assert.equal(builds, 0);
    assert.equal(result.outcome, "quality-pending");
    assert.equal(env.comments.some((body) => /still running/.test(body)), true);
  });

  it("requests a workflow run when an existing branch never started quality", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    env.deps.qualityNoRunMs = 0;
    env.deps.maxQualityPolls = 4;
    env.deps.qualityPollMs = 1;
    env.deps.sleep = async () => {};
    let builds = 0;
    env.deps.worker.start = async (input) => {
      if (input.prompt.includes("Push these branches")) builds += 1;
      return { runId: "run-1" };
    };
    env.deps.forge.openPullRequest = async () => ({
      number: 4,
      url: "https://github.com/acme/api/pull/4",
      headSha: "abc1234",
      branch: "cursor/api-1-api",
      created: false,
    });
    env.deps.forge.quality = async ({ headSha }) =>
      headSha === "abc1234"
        ? {
            state: "pending",
            detail: "no Actions runs yet for abc1234",
            committedAt: "2020-01-01T00:00:00.000Z",
          }
        : { state: "success", detail: "quality success" };
    env.deps.forge.requestQualityRun = async () => "def5678";
    const result = await runTicket(env.deps, ticket());
    assert.equal(builds, 0);
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
  });

  it("stops when a missing quality run was already requested", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    env.deps.qualityNoRunMs = 0;
    env.deps.forge.openPullRequest = async () => ({
      number: 4,
      url: "https://github.com/acme/api/pull/4",
      headSha: "abc1234",
      branch: "cursor/api-1-api",
      created: false,
    });
    env.deps.forge.quality = async () => ({
      state: "pending",
      detail: "no Actions runs yet for abc1234",
      committedAt: "2020-01-01T00:00:00.000Z",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "quality-unscheduled");
    assert.notEqual(env.deps.pageControl?.stop, true);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.merged(), false);
  });

  it("lands owned code and holds the ticket when the grant is still outside the repo", async () => {
    const env = harness(BUILDABLE.replace("**Outside grant:** none", "**Outside grant:** open"));
    env.deps.pack = { ...pack, status: { ...pack.status, hold: "Waiting" } };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Waiting");
  });

  it("stays in intake and names the land repos when the handoff names the checkout", async () => {
    const env = harness(BUILDABLE.replace("**Repos:** `api`", "**Repos:** `workspace`"));
    env.deps.pack = {
      ...pack,
      agent: { url: "https://github.com/acme/workspace", trunk: "main" },
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "repo workspace is not in the pack");
    assert.equal(env.state(), "Todo");
    assert.equal(env.merged(), false);
    assert.match(env.comments.join("\n"), /`workspace`/);
    assert.match(env.comments.join("\n"), /Land repos are `api`/);
  });

  it("tells ground that the checkout is not a land repo", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.pack = {
      ...pack,
      agent: { url: "https://github.com/acme/workspace", trunk: "main" },
    };
    let prompt = "";
    env.deps.worker.start = async (input) => {
      prompt = input.prompt;
      return { runId: "run-1" };
    };
    await runTicket(env.deps, ticket());
    assert.match(prompt, /The checkout `workspace` is where this agent starts/);
    assert.match(prompt, /Land repos: api/);
  });

  it("lands when ask names symbols and records the request as kept", async () => {
    const env = harness(BUILDABLE.replace("**Prior request:** none", "**Prior request:** ask"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.match(env.comments.join("\n"), /\*\*Prior request:\*\* kept/);
  });

  it("closes an ask with no symbols as already done", async () => {
    const env = harness(
      BUILDABLE.replace("**Prior request:** none", "**Prior request:** ask").replace(
        "**Symbols:** `api/src/pay.ts#charge`",
        "**Symbols:**",
      ),
    );
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(result.detail, "prior-request-kept");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Canceled");
  });

  it("stays in intake when replaced names no ticket", async () => {
    const env = harness(BUILDABLE.replace("**Prior request:** none", "**Prior request:** replaced"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "prior-request-replaced");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("lands when replaced names a ticket", async () => {
    const env = harness(BUILDABLE.replace("**Prior request:** none", "**Prior request:** replaced ACME-100"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("stays in intake when a buildable handoff omits the prior request line", async () => {
    const env = harness(BUILDABLE.replace("**Prior request:** none\n", ""));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "prior-request-missing");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("stays in intake when a buildable handoff omits the journey line", async () => {
    const env = harness(BUILDABLE.replace("**Journey evidence:** not-applicable\n", ""));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "journey-missing");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("builds a blocked journey and stays off complete until the walk is real", async () => {
    const env = harness(BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** blocked"));
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
  });

  it("marks completion when the recording URL is in the build receipt", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      `**Journey evidence:** recorded\n**Journey proof:** \`${url}\``,
    );
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      const text = joins === 1 ? ground : `**Journey evidence:** recorded\n**Journey proof:** \`${url}\``;
      return { status: "finished", branch: "delivery/api-1", head: "abc", text };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Dev Complete");
  });

  it("leaves a recorded journey in intake when the build receipt omits the recording URL", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      `**Journey evidence:** recorded\n**Journey proof:** \`${url}\``,
    );
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      if (joins > 2) return { status: "finished", text: "**Heal:** wait" };
      const text = joins === 1 ? ground : "**Journey evidence:** recorded\nThe journey was walked.";
      return { status: "finished", branch: "delivery/api-1", head: "abc", text };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
    assert.match(env.comments.join("\n"), /recording URL in the build receipt/);
    assert.equal(env.comments.some((body) => /LAND_WAIT|JOURNEY_RECEIPT|PROOF_ATTEMPT/.test(body)), false);
  });

  it("marks completion when a blocked ground's route test is on the merge commit", async () => {
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      "**Journey evidence:** blocked\n**Journey proof:** `api/integration_test/signup_route_test.dart`",
    );
    const env = harness(ground);
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "api" && ref === "trunk" && path === "integration_test/signup_route_test.dart";
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("marks completion when the route test is on the merge commit", async () => {
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      "**Journey evidence:** recorded\n**Journey proof:** `api/integration_test/signup_route_test.dart`",
    );
    const env = harness(ground);
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "api" && ref === "trunk" && path === "integration_test/signup_route_test.dart";
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("leaves the ticket in intake when the route test is not on the merge commit", async () => {
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      "**Journey evidence:** recorded\n**Journey proof:** `api/integration_test/signup_route_test.dart`",
    );
    const env = harness(ground);
    env.deps.journeyFileAt = () => false;
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
  });

  it("tells the build worker to publish the journey URL and omit only the proof prefix", async () => {
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      "**Journey evidence:** recorded",
    );
    const env = harness(ground);
    const prompts: string[] = [];
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return { runId: "run-1" };
    };
    env.deps.worker.join = async () => prompts.at(-1)?.startsWith("A required step returned no.")
      ? { status: "finished", text: "**Heal:** wait" }
      : { status: "finished", branch: "delivery/api-1", head: "abc", text: prompts.length < 2 ? ground : "Walked `https://example.test/artifacts/signup.png`" };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    const build = prompts[1] ?? "";
    assert.match(build, /screenshot or a short video of the done state/);
    assert.match(build, /\/artifacts\//);
    assert.match(build, /Put that raw URL in backticks in BUILD_HANDOFF/);
    assert.match(build, /omit only the \*\*Journey proof:\*\* prefix/i);
    assert.match(build, /non-mutating view or test data/);
    assert.doesNotMatch(build, /real booking/);
  });

  it("heals missing post-land journey proof once and does not start a second build", async () => {
    const ground = audit("api", "**Journey evidence:** recorded");
    const env = harness(ground);
    const prompts: string[] = [];
    const phases: string[] = [];
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      prompts.push(input.prompt);
      phases.push(input.phase ?? "missing");
      await start(input);
      return { runId: `run-${starts}` };
    };

    const result = await runTicket(env.deps, ticket());

    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
    assert.equal(starts, 3);
    assert.deepEqual(phases, ["ground", "build", "owner-heal"]);
    assert.equal(prompts.filter((prompt) => prompt.includes("Fix that owner")).length, 1);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "proof-receipt"), false);
  });

  it("heals a resumed land that has no durable recording and does not start a capture worker", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "trunk";
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "The saved-days journey is not visible." });
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }], audit("api", "**Journey evidence:** recorded"));
    const prompts: string[] = [];
    let starts = 0;
    env.deps.worker.start = async (input) => {
      starts += 1;
      prompts.push(input.prompt);
      return { runId: `run-${starts}` };
    };
    env.deps.worker.join = async () => ({ status: "finished", text: "**Heal:** wait" });

    const waiting = await runTicket(env.deps, ticket());

    assert.equal(waiting.outcome, "land-blocked");
    assert.doesNotMatch(waiting.detail, /owner was edited/i);
    assert.equal(needsNextPage([waiting]), true);
    assert.equal(env.state(), "Todo");
    assert.equal(starts, 1);
    assert.equal(prompts.some((prompt) => prompt.includes("does not change code")), false);
  });

  it("lands when the build receipt already cites a durable recording", async () => {
    const url = "https://us.posthog.com/embedded/Bi48yMpp9pFCZJMmGe_h3-gMDwlBrQ";
    const env = harness(BUILDABLE);
    const ground = audit("api", "**Journey evidence:** recorded");
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = (_command, _cwd, stdin) => ({ status: 0, stdout: proofLinesFor(stdin).join("\n") });
    await seedLandResume(env, false, [{ repo: "api", sha: MERGED_SHA }], ground, `\`${url}\``);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "build-1" };
    };

    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.equal(starts, 0);
    const body = env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "";
    const proof = JSON.parse(body) as { validated: boolean; receipt: string };
    assert.equal(proof.validated, true);
    assert.match(proof.receipt, /posthog\.com\/embedded\//);

    const again = await runTicket(env.deps, ticket({ stateName: pack.status.complete }));
    assert.equal(again.outcome, "landed");
    assert.equal(starts, 0);
  });

  it("rejects an expiring artifact link and heals without a second worker", async () => {
    const url = "https://cloud-agent-artifacts.s3.us-east-1.amazonaws.com/screenshot.png?X-Amz-Expires=900";
    const env = harness(BUILDABLE);
    const ground = audit("api", "**Journey evidence:** recorded");
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = (_command, _cwd, stdin) => ({ status: 0, stdout: proofLinesFor(stdin).join("\n") });
    await seedLandResume(env, false, [{ repo: "api", sha: MERGED_SHA }], ground, `\`${url}\``);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: `run-${starts}` };
    };
    env.deps.worker.join = async () => ({ status: "finished", text: "**Heal:** wait" });

    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.doesNotMatch(result.detail, /owner was edited/i);
    assert.equal(needsNextPage([result]), true);
    assert.equal(starts, 1);
    assert.equal(JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "{}").validated, undefined);
  });
  it("treats a contents 200 as the route test and a 404 as a missing file", async () => {
    const present = harness(routeGround());
    const seen: { repo: string; branch: string; path: string; endpoint: string }[] = [];
    present.deps.forge.readTextFile = async (input) => {
      seen.push(input);
      return { status: 200, text: "test\n" };
    };
    const landed = await runTicket(present.deps, ticket());
    assert.equal(landed.outcome, "landed");
    assert.equal(present.state(), pack.status.complete);
    assert.equal(seen[0]?.repo, "acme/api");
    assert.equal(seen[0]?.branch, "trunk");
    assert.equal(seen[0]?.path, "e2e/signup.spec.ts");
    assert.equal(seen[0]?.endpoint, "contents");

    const missing = harness(routeGround());
    const logs: string[] = [];
    missing.deps.engineLog = (line) => logs.push(line);
    missing.deps.forge.readTextFile = async () => ({ status: 404, text: "" });
    const absent = await runTicket(missing.deps, ticket());
    assert.equal(absent.outcome, "journey-missing");
    assert.equal(absent.detail, "recorded proof missing");
    assert.match(missing.comments.join("\n"), /route test is absent/);
    assert.equal(logs.some((line) => line.includes("result=unavailable")), false);
  });

  it("logs a contents status that is not a file result", async () => {
    const env = harness(routeGround());
    const logs: string[] = [];
    env.deps.engineLog = (line) => logs.push(line);
    env.deps.forge.readTextFile = async () => ({ status: 403, text: "" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(result.detail, "journey file unavailable");
    assert.match(env.comments.join("\n"), /could not run/);
    assert.match(env.comments.join("\n"), /contents status=403/);
    assert.ok(logs.some((line) => line.includes("result=unavailable") && line.includes("reason=contents status=403")));
  });

  it("logs a failed checkout fetch instead of calling the file missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "journey-file-"));
    const sha = commitCheckout(join(root, "api"));
    const unavailable = harness(routeGround());
    unavailable.deps.cwd = root;
    const missingRef = "c".repeat(40);
    unavailable.deps.forge.squashMerge = async () => missingRef;
    const logs: string[] = [];
    unavailable.deps.engineLog = (line) => logs.push(line);
    const failed = await runTicket(unavailable.deps, ticket());
    assert.equal(failed.outcome, "journey-missing");
    assert.equal(failed.detail, "journey file unavailable");
    assert.match(unavailable.comments.join("\n"), /could not run/);
    assert.ok(logs.some((line) => /result=unavailable reason=fetch status=/.test(line)));

    const absent = harness(routeGround());
    absent.deps.cwd = root;
    absent.deps.forge.squashMerge = async () => sha;
    const absentLogs: string[] = [];
    absent.deps.engineLog = (line) => absentLogs.push(line);
    const missingFile = await runTicket(absent.deps, ticket());
    assert.equal(missingFile.outcome, "journey-missing");
    assert.equal(missingFile.detail, "recorded proof missing");
    assert.match(absent.comments.join("\n"), /route test is absent/);
    assert.equal(absentLogs.some((line) => line.includes("result=unavailable")), false);
  });

  it("stays in intake when a buildable handoff cites a query and kills no alternative", async () => {
    const env = harness(`${BUILDABLE}\n**Evidence:** queried\n**Killed alternatives:** not-applicable\n`);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "investigation-unkilled");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("stays in intake when a buildable handoff omits the outside grant line", async () => {
    const env = harness(BUILDABLE.replace("**Outside grant:** none\n", ""));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "outside-grant");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("holds an already-shipped ticket when the grant is still open", async () => {
    const env = harness(
      "**Verdict:** ALREADY SHIPPED\n**Repos:** `api`\n**Outside grant:** open\n",
    );
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.state(), "Shaping");
  });

  it("lands a buildable ticket after quality is green", async () => {
    const env = harness(BUILDABLE);
    const phases: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      phases.push(input.phase ?? "missing");
      return start(input);
    };
    const result = await runTicket(env.deps, ticket());
    assert.deepEqual(phases, ["ground", "build"]);
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Dev Complete");
  });

  it("does not build when the verdict is not BUILDABLE", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("cancels a wrong diagnosis and starts the agent on the workspace", async () => {
    const env = harness("**Verdict:** WRONG DIAGNOSIS\n\nThe code already does this.");
    const starts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts.push(input.repoUrl);
      return start(input);
    };
    env.deps.pack = {
      ...env.deps.pack,
      agent: { url: "https://github.com/acme/workspace", trunk: "main" },
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.state(), "Canceled");
    assert.deepEqual(starts, ["https://github.com/acme/workspace"]);
    assert.equal(env.comments.some((body) => body.includes('"id":')), false);
  });

  it("moves a packet-cited needs-rescope to the hold status", async () => {
    const env = harness("**Verdict:** NEEDS RESCOPE\n\n**Harness packet:** no safe default remains.");
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.state(), "Shaping");
  });

  it("loads each ticket's project into the ground prompt", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.tracker.listIntake = async () => [ticket({ projectName: "Billing" })];
    let saw = "";
    env.deps.tracker.program = {
      projectSnapshot: async (name) => {
        saw = name;
        return {
          projectId: "p1",
          projectName: "Billing",
          projectUrl: "https://example.test/p",
          milestones: [{ id: "m1", name: "Stage 1", description: null, sortOrder: 1 }],
          issues: [
            {
              identifier: "API-1",
              stateName: "Todo",
              labels: [],
              milestoneId: "m1",
              blockedBy: [],
            },
          ],
        };
      },
      compileProgram: (snapshot, rules) => compileDeliveryProgramFromLinear(snapshot, rules),
    };
    let prompt = "";
    env.deps.worker.start = async (input) => {
      prompt = input.prompt;
      return { runId: "run-1" };
    };
    const results = await sweep(env.deps);
    assert.equal(results[0]?.outcome, "verdict");
    assert.equal(saw, "Billing");
    assert.match(prompt, /## Delivery program \(full project\)/);
    assert.match(prompt, /API-1 Todo/);
    assert.match(prompt, /Project: Billing/);
    assert.match(prompt, /Shaping \/ Dev Complete/);
  });

  it("stops one ticket when a connector is missing and continues the sweep", async () => {
    const text = BUILDABLE.replace(
      "**Stop:**",
      "**Connector:** `database`\n**Stop:**",
    );
    const env = harness(text);
    const results = await sweep(env.deps);
    assert.equal(results[0]?.outcome, "missing-connector");
    assert.match(results[0]?.detail ?? "", /connector add database/);
    assert.equal(env.merged(), false);
  });

  it("skips a ticket whose blocker is not done", async () => {
    const env = harness(BUILDABLE);
    const result = await runTicket(
      env.deps,
      ticket({ blockedBy: [{ identifier: "API-2", stateName: "Todo" }] }),
    );
    assert.equal(result.outcome, "skipped-graph");
  });

  it("steals a pending v2 lease from a finished parent and releases it", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 3, expiresAt: future, hostRunId: null, workerRunId: "pending", workerPhase: "ground" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
    assert.equal(JSON.parse(lease?.body ?? "{}").released, true);
    assert.equal(env.comments.some((body) => body.includes("DELIVERY_LEASE")), false);
  });

  it("rejects a legacy provider-shaped lease without starting a replacement", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({
          schemaVersion: 2,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          hostRunId: null,
          cursorAgentId: "bc-old",
          cursorRunId: "run-old",
          cursorPhase: "build",
        }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain");
    assert.match(result.detail, /Legacy provider-shaped lease/);
    assert.equal(starts, 0);
  });

  it("uses publication and scope from two arbitrary adapter contracts", async () => {
    for (const adapter of [
      { kind: "alpha", contract: { lease: "none", publication: "worker", scope: "alpha-scope" } },
      { kind: "beta", contract: { lease: "atomic", publication: "runner", scope: "beta-scope" } },
    ] as const) {
      const env = harness(BUILDABLE);
      const prompts: string[] = [];
      let identity = "";
      const stateStore = env.deps.tracker.stateStore;
      const writeState = stateStore.writeDeliveryState.bind(stateStore);
      stateStore.writeDeliveryState = async (identifier, state) => {
        const lease = state.markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
        if (lease) identity = JSON.parse(lease.body).workerIdentity ?? identity;
        await writeState(identifier, state);
      };
      env.deps.worker.kind = adapter.kind;
      env.deps.worker.contractFor = () => adapter.contract;
      env.deps.withTicketLock = async (_identifier, run) => run();
      env.deps.worker.start = async (input) => {
        prompts.push(input.prompt);
        return { runId: `run-${adapter.kind}` };
      };
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "landed");
      const build = prompts.find((prompt) => prompt.includes("Acceptance matrix for implementation"));
      assert.ok(build);
      if (adapter.contract.publication === "runner") {
        assert.match(build, /runner validates and publishes it/);
      } else {
        assert.doesNotMatch(build, /runner validates and publishes it/);
      }
      assert.match(identity, /^[a-f0-9]{64}$/);
      assert.equal(identity.includes(adapter.kind), false);
    }
  });

  it("releases a lease whose local owner process is gone and keeps one that is alive", async () => {
    const run = async (alive: boolean, host: string) => {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      env.deps.processAlive = () => alive;
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
        ...env.deliveryState(),
        markers: [{
          kind: "delivery-lease",
          body: JSON.stringify({ schemaVersion: 3, expiresAt: future, hostRunId: null, workerRunId: "run-9", workerPhase: "build", owner: { host, pid: 4242 } }),
          createdAt: new Date(0).toISOString(),
        }],
      });
      return (await runTicket(env.deps, ticket())).outcome;
    };
    const here = hostname();
    assert.equal(await run(false, here), "verdict");
    assert.equal(await run(true, here), "skipped-lease");
    assert.equal(await run(false, "another-host"), "skipped-lease");
  });

  it("resumes expired worker leases using each adapter's native run identifier", async () => {
    for (const kind of ["http", "copilot", "codex", "claude", "cursor"]) {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      env.deps.worker.kind = kind;
      if (kind === "cursor") {
        env.deps.worker.resumeRun = (id) => JSON.stringify({ agentId: id, runId: id, status: "running" });
      }
      let joined = "";
      let starts = 0;
      env.deps.worker.join = async (id) => {
        joined = id;
        return { status: "running", text: "" };
      };
      env.deps.worker.start = async () => {
        starts++;
        return { runId: "new" };
      };
      await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
        ...env.deliveryState(),
        markers: [{
          kind: "delivery-lease",
          body: JSON.stringify({ schemaVersion: 3, expiresAt: new Date(0).toISOString(), hostRunId: null, workerRunId: "run-9", workerPhase: "build" }),
          createdAt: new Date(0).toISOString(),
        }],
      });
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "worker-running", kind);
      assert.equal(starts, 0, kind);
      assert.equal(joined, kind === "cursor" ? JSON.stringify({ agentId: "run-9", runId: "run-9", status: "running" }) : "run-9", kind);
    }
  });

  it("never joins a leased run through a different worker scope or backend", async () => {
    for (const change of ["scope", "kind"]) {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      let joins = 0;
      let starts = 0;
      env.deps.worker.contractFor = () => ({ lease: "none", publication: "worker", scope: "account-a" });
      env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
      env.deps.worker.join = async () => { joins++; return { status: "running", text: "" }; };
      assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
      env.deps.processAlive = () => false;
      if (change === "scope") env.deps.worker.contractFor = () => ({ lease: "none", publication: "worker", scope: "account-b" });
      else env.deps.worker.kind = "other";
      env.deps.worker.join = async () => { joins++; return { status: "finished", text: "**Verdict:** WRONG DIAGNOSIS" }; };
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "worker-uncertain", change);
      assert.equal(joins, 1, change);
      assert.equal(starts, 1, change);
    }
  });

  it("does not dispatch a worker that requires an atomic ticket lock without one", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    env.deps.worker.contractFor = () => ({ lease: "atomic", publication: "worker", scope: "test" });
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "policy-error");
    assert.match(result.detail, /atomic.*lock/i);
    assert.equal(starts, 0);
    assert.equal(env.deliveryState().markers.length, 0);
  });

  it("serializes concurrent runners before they inspect or dispatch the same ticket", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.hostedRunActive = () => true;
    let starts = 0;
    env.deps.worker.contractFor = () => ({ lease: "atomic", publication: "worker", scope: "test" });
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    env.deps.worker.join = async () => ({ status: "running", text: "" });
    let previous = Promise.resolve();
    env.deps.withTicketLock = async (_identifier, callback) => {
      const prior = previous;
      let release = () => {};
      previous = new Promise<void>((resolve) => { release = resolve; });
      await prior;
      try { return await callback(); } finally { release(); }
    };
    const results = await Promise.all([runTicket(env.deps, ticket()), runTicket(env.deps, ticket())]);
    assert.deepEqual(results.map((result) => result.outcome), ["worker-running", "skipped-lease"]);
    assert.equal(starts, 1);
  });

  it("does not let a lock provider replay its protected callback", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    env.deps.worker.contractFor = () => ({ lease: "atomic", publication: "worker", scope: "test" });
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    env.deps.worker.join = async () => ({ status: "running", text: "" });
    env.deps.withTicketLock = async (_identifier, run) => { await run(); return run(); };
    await assert.rejects(runTicket(env.deps, ticket()), /callback was invoked more than once/);
    assert.equal(starts, 1);
    const lease = env.deliveryState().markers.find((marker) => marker.kind === "delivery-lease");
    assert.equal(JSON.parse(lease?.body ?? "{}").workerRunId, "run-1");
  });

  it("rechecks ticket requirements under the lock before dispatching", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    env.deps.worker.contractFor = () => ({ lease: "atomic", publication: "worker", scope: "test" });
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    env.deps.tracker.get = async () => ticket({ criteriaRevision: "b".repeat(64) });
    env.deps.withTicketLock = async (_identifier, callback) => callback();
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "blocked");
    assert.match(result.detail, /requirements changed/i);
    assert.equal(starts, 0);
  });

  it("rechecks worker eligibility under the lock when approval is revoked", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    env.deps.pack = { ...pack, eligibility: { mode: "command", command: "policy" } };
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const approved = JSON.parse(stdin).labels.includes("approved");
      return { status: 0, stdout: JSON.stringify(approved
        ? { outcome: "eligible", reasonCode: "approved", reason: "approved" }
        : { outcome: "blocked", reasonCode: "approval-missing", reason: "approval missing" }) };
    };
    env.deps.worker.contractFor = () => ({ lease: "atomic", publication: "worker", scope: "test" });
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    env.deps.tracker.get = async () => ticket({ labels: [] });
    env.deps.withTicketLock = async (_identifier, callback) => callback();
    const result = await runTicket(env.deps, ticket({ labels: ["approved"] }));
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reasonCode, "approval-missing");
    assert.equal(starts, 0);
  });

  it("does not start a replacement when a previous worker's status is uncertain", async () => {
    for (const mode of ["failed", "throw"]) {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      let starts = 0;
      env.deps.worker.join = async () => {
        if (mode === "throw") throw new Error("secret from transport");
        return { status: "failed", text: "http worker join exceeded maxWaitMs" };
      };
      env.deps.worker.start = async () => {
        starts++;
        return { runId: "new" };
      };
      await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
        ...env.deliveryState(),
        markers: [{
          kind: "delivery-lease",
          body: JSON.stringify({ schemaVersion: 3, expiresAt: new Date(0).toISOString(), hostRunId: null, workerRunId: "run-9", workerPhase: "build" }),
          createdAt: new Date(0).toISOString(),
        }],
      });
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "worker-uncertain", mode);
      assert.equal(starts, 0, mode);
      assert.match(result.detail, /previous worker.*status/i);
      assert.doesNotMatch(result.detail, /secret/);
    }
  });

  it("rejoins an expired HTTP worker at its real status URL without dispatching a replacement", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    const calls: string[] = [];
    let now = 0;
    env.deps.worker = httpWorker({
      startUrl: "https://worker.example/start", statusUrl: "https://worker.example/status/{id}",
      pollMs: 1, maxWaitMs: 1, nowMs: () => now, sleep: async (ms) => { now += ms; },
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${String(url)}`);
        return Response.json({ status: "running" });
      },
    });
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 3, expiresAt: new Date(0).toISOString(), hostRunId: null, workerRunId: "run-9", workerPhase: "build" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain", result.detail);
    assert(calls.length > 0);
    assert(calls.every((call) => call === "GET https://worker.example/status/run-9"));
  });

  it("can continue after an adapter confirms the previous worker is terminal", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    env.deps.worker.join = async () => starts === 0
      ? { status: "failed", failure: "terminal", text: "cancelled" }
      : { status: "finished", text: "**Verdict:** NEEDS DIAGNOSIS" };
    env.deps.worker.start = async () => {
      starts++;
      return { runId: "new" };
    };
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 3, expiresAt: new Date(0).toISOString(), hostRunId: null, workerRunId: "run-9", workerPhase: "ground" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(starts, 1);
  });

  it("uses a finished grounding result after restart instead of dispatching it again", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    let joins = 0;
    env.deps.worker.start = async () => { starts++; return { runId: "ground-1" }; };
    env.deps.worker.join = async () => ++joins === 1
      ? { status: "running", text: "" }
      : { status: "finished", text: "**Verdict:** NEEDS DIAGNOSIS" };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
    env.deps.processAlive = () => false;
    assert.equal((await runTicket(env.deps, ticket())).outcome, "verdict");
    assert.equal(starts, 1);
  });

  it("uses a finished build after restart with its original revision-bound work order", async () => {
    const env = harness(BUILDABLE);
    const starts: string[] = [];
    let buildJoins = 0;
    env.deps.worker.start = async (input) => {
      starts.push(input.phase ?? "missing");
      return { runId: `${input.phase}-1` };
    };
    env.deps.worker.join = async (id) => id === "build-1" && ++buildJoins === 1
      ? { status: "running", text: "" }
      : { status: "finished", branch: "delivery/api-1", head: "abc", text: BUILDABLE };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
    env.deps.processAlive = () => false;
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    assert.deepEqual(starts, ["ground", "build"]);
    assert.equal(env.merged(), true);
  });

  it("does not reuse a worker handoff after the criteria revision changes", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    let starts = 0;
    let joins = 0;
    env.deps.worker.start = async () => ({ runId: `ground-${++starts}` });
    env.deps.worker.join = async () => ++joins === 1
      ? { status: "running", text: "" }
      : { status: "finished", text: joins === 2 ? "**Verdict:** WRONG DIAGNOSIS\nold revision" : "**Verdict:** NEEDS DIAGNOSIS\nnew revision" };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
    env.deps.processAlive = () => false;
    assert.equal((await runTicket(env.deps, ticket({ criteriaRevision: "b".repeat(64) }))).outcome, "verdict");
    assert.equal(starts, 2);
    assert(env.comments.some((comment) => comment.includes("new revision")));
    assert(!env.comments.some((comment) => comment.includes("old revision")));
  });

  it("does not rebuild when a finished build's original work order is missing", async () => {
    const env = harness(BUILDABLE);
    const starts: string[] = [];
    let buildJoins = 0;
    env.deps.worker.start = async (input) => { starts.push(input.phase ?? "missing"); return { runId: `${input.phase}-1` }; };
    env.deps.worker.join = async (id) => id === "build-1" && ++buildJoins === 1
      ? { status: "running", text: "" }
      : { status: "finished", branch: "delivery/api-1", head: "abc", text: BUILDABLE };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(), markers: env.deliveryState().markers.filter((marker) => marker.kind !== "work-order"),
    });
    env.deps.processAlive = () => false;
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain");
    assert.match(result.detail, /no matching work order/);
    assert.deepEqual(starts, ["ground", "build"]);
    assert.equal(env.merged(), false);
  });

  it("continues a Devin worker across ground and build restarts through the real loop", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "loop-devin-")));
    const env = harness(BUILDABLE);
    let creates = 0;
    let ids = 0;
    const reads = new Map<string, number>();
    const phases: string[] = [];
    const sentPrompts: string[] = [];
    const tags: string[] = [];
    const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          const request = JSON.parse(String(init.body));
          sentPrompts.push(request.prompt);
          tags.push(request.tags[0]);
        }
        const id = init?.method === "POST" ? `session-${++creates}` : String(url).split("/").at(-1)!;
        const count = (reads.get(id) ?? 0) + (init?.method === "POST" ? 0 : 1);
        reads.set(id, count);
        return Response.json({ session_id: id, status: "running", status_detail: count > 1 ? "finished" : "working",
          acus_consumed: 0.1, child_session_ids: [], security_profile: { selection: "profile", profile_id: "test" }, structured_output: { text: "test handoff" } });
      } });
    const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => `op-${++ids}`, maxRuntimeMs: 120_000,
      turns: { run: async () => ({ stopReason: "end_turn", output: { text: "test handoff" } }) },
      finalize: "Finalize the existing handoff",
      prepare: async (input) => {
        assert(input.phase && input.criteriaRevision && input.identifier);
        phases.push(input.phase);
        return { request: { prompt: input.prompt, repo: "acme/api", profileId: "test", maxAcu: 1, schema: { type: "object" } },
          binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision, identifier: input.identifier, phase: input.phase, actor: "test-runner", deadline: Date.now() + 60_000,
            profileId: "test", providerRepo: "acme/api", maxAcu: 1, maxRuntimeMs: 120_000 } };
      },
      accept: async ({ binding }) => binding.phase === "ground"
        ? { status: "finished", text: BUILDABLE }
        : { status: "finished", branch: "delivery/api-1", head: "abc", text: BUILDABLE },
    });
    try {
      env.deps.worker = make();
      env.deps.withTicketLock = async (_identifier, run) => run(); // This test is serial; not proof of a distributed lock.
      assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
      env.deps.processAlive = () => false;
      env.deps.worker = make();
      assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-running");
      env.deps.worker = make();
      assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
      assert.deepEqual(phases, ["ground", "build"]);
      assert.equal(creates, 2);
      assert.equal(sentPrompts.length, 2);
      for (const prompt of sentPrompts) assert.match(prompt, /The install owns the concrete proof/);
      assert.match(sentPrompts[1], /runner.*publish/i);
      assert.doesNotMatch(sentPrompts[1], /push (a branch|these branches)/i);
      assert.deepEqual(tags, [api.operationTag("op-1"), api.operationTag("op-2")]);
      assert.equal(env.merged(), true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps the Devin lease and stops before build when a client policy rejects it", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "loop-devin-model-")));
    const env = harness(BUILDABLE);
    let creates = 0;
    const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method === "POST") creates++;
        return Response.json({ session_id: "session-1", status: "running", status_detail: "finished", devin_mode: "normal",
          acus_consumed: 0.1, child_session_ids: [], security_profile: { selection: "profile", profile_id: "test" }, structured_output: { text: BUILDABLE } });
      } });
    env.deps.worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 120_000,
      turns: { run: async () => ({ stopReason: "end_turn", output: { text: BUILDABLE } }) },
      finalize: "Finalize the existing handoff",
      prepare: async (input) => {
        assert(input.phase && input.criteriaRevision && input.identifier);
        return { request: { prompt: input.prompt, repo: "acme/api", profileId: "test", maxAcu: 1, schema: {} },
          binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision, identifier: input.identifier, phase: input.phase, actor: "test-runner", deadline: Date.now() + 60_000,
            profileId: "test", providerRepo: "acme/api", maxAcu: 1, maxRuntimeMs: 120_000 } };
      },
      accept: async () => { throw new Error("client policy rejected the handoff"); },
    });
    env.deps.withTicketLock = async (_identifier, run) => run(); // This test is serial; not proof of a distributed lock.
    try {
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "worker-uncertain");
      assert.equal(creates, 1);
      assert.equal(env.merged(), false);
      const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
      assert.equal(JSON.parse(lease?.body ?? "{}").workerRunId, "op-1");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("stamps the local owner on a lease while the run holds it", async () => {
    const previousGithub = process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ID;
    try {
      const env = harness("**Verdict:** NEEDS DIAGNOSIS");
      const start = env.deps.worker.start.bind(env.deps.worker);
      let held: { owner?: { host: string; pid: number } } = {};
      env.deps.worker.start = async (input) => {
        const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
        held = JSON.parse(lease?.body ?? "{}");
        return start(input);
      };
      await runTicket(env.deps, ticket());
      assert.deepEqual(held.owner, { host: hostname(), pid: process.pid });
    } finally {
      if (previousGithub === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previousGithub;
    }
  });

  it("keeps a v2 lease whose Actions run is still live", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    env.deps.hostedRunActive = () => true;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 3, expiresAt: future, hostRunId: "42", workerRunId: "run-9", workerPhase: "ground" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "skipped-lease");
    assert.equal(env.comments.length, 0);
  });

  it("sorts landings by pack repo order", () => {
    const board: ProjectPack = {
      ...pack,
      repos: [
        { name: "api", url: "https://github.com/acme/api", trunk: "development" },
        { name: "customer-app", url: "https://github.com/acme/customer-app", trunk: "main" },
        { name: "infra", url: "https://github.com/acme/infra", trunk: "main" },
      ],
    };
    const sorted = sortByPack(
      board,
      [{ name: "customer-app" }, { name: "other" }, { name: "api" }],
      (row) => row.name,
    );
    assert.deepEqual(
      sorted.map((row) => row.name),
      ["api", "customer-app", "other"],
    );
  });

  it("merges api before a client that the work order listed first", async () => {
    const env = harness(
      BUILDABLE.replace("**Repos:** `api`", "**Repos:** `customer-app, api`"),
    );
    const api = { name: "api", url: "https://github.com/acme/api", trunk: "development" };
    const client = { name: "customer-app", url: "https://github.com/acme/customer-app", trunk: "main" };
    env.deps.pack = { ...pack, repos: [api, client], branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = () => "abc1234";
    const opened: string[] = [];
    env.deps.forge.openPullRequest = async (input) => {
      opened.push(input.repoUrl);
      return {
        number: opened.length,
        url: `${input.repoUrl}/pull/${opened.length}`,
        headSha: "abc1234",
        branch: input.head,
        created: true,
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(opened, [api.url, client.url]);
  });

  it("waits until every surface is ready before merging the first", async () => {
    const env = harness(
      BUILDABLE.replace("**Repos:** `api`", "**Repos:** `api, admin-web`"),
    );
    const api = { name: "api", url: "https://github.com/acme/api", trunk: "development" };
    const web = { name: "admin-web", url: "https://github.com/acme/admin-web", trunk: "development" };
    env.deps.pack = {
      ...pack,
      repos: [api, web],
      branchTemplate: "cursor/{issue}-{repo}",
      design: {
        repos: [
          {
            name: "admin-web",
            check: "npm test",
            checkName: "ui-primitives",
            tokenFile: "tokens.css",
          },
        ],
      },
    };
    env.deps.lookupHead = () => "abc1234";
    env.deps.sleep = async () => {};
    env.deps.forge.designCheck = async (input) => {
      if (input.repoUrl.includes("admin-web")) {
        throw new Error(
          "GitHub /repos/acme/admin-web/commits/abc1234/check-runs?per_page=100 failed: 403",
        );
      }
      return { state: "success", detail: "ui-primitives success", headSha: input.headSha };
    };
    const merged: string[] = [];
    env.deps.forge.squashMerge = async (input) => {
      merged.push(input.repoUrl);
      return "c".repeat(40);
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(merged.length, 0);
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /check-runs\?per_page=100 failed: 403/);
  });

  it("does not open a pull request when the branch is already on trunk", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = () => "abc1234";
    env.deps.forge.compare = async () => "identical";
    let opened = 0;
    env.deps.forge.openPullRequest = async () => {
      opened += 1;
      return { number: 1, url: "https://github.com/acme/api/pull/1", headSha: "abc1234", branch: "cursor/api-1-api", created: true };
    };
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    const first = await runTicket(env.deps, ticket());
    assert.equal(first.outcome, "land-empty");
    assert.equal(opened, 0);
    assert.equal(starts, 1);
    assert.equal(env.state(), "Todo");
    assert.equal(needsNextPage([first]), false);
    const marker = JSON.parse(env.deliveryState().markers.find((item) => item.kind === "land-resume")!.body) as { kind: string; rows: { repo: string; sha: string }[] };
    assert.equal(marker.kind, "empty");
    assert.deepEqual(marker.rows, [{ repo: "api", sha: "abc1234" }]);
    starts = 0;
    const second = await runTicket(env.deps, ticket());
    assert.equal(second.outcome, "land-empty");
    assert.equal(starts, 0);
    assert.equal(env.state(), "Todo");
  });

  it("waits for trunk quality before writing completion", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    env.deps.forge.quality = async (input) => input.headSha === "trunk"
      ? { state: "failure", detail: "trunk red" }
      : { state: "success", detail: "quality success" };
    const result = await runTicket(env.deps, ticket());
    assert.equal(starts, 2);
    assert.equal(result.outcome, "trunk-waiting");
    assert.equal(env.state(), "Todo");
    assert.equal(env.merged(), true);
    const marker = JSON.parse(env.deliveryState().markers.find((item) => item.kind === "land-resume")!.body) as { hold: boolean; rows: { repo: string; sha: string }[] };
    assert.equal(marker.hold, false);
    assert.deepEqual(marker.rows, [{ repo: "api", sha: "trunk" }]);
    assert.equal(needsNextPage([result]), true);
  });

  it("accepts a green trunk tip that contains the merge", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    await seedLandResume(env, false, [{ repo: "api", sha: "oldred" }]);
    env.deps.lookupHead = () => "green";
    env.deps.forge.compare = async () => "ahead";
    env.deps.forge.quality = async (input) => input.headSha === "green"
      ? { state: "success", detail: "quality success" }
      : { state: "failure", detail: "old red" };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(starts, 0);
    assert.equal(env.state(), pack.status.complete);
  });

  it("writes completion when the recorded trunk commit is green", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }]);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(starts, 0);
    assert.equal(env.state(), pack.status.complete);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "land-resume"), false);
  });

  it("settles landed commits from the saved work order without grounding again", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }]);
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [
        ...state.markers.filter((marker) => marker.kind !== "land-resume"),
        { kind: "landed-commits", body: JSON.stringify([{ repo: "api", sha: "oldtrunk" }]), createdAt: new Date(0).toISOString() },
      ],
    });
    env.deps.pack = { ...pack, promotionStages: [{ id: "delivery", target: "opaque-target", authorization: "deliver", promoteCommand: "promote", repos: ["api"], verifyCommand: "verify" }] };
    env.deps.lookupHead = () => "trunk";
    const compared: string[] = [];
    env.deps.forge.compare = async (input) => {
      compared.push(`${input.base}..${input.head}`);
      return input.head === "oldtrunk" ? "behind" : "ahead";
    };
    const promoted: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command === "promote") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      promoted.push(...(input.landedShas ?? []).map((row) => row.sha));
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(starts, 0);
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.ok(compared.includes("main..oldtrunk"));
    assert.deepEqual(promoted, ["trunk"], "verification runs at the trunk tip, which descends from the landed commit");
  });

  it("grounds again when the landed commits are not on trunk", async () => {
    const env = harness(BUILDABLE);
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }]);
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [
        ...state.markers.filter((marker) => marker.kind !== "land-resume"),
        { kind: "landed-commits", body: JSON.stringify([{ repo: "api", sha: "elsewhere" }]), createdAt: new Date(0).toISOString() },
      ],
    });
    env.deps.forge.compare = async () => "diverged";
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    await runTicket(env.deps, ticket());
    assert.ok(starts > 0);
  });

  it("keeps the v2 resume marker while quality is still pending", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    await seedLandResume(env, true, [{ repo: "api", sha: "trunk" }]);
    const lines: string[] = [];
    env.deps.report = (event) => lines.push(formatTicketProgress(event));
    env.deps.forge.quality = async () => ({ state: "pending", detail: "quality in_progress" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(starts, 0);
    assert.equal(result.outcome, "trunk-waiting");
    assert.deepEqual(lines, ["API-1 land", "API-1 trunk-waiting api trunk"]);
    assert.equal(env.state(), "Todo");
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "land-resume"), true);
    assert.equal(needsNextPage([result]), true);
  });

  it("refuses an HTTP GitHub candidate URL before creating auth config", () => {
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "candidate-fetch-test-token";
    try {
      assert.throws(() => candidateFetchEnvironment(pack, "http://github.com/acme/api"), /HTTPS/);
      const env = candidateFetchEnvironment(pack, "https://github.com/acme/api");
      assert.equal(env.GIT_CONFIG_KEY_2, "http.https://github.com/.extraheader");
      assert.ok(env.GIT_CONFIG_VALUE_3);
    } finally {
      if (previous === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previous;
    }
  });

  it("runs credential-scrubbed fast-forward quality in an exact candidate worktree", async () => {
    const env = harness(BUILDABLE);
    const root = mkdtempSync(join(tmpdir(), "delivery-loop-fast-forward-"));
    const seed = join(root, "seed");
    const checkout = join(root, "api");
    mkdirSync(seed);
    const git = (args: string[]) => {
      const result = spawnSync("git", args, { cwd: seed, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const names = [
      "GH_TOKEN", "GITHUB_TOKEN", "LINEAR_API_KEY", "JIRA_AUTH_HEADER", "CUSTOM_WORKER_KEY", "CUSTOM_WORKER_FALLBACK",
      "WORKER_HTTP_TOKEN", "CUSTOM_PUSH_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DELIVERY_LOOP_GITHUB_MINT",
      "CI", "QUALITY_EVENT_FILE", "QUALITY_CWD_FILE",
    ];
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    try {
      git(["init", "-b", "main"]);
      git(["config", "user.name", "Delivery Loop Test"]);
      git(["config", "user.email", "delivery-loop-test@example.test"]);
      writeFileSync(join(seed, "candidate.txt"), "base\n");
      git(["add", "candidate.txt"]);
      git(["commit", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);
      git(["checkout", "-b", "delivery/api-1"]);
      writeFileSync(join(seed, "candidate.txt"), "candidate\n");
      git(["add", "candidate.txt"]);
      git(["commit", "-m", "candidate"]);
      const candidateSha = git(["rev-parse", "HEAD"]);
      const remote = join(root, "remote.git");
      const bare = spawnSync("git", ["clone", "--bare", seed, remote], { encoding: "utf8" });
      assert.equal(bare.status, 0, bare.stderr);
      const cloned = spawnSync("git", ["clone", "--branch", "main", "--single-branch", remote, checkout], { encoding: "utf8" });
      assert.equal(cloned.status, 0, cloned.stderr);
      const rewrite = spawnSync("git", ["-C", checkout, "config", `url.file://${remote}.insteadOf`, "https://github.com/acme/api"], { encoding: "utf8" });
      assert.equal(rewrite.status, 0, rewrite.stderr);
      const qualityEventFile = join(root, "quality-events");
      const qualityCwdFile = join(root, "quality-cwd");
      for (const name of names) process.env[name] = "must-not-leak";
      process.env.CI = "1";
      process.env.QUALITY_EVENT_FILE = qualityEventFile;
      process.env.QUALITY_CWD_FILE = qualityCwdFile;
      const qualityCommand = [
        'test -z "$GH_TOKEN"',
        'test -z "$GITHUB_TOKEN"',
        'test -z "$LINEAR_API_KEY"',
        'test -z "$JIRA_AUTH_HEADER"',
        'test -z "$CUSTOM_WORKER_KEY"',
        'test -z "$CUSTOM_WORKER_FALLBACK"',
        'test -z "$WORKER_HTTP_TOKEN"',
        'test -z "$CUSTOM_PUSH_TOKEN"',
        'test -z "$AWS_ACCESS_KEY_ID"',
        'test -z "$AWS_SECRET_ACCESS_KEY"',
        'test -z "$DELIVERY_LOOP_GITHUB_MINT"',
        'test "$CI" = "true"',
        'test -n "$PATH"',
        'test "$(cat candidate.txt)" = "candidate"',
        'printf "quality\\n" >> "$QUALITY_EVENT_FILE"',
        'pwd > "$QUALITY_CWD_FILE"',
      ].join(" && ");
      env.deps.pack = {
        ...pack,
        qualityCommand,
        landingStrategy: "fast-forward",
        workerKeys: { primary: "CUSTOM_WORKER_KEY", fallback: "CUSTOM_WORKER_FALLBACK" },
        commitActorTokenEnv: "CUSTOM_PUSH_TOKEN",
        jira: { apiBaseUrl: "https://jira.example", authHeaderEnv: "JIRA_AUTH_HEADER", intakeJql: "project = APP", approvalFieldId: "customfield_1" },
        promotionStages: [
          { id: "delivery", target: "opaque-target", authorization: "deliver", promoteCommand: "promote", repos: ["api"], verifyCommand: "verify" },
        ],
      };
      env.deps.cwd = root;
      const events: string[] = [];
      let base = baseSha;
      let workflowReads = 0;
      env.deps.lookupHead = (_url, ref) => ref === "delivery/api-1" ? candidateSha : base;
      env.deps.forge.compare = async () => "ahead";
      env.deps.forge.directLand = async (input) => {
        events.push("quality-command");
        assert.equal(input.expectedBaseSha, baseSha);
        assert.equal(input.expectedHeadSha, candidateSha);
        assert.equal(readFileSync(qualityEventFile, "utf8"), "quality\n");
        base = "newer-trunk-tip";
        events.push(`land:${input.expectedBaseSha}:${input.expectedHeadSha}`);
        return candidateSha;
      };
      env.deps.forge.quality = async ({ headSha }) => {
        events.push(`workflow:${headSha}`);
        if (headSha === "newer-trunk-tip") return { state: "success", detail: "tip workflow green" };
        if (headSha !== candidateSha) return { state: "failure", detail: `unexpected SHA ${headSha}` };
        workflowReads += 1;
        return workflowReads === 1
          ? { state: "pending", detail: "workflow running" }
          : { state: "success", detail: "workflow green" };
      };
      env.deps.runPackCommand = (command, _cwd, stdin) => {
        const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
        events.push(command);
        return command === "verify"
          ? { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) }
          : { status: 0, stdout: "" };
      };
      const first = await runTicket(env.deps, ticket());
      assert.equal(first.outcome, "quality-pending");
      assert.deepEqual(events.slice(0, 3), ["quality-command", `land:${baseSha}:${candidateSha}`, `workflow:${candidateSha}`]);
      assert.equal(events.includes("promote"), false);
      const qualityCwd = readFileSync(qualityCwdFile, "utf8").trim();
      assert.notEqual(qualityCwd, checkout);
      assert.equal(existsSync(qualityCwd), false);
      assert.equal(env.state(), "Todo");
      const second = await runTicket(env.deps, ticket());
      assert.equal(second.outcome, "landed");
      assert.equal(env.state(), pack.status.complete);
      assert.ok(events.includes("workflow:newer-trunk-tip"), "a resumed page promotes the trunk tip that now holds the landed commit");
      assert.ok(events.indexOf("promote") > events.lastIndexOf("workflow:newer-trunk-tip"));
      assert.equal(env.deliveryState().stageReceipts[0]?.deployed[0]?.sha, "newer-trunk-tip");
    } finally {
      rmSync(root, { recursive: true, force: true });
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("runs ordered opaque delivery stages with only stage-authorized credentials", async () => {
    const env = harness(BUILDABLE);
    const stages: PromotionStage[] = [
      { id: "stage-one", target: "green-ring", authorization: "deliver", promoteCommand: "promote-one", repos: ["api"], verifyCommand: "verify-one" },
      { id: "stage-two", target: "west-cluster", authorization: "deliver", promoteCommand: "promote-two", repos: ["api"], verifyCommand: "verify-two", dependsOn: ["stage-one"] },
    ];
    env.deps.pack = {
      ...pack,
      promotionStages: stages,
      workerKeys: { primary: "CURSOR_API_KEY", fallback: "CURSOR_API_KEY_FALLBACK" },
      commitActorTokenEnv: "COMMIT_ACTOR_TOKEN",
      jira: { apiBaseUrl: "https://jira.example", authHeaderEnv: "JIRA_AUTH_HEADER", intakeJql: "project = APP", approvalFieldId: "customfield_1" },
    };
    env.deps.runtime = {
      kind: "test-runtime",
      credentialEnvironment: {
        deploymentPrefixes: ["AWS_"],
        deploymentConfigNames: ["AWS_REGION", "AWS_DEFAULT_REGION"],
      },
    };
    const credentialNames = ["GH_TOKEN", "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID", "LINEAR_API_KEY", "JIRA_AUTH_HEADER", "CURSOR_API_KEY", "CURSOR_API_KEY_FALLBACK", "WORKER_HTTP_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "COMMIT_ACTOR_TOKEN"];
    const previous = new Map(credentialNames.map((name) => [name, process.env[name]]));
    for (const name of credentialNames) process.env[name] = "stage-authorized-test-value";
    const events: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin, childEnv) => {
      assert.equal(childEnv?.GH_TOKEN, "stage-authorized-test-value");
      assert.equal(childEnv?.GITHUB_TOKEN, "stage-authorized-test-value");
      assert.equal(childEnv?.AWS_ACCESS_KEY_ID, "stage-authorized-test-value");
      assert.equal(childEnv?.LINEAR_API_KEY, undefined);
      assert.equal(childEnv?.JIRA_AUTH_HEADER, undefined);
      assert.equal(childEnv?.CURSOR_API_KEY, undefined);
      assert.equal(childEnv?.CURSOR_API_KEY_FALLBACK, undefined);
      assert.equal(childEnv?.WORKER_HTTP_TOKEN, undefined);
      assert.equal(childEnv?.ANTHROPIC_API_KEY, undefined);
      assert.equal(childEnv?.OPENAI_API_KEY, undefined);
      assert.equal(childEnv?.COMMIT_ACTOR_TOKEN, undefined);
      const input = JSON.parse(stdin) as {
        stageId: string;
        target: string;
        repo?: string;
        criteriaRevision?: string;
        landedShas?: { repo: string; sha: string }[];
      };
      if (command.startsWith("promote-")) {
        events.push(`${command}:${input.stageId}:${input.repo}`);
        return { status: 0, stdout: "" };
      }
      events.push(`${command}:${input.stageId}`);
      return {
        status: 0,
        stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }),
      };
    };
    try {
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "landed");
      assert.deepEqual(events, ["promote-one:stage-one:api", "verify-one:stage-one", "promote-two:stage-two:api", "verify-two:stage-two"]);
      assert.deepEqual(env.deliveryState().stageReceipts.map((receipt) => [receipt.stageId, receipt.target, receipt.outcome]), [
        ["stage-one", "green-ring", "passed"],
        ["stage-two", "west-cluster", "passed"],
      ]);
      assert.equal(env.state(), pack.status.complete);
      assert.deepEqual(env.statusRevisions, [ticket().criteriaRevision]);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("verifies a stage against the landed repos it lists and skips the rest", async () => {
    const env = harness(BUILDABLE);
    const mobile = { name: "mobile", url: "https://github.com/acme/mobile", trunk: "main" };
    env.deps.pack = {
      ...pack,
      repos: [...pack.repos, mobile],
      promotionStages: [
        { id: "shared", target: "shared-ring", authorization: "deliver", promoteCommand: "promote-shared", repos: ["api", "mobile"], verifyCommand: "verify-shared" },
        { id: "handset", target: "handset-ring", authorization: "deliver", promoteCommand: "promote-handset", repos: ["mobile"], verifyCommand: "verify-handset" },
      ],
    };
    const commands: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      commands.push(command);
      const input = JSON.parse(stdin) as StageVerifyInput;
      if (!command.startsWith("verify")) return { status: 0, stdout: "" };
      assert.deepEqual(input.landedShas, [{ repo: "api", sha: "trunk" }]);
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision,
          deployed: input.landedShas,
        }),
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(commands, ["promote-shared", "verify-shared"]);
    const receipts = env.deliveryState().stageReceipts;
    assert.equal(receipts.find((item) => item.stageId === "shared")?.outcome, "passed");
    assert.deepEqual(receipts.find((item) => item.stageId === "shared")?.deployed, [{ repo: "api", sha: "trunk" }]);
    assert.equal(receipts.find((item) => item.stageId === "handset")?.outcome, "not-applicable");
    assert.deepEqual(receipts.find((item) => item.stageId === "handset")?.deployed, []);
    assert.deepEqual(receipts.find((item) => item.stageId === "handset")?.criteria, []);
    assert.equal(env.state(), pack.status.complete);
  });

  it("covers exactly the criteria scoped to each stage", async () => {
    const ground = BUILDABLE.replace(
      `| ID | Text | Source |
| --- | --- | --- |
| single-charge | Preserve one charge path. | Issue description`,
      `| ID | Text | Source | Stages | Repos |
| --- | --- | --- | --- | --- |
| api-path | Preserve one charge path. | Issue description | shared | api |
| handset-path | Keep the handset path. | Issue description | handset | mobile`,
    );
    const env = harness(ground);
    env.deps.ownerHeal = async () => "**Heal:** wait";
    const mobile = { name: "mobile", url: "https://github.com/acme/mobile", trunk: "main" };
    env.deps.pack = {
      ...pack,
      repos: [...pack.repos, mobile],
      promotionStages: [
        { id: "shared", target: "shared-ring", authorization: "deliver", promoteCommand: "promote-shared", repos: ["api", "mobile"], verifyCommand: "verify-shared" },
        { id: "handset", target: "handset-ring", authorization: "deliver", promoteCommand: "promote-handset", repos: ["mobile"], verifyCommand: "verify-handset" },
      ],
    };
    const seen: { command: string; criteria: string[] }[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (!command.startsWith("verify")) return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as StageVerifyInput;
      seen.push({ command, criteria: input.criteria.map((item) => item.id) });
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision,
          deployed: input.landedShas,
          criteria: input.criteria,
        }),
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "quality-failed");
    assert.match(result.detail, /handset-path/);
    assert.deepEqual(seen, [{ command: "verify-shared", criteria: ["api-path"] }]);
    assert.equal(env.deliveryState().stageReceipts.find((item) => item.stageId === "handset")?.outcome, "not-applicable");
    assert.equal(env.state(), "Todo");

    const both = BUILDABLE.replace(
      `| ID | Text | Source |
| --- | --- | --- |
| single-charge | Preserve one charge path. | Issue description`,
      `| ID | Text | Source | Stages |
| --- | --- | --- | --- |
| first-path | Preserve one charge path. | Issue description | stage-one |
| second-path | Keep the second path. | Issue description | stage-two`,
    );
    const split = harness(both);
    split.deps.ownerHeal = async () => "**Heal:** wait";
    split.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "stage-one", target: "green-ring", authorization: "deliver", promoteCommand: "promote-one", repos: ["api"], verifyCommand: "verify-one" },
        { id: "stage-two", target: "west-cluster", authorization: "deliver", promoteCommand: "promote-two", repos: ["api"], verifyCommand: "verify-two", dependsOn: ["stage-one"] },
      ],
    };
    const criteriaSeen: string[][] = [];
    split.deps.runPackCommand = (command, _cwd, stdin) => {
      if (!command.startsWith("verify")) return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as StageVerifyInput;
      criteriaSeen.push(input.criteria.map((item) => item.id));
      if (command === "verify-two") {
        return {
          status: 0,
          stdout: receiptFor({
            stageId: input.stageId,
            target: input.target,
            criteriaRevision: input.criteriaRevision,
            deployed: input.landedShas,
            criteria: [{ id: "first-path" }, { id: "second-path" }],
          }),
        };
      }
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision,
          deployed: input.landedShas,
          criteria: input.criteria,
        }),
      };
    };
    const extra = await runTicket(split.deps, ticket());
    assert.equal(extra.outcome, "quality-failed");
    assert.deepEqual(criteriaSeen, [["first-path"], ["second-path"], ["second-path"]]);
    assert.equal(split.deliveryState().stageReceipts.some((item) => item.stageId === "stage-two"), false);

    split.deps.runPackCommand = (command, _cwd, stdin) => {
      if (!command.startsWith("verify")) return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as StageVerifyInput;
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision,
          deployed: input.landedShas,
          criteria: input.criteria,
          ...(command === "verify-two" ? {} : {}),
        }),
      };
    };
    const covered = await runTicket(split.deps, ticket());
    assert.equal(covered.outcome, "landed");
    assert.deepEqual(
      split.deliveryState().stageReceipts.map((item) => item.criteria.map((row) => row.id)),
      [["first-path"], ["second-path"]],
    );
    assert.equal(split.deliveryState().stageReceipts[1]?.criteria[0]?.evidence.includes("verified first-path"), false);
    assert.equal(split.state(), pack.status.complete);
  });

  it("records a stage with no landed repos as not applicable", async () => {
    const env = harness(BUILDABLE);
    env.deps.ownerHeal = async () => "**Heal:** wait";
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "handset", target: "handset-ring", authorization: "deliver", promoteCommand: "promote-handset", repos: ["mobile"], verifyCommand: "verify-handset" },
      ],
    };
    const commands: string[] = [];
    env.deps.runPackCommand = (command) => {
      commands.push(command);
      return { status: 0, stdout: "" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "quality-failed");
    assert.match(result.detail, /no promotion stage applies/);
    assert.deepEqual(commands, []);
    assert.equal(env.deliveryState().stageReceipts[0]?.outcome, "not-applicable");
    assert.equal(env.state(), "Todo");
  });

  it("blocks the stage that exceeds its own command timeout", async () => {
    const env = harness(BUILDABLE);
    env.deps.ownerHeal = async () => "**Heal:** wait";
    env.deps.pack = {
      ...pack,
      promotionStages: [{
        id: "delivery",
        target: "opaque-target",
        authorization: "deliver",
        promoteCommand: "promote",
        promote: { timeoutMs: 1500 },
        repos: ["api"],
        verifyCommand: "verify",
        verify: { timeoutMs: 2500 },
      }],
    };
    const timeouts: { command: string; timeoutMs: number | undefined }[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin, _env, timeoutMs) => {
      timeouts.push({ command, timeoutMs });
      if (command === "promote") return { status: null, stdout: "", timedOut: true };
      return { status: 0, stdout: "" };
    };
    const promoted = await runTicket(env.deps, ticket());
    assert.equal(promoted.outcome, "blocked");
    assert.match(promoted.detail, /promote timed out after 1500ms/);
    assert.deepEqual(timeouts, [{ command: "promote", timeoutMs: 1500 }]);
    assert.equal(env.deliveryState().stageReceipts[0]?.outcome, "blocked");
    assert.equal(env.state(), "Todo");

    const verifyEnv = harness(BUILDABLE);
    verifyEnv.deps.ownerHeal = async () => "**Heal:** wait";
    verifyEnv.deps.pack = {
      ...pack,
      promotionStages: [{
        id: "delivery",
        target: "opaque-target",
        authorization: "deliver",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
        verify: { timeoutMs: 2500 },
      }],
    };
    const seen: { command: string; timeoutMs: number | undefined }[] = [];
    verifyEnv.deps.runPackCommand = (command, _cwd, stdin, _env, timeoutMs) => {
      seen.push({ command, timeoutMs });
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as StageVerifyInput;
      return {
        status: null,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision,
          deployed: input.landedShas,
        }),
        timedOut: true,
      };
    };
    const verified = await runTicket(verifyEnv.deps, ticket());
    assert.equal(verified.outcome, "blocked");
    assert.match(verified.detail, /verify timed out after 2500ms/);
    assert.deepEqual(seen, [
      { command: "promote", timeoutMs: undefined },
      { command: "verify", timeoutMs: 2500 },
    ]);
    assert.equal(verifyEnv.deliveryState().stageReceipts[0]?.reason, "stage delivery verify timed out after 2500ms");
  });

  it("stops a verify command at timeoutMs", async () => {
    const env = harness(BUILDABLE);
    const root = mkdtempSync(join(tmpdir(), "stage-timeout-"));
    env.deps.cwd = root;
    env.deps.ownerHeal = async () => "**Heal:** wait";
    env.deps.pack = {
      ...pack,
      agent: { url: pack.repos[0]!.url, trunk: "main" },
      promotionStages: [{
        id: "delivery",
        target: "opaque-target",
        authorization: "deliver",
        promoteCommand: "true",
        repos: ["api"],
        verifyCommand: "sleep 30",
        verify: { timeoutMs: 200 },
      }],
    };
    try {
      const started = Date.now();
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "blocked");
      assert.match(result.detail, /verify timed out after 200ms/);
      assert.ok(Date.now() - started < 10_000);
      assert.equal(env.deliveryState().stageReceipts[0]?.outcome, "blocked");
      assert.equal(env.state(), "Todo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries a transient v2 delivery-stage promotion within its budget", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "deliver-stage",
      target: "opaque-target",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
    };
    env.deps.pack = { ...pack, promotionStages: [stage], transient: { maxAttempts: 2, maxWaitMs: 250 } };
    const events: string[] = [];
    let promotions = 0;
    env.deps.sleep = async (ms) => { events.push(`sleep:${ms}`); };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      events.push(command);
      if (command === "promote" && ++promotions === 1) return { status: 75, stdout: "", stderr: "" };
      if (command === "promote") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(events, ["promote", "sleep:250", "promote", "verify"]);
    assert.equal(env.state(), pack.status.complete);
  });

  it("blocks a stage on a failed preflight without promoting or spending a heal attempt", async () => {
    const env = harness(BUILDABLE);
    let heals = 0;
    env.deps.ownerHeal = async () => { heals += 1; return "**Heal:** wait"; };
    env.deps.pack = {
      ...pack,
      promotionStages: [{
        id: "deliver-stage",
        target: "opaque-target",
        authorization: "deliver",
        preflightCommand: "preflight",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
      }],
    };
    const events: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      events.push(command);
      const input = JSON.parse(stdin) as { phase?: string };
      return command === "preflight"
        ? { status: 1, stdout: "", stderr: "browser login expired" }
        : { status: 0, stdout: input.phase ?? "" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reasonCode, "prerequisite");
    assert.match(result.detail, /preflight failed: .*browser login expired/);
    assert.deepEqual(events, ["preflight"]);
    assert.equal(heals, 0);
    assert.equal(env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal").length, 0);
    assert.equal(env.state(), "Todo");
  });

  it("runs a passing preflight before promotion", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      promotionStages: [{
        id: "deliver-stage",
        target: "opaque-target",
        authorization: "deliver",
        preflightCommand: "preflight",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
      }],
    };
    const events: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      events.push(command);
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      if (command === "verify") {
        return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
      }
      return { status: 0, stdout: "" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(events, ["preflight", "promote", "verify"]);
  });

  describe("candidate check before landing", () => {
    const BASELINE = BUILDABLE.replace(
      "| ID | Text | Source |\n| --- | --- | --- |\n| single-charge | Preserve one charge path. | Issue description |",
      "| ID | Text | Source | Baseline |\n| --- | --- | --- | --- |\n| single-charge | Preserve one charge path. | Issue description | pass |\n| new-refund | Refund once. | Issue description | fail |",
    );
    assert.notEqual(BASELINE, BUILDABLE);

    function fixture(command: string | undefined, candidateCheck: (input: Record<string, unknown>) => { status: number; stdout: string; stderr?: string }, ground = BASELINE) {
      const root = mkdtempSync(join(tmpdir(), "dl-candidate-check-"));
      const seed = join(root, "seed");
      mkdirSync(seed);
      const run = (args: string[], cwd = seed) => {
        const result = spawnSync("git", args, { cwd, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      run(["init", "-b", "main"]);
      run(["config", "user.name", "Delivery Loop Test"]);
      run(["config", "user.email", "delivery-loop-test@example.test"]);
      writeFileSync(join(seed, "candidate.txt"), "base\n");
      run(["add", "candidate.txt"]);
      run(["commit", "-m", "base"]);
      const baseSha = run(["rev-parse", "HEAD"]);
      run(["checkout", "-b", "delivery/api-1"]);
      writeFileSync(join(seed, "candidate.txt"), "candidate\n");
      run(["commit", "-am", "candidate"]);
      const candidateSha = run(["rev-parse", "HEAD"]);
      const remote = join(root, "remote.git");
      run(["clone", "--bare", seed, remote], root);
      const checkout = join(root, "checkout");
      run(["clone", "--branch", "main", "--single-branch", remote, checkout], root);
      run(["config", `url.file://${remote}.insteadOf`, "https://github.com/acme/api"], checkout);
      mkdirSync(join(checkout, "node_modules"));
      writeFileSync(join(checkout, ".git", "info", "exclude"), "node_modules\n");
      const env = harness(ground);
      env.deps.cwd = checkout;
      env.deps.pack = {
        ...pack,
        agent: { url: pack.repos[0]!.url, trunk: "main" },
        landingStrategy: "fast-forward",
        ...(command ? { candidateCheckCommand: command } : {}),
        promotionStages: [{ id: "delivery", target: "opaque-target", authorization: "deliver", promoteCommand: "promote", repos: ["api"], verifyCommand: "verify" }],
      };
      env.deps.lookupHead = (_url, ref) => ref === "delivery/api-1" ? candidateSha : baseSha;
      env.deps.forge.compare = async () => "ahead";
      const events: string[] = [];
      const inputs: Record<string, unknown>[] = [];
      const logs: string[] = [];
      env.deps.engineLog = (line) => logs.push(line);
      env.deps.forge.directLand = async () => { events.push("land"); return candidateSha; };
      env.deps.forge.quality = async () => ({ state: "pending", detail: "workflow running" });
      env.deps.runCommand = (cmd, cwd, childEnv) => {
        if (cmd === command) {
          events.push("candidate-check");
          assert.equal(cwd, checkout, "the gate runs from the client's own checkout");
          assert.equal(readFileSync(join(cwd, "candidate.txt"), "utf8"), "base\n");
          const file = childEnv?.DELIVERY_LOOP_CANDIDATE_INPUT;
          assert.ok(file && !file.startsWith(cwd), "the input file is outside the checkout");
          const input = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
          const candidateDir = String(input.candidateDir);
          assert.notEqual(candidateDir, checkout);
          assert.equal(readFileSync(join(candidateDir, "candidate.txt"), "utf8"), "candidate\n");
          assert.equal(existsSync(join(candidateDir, "node_modules")), false, "the candidate checkout is cold");
          inputs.push({ ...input, candidateDir: "<dir>" });
          return candidateCheck(input);
        }
        events.push("quality");
        return { status: 0, stdout: "" };
      };
      return { env, events, inputs, logs, baseSha, candidateSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
    }

    const report = (results: { id: string; passed: boolean }[]) => ({ status: 0, stdout: `installing\n${JSON.stringify({ outcome: "checked", results })}\n` });

    const WRITES = BUILDABLE.replace(
      "| ID | Text | Source |\n| --- | --- | --- |\n| single-charge | Preserve one charge path. | Issue description |",
      "| ID | Text | Source | Effects |\n| --- | --- | --- | --- |\n| single-charge | Preserve one charge path. | Issue description | |\n| upload-file | Upload a file. | Issue description | write |",
    );
    assert.notEqual(WRITES, BUILDABLE);

    it("never accepts a write criterion without a fixture lifecycle to clean up after it", async () => {
      const f = fixture(undefined, () => report([]), WRITES);
      try {
        const result = await runTicket(f.env.deps, ticket());
        assert.equal(result.outcome, "quality-failed");
        assert.match(result.detail, /^effects: criteria upload-file declare writes but a stage they apply to has no fixtureCommand/);
        assert.equal(f.events.includes("land"), false, "nothing lands");
      } finally {
        f.cleanup();
      }
    });

    it("lands a write criterion once its stage owns a fixture lifecycle, and tells the build worker what a write means", async () => {
      const f = fixture(undefined, () => report([]), WRITES);
      try {
        const [stage] = f.env.deps.pack.promotionStages;
        f.env.deps.pack = { ...f.env.deps.pack, promotionStages: [{ ...stage!, fixtureCommand: "fixture" }] };
        const prompts: string[] = [];
        const start = f.env.deps.worker.start.bind(f.env.deps.worker);
        f.env.deps.worker.start = async (input) => {
          prompts.push(input.prompt);
          return start(input);
        };
        await runTicket(f.env.deps, ticket());
        assert.ok(f.events.includes("land"));
        const build = prompts.find((prompt) => prompt.includes("Acceptance matrix for implementation"));
        assert.ok(build?.includes("| ID | Text | Source | Effects |"), "the matrix carries the Effects column");
        assert.match(build ?? "", /Effects is write is checked by a verifier that lets it change data, but only data it created itself/);
      } finally {
        f.cleanup();
      }
    });

    describe("landed branch cleanup", () => {
      async function land(options: { enabled?: boolean; fail?: boolean }) {
        const f = fixture(undefined, () => report([]), BUILDABLE);
        const deleted: { repoUrl: string; branch: string; expectedSha: string }[] = [];
        f.env.deps.pack = { ...f.env.deps.pack, ...(options.enabled === undefined ? {} : { deleteLandedBranches: options.enabled }) };
        f.env.deps.forge.deleteBranch = async (input) => {
          deleted.push(input);
          if (options.fail) throw new Error("branch protection forbids deleting it");
          return "deleted";
        };
        const result = await runTicket(f.env.deps, ticket());
        return { f, deleted, result };
      }

      it("deletes the branch it landed, conditional on the landed commit", async () => {
        const { f, deleted, result } = await land({ enabled: true });
        try {
          assert.ok(f.events.includes("land"));
          assert.equal(result.outcome, "quality-pending");
          assert.deepEqual(deleted, [{ repoUrl: f.env.deps.pack.repos[0]!.url, branch: "delivery/api-1", expectedSha: f.candidateSha }]);
          assert.ok(f.logs.some((line) => line.includes("deleted landed branch delivery/api-1")));
        } finally {
          f.cleanup();
        }
      });

      it("keeps the branch unless the pack asks for deletion", async () => {
        for (const enabled of [undefined, false]) {
          const { f, deleted } = await land({ enabled });
          try {
            assert.ok(f.events.includes("land"));
            assert.deepEqual(deleted, []);
          } finally {
            f.cleanup();
          }
        }
      });

      it("treats a failed delete as housekeeping: noted, never a failed ticket", async () => {
        const { f, deleted, result } = await land({ enabled: true, fail: true });
        try {
          assert.equal(deleted.length, 1);
          assert.equal(result.outcome, "quality-pending", "the landing goes on as if nothing had failed");
          assert.ok(f.logs.some((line) => line.includes("kept landed branch delivery/api-1: branch protection forbids deleting it")));
        } finally {
          f.cleanup();
        }
      });

      it("never deletes a repo's trunk", async () => {
        const deleted: string[] = [];
        const repo = { name: "api", url: "https://git.example/acme/api.git", trunk: "main" };
        await deleteLandedBranches(
          {
            pack: { ...pack, deleteLandedBranches: true },
            forge: { deleteBranch: async (input: { branch: string }) => { deleted.push(input.branch); return "deleted" as const; } },
            engineLog: () => {},
          } as never,
          [
            { repo, branch: "main", sha: "a".repeat(40) },
            { repo, branch: "", sha: "a".repeat(40) },
            { repo, branch: "feature/x", sha: "a".repeat(40) },
          ],
        );
        assert.deepEqual(deleted, ["feature/x"]);
      });
    });

    it("restricts a write criterion to the stages it names", async () => {
      const ground = WRITES.replace(
        "| ID | Text | Source | Effects |\n| --- | --- | --- | --- |\n| single-charge | Preserve one charge path. | Issue description | |\n| upload-file | Upload a file. | Issue description | write |",
        "| ID | Text | Source | Stages | Effects |\n| --- | --- | --- | --- | --- |\n| single-charge | Preserve one charge path. | Issue description | delivery, other | |\n| upload-file | Upload a file. | Issue description | delivery | write |",
      );
      assert.notEqual(ground, WRITES);
      const f = fixture(undefined, () => report([]), ground);
      try {
        const [first] = f.env.deps.pack.promotionStages;
        f.env.deps.pack = {
          ...f.env.deps.pack,
          promotionStages: [
            { ...first!, fixtureCommand: "fixture" },
            { ...first!, id: "other", target: "other-target", promoteCommand: "promote-other", verifyCommand: "verify-other" },
          ],
        };
        await runTicket(f.env.deps, ticket());
        assert.ok(f.events.includes("land"), "the write criterion applies only to the stage that has a fixture command");
      } finally {
        f.cleanup();
      }
    });

    it("lands only after every declared baseline behaves as declared", async () => {
      const f = fixture("candidate-check", () => report([{ id: "single-charge", passed: true }, { id: "new-refund", passed: false }]));
      try {
        const result = await runTicket(f.env.deps, ticket());
        assert.equal(result.outcome, "quality-pending");
        assert.deepEqual(f.events.slice(0, 3), ["candidate-check", "quality", "land"]);
        assert.deepEqual(f.inputs[0], {
          ticketId: "API-1",
          criteriaRevision: ticket().criteriaRevision,
          repo: "api",
          branch: "delivery/api-1",
          headSha: f.candidateSha,
          trunkSha: f.baseSha,
          criteria: [{ id: "single-charge", baseline: "pass" }, { id: "new-refund", baseline: "fail" }],
          candidateDir: "<dir>",
        });
        assert.ok(f.logs.some((line) => line.includes("candidate check ok on api")));
      } finally {
        f.cleanup();
      }
    });

    it("stops before landing when a check does not behave as declared", async () => {
      const f = fixture("candidate-check", () => report([{ id: "single-charge", passed: false }, { id: "new-refund", passed: true }]));
      try {
        const result = await runTicket(f.env.deps, ticket());
        assert.equal(result.outcome, "quality-failed");
        assert.match(result.detail, /^candidate check: Criterion single-charge failed on the app as it is now/);
        assert.match(result.detail, /Criterion new-refund passed on the app as it is now/);
        assert.equal(f.events.includes("land"), false);
        assert.equal(f.env.state(), "Todo");
      } finally {
        f.cleanup();
      }
    });

    it("proceeds and says why when the command skips", async () => {
      const f = fixture("candidate-check", () => ({ status: 0, stdout: '{"outcome":"skipped","reason":"target is not the baseline"}\n' }));
      try {
        assert.equal((await runTicket(f.env.deps, ticket())).outcome, "quality-pending");
        assert.ok(f.events.includes("land"));
        assert.ok(f.logs.some((line) => line.includes("candidate check skipped on api: target is not the baseline")));
      } finally {
        f.cleanup();
      }
    });

    it("fails closed on a crash, bad output, an incomplete report or a missing command", async () => {
      const cases: [string | undefined, () => { status: number; stdout: string; stderr?: string }, RegExp][] = [
        ["candidate-check", () => ({ status: 1, stdout: "", stderr: "boom" }), /command exited 1: boom/],
        ["candidate-check", () => ({ status: 1, stdout: "", stderr: "\nError: Unknown command\n    at file:///x.mjs:3:1\n\nNode.js v24.1.0\n" }), /command exited 1: Error: Unknown command$/],
        ["candidate-check", () => ({ status: 0, stdout: "all good" }), /one JSON object/],
        ["candidate-check", () => report([{ id: "single-charge", passed: true }]), /did not report criterion new-refund/],
        [undefined, () => report([]), /declare a baseline but the pack has no candidateCheckCommand/],
      ];
      for (const [command, behave, expected] of cases) {
        const f = fixture(command, behave);
        try {
          const result = await runTicket(f.env.deps, ticket());
          assert.equal(result.outcome, "quality-failed");
          assert.match(result.detail, expected);
          assert.equal(f.events.includes("land"), false);
        } finally {
          f.cleanup();
        }
      }
    });

    it("does nothing when no criterion declares a baseline", async () => {
      const f = fixture("candidate-check", () => report([]), BUILDABLE);
      try {
        assert.equal((await runTicket(f.env.deps, ticket())).outcome, "quality-pending");
        assert.equal(f.events.includes("candidate-check"), false);
      } finally {
        f.cleanup();
      }
    });

    it("tells the build worker what a baseline means", async () => {
      const f = fixture("candidate-check", () => report([{ id: "single-charge", passed: true }, { id: "new-refund", passed: false }]));
      try {
        const prompts: string[] = [];
        const start = f.env.deps.worker.start.bind(f.env.deps.worker);
        f.env.deps.worker.start = async (input) => { prompts.push(input.prompt); return start(input); };
        await runTicket(f.env.deps, ticket());
        const build = prompts.find((prompt) => prompt.startsWith("A required step") === false && prompt.includes("Implement only this work order")) ?? "";
        assert.match(build, /A criterion with a Baseline is checked before this change lands/);
        assert.match(build, /\| single-charge \| Preserve one charge path\. \| Issue description \| pass \|/);
      } finally {
        f.cleanup();
      }
    });
  });

  it("prepares a stage fixture before verification and cleans it up after", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "deliver-stage",
      target: "opaque-target",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      fixtureCommand: "fixture",
    };
    env.deps.pack = { ...pack, promotionStages: [stage] };
    const events: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string; fixture?: unknown; stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      if (command === "fixture") {
        events.push(`fixture:${input.phase}:${JSON.stringify(input.fixture ?? null)}`);
        return { status: 0, stdout: input.phase === "prepare" ? '{"rows":2}' : "" };
      }
      if (command === "verify") {
        events.push(`verify:${JSON.stringify(input.fixture ?? null)}`);
        return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
      }
      return { status: 0, stdout: "" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(events, ['fixture:prepare:null', 'verify:{"rows":2}', 'fixture:cleanup:{"rows":2}']);
  });

  it("runs stage hooks as real processes: preflight, fixture prepare, verify, fixture cleanup", async () => {
    const root = mkdtempSync(join(tmpdir(), "dl-stage-process-"));
    try {
      writeFileSync(join(root, "stage.mjs"), [
        'import { appendFileSync, existsSync } from "node:fs";',
        'let text = "";',
        'for await (const chunk of process.stdin) text += chunk;',
        'const input = JSON.parse(text);',
        'const role = process.argv[2];',
        'const phase = input.phase ?? role;',
        'appendFileSync("trail.log", `${phase}:${JSON.stringify(input.fixture ?? null)}\\n`);',
        'if (role === "fixture" && phase === "prepare") process.stdout.write(JSON.stringify({ rows: 3 }));',
        'if (role === "verify") {',
        '  if (!existsSync("fail-verify")) process.stdout.write(JSON.stringify({ stageId: input.stageId, target: input.target, outcome: "passed", reason: "", criteriaRevision: input.criteriaRevision, deployed: input.landedShas, criteria: input.criteria.map((row) => ({ id: row.id, outcome: "verified", evidence: ["ok"] })) }));',
        '  else process.exit(1);',
        '}',
      ].join("\n"));
      const stage: PromotionStage = {
        id: "deliver-stage",
        target: "opaque-target",
        authorization: "deliver",
        preflightCommand: "node stage.mjs preflight",
        promoteCommand: "node stage.mjs promote",
        fixtureCommand: "node stage.mjs fixture",
        verifyCommand: "node stage.mjs verify",
        repos: ["api"],
      };
      const run = async (failVerify: boolean) => {
        rmSync(join(root, "trail.log"), { force: true });
        if (failVerify) writeFileSync(join(root, "fail-verify"), "");
        else rmSync(join(root, "fail-verify"), { force: true });
        const env = harness(BUILDABLE);
        env.deps.cwd = root;
        env.deps.ownerHeal = async () => "**Heal:** wait";
        env.deps.pack = { ...pack, agent: { url: pack.repos[0]!.url, trunk: "main" }, promotionStages: [stage] };
        const result = await runTicket(env.deps, ticket());
        const trail = existsSync(join(root, "trail.log")) ? readFileSync(join(root, "trail.log"), "utf8").trim().split("\n") : [];
        return { result, trail };
      };
      const passed = await run(false);
      assert.equal(passed.result.outcome, "landed");
      assert.deepEqual(passed.trail, ["preflight:null", "promote:null", "prepare:null", 'verify:{"rows":3}', 'cleanup:{"rows":3}']);
      const failed = await run(true);
      assert.notEqual(failed.result.outcome, "landed");
      assert.deepEqual(failed.trail.slice(0, 5), ["preflight:null", "promote:null", "prepare:null", 'verify:{"rows":3}', 'cleanup:{"rows":3}']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cleans up a stage fixture when verification fails and skips verification when prepare fails", async () => {
    const stage: PromotionStage = {
      id: "deliver-stage",
      target: "opaque-target",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      fixtureCommand: "fixture",
    };
    const failed = harness(BUILDABLE);
    failed.deps.ownerHeal = async () => "**Heal:** wait";
    failed.deps.pack = { ...pack, promotionStages: [stage] };
    const failedEvents: string[] = [];
    failed.deps.runPackCommand = (command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string };
      failedEvents.push(command === "fixture" ? `fixture:${input.phase}` : command);
      return { status: command === "verify" ? 1 : 0, stdout: "" };
    };
    assert.notEqual((await runTicket(failed.deps, ticket())).outcome, "landed");
    assert.ok(failedEvents.includes("verify"));
    assert.deepEqual(failedEvents.filter((event) => event.startsWith("fixture")).slice(0, 2), ["fixture:prepare", "fixture:cleanup"]);

    const unprepared = harness(BUILDABLE);
    unprepared.deps.ownerHeal = async () => "**Heal:** wait";
    unprepared.deps.pack = { ...pack, promotionStages: [stage] };
    const unpreparedEvents: string[] = [];
    unprepared.deps.runPackCommand = (command) => {
      unpreparedEvents.push(command);
      return { status: command === "fixture" ? 1 : 0, stdout: "" };
    };
    assert.notEqual((await runTicket(unprepared.deps, ticket())).outcome, "landed");
    assert.ok(!unpreparedEvents.includes("verify"));
  });

  it("fails a stage whose fixture cleanup fails even when verification passed", async () => {
    const env = harness(BUILDABLE);
    env.deps.ownerHeal = async () => "**Heal:** wait";
    env.deps.pack = {
      ...pack,
      promotionStages: [{
        id: "deliver-stage",
        target: "opaque-target",
        authorization: "deliver",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
        fixtureCommand: "fixture",
      }],
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string; stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      if (command === "fixture") return { status: input.phase === "cleanup" ? 1 : 0, stdout: "" };
      if (command === "verify") {
        return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
      }
      return { status: 0, stdout: "" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.notEqual(result.outcome, "landed");
    assert.match(result.detail, /fixture cleanup failed/);
  });

  it("does not run a later delivery stage after a blocked receipt", async () => {
    const env = harness(BUILDABLE);
    env.deps.ownerHeal = async () => "**Heal:** wait";
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "first", target: "alpha", authorization: "deliver", promoteCommand: "promote-first", repos: ["api"], verifyCommand: "verify-first" },
        { id: "later", target: "beta", authorization: "deliver", promoteCommand: "promote-later", repos: ["api"], verifyCommand: "verify-later", dependsOn: ["first"] },
      ],
    };
    const commands: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      commands.push(command);
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      if (command !== "verify-first") return { status: 0, stdout: "" };
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
          outcome: "blocked",
          reason: "live evidence is unavailable",
        }),
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "blocked");
    assert.deepEqual(commands, ["promote-first", "verify-first", "promote-first", "verify-first"]);
    assert.equal(env.state(), "Todo");
    assert.deepEqual(env.deliveryState().stageReceipts.map((receipt) => receipt.stageId), ["first"]);
  });

  it("resumes the next page when a blocked promotion edits its owner", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      landingStrategy: "fast-forward",
      promotionStages: [
        { id: "first", target: "alpha", authorization: "deliver", promoteCommand: "promote-first", repos: ["api"], verifyCommand: "verify-first" },
      ],
    };
    const repair = committedOwnerRepair(env);
    await seedLandResume(env, false, [{ repo: "api", sha: repair.base }]);
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify-first") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
          outcome: "blocked",
          reason: "live evidence is unavailable",
        }),
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /next page resumes/);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.state(), "Todo");
  });

  it("does not edit the owner when the promotion passes on the second read", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "first", target: "alpha", authorization: "deliver", promoteCommand: "promote-first", repos: ["api"], verifyCommand: "verify-first" },
      ],
    };
    let heals = 0;
    let verifies = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** edit";
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify-first") return { status: 0, stdout: "" };
      verifies += 1;
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      const outcome = verifies === 1 ? "blocked" : "passed";
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
          outcome,
          reason: outcome === "blocked" ? "stale checkout" : "",
        }),
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(verifies, 2);
    assert.equal(heals, 0);
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
  });

  it("verifies independent stages together and heals every blocked receipt", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "first", target: "alpha", authorization: "deliver", promoteCommand: "promote-first", repos: ["api"], verifyCommand: "verify-first" },
        { id: "second", target: "beta", authorization: "deliver", promoteCommand: "promote-second", repos: ["api"], verifyCommand: "verify-second" },
      ],
    };
    const prompts: string[] = [];
    env.deps.ownerHeal = async ({ prompt }) => {
      prompts.push(prompt);
      return "**Heal:** wait";
    };
    let releaseFirst: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let started = 0;
    let bothStarted: () => void = () => {};
    const opened = new Promise<void>((resolve) => { bothStarted = resolve; });
    const verifies: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (!command.startsWith("verify")) return { status: 0, stdout: "" };
      verifies.push(command);
      const input = JSON.parse(stdin) as StageVerifyInput;
      started += 1;
      if (started === 2) bothStarted();
      const blocked = command === "verify-second";
      const receipt = JSON.stringify({
        stageId: input.stageId,
        target: input.target,
        outcome: blocked ? "blocked" : "passed",
        reason: blocked ? "live evidence is unavailable" : "",
        criteriaRevision: input.criteriaRevision,
        deployed: input.landedShas,
        criteria: [{
          id: "single-charge",
          outcome: blocked ? "blocked" : "verified",
          evidence: blocked ? ["live log"] : ["verified single-charge"],
        }],
      });
      if (command === "verify-first") return gate.then(() => ({ status: 0, stdout: receipt }));
      return { status: 0, stdout: receipt };
    };
    const running = runTicket(env.deps, ticket());
    const overlapped = await Promise.race([
      opened.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    releaseFirst();
    const result = await running;
    assert.equal(overlapped, true);
    assert.equal(result.outcome, "blocked");
    assert.deepEqual(verifies.sort(), ["verify-first", "verify-second", "verify-second"]);
    assert.match(prompts.join("\n"), /live evidence is unavailable/);
    assert.match(prompts.join("\n"), /single-charge: live log/);
    assert.equal(env.state(), "Todo");

    verifies.length = 0;
    const again = await runTicket(env.deps, ticket());
    assert.equal(again.outcome, "blocked");
    assert.deepEqual(verifies, ["verify-second", "verify-second"]);
  });

  it("sends a parked delivery stage to the heal path", async () => {
    const env = harness(BUILDABLE);
    const prompts: string[] = [];
    env.deps.ownerHeal = async ({ prompt }) => {
      prompts.push(prompt);
      return "**Heal:** wait";
    };
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "delivery", target: "opaque-target", authorization: "deliver", promoteCommand: "promote", repos: ["api"], verifyCommand: "verify" },
      ],
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as StageVerifyInput;
      return {
        status: 0,
        stdout: JSON.stringify({
          stageId: input.stageId,
          target: input.target,
          outcome: "parked",
          reason: "waiting on the delivery gate",
          criteriaRevision: input.criteriaRevision,
          deployed: input.landedShas,
          criteria: [{ id: "single-charge", outcome: "blocked", evidence: ["gate log"] }],
        }),
      };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "blocked");
    assert.match(result.detail, /waiting on the delivery gate/);
    assert.equal(env.deliveryState().stageReceipts[0]?.outcome, "parked");
    assert.match(prompts.join("\n"), /waiting on the delivery gate/);
    assert.match(prompts.join("\n"), /single-charge: gate log/);
    assert.equal(env.state(), "Todo");
  });

  it("rejects stage receipts bound to another stage, target, revision, SHA, or matrix", async () => {
    const invalidators: ((receipt: Record<string, unknown>) => void)[] = [
      (receipt) => { receipt.stageId = "other-stage"; },
      (receipt) => { receipt.target = "other-target"; },
      (receipt) => { receipt.criteriaRevision = "b".repeat(64); },
      (receipt) => { (receipt.deployed as { repo: string; sha: string }[])[0]!.sha = "other-sha"; },
      (receipt) => { (receipt.criteria as { id: string }[])[0]!.id = "other-criterion"; },
    ];
    for (const invalidate of invalidators) {
      const env = harness(BUILDABLE);
      const stage: PromotionStage = {
        id: "delivery",
        target: "opaque-target",
        authorization: "deliver",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
      };
      env.deps.pack = { ...pack, promotionStages: [stage] };
      env.deps.ownerHeal = async () => "**Heal:** wait";
      env.deps.runPackCommand = (command, _cwd, stdin) => {
        if (command !== "verify") return { status: 0, stdout: "" };
        const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
        const parsed = JSON.parse(receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
        })) as Record<string, unknown>;
        invalidate(parsed);
        return { status: 0, stdout: JSON.stringify(parsed) };
      };
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "quality-failed");
      assert.equal(env.state(), "Todo");
      assert.equal(env.deliveryState().stageReceipts.length, 0);
    }
  });

  it("invalidates receipts when the criteria revision changes", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "single", target: "blue-ring", authorization: "deliver", promoteCommand: "promote", repos: ["api"], verifyCommand: "verify" },
      ],
    };
    let verifies = 0;
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      if (command !== "verify") return { status: 0, stdout: "" };
      verifies += 1;
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
        }),
      };
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const changed = ticket({ criteriaRevision: "b".repeat(64) });
    assert.equal((await runTicket(env.deps, changed)).outcome, "landed");
    assert.equal(verifies, 2);
    assert.deepEqual(env.deliveryState().stageReceipts.map((receipt) => receipt.criteriaRevision), [changed.criteriaRevision]);
  });
  it("reports each phase before the wait and the result when the ticket finishes", async () => {
    const env = harness(BUILDABLE);
    const lines: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      lines.push(input.prompt.includes("Implement only this work order") ? "worker-build" : "worker-ground");
      return start(input);
    };
    env.deps.report = (event) => {
      lines.push(formatTicketProgress(event));
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(lines, [
      "API-1 ground",
      "worker-ground",
      "API-1 build",
      "worker-build",
      "API-1 land",
      "API-1 landed https://github.com/acme/api/pull/4",
    ]);
  });

  it("reports a blocked ticket without starting a phase", async () => {
    const env = harness(BUILDABLE);
    const lines: string[] = [];
    env.deps.report = (event) => {
      lines.push(formatTicketProgress(event));
    };
    const result = await runTicket(
      env.deps,
      ticket({ blockedBy: [{ identifier: "API-2", stateName: "Todo" }] }),
    );
    assert.equal(result.outcome, "skipped-graph");
    assert.deepEqual(lines, ["API-1 skipped-graph blocked by API-2 (Todo)"]);
  });

  it("reports worker-failed when the worker start is refused and does not start again", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      throw new Error("HTTP worker start failed: 400");
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-failed");
    assert.match(result.detail ?? "", /HTTP worker start failed: 400/);
    assert.equal(starts, 1);
  });

  it("retains the worker lease when join cannot confirm the prior worker stopped", async () => {
    const env = harness(BUILDABLE);
    let starts = 0;
    env.deps.worker.start = async () => { starts++; return { runId: "run-1" }; };
    env.deps.worker.join = async () => ({ status: "failed", failure: "uncertain", text: "http worker join exceeded maxWaitMs" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain");
    assert.equal(deliveryExitCode(result), 1);
    assert.equal(needsNextPage([result]), false);
    const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
    assert.equal(JSON.parse(lease?.body ?? "{}").workerRunId, "run-1");
    env.deps.processAlive = () => false;
    assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-uncertain");
    assert.equal(starts, 1);
  });

  it("records the HTTP run before dispatch and does not repeat a lost start response", async () => {
    const env = harness(BUILDABLE);
    let posts = 0;
    const urls: string[] = [];
    env.deps.worker = httpWorker({
      startUrl: "https://worker.example/start", statusUrl: "https://worker.example/status/{id}",
      newId: () => "request-1", pollMs: 1, maxWaitMs: 1,
      nowMs: () => 0, sleep: async () => {},
      fetch: async (url, init) => {
        urls.push(String(url));
        if (init?.method === "POST") {
          posts++;
          const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
          assert.equal(JSON.parse(lease?.body ?? "{}").workerRunId, "request-1");
          throw new Error("lost response with secret");
        }
        return Response.json({ status: "failed", failure: "uncertain" });
      },
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain");
    assert.doesNotMatch(result.detail, /secret/);
    env.deps.processAlive = () => false;
    assert.equal((await runTicket(env.deps, ticket())).outcome, "worker-uncertain");
    assert.equal(posts, 1);
    assert.deepEqual(urls, ["https://worker.example/start", "https://worker.example/status/request-1"]);
  });

  it("retains a build lease when join throws, but releases a confirmed terminal failure", async () => {
    for (const failure of ["throw", "terminal"]) {
      const env = harness(BUILDABLE);
      const start = env.deps.worker.start.bind(env.deps.worker);
      const join = env.deps.worker.join.bind(env.deps.worker);
      let phase = "";
      env.deps.worker.start = async (input) => {
        phase = input.phase ?? "";
        if (phase === "build") return { runId: "build-1" };
        return start(input);
      };
      env.deps.worker.join = async (id) => {
        if (id !== "build-1") return join(id);
        if (failure === "throw") throw new Error("secret from status");
        return { status: "failed", failure: "terminal", text: "cancelled" };
      };
      const result = await runTicket(env.deps, ticket());
      const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
      const state = JSON.parse(lease?.body ?? "{}");
      if (failure === "throw") {
        assert.equal(result.outcome, "worker-uncertain");
        assert.doesNotMatch(result.detail, /secret/);
        assert.equal(state.workerRunId, "build-1");
      } else {
        assert.equal(result.outcome, "worker-failed");
        assert.equal(state.released, true);
      }
    }
  });

  it("retains the repair worker lease instead of scheduling another repair on an unknown status", async () => {
    const env = harness(BUILDABLE);
    env.deps.sleep = async () => {};
    env.deps.qualityNoRunMs = 0;
    env.deps.pack = { ...pack, design: { repos: [{ name: "api", check: "npm test", checkName: "ui-primitives", tokenFile: "tokens.css" }] } };
    env.deps.lookupHead = () => "abc";
    env.deps.forge.quality = async () => ({ state: "pending", detail: "no Actions runs yet" });
    env.deps.forge.designCheck = async () => ({ state: "missing", detail: "design check missing", headSha: null });
    env.deps.forge.mergeability = async () => ({ state: "conflict", headSha: "abc" });
    const start = env.deps.worker.start.bind(env.deps.worker);
    const join = env.deps.worker.join.bind(env.deps.worker);
    env.deps.worker.start = async (input) => input.phase === "repair" ? { runId: "repair-1" } : start(input);
    env.deps.worker.join = async (id) => id === "repair-1" ? { status: "running", text: "" } : join(id);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain", result.detail);
    assert.equal(needsNextPage([result]), false);
    const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
    assert.equal(JSON.parse(lease?.body ?? "{}").workerRunId, "repair-1");
    assert.equal(env.merged(), false);
  });

  it("does not dispatch an HTTP worker if its run ID cannot be saved", async () => {
    const env = harness(BUILDABLE);
    const store = env.deps.tracker.stateStore;
    const write = store.writeDeliveryState.bind(store);
    store.writeDeliveryState = async (identifier, state) => {
      const lease = state.markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
      if (JSON.parse(lease?.body ?? "{}").workerRunId === "request-1") throw new Error("state unavailable");
      await write(identifier, state);
    };
    let posts = 0;
    env.deps.worker = httpWorker({
      startUrl: "https://worker.example/start", statusUrl: "https://worker.example/status/{id}",
      newId: () => "request-1",
      fetch: async () => { posts++; return Response.json({}); },
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-failed");
    assert.equal(posts, 0);
  });

  it("keeps a progress line on one line", () => {
    assert.equal(formatTicketProgress({ identifier: "API-1", phase: "ground" }), "API-1 ground");
    assert.equal(
      formatTicketProgress({
        identifier: "API-1",
        phase: "done",
        outcome: "worker-failed",
        detail: "boom\nnext",
      }),
      "API-1 worker-failed boom next",
    );
    const line = formatTicketProgress({
      identifier: "API-1",
      phase: "done",
      outcome: "worker-failed",
      detail: "x".repeat(250),
    });
    assert.equal(line, `API-1 worker-failed ${"x".repeat(197)}...`);
  });

  it("classifies a red quality run before another product edit", () => {
    const rows: {
      cause: ReturnType<typeof classifyQualityCause>;
      detail: string;
      rerun: "success" | "failure" | null;
      trunk: "success" | "failure" | null;
      commandMatchesWorkflow: boolean | null;
    }[] = [
      { cause: "flake", detail: "quality failure", rerun: "success", trunk: "success", commandMatchesWorkflow: true },
      { cause: "trunk", detail: "quality failure", rerun: "failure", trunk: "failure", commandMatchesWorkflow: true },
      { cause: "environment", detail: "quality failure", rerun: "failure", trunk: "success", commandMatchesWorkflow: false },
      { cause: "contract", detail: "api-types drift", rerun: null, trunk: null, commandMatchesWorkflow: null },
      { cause: "change", detail: "npm test exited 1", rerun: null, trunk: "success", commandMatchesWorkflow: true },
    ];
    for (const row of rows) {
      assert.equal(
        classifyQualityCause({
          detail: row.detail,
          rerun: row.rerun ? { state: row.rerun, detail: row.detail } : null,
          trunk: row.trunk ? { state: row.trunk, detail: row.detail } : null,
          commandMatchesWorkflow: row.commandMatchesWorkflow,
        }),
        row.cause,
      );
    }
  });

  it("does not patch the product branch when trunk is already red", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 5;
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    env.deps.qualityContext = async () => ({
      rerun: { state: "failure", detail: "quality failure" },
      trunk: { state: "failure", detail: "quality failure" },
      commandMatchesWorkflow: true,
    });
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.doesNotMatch(result.detail, /procedure owner was edited/i);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "owner-heal"), true);
    assert.equal(starts, 3);
    assert.equal(env.merged(), false);
  });

  it("does not adopt a commit that repeats the previous hypothesis", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 2;
    env.deps.sleep = async () => {};
    env.deps.forge.quality = async () => ({ state: "success", detail: "quality is green" });
    let lookups = 0;
    let publishedHead = "abc";
    env.deps.forge.mergeability = async () => ({ state: "conflict", headSha: publishedHead });
    env.deps.lookupHead = (_url, branch) => {
      if (branch === "main") return "trunk";
      lookups += 1;
      publishedHead = `sha-${lookups}`;
      return publishedHead;
    };
    let joins = 0;
    let lastPrompt = "";
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      lastPrompt = input.prompt;
      return start(input);
    };
    env.deps.worker.join = async () => {
      joins += 1;
      if (lastPrompt.startsWith("A required step returned no.")) return { status: "finished", text: "**Heal:** wait" };
      return {
        status: "finished",
        branch: "delivery/api-1",
        head: "abc",
        text: joins <= 2 ? BUILDABLE : "**Hypothesis:** retry the suite",
      };
    };
    const heads: string[] = [];
    const quality = env.deps.forge.quality.bind(env.deps.forge);
    env.deps.forge.quality = async (input) => {
      if (input.headSha.startsWith("sha-")) heads.push(`${input.headSha}`);
      return quality(input);
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.notEqual(env.deps.pageControl?.stop, true);
    assert(env.comments.some((body) => /Repeated hypothesis is not a fix/.test(body)), JSON.stringify({ result, joins, lookups, comments: env.comments }));
    assert.equal(lookups, 1, "The repeated hypothesis must not look up or adopt another commit");
    assert.equal(env.merged(), false);
  });

  it("refuses a packet whose symbols do not resolve", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, symbolsCommand: "node scripts/code-graph.mjs --check" };
    env.deps.runPackCommand = () => ({ status: 1, stdout: "" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "symbols");
    assert.equal(env.merged(), false);
    assert.equal(env.comments.some((body) => body.includes("BUILD_PACKET")), false);
  });

  it("appends the journey command token and does not require the author to write it", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const env = harness(BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded"));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: `**Journey proof:** \`${url}\`` });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("rejects journey proof whose repo is not in the pack", async () => {
    const env = harness(BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded"));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({
      status: 0,
      stdout: JSON.stringify([{ repo: "nope", path: "e2e/signup.spec.ts", sha: "trunk" }]),
    });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.match(result.detail, /unknown repo nope/);
    assert.equal(heals, 1);
    assert.notEqual(env.state(), pack.status.complete);
    assert.equal(deliveryExitCode(result), 0);
  });

  it("opens one heal and exits non-zero when proof is missing after land", async () => {
    const env = harness(BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded"));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "[]" });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(deliveryExitCode(result), 0);
    assert.notEqual(env.state(), pack.status.complete);
    const again = await runTicket(env.deps, ticket());
    assert.equal(again.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(env.merged(), true);
  });

  it("does not treat a test/e2e path from task text as a missing proof", async () => {
    const ground = [
      BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded"),
      "See api/test/e2e/absent.spec.ts in the notes.",
      "**Journey proof:** `api/test/e2e/absent.spec.ts`",
    ].join("\n");
    const env = harness(ground);
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs", journeySpec: "test/e2e" };
    const checked: string[] = [];
    env.deps.journeyFileAt = ({ path, ref }) => {
      checked.push(`${ref}:${path}`);
      return path === "test/e2e/signup.spec.ts" && ref === "trunk";
    };
    env.deps.runPackCommand = () => ({
      status: 0,
      stdout: JSON.stringify([{ repo: "api", path: "test/e2e/signup.spec.ts", sha: "trunk" }]),
    });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.equal(heals, 0);
    assert.equal(checked.includes("trunk:test/e2e/signup.spec.ts"), true);
  });

  it("counts a landed journey-spec route test when task text names another path", async () => {
    const root = mkdtempSync(join(tmpdir(), "journey-landed-"));
    const dir = join(root, "api");
    mkdirSync(join(dir, "test/e2e"), { recursive: true });
    const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    spawnSync("git", ["init", dir], { encoding: "utf8" });
    git("config", "user.email", "dev@example.test");
    git("config", "user.name", "Dev");
    writeFileSync(join(dir, "test/e2e/onboarding_package_summaries_test.dart"), "const dir = 'api-1-package';\n");
    git("add", ".");
    const committed = git("commit", "-m", "route");
    assert.equal(committed.status, 0, committed.stderr);
    git("branch", "-M", "main");
    const sha = git("rev-parse", "HEAD").stdout.trim();
    const missing = "**Journey proof:** `api/integration_test/onboarding_network_package_copy_test.dart`";
    const ground = [
      BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded"),
      missing,
    ].join("\n");
    const env = harness(ground);
    env.deps.cwd = root;
    env.deps.pack = {
      ...pack,
      journeyCommand: "node scripts/journey-proof.mjs",
      journeySpec: "{e2e,integration_test,journey,test/e2e}/**",
    };
    env.deps.forge.squashMerge = async () => sha;
    env.deps.runPackCommand = () => ({ status: 0, stdout: `${missing}\n` });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    try {
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "landed");
      assert.equal(heals, 0);
      assert.equal(env.state(), pack.status.complete);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists the validated proof receipt before the completion status", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const env = harness(BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded"));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: `**Journey proof:** \`${url}\`` });
    env.deps.lookupHead = () => "trunk";
    const order: string[] = [];
    const writeState = env.deps.tracker.stateStore.writeDeliveryState.bind(env.deps.tracker.stateStore);
    const setState = env.deps.tracker.setState.bind(env.deps.tracker);
    env.deps.tracker.stateStore.writeDeliveryState = async (id, value) => {
      if (value.markers.some((marker) => marker.kind === "proof-receipt")) order.push("proof");
      await writeState(id, value);
    };
    env.deps.tracker.setState = async (id, next, revision) => {
      order.push(`state:${next}`);
      await setState(id, next, revision);
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    const proof = env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "";
    assert.equal(proof.includes(url), true);
    assert.match(proof, /"sha":"trunk","url":"https:\/\/github\.com\/acme\/api\/pull\/4"/);
    assert.ok(order.indexOf("proof") >= 0);
    assert.ok(order.indexOf("proof") < order.indexOf(`state:${pack.status.complete}`));
    const again = await runTicket(env.deps, ticket());
    assert.equal(again.outcome, "landed");
    assert.equal(env.deliveryState().markers.filter((marker) => marker.kind === "proof-receipt").length, 1);
  });

  it("heals when a recorded proof attempt gets no proof from the journey command", async () => {
    const ground = BUILDABLE.replace("**Journey evidence:** not-applicable", "**Journey evidence:** recorded");
    const env = harness(ground);
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "no token\n" });
    const prompts: string[] = [];
    env.deps.ownerHeal = async ({ prompt }) => {
      prompts.push(prompt);
      return "**Heal:** wait";
    };
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [{
        kind: "proof-receipt",
        body: JSON.stringify({
          schemaVersion: 2,
          criteriaRevision: ticket().criteriaRevision,
          landed: [{ repo: "api", sha: "trunk" }],
          pullRequests: [],
          attempted: true,
          validated: false,
          receipt: "receipt-ref",
        }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /Recorded journey proof did not parse/);
    assert.equal(env.state(), "Todo");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /Command output: no token/);
    assert.match(prompts[0] ?? "", /Receipt reference: receipt-ref/);

    const quiet = harness(ground);
    quiet.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    quiet.deps.runPackCommand = () => ({ status: 0, stdout: "" });
    let heals = 0;
    quiet.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const skipped = await runTicket(quiet.deps, ticket());
    assert.equal(skipped.outcome, "land-blocked");
    assert.equal(needsNextPage([skipped]), true);
    assert.equal(heals, 1);
  });

  it("does not accept an api unit spec as journey proof", async () => {
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      "**Journey evidence:** recorded\n**Journey proof:** `api/test/pay.spec.ts`",
    );
    const env = harness(ground);
    env.deps.journeyFileAt = () => true;
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(result.detail, "recorded proof missing");
    assert.equal(env.state(), "Todo");
    assert.equal(needsNextPage([result]), true);
  });

  it("keeps healing a missing proof after earlier attempts", async () => {
    const ground = BUILDABLE.replace(
      "**Journey evidence:** not-applicable",
      "**Journey evidence:** recorded\n**Journey proof:** `api/test/pay.spec.ts`",
    );
    const env = harness(ground);
    env.deps.journeyFileAt = () => true;
    const marker = {
      kind: "owner-heal",
      body: JSON.stringify({ key: "heal:journey:missing", type: "other", reason: "missing" }),
      createdAt: new Date(0).toISOString(),
    };
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [marker, marker, marker],
    });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.state(), "Todo");
  });

  it("heals an already-shipped blocked ticket whose commit does not name the ticket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cited-trunk-"));
    const repo = join(dir, "api");
    mkdirSync(repo);
    const git = (args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git(["init", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    writeFileSync(join(repo, "note.txt"), "shipped\n");
    git(["add", "note.txt"]);
    git(["commit", "-m", "Treat a blank optional request field as absent"]);
    const sha = git(["rev-parse", "HEAD"]).stdout.trim();
    const ground = [
      "**Verdict:** ALREADY SHIPPED",
      "**Repos:** `api`",
      "**Outside grant:** none",
      "**Journey evidence:** blocked",
      `The landed commit is \`${sha.slice(0, 7)}\`.`,
    ].join("\n");
    const env = harness(ground);
    env.deps.cwd = dir;
    env.deps.lookupHead = () => sha;
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    rmSync(dir, { recursive: true, force: true });
    assert.equal(result.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(env.state(), "Todo");
  });

  it("heals an already-shipped blocked ticket and does not start a second walk", async () => {
    const ground = [
      "**Verdict:** ALREADY SHIPPED",
      "**Repos:** `api`",
      "**Outside grant:** none",
      "**Journey evidence:** blocked",
      "**Prior request:** none",
    ].join("\n");
    const env = harness(ground);
    env.deps.ticketOnTrunk = () => "shipped";
    env.deps.lookupHead = () => "shipped";
    const prompts: string[] = [];
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return { runId: `run-${prompts.length}` };
    };
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.state(), "Todo");
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0] ?? "", /Open the running build/);
    assert.equal(heals, 1);
  });

  it("completes an already-shipped ticket that has no build acceptance matrix", async () => {
    const env = harness([
      "**Verdict:** ALREADY SHIPPED",
      "**Repos:** `api`",
      "**Outside grant:** none",
      "**Journey evidence:** not-applicable",
      "**Prior request:** none",
    ].join("\n"));
    env.deps.ticketOnTrunk = () => "shipped";
    env.deps.lookupHead = () => "shipped";
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(result.detail, "already on trunk");
    assert.equal(env.state(), "Dev Complete");
  });

  it("recognizes shipped work that only the remote trunk has", async () => {
    const root = mkdtempSync(join(tmpdir(), "dl-stale-trunk-"));
    const git = (dir: string, ...args: string[]) => {
      const run = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
    };
    const remote = join(root, "remote.git");
    const seed = join(root, "seed");
    git(root, "init", "--bare", "-b", "main", remote);
    git(root, "clone", remote, seed);
    git(seed, "commit", "--allow-empty", "-m", "base");
    git(seed, "push", "origin", "HEAD:main");
    git(root, "clone", remote, join(root, "api"));
    git(seed, "commit", "--allow-empty", "-m", "API-1 shipped");
    git(seed, "push", "origin", "HEAD:main");
    const env = harness([
      "**Verdict:** ALREADY SHIPPED",
      "**Repos:** `api`",
      "**Outside grant:** none",
      "**Journey evidence:** not-applicable",
      "**Prior request:** none",
    ].join("\n"));
    env.deps.cwd = root;
    env.deps.lookupHead = () => "shipped";
    const result = await runTicket(env.deps, ticket());
    rmSync(root, { recursive: true, force: true });
    assert.equal(result.outcome, "landed");
    assert.equal(result.detail, "already on trunk");
  });

  it("records route proof on an exact-SHA-verified delivery ref", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "delivery-stage",
      target: "opaque-target",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      refs: { api: ["canary-ref"] },
      verifyCommand: "verify",
    };
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs", promotionStages: [stage] };
    const sequence: string[] = [];
    env.deps.deployRefContains = ({ ref, sha }) => {
      assert.equal(sha, "abc");
      assert.equal(ref, "canary-ref");
      return true;
    };
    env.deps.journeyFileAt = ({ ref, path }) => {
      sequence.push(`file:${ref}`);
      return ref === "canary-ref" && path === "e2e/signup.spec.ts";
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify") return { status: 0, stdout: "**Journey proof:** `api/e2e/signup.spec.ts`" };
      sequence.push("verify");
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
        }),
      };
    };
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "**Journey evidence:** recorded"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.deepEqual(sequence, ["verify", "file:abc", "file:canary-ref"]);
    assert.deepEqual(env.deliveryState().stageReceipts[0]?.deployed, [{ repo: "api", sha: "abc" }]);
    const proof = JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "{}") as { landed: { repo: string; sha: string }[]; validated: boolean; receipt: string };
    assert.deepEqual(proof.landed, [{ repo: "api", sha: "abc" }]);
    assert.equal(proof.validated, true);
    assert.match(proof.receipt, /api\/e2e\/signup\.spec\.ts/);
  });

  it("counts a route test on another repo trunk when that repo is not in the landed rows", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "development";
    env.deps.pack = {
      ...pack,
      repos: [
        { name: "api", url: "https://github.com/acme/api", trunk: "development" },
        { name: "customer-web", url: "https://github.com/acme/customer-web", trunk: "development" },
      ],
      journeyCommand: "node scripts/journey-proof.mjs",
      journeySpec: "{e2e,integration_test,journey,test/e2e}/**",
    };
    env.deps.runPackCommand = () => ({
      status: 0,
      stdout: "**Journey proof:** `customer-web/test/e2e/storefront-calendar.spec.ts`\n",
    });
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "customer-web" && ref === "development" && path === "test/e2e/storefront-calendar.spec.ts";
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "**Journey evidence:** recorded"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
  });

  it("accepts a bare journey path on the repo named in that line when the command prints nothing", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "development";
    env.deps.pack = {
      ...pack,
      repos: [
        { name: "api", url: "https://github.com/acme/api", trunk: "development" },
        { name: "customer-web", url: "https://github.com/acme/customer-web", trunk: "development" },
      ],
      journeyCommand: "node scripts/journey-proof.mjs",
      journeySpec: "{e2e,integration_test,journey,test/e2e}/**",
    };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "" });
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "customer-web" && ref === "development" && path === "test/e2e/storefront-calendar.spec.ts";
    const ground = audit(
      "api",
      "**Journey evidence:** recorded\nProof is a route test on the landed customer-web commit at `test/e2e/storefront-calendar.spec.ts`.",
    );
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], ground);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
  });

  it("reuses recorded proof that already matches the completion target", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "main-tip";
    let runs = 0;
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => {
      runs += 1;
      return { status: 1, stdout: "" };
    };
    env.deps.journeyFileAt = ({ ref, path }) => ref === "main" && path === "e2e/signup.spec.ts";
    const ground = audit("api", "**Journey evidence:** recorded\n**Journey proof:** `api/e2e/signup.spec.ts`");
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], ground);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.equal(runs, 0);
  });

  it("reuses a validated proof receipt for its exact landed SHA and criteria", async () => {
    const url = "https://example.test/artifacts/signup.png";
    const env = harness(BUILDABLE);
    const ground = audit("api", `**Journey evidence:** recorded\n**Journey proof:** \`${url}\``);
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], ground);
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    const receipt = ground;
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [
        ...state.markers.filter((marker) => marker.kind !== "proof-receipt"),
        {
          kind: "proof-receipt",
          body: JSON.stringify({
            schemaVersion: 2,
            criteriaRevision: ticket().criteriaRevision,
            landed: [{ repo: "api", sha: "abc" }],
            pullRequests: [],
            attempted: false,
            validated: true,
            receipt,
          }),
          createdAt: new Date(0).toISOString(),
        },
      ],
    });
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    let verifierRuns = 0;
    env.deps.runPackCommand = () => {
      verifierRuns += 1;
      return { status: 1, stdout: "" };
    };
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: `run-${starts}` };
    };

    const result = await runTicket(env.deps, ticket());

    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.equal(verifierRuns, 0);
    assert.equal(starts, 0);
    const proof = JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "{}") as { criteriaRevision: string; landed: { repo: string; sha: string }[]; validated: boolean };
    assert.equal(proof.criteriaRevision, ticket().criteriaRevision);
    assert.deepEqual(proof.landed, [{ repo: "api", sha: "abc" }]);
    assert.equal(proof.validated, true);
  });

  it("reads the route test on the landed commit when the journey command prints nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "journey-land-"));
    try {
      const repo = join(root, "api");
      mkdirSync(join(repo, "test/e2e"), { recursive: true });
      writeFileSync(join(repo, "test/e2e/orders.spec.ts"), "describe('API-1 orders', () => {});\n");
      writeFileSync(join(repo, "test/pay.spec.ts"), "describe('API-1 unit', () => {});\n");
      const git = (args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: repo,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        assert.equal(result.status, 0, result.stderr);
      };
      git(["init"]);
      git(["add", "."]);
      git(["commit", "-m", "orders journey"]);
      const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
      const env = harness(BUILDABLE);
      env.deps.cwd = root;
      env.deps.lookupHead = () => sha;
      env.deps.pack = {
        ...pack,
        journeyCommand: "node scripts/journey-proof.mjs",
        journeySpec: "{e2e,integration_test,journey,test/e2e}/**",
      };
      env.deps.runPackCommand = () => ({ status: 0, stdout: "" });
      let heals = 0;
      env.deps.ownerHeal = async () => {
        heals += 1;
        return "**Heal:** wait";
      };
      await seedLandResume(env, false, [{ repo: "api", sha }], audit("api", "**Journey evidence:** recorded"));
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "landed");
      assert.equal(env.state(), pack.status.complete);
      assert.equal(heals, 0);
      const proof = env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "";
      assert.match(proof, /api\/test\/e2e\/orders\.spec\.ts/);
      assert.equal(proof.includes("test/pay.spec.ts"), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the journey command when it prints no token", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "main-tip";
    env.deps.pack = {
      ...pack,
      journeyCommand: "node scripts/journey-proof.mjs",
      journeySpec: "{e2e,integration_test,journey}/**",
    };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "no token\n" });
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "**Journey evidence:** recorded"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.state(), "Todo");
    const note = env.comments.find((body) => body.includes("Journey command"));
    assert.ok(note);
    assert.match(note, /API-1/);
    assert.match(note, /node scripts\/journey-proof\.mjs/);
    assert.match(note, /\{e2e,integration_test,journey\}\/\*\*/);
  });

  it("asks the owner to heal when a saved receipt still does not parse", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "abc";
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "" });
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "**Journey evidence:** recorded"));
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [
        ...state.markers.filter((marker) => marker.kind !== "proof-receipt" && marker.kind !== "landed-commits"),
        { kind: "landed-commits", body: JSON.stringify([{ repo: "api", sha: "abc" }]), createdAt: new Date(0).toISOString() },
        {
          kind: "proof-receipt",
          body: JSON.stringify({
            schemaVersion: 2,
            criteriaRevision: ticket().criteriaRevision,
            landed: [{ repo: "api", sha: "abc" }],
            pullRequests: [],
            attempted: true,
            validated: false,
            receipt: "```text\n`https://example.test/dl/walk.webm`\n```",
          }),
          createdAt: new Date(0).toISOString(),
        },
      ],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /Recorded journey proof did not parse/);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "owner-heal"), true);
  });

  it("advances a v2 resume after recording journey proof once", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "trunk";
    env.deps.journeyFileAt = ({ path }) => path === "e2e/signup.spec.ts";
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "**Journey proof:** `api/e2e/signup.spec.ts`" });
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }], audit("api", "**Journey evidence:** recorded"));
    const first = await runTicket(env.deps, ticket());
    assert.equal(first.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    const proof = env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "";
    assert.match(proof, /api\/e2e\/signup\.spec\.ts/);
    env.deps.runPackCommand = () => ({ status: 1, stdout: "" });
    const again = await runTicket(env.deps, ticket({ stateName: pack.status.complete }));
    assert.equal(again.outcome, "landed");
    assert.equal(env.deliveryState().markers.filter((marker) => marker.kind === "proof-receipt").length, 1);
  });


  it("requests the install owner without claiming an edit when that owner waits", async () => {
    const env = harness(BUILDABLE);
    const prompts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return start(input);
    };
    env.deps.qualityContext = async () => ({
      rerun: { state: "failure", detail: "quality failure" },
      trunk: { state: "success", detail: "quality success" },
      commandMatchesWorkflow: false,
    });
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.doesNotMatch(result.detail, /procedure owner was edited/);
    assert.notEqual(env.deps.pageControl?.stop, true);
    const heals = prompts.filter((prompt) => prompt.includes("Fix that owner"));
    assert.equal(heals.length, 1);
    assert.match(heals[0], /owner of the behavior/);
    assert.equal(prompts.some((prompt) => prompt.includes("Checkout")), false);
    assert.equal(env.merged(), false);
  });

  it("retains the lease when an owner-heal worker is still running", async () => {
    const env = harness(BUILDABLE);
    env.deps.qualityContext = async () => ({
      rerun: { state: "failure", detail: "quality failure" },
      trunk: { state: "success", detail: "quality success" },
      commandMatchesWorkflow: false,
    });
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    const start = env.deps.worker.start.bind(env.deps.worker);
    const join = env.deps.worker.join.bind(env.deps.worker);
    env.deps.worker.start = async (input) => input.phase === "owner-heal" ? { runId: "heal-1" } : start(input);
    env.deps.worker.join = async (id) => id === "heal-1" ? { status: "running", text: "" } : join(id);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-uncertain", result.detail);
    const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
    assert.equal(JSON.parse(lease?.body ?? "{}").workerRunId, "heal-1");
  });

  it("requests the runner owner without claiming an edit when that owner waits", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 0;
    const prompts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return start(input);
    };
    env.deps.forge.mergeability = async () => ({ state: "conflict", headSha: "abc" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.notEqual(env.deps.pageControl?.stop, true);
    const heals = prompts.filter((prompt) => prompt.includes("Fix that owner"));
    assert.equal(heals.length, 1);
    assert.match(heals[0], /package that executes this loop/);
    assert.equal(env.merged(), false);
  });

  it("heals a red quality check again after earlier attempts", async () => {
    const env = harness(BUILDABLE);
    const prompts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return start(input);
    };
    env.deps.pack = { ...pack, heal: { caps: { "quality-red": 0 } } };
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    const result = await runTicket(env.deps, ticket({ labels: ["heal-exhausted", "quality-red"] }));
    assert.equal(result.outcome, "land-blocked");
    assert.equal(needsNextPage([result]), true);
    assert.equal(prompts.filter((prompt) => prompt.includes("Fix that owner")).length, 1);
  });

  it("keeps the stage command error in the failure", () => {
    assert.equal(
      stageCommandFailure("promote", 1, "\napi development does not contain abc\n"),
      "promote exited 1: api development does not contain abc",
    );
  });

  it("lands an open pull request when another repo is already merged", async () => {
    const env = harness(BUILDABLE);
    const board = surfaceBoard(env);
    const events: string[] = [];
    board.watch(events);
    let behind = true;
    env.deps.forge.mergeability = async (input) => {
      if (input.number === 2 && behind) {
        behind = false;
        return { state: "behind", headSha: OPEN_SHA };
      }
      return { state: "clean", headSha: OPEN_SHA };
    };
    env.deps.forge.updateBranch = async () => {
      events.push("update");
    };
    env.deps.forge.squashMerge = async () => {
      events.push("merge");
      return MERGED_SHA;
    };
    env.deps.forge.listPullRequests = async (input) =>
      input.repoUrl.endsWith("/api")
        ? [listedPull({ number: 1, branch: input.head, base: input.base, state: "merged" })]
        : [listedPull({ number: 2, branch: input.head, base: input.base, state: "open", headSha: OPEN_SHA })];
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    const engine: string[] = [];
    env.deps.engineLog = (line) => engine.push(line);
    await seedWorkOrder(env, audit("api, mobile"));
    const result = await runTicket(
      env.deps,
      ticket({ comments: [{ body: audit("api, mobile") }] }),
    );
    assert.equal(result.outcome, "landed");
    assert.equal(starts, 0);
    assert.deepEqual(events, ["update", "merge", "state:Dev Complete"]);
    assert.ok(engine.includes("[delivery-loop] land ok"));
    assert.equal(engine.some((line) => line === "[delivery-loop] promote ok"), false);
    assert.equal(env.state(), pack.status.complete);
  });

  it("does not merge a ready pull request while another open surface is not ready", async () => {
    const env = harness(BUILDABLE);
    const api = { name: "api", url: "https://github.com/acme/api", trunk: "main" };
    const web = { name: "web", url: "https://github.com/acme/web", trunk: "main" };
    const mobile = { name: "mobile", url: "https://github.com/acme/mobile", trunk: "main" };
    env.deps.pack = {
      ...pack,
      repos: [api, web, mobile],
      branchTemplate: "cursor/{issue}-{repo}",
    };
    env.deps.sleep = async () => {};
    let merges = 0;
    env.deps.forge.squashMerge = async () => {
      merges += 1;
      return "c".repeat(40);
    };
    env.deps.forge.listPullRequests = async (input) => {
      if (input.repoUrl.endsWith("/api")) {
        return [listedPull({ number: 1, branch: input.head, base: input.base, state: "merged" })];
      }
      return [
        listedPull({
          number: input.repoUrl.endsWith("/web") ? 2 : 3,
          branch: input.head,
          base: input.base,
          state: "open",
          headSha: OPEN_SHA,
        }),
      ];
    };
    env.deps.forge.quality = async (input) => {
      if (input.repoUrl.endsWith("/mobile")) throw new Error("mobile quality unread");
      return { state: "success", detail: "quality success" };
    };
    env.deps.forge.mergeability = async () => ({ state: "clean", headSha: OPEN_SHA });
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    await seedWorkOrder(env, audit("api, web, mobile"));
    const result = await runTicket(
      env.deps,
      ticket({ comments: [{ body: audit("api, web, mobile") }] }),
    );
    assert.equal(merges, 0);
    assert.equal(starts, 0);
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /mobile quality unread/);
  });

  it("leaves a named repo that still has its own commits on the ground path", async () => {
    const env = harness("**Verdict:** NEEDS DIAGNOSIS");
    surfaceBoard(env);
    env.deps.forge.compare = async () => "ahead";
    env.deps.forge.listPullRequests = async (input) =>
      input.repoUrl.endsWith("/api")
        ? [listedPull({ number: 1, branch: input.head, base: input.base, state: "merged" })]
        : [];
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    await seedWorkOrder(env, audit("api, mobile"));
    const result = await runTicket(
      env.deps,
      ticket({ comments: [{ body: audit("api, mobile") }] }),
    );
    assert.equal(result.outcome, "verdict");
    assert.equal(starts, 1);
    assert.equal(env.state(), "Todo");
  });

  it("requires current delivery receipts before invoking a ship stage", async () => {
    const env = harness(BUILDABLE);
    const deliverStage: PromotionStage = {
      id: "delivery-stage",
      target: "dev",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [deliverStage],
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const shipStage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = { ...env.deps.pack, promotionStages: [deliverStage, shipStage] };
    const state = env.deliveryState();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      stageReceipts: state.stageReceipts.map((receipt) => ({ ...receipt, criteriaRevision: "stale" })),
    });
    let commands = 0;
    env.deps.runPackCommand = () => {
      commands += 1;
      return { status: 0, stdout: "" };
    };
    await assert.rejects(() => ship(env.deps, "API-1"), /current passed receipt/);
    assert.equal(commands, 0);
  });

  it("uses continueCommand for the active ship stage and writes shipped after every receipt passes", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      continueCommand: "continue",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [...state.markers, {
        kind: "active-promotion-stage",
        body: JSON.stringify({ stages: [{ stageId: stage.id, target: stage.target, authorization: "ship", criteriaRevision: ticket().criteriaRevision }] }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const events: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      events.push(command);
      return command === "verify"
        ? { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) }
        : { status: 0, stdout: "" };
    };
    const result = await ship(env.deps, "API-1", "continue");
    assert.equal(result.exitCode, 0);
    assert.equal(result.parked, false);
    assert.deepEqual(events, ["continue", "verify"]);
    assert.equal(env.state(), "Shipped");
    assert.deepEqual(env.statusRevisions, [ticket().criteriaRevision, ticket().criteriaRevision]);
  });

  it("does not write shipped for a parked stage even when parkSuccess is true", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "approval",
      target: "approval-gate",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: true,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return "**Heal:** wait";
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
          outcome: "parked",
          reason: "awaiting separate authority",
        }),
      };
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.equal(result.parked, true);
    assert.equal(heals, 0);
    assert.equal(env.state(), "Delivery Complete");
    assert.equal(env.deliveryState().stageReceipts[0]?.outcome, "parked");
    assert.deepEqual(env.statusRevisions, [ticket().criteriaRevision]);
    stage.parkSuccess = false;
    const notSuccessful = await ship(env.deps, "API-1");
    assert.equal(notSuccessful.exitCode, 2);
    assert.equal(notSuccessful.parked, true);
    assert.equal(env.state(), "Delivery Complete");
  });
  it("does not promote or continue an unapproved ticket from ship, continue, or sweep", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      continueCommand: "continue",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: false,
      approval: { source: "label", label: "approved" },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const landed = env.deliveryState();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...landed,
      markers: [...landed.markers, {
        kind: "ship-retry",
        body: JSON.stringify({ ticket: "API-1", stage: "publish", reason: "later", notBefore: new Date(0).toISOString(), outcome: "waiting" }),
        createdAt: new Date(0).toISOString(),
      }, {
        kind: "active-promotion-stage",
        body: JSON.stringify({ stages: [{ stageId: "publish", target: "artifact-zone", authorization: "ship", criteriaRevision: ticket().criteriaRevision }] }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    env.deps.tracker.get = async (id) => ticket({ identifier: id, stateName: "Delivery Complete", labels: [] });
    let promoted = 0;
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      promoted += 1;
      return { status: 0, stdout: "" };
    };
    for (const run of [() => ship(env.deps, "API-1"), () => ship(env.deps, "API-1", "continue"), () => shipSweep(env.deps)]) {
      const result = await run();
      assert.equal(result.exitCode, 1);
      assert.match(result.lines.join("\n"), /approval-missing/);
    }
    assert.equal(promoted, 0);
  });

  it("blocks the release when a carried ticket is unapproved", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      continueCommand: "continue",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: false,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const states = new Map<string, DeliveryState>();
    const landed = env.deliveryState();
    states.set("API-1", {
      ...landed,
      markers: [...landed.markers, {
        kind: "active-promotion-stage",
        body: JSON.stringify({ stages: [{ stageId: "publish", target: "artifact-zone", authorization: "ship", criteriaRevision: ticket().criteriaRevision }] }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    states.set("API-2", {
      ...landed,
      markers: [...landed.markers, {
        kind: "ship-retry",
        body: JSON.stringify({ ticket: "API-2", stage: "publish", reason: "later", notBefore: new Date(0).toISOString(), outcome: "waiting" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    env.deps.tracker.stateStore.readDeliveryState = async (id) => states.get(id) ?? { schemaVersion: 2, markers: [], stageReceipts: [] };
    env.deps.tracker.stateStore.writeDeliveryState = async (id, next) => { states.set(id, next); };
    env.deps.tracker.listIntake = async () => [
      ticket({ identifier: "API-1", stateName: "Delivery Complete" }),
      ticket({ identifier: "API-2", stateName: "Delivery Complete" }),
    ];
    env.deps.tracker.get = async (id) => ticket({ identifier: id, stateName: "Delivery Complete" });
    let promoted = 0;
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const planned = shipPlan(stdin, ["API-1", "API-2"]);
      if (planned) return planned;
      promoted += 1;
      return { status: 0, stdout: "" };
    };
    for (const run of [() => ship(env.deps, "API-1"), () => ship(env.deps, "API-1", "continue"), () => shipSweep(env.deps)]) {
      const result = await run();
      assert.equal(result.exitCode, 1);
      assert.match(result.lines.join("\n"), /API-2 BLOCKED approval-missing/);
    }
    assert.equal(promoted, 0);
  });

  it("approves only the tickets named on the command", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: false,
      approval: { source: "selection" },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    env.deps.tracker.get = async (id) => ticket({ identifier: id, stateName: "Delivery Complete" });
    let promoted = 0;
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const planned = shipPlan(stdin, ["API-1", "API-2"]);
      if (planned) return planned;
      promoted += 1;
      return { status: 0, stdout: "" };
    };
    const blocked = await ship(env.deps, "API-1");
    assert.equal(blocked.exitCode, 1);
    assert.match(blocked.lines.join("\n"), /API-2 BLOCKED approval-missing/);
    assert.equal(promoted, 0);
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string; stageId: string; target?: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[]; selection?: string[] };
      assert.deepEqual(input.selection, ["*"]);
      const planned = shipPlan(stdin, ["API-1", "API-2"]);
      if (planned) return planned;
      if (command === "verify") {
        return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target ?? "", criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
      }
      return { status: 0, stdout: "" };
    };
    const whole = await ship(env.deps, "API-1", "ship", { mode: "all" });
    assert.equal(whole.exitCode, 0);
  });

  it("records a waiting marker and lets the next ship sweep run a fresh ship", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    let sleeps = 0;
    let promotes = 0;
    env.deps.sleep = async () => { sleeps += 1; };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command === "promote") {
        promotes += 1;
        if (promotes === 1) return { status: 0, stdout: JSON.stringify({ outcome: "waiting", reason: "registry" }) };
        return { status: 0, stdout: "" };
      }
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
        }),
      };
    };
    const first = await ship(env.deps, "API-1");
    assert.equal(first.exitCode, 0);
    assert.equal(first.shipped, false);
    assert.equal(sleeps, 0);
    assert.equal(promotes, 1);
    const marker = JSON.parse(env.deliveryState().markers.find((item) => item.kind === "ship-retry")?.body ?? "{}") as {
      ticket: string;
      stage: string;
      reason: string;
      notBefore: string;
    };
    assert.equal(marker.ticket, "API-1");
    assert.equal(marker.stage, "publish");
    assert.equal(marker.reason, "registry");
    assert.equal(Number.isFinite(Date.parse(marker.notBefore)), true);
    const second = await shipSweep(env.deps);
    assert.equal(second.exitCode, 0);
    assert.equal(promotes, 2);
    assert.equal(sleeps, 0);
    assert.equal(env.state(), "Shipped");
  });

  it("opens one heal for broken and none for parked, waiting, needs-step, or transient", async () => {
    async function ready(outcome: string) {
      const env = harness(BUILDABLE);
      const stage: PromotionStage = {
        id: "publish",
        target: "artifact-zone",
        authorization: "ship",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
        parkSuccess: true,
        writeStatus: false,
        approval: { source: "list", issues: ["API-1"] },
      };
      env.deps.pack = {
        ...pack,
        status: { ...pack.status, complete: "Delivery Complete" },
        promotionStages: [stage],
      };
      assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
      let heals = 0;
      let promotes = 0;
      env.deps.sleep = async () => {};
      env.deps.ownerHeal = async () => {
        heals += 1;
        return "**Heal:** wait";
      };
      env.deps.runPackCommand = (command, _cwd, stdin) => {
        const planned = shipPlan(stdin);
        if (planned) return planned;
        if (command === "promote") {
          promotes += 1;
          if (outcome === "transient" && promotes === 1) {
            return { status: 0, stdout: JSON.stringify({ outcome: "transient", reason: "rate limit" }) };
          }
          if (outcome !== "transient") return { status: 0, stdout: JSON.stringify({ outcome, reason: `${outcome} reason`, step: "publish" }) };
          return { status: 0, stdout: "" };
        }
        const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
        return {
          status: 0,
          stdout: receiptFor({
            stageId: input.stageId,
            target: input.target,
            criteriaRevision: input.criteriaRevision ?? "",
            deployed: input.landedShas ?? [],
          }),
        };
      };
      return { env, heals: () => heals, promotes: () => promotes };
    }
    const broken = await ready("broken");
    const brokenResult = await ship(broken.env.deps, "API-1");
    assert.equal(broken.heals(), 1);
    assert.equal(broken.promotes(), 1);
    assert.equal(brokenResult.exitCode, 0);
    const brokenMarker = JSON.parse(broken.env.deliveryState().markers.find((item) => item.kind === "ship-retry")?.body ?? "{}") as { outcome: string };
    assert.equal(brokenMarker.outcome, "broken");
    const unlocked = await ready("broken");
    let workerStarts = 0;
    unlocked.env.deps.ownerHeal = undefined;
    unlocked.env.deps.worker.contractFor = () => ({ lease: "atomic", publication: "worker", scope: "test" });
    unlocked.env.deps.worker.start = async () => { workerStarts++; return { runId: "unsafe" }; };
    unlocked.env.deps.withTicketLock = async (_identifier, callback) => callback();
    await assert.rejects(ship(unlocked.env.deps, "API-1"), /active atomic ticket lock/);
    assert.equal(workerStarts, 0);
    for (const outcome of ["parked", "waiting", "needs-step", "transient"]) {
      const run = await ready(outcome);
      await ship(run.env.deps, "API-1");
      assert.equal(run.heals(), 0, outcome);
    }
  });

  it("retakes a ship lock for the same run, waits when another run holds it, and takes an expired lock", async () => {
    const previousRun = process.env.DELIVERY_LOOP_RUN_ID;
    const previousGithub = process.env.GITHUB_RUN_ID;
    const now = Date.parse("2026-06-01T00:00:00.000Z");
    async function ready() {
      const env = harness(BUILDABLE);
      const stage: PromotionStage = {
        id: "publish",
        target: "artifact-zone",
        authorization: "ship",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
        parkSuccess: false,
        writeStatus: false,
        approval: { source: "list", issues: ["API-1"] },
      };
      env.deps.pack = {
        ...pack,
        runner: "gha",
        status: { ...pack.status, complete: "Delivery Complete" },
        promotionStages: [stage],
      };
      env.deps.nowMs = now;
      assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
      let commands = 0;
      let sleeps = 0;
      env.deps.sleep = async () => { sleeps += 1; };
      env.deps.runPackCommand = (command, _cwd, stdin) => {
        const planned = shipPlan(stdin);
        if (planned) {
          commands += 1;
          return planned;
        }
        commands += 1;
        if (command !== "verify") return { status: 0, stdout: "" };
        const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
        return {
          status: 0,
          stdout: receiptFor({
            stageId: input.stageId,
            target: input.target,
            criteriaRevision: input.criteriaRevision ?? "",
            deployed: input.landedShas ?? [],
          }),
        };
      };
      return { env, commands: () => commands, sleeps: () => sleeps };
    }
    async function hold(env: ReturnType<typeof harness>, runId: string, expiresAt: string) {
      const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
      await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
        ...state,
        markers: [
          ...state.markers.filter((marker) => marker.kind !== "ship-lock"),
          { kind: "ship-lock", body: JSON.stringify({ runId, expiresAt }), createdAt: new Date(now).toISOString() },
        ],
      });
    }
    try {
      process.env.DELIVERY_LOOP_RUN_ID = "run-a";
      const same = await ready();
      await hold(same.env, "run-a", new Date(now + 60_000).toISOString());
      const retaken = await ship(same.env.deps, "API-1");
      assert.equal(retaken.exitCode, 0);
      assert.ok(same.commands() > 0);
      const sameLock = JSON.parse(same.env.deliveryState().markers.find((item) => item.kind === "ship-lock")?.body ?? "{}") as { runId: string; expiresAt: string };
      assert.equal(sameLock.runId, "run-a");
      assert.ok(Date.parse(sameLock.expiresAt) > now + 60_000);

      process.env.DELIVERY_LOOP_RUN_ID = "run-b";
      const other = await ready();
      await hold(other.env, "run-a", new Date(now + 60 * 60 * 1000).toISOString());
      const held = await ship(other.env.deps, "API-1");
      assert.equal(held.exitCode, 0);
      assert.match(held.lines.join("\n"), /waiting/);
      assert.equal(other.commands(), 0);
      assert.equal(other.sleeps(), 0);

      const expired = await ready();
      await hold(expired.env, "run-a", new Date(now - 1).toISOString());
      const taken = await ship(expired.env.deps, "API-1");
      assert.equal(taken.exitCode, 0);
      assert.ok(expired.commands() > 0);
      const takenLock = JSON.parse(expired.env.deliveryState().markers.find((item) => item.kind === "ship-lock")?.body ?? "{}") as { runId: string };
      assert.equal(takenLock.runId, "run-b");

      delete process.env.DELIVERY_LOOP_RUN_ID;
      process.env.DELIVERY_LOOP_RUN_ID = "4242";
      const gha = await ready();
      const fromGithub = await ship(gha.env.deps, "API-1");
      assert.equal(fromGithub.exitCode, 0);
      const ghaLock = JSON.parse(gha.env.deliveryState().markers.find((item) => item.kind === "ship-lock")?.body ?? "{}") as { runId: string };
      assert.equal(ghaLock.runId, "4242");
    } finally {
      if (previousRun === undefined) delete process.env.DELIVERY_LOOP_RUN_ID;
      else process.env.DELIVERY_LOOP_RUN_ID = previousRun;
      if (previousGithub === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previousGithub;
    }
  });

  it("does not sleep for 30 seconds in the ship path", () => {
    const source = readFileSync(new URL("./loop.ts", import.meta.url), "utf8");
    assert.equal(source.includes("sleep(30_000)"), false);
  });

  it("does not write shipped when every ship stage disables writeStatus", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "manual-record",
      target: "completion-record",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: false,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { intake: "Todo", complete: "Delivery Complete" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.equal(result.parked, false);
    assert.equal(env.state(), "Delivery Complete");
    assert.deepEqual(env.statusRevisions, [ticket().criteriaRevision]);
  });

  it("requires a plan call and blocks an unapproved carried ticket", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    let promoted = 0;
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin, []);
      if (planned) return { status: 0, stdout: "" };
      promoted += 1;
      return { status: 0, stdout: "" };
    };
    const missing = await ship(env.deps, "API-1");
    assert.equal(missing.exitCode, 1);
    assert.match(missing.lines.join("\n"), /ship plan is required/);
    assert.equal(promoted, 0);
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string };
      if (input.phase === "plan") {
        return { status: 0, stdout: JSON.stringify({ outcome: "waiting", reason: "prod deploy at abc is not green" }) };
      }
      promoted += 1;
      return { status: 0, stdout: "" };
    };
    const waiting = await ship(env.deps, "API-1");
    assert.equal(waiting.exitCode, 0);
    assert.match(waiting.lines.join("\n"), /waiting prod deploy at abc is not green/);
    assert.doesNotMatch(waiting.lines.join("\n"), /ship plan is required/);
    assert.equal(promoted, 0);
    env.deps.ownerHeal = async () => "**Heal:** wait";
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string };
      if (input.phase === "plan") {
        return { status: 1, stdout: JSON.stringify({ outcome: "broken", reason: "proof reader threw" }) };
      }
      return { status: 0, stdout: "" };
    };
    const edited = await ship(env.deps, "API-1");
    assert.equal(edited.exitCode, 0);
    assert.match(edited.lines.join("\n"), /RETRY proof reader threw/);
    env.deps.runPackCommand = (_command, _cwd, stdin) => {
      const planned = shipPlan(stdin, ["API-9"]);
      if (planned) return planned;
      promoted += 1;
      return { status: 0, stdout: "" };
    };
    const blocked = await ship(env.deps, "API-1");
    assert.equal(blocked.exitCode, 1);
    assert.match(blocked.lines.join("\n"), /API-9 BLOCKED approval-missing/);
    assert.equal(promoted, 0);
    assert.equal(env.state(), "Delivery Complete");
  });

  it("lists untracked commits in the summary and does not block on them", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin, ["API-1"], ["abc123"]);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.match(result.lines.join("\n"), /untracked abc123/);
    assert.equal(env.comments.some((body) => body.includes("abc123")), true);
    assert.equal(env.state(), "Shipped");
  });

  it("sends releaseSet on plan, promote, verify, and continue", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      continueCommand: "continue",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [stage],
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const seen: { phase?: string; command: string; target?: string; releaseSet?: Record<string, string> }[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const input = JSON.parse(stdin) as { phase?: string; target?: string; releaseSet?: Record<string, string>; stageId: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      seen.push({ phase: input.phase, command, target: input.target, releaseSet: input.releaseSet });
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command === "verify") {
        return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target ?? "", criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
      }
      return { status: 0, stdout: "" };
    };
    assert.equal((await ship(env.deps, "API-1")).exitCode, 0);
    const state = env.deliveryState();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      stageReceipts: [],
      markers: [...state.markers, {
        kind: "active-promotion-stage",
        body: JSON.stringify({ stages: [{ stageId: "publish", target: "artifact-zone", authorization: "ship", criteriaRevision: ticket().criteriaRevision }] }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    assert.equal((await ship(env.deps, "API-1", "continue")).exitCode, 0);
    const phases = seen.map((item) => item.phase ?? item.command);
    assert.deepEqual(phases, ["plan", "promote", "verify", "plan", "continue", "verify"]);
    for (const item of seen) {
      assert.equal(item.target, "artifact-zone");
      assert.deepEqual(item.releaseSet, { api: "trunk" });
    }
  });

  it("writes status only after passed receipts and blocks a stale receipt", async () => {
    const env = harness(BUILDABLE);
    const deliverStage: PromotionStage = {
      id: "delivery-stage",
      target: "dev",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
    };
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [deliverStage],
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    assert.equal((await runTicket(env.deps, ticket())).outcome, "landed");
    const shipStage: PromotionStage = {
      id: "publish",
      target: "artifact-zone",
      authorization: "ship",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
      parkSuccess: false,
      writeStatus: true,
      approval: { source: "list", issues: ["API-1"] },
    };
    env.deps.pack = { ...env.deps.pack, promotionStages: [deliverStage, shipStage] };
    const saved = structuredClone(env.deliveryState());
    const stale = saved;
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...stale,
      stageReceipts: stale.stageReceipts.map((receipt) => ({
        ...receipt,
        deployed: receipt.deployed.map((row) => ({ ...row, sha: "other" })),
      })),
    });
    let commands = 0;
    env.deps.runPackCommand = () => {
      commands += 1;
      return { status: 0, stdout: "" };
    };
    await assert.rejects(() => ship(env.deps, "API-1"), /current passed receipt/);
    assert.equal(commands, 0);
    assert.equal(env.state(), "Delivery Complete");
    const current = env.deliveryState();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...current,
      stageReceipts: current.stageReceipts.map((receipt) => ({
        ...receipt,
        criteriaRevision: "stale-revision",
        deployed: [{ repo: "api", sha: "trunk" }],
      })),
    });
    await assert.rejects(() => ship(env.deps, "API-1"), /current passed receipt/);
    assert.equal(commands, 0);
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", saved);
    const order: string[] = [];
    const setState = env.deps.tracker.setState.bind(env.deps.tracker);
    env.deps.tracker.setState = async (id, next, revision) => {
      order.push(`state:${next}`);
      await setState(id, next, revision);
    };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      order.push(command);
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const shipped = await ship(env.deps, "API-1");
    assert.equal(shipped.exitCode, 0);
    assert.equal(env.state(), "Shipped");
    assert.ok(order.indexOf("verify") >= 0);
    assert.ok(order.indexOf("verify") < order.indexOf("state:Shipped"));
  });
});

describe("ci fix limit", () => {
  function withFixMax(value: string | undefined, run: () => void) {
    const previous = process.env.DELIVERY_LOOP_CI_FIX_MAX;
    if (value === undefined) delete process.env.DELIVERY_LOOP_CI_FIX_MAX;
    else process.env.DELIVERY_LOOP_CI_FIX_MAX = value;
    try {
      run();
    } finally {
      if (previous === undefined) delete process.env.DELIVERY_LOOP_CI_FIX_MAX;
      else process.env.DELIVERY_LOOP_CI_FIX_MAX = previous;
    }
  }

  it("reads DELIVERY_LOOP_CI_FIX_MAX", () => {
    const env = harness(BUILDABLE);
    withFixMax("3", () => {
      assert.equal(ciFixLimit({ ...env.deps, ciFixMax: undefined }), 3);
    });
  });

  it("uses 5 when the variable is unset or not a positive integer", () => {
    const env = harness(BUILDABLE);
    withFixMax(undefined, () => {
      assert.equal(ciFixLimit({ ...env.deps, ciFixMax: undefined }), 5);
    });
    for (const raw of ["0", "-2", "no", ""]) {
      withFixMax(raw, () => {
        assert.equal(ciFixLimit({ ...env.deps, ciFixMax: undefined }), 5);
      });
    }
  });

  it("a missing referenced env stops before any step and logs the env name without its value", async () => {
    const env = harness(BUILDABLE);
    const secret = "secret-token-value";
    env.deps.pack = { ...pack, commitActorTokenEnv: "COMMIT_ACTOR_TOKEN" };
    let steps = 0;
    env.deps.tracker.get = async () => {
      steps += 1;
      return ticket();
    };
    const previous = process.env.COMMIT_ACTOR_TOKEN;
    process.env.COMMIT_ACTOR_TOKEN = `  ${secret}  `;
    delete process.env.COMMIT_ACTOR_TOKEN;
    try {
      await assert.rejects(() => deliver(env.deps, "API-1"), /missing env COMMIT_ACTOR_TOKEN/);
      assert.equal(steps, 0);
      try {
        await deliver(env.deps, "API-1");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        assert.equal(message.includes(secret), false);
        assert.equal(message, "missing env COMMIT_ACTOR_TOKEN");
      }
    } finally {
      if (previous === undefined) delete process.env.COMMIT_ACTOR_TOKEN;
      else process.env.COMMIT_ACTOR_TOKEN = previous;
    }
  });

  it("sets git askpass for stage git calls", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "stage-one", target: "green-ring", authorization: "deliver", promoteCommand: "promote-one", repos: ["api"], verifyCommand: "verify-one" },
      ],
    };
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "stage-git-token";
    const askpass = gitAskpassPath();
    env.deps.runPackCommand = (command, _cwd, stdin, childEnv) => {
      assert.equal(childEnv?.GIT_ASKPASS, askpass);
      assert.equal(childEnv?.DELIVERY_LOOP_GIT_ASKPASS, askpass);
      assert.equal(childEnv?.GIT_TERMINAL_PROMPT, "0");
      assert.equal(childEnv?.DELIVERY_LOOP_GIT_PASSWORD, "stage-git-token");
      if (command.startsWith("promote-")) return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return {
        status: 0,
        stdout: receiptFor({
          stageId: input.stageId,
          target: input.target,
          criteriaRevision: input.criteriaRevision ?? "",
          deployed: input.landedShas ?? [],
        }),
      };
    };
    try {
      await runTicket(env.deps, ticket());
    } finally {
      if (previous === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previous;
    }
  });

  it("uses the caller override before the environment", () => {
    const env = harness(BUILDABLE);
    withFixMax("3", () => {
      assert.equal(ciFixLimit({ ...env.deps, ciFixMax: 1 }), 1);
      assert.equal(ciFixLimit({ ...env.deps, ciFixMax: 0 }), 0);
    });
  });
});

const PARALLEL_REPOS = ["api", "admin-web", "customer-web", "customer-app", "operator-app", "infra", "notes", "billing"];

function parallelRepo(name: string): RepoSpec {
  return { name, url: `https://github.com/acme/${name}`, trunk: "main" };
}

async function waitFor(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for sweep");
}

function parallelSweep(input: {
  rows: { id: string; repos: string | null }[];
  edges?: ContractEdge[];
  stopOn?: string;
}) {
  const revision = ticket().criteriaRevision;
  const texts = new Map(input.rows.map((row) => [row.id, audit(row.repos ?? "api")]));
  const status = new Map<string, string>();
  const delivery = new Map<string, DeliveryState>();
  const blank = (): DeliveryState => ({ schemaVersion: 2, markers: [], stageReceipts: [] });
  for (const row of input.rows) {
    if (!row.repos) continue;
    delivery.set(row.id, {
      ...blank(),
      markers: [{
        kind: "work-order",
        body: JSON.stringify({ ground: texts.get(row.id), receipt: "", criteriaRevision: revision }),
        createdAt: new Date(0).toISOString(),
      }],
    });
  }
  const tracker: TrackerAdapter = {
    kind: "github",
    async listIntake() {
      return input.rows
        .filter((row) => (status.get(row.id) ?? "Todo") === "Todo")
        .map((row) => ticket({ id: row.id, identifier: row.id, title: row.id, body: row.id, stateName: "Todo" }));
    },
    async get(id) {
      return ticket({ id, identifier: id, title: id, body: id, stateName: status.get(id) ?? "Todo" });
    },
    async comment() {},
    async setState(id, next) {
      status.set(id, next);
    },
    async addLabel() {},
    async removeLabel() {},
    stateStore: {
      async readDeliveryState(id) {
        return delivery.get(id) ?? blank();
      },
      async writeDeliveryState(id, next) {
        delivery.set(id, next);
      },
    },
  };
  let active = 0;
  let maxGround = 0;
  const grounds: string[] = [];
  const phase = new Map<string, number>();
  let openGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const worker: WorkerAdapter = {
    kind: "http",
    contractFor: () => ({ lease: "none", publication: "worker", scope: "test" }),
    async start(request) {
      const id = /Ticket ([A-Za-z0-9-]+)/.exec(request.prompt)?.[1]
        ?? /work order for ([A-Za-z0-9-]+)/.exec(request.prompt)?.[1];
      if (!id) return { runId: `other:${grounds.length}` };
      const step = (phase.get(id) ?? 0) + 1;
      phase.set(id, step);
      if (step === 1 && !grounds.includes(id)) {
        grounds.push(id);
        active += 1;
        maxGround = Math.max(maxGround, active);
      }
      return { runId: `${id}:${step}` };
    },
    async join(runId) {
      const [id, step] = runId.split(":");
      if (step === "1") await gate;
      return { status: "finished", branch: `delivery/${id}`, head: "abc", text: texts.get(id) ?? BUILDABLE };
    },
  };
  const forge: ForgeAdapter = {
    credentialEnvironment: {
      deploymentNames: ["GH_TOKEN", "GITHUB_TOKEN"],
    },
    async directLand({ expectedHeadSha }) { return expectedHeadSha; },
    async openPullRequest() {
      return { number: 4, url: "https://github.com/acme/api/pull/4", headSha: "abc", branch: "delivery/api-1", created: true };
    },
    async quality() {
      return { state: "success", detail: "quality success" };
    },
    async requestQualityRun() { return null; },
    async mergeability() {
      return { state: "clean", headSha: "abc" };
    },
    async updateBranch() {},
    async compare() { return "ahead"; },
    async squashMerge() {
      active = Math.max(0, active - 1);
      return "trunk";
    },
    async dispatch() {},
  };
  const deps: LoopDeps = {
    pack: {
      ...pack,
      repos: PARALLEL_REPOS.map(parallelRepo),
      contractEdges: input.edges ?? [],
    },
    tracker,
    worker,
    forge,
    invariantsMarkdown: invariants,
    maxQualityPolls: 1,
    pageControl: { stop: false, healed: [] },
    report() {},
  };
  const previousJoin = worker.join.bind(worker);
  worker.join = async (runId) => {
    const joined = await previousJoin(runId);
    const id = runId.split(":")[0];
    if (input.stopOn && id === input.stopOn && runId.endsWith(":1")) deps.pageControl!.stop = true;
    return joined;
  };
  return {
    grounds,
    max: () => maxGround,
    release: () => openGate(),
    done: sweep(deps),
  };
}

describe("parallel intake", () => {
  const edges: ContractEdge[] = [{
    producer: "api",
    consumers: ["admin-web", "customer-web", "customer-app", "operator-app"],
  }];

  it("starts operator-app and infra together", async () => {
    const run = parallelSweep({
      rows: [{ id: "QUI-1", repos: "operator-app" }, { id: "QUI-2", repos: "infra" }],
    });
    await waitFor(() => run.grounds.length === 2);
    assert.deepEqual([...run.grounds].sort(), ["QUI-1", "QUI-2"]);
    run.release();
    const results = await run.done;
    assert.equal(run.max(), 2);
    assert.deepEqual(results.map((row) => row.outcome), ["landed", "landed"]);
  });

  it("holds a second operator-app ticket until the first lands", async () => {
    const run = parallelSweep({
      rows: [{ id: "QUI-1", repos: "operator-app" }, { id: "QUI-2", repos: "operator-app" }],
    });
    await waitFor(() => run.grounds.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(run.grounds, ["QUI-1"]);
    run.release();
    const results = await run.done;
    assert.equal(run.max(), 1);
    assert.deepEqual(results.map((row) => row.outcome), ["landed", "landed"]);
  });

  it("holds api behind admin-web", async () => {
    const run = parallelSweep({
      rows: [{ id: "QUI-1", repos: "admin-web" }, { id: "QUI-2", repos: "api" }],
      edges,
    });
    await waitFor(() => run.grounds.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(run.grounds, ["QUI-1"]);
    run.release();
    const results = await run.done;
    assert.equal(run.max(), 1);
    assert.deepEqual(results.map((row) => row.outcome), ["landed", "landed"]);
  });

  it("holds admin-web behind api", async () => {
    const run = parallelSweep({
      rows: [{ id: "QUI-1", repos: "api" }, { id: "QUI-2", repos: "admin-web" }],
      edges,
    });
    await waitFor(() => run.grounds.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(run.grounds, ["QUI-1"]);
    run.release();
    await run.done;
    assert.equal(run.max(), 1);
  });

  it("starts customer-web and operator-app together", async () => {
    const run = parallelSweep({
      rows: [{ id: "QUI-1", repos: "customer-web" }, { id: "QUI-2", repos: "operator-app" }],
      edges,
    });
    await waitFor(() => run.grounds.length === 2);
    assert.deepEqual([...run.grounds].sort(), ["QUI-1", "QUI-2"]);
    run.release();
    await run.done;
    assert.equal(run.max(), 2);
  });

  it("runs a ticket with no recorded repos alone", async () => {
    const run = parallelSweep({
      rows: [{ id: "QUI-1", repos: null }, { id: "QUI-2", repos: "infra" }],
    });
    await waitFor(() => run.grounds.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(run.grounds, ["QUI-1"]);
    run.release();
    const results = await run.done;
    assert.equal(run.max(), 1);
    assert.deepEqual(results.map((row) => row.outcome), ["landed", "landed"]);
  });

  it("leaves a third disjoint ticket waiting until a slot frees", async () => {
    const run = parallelSweep({
      rows: [
        { id: "QUI-1", repos: "infra" },
        { id: "QUI-2", repos: "notes" },
        { id: "QUI-3", repos: "billing" },
      ],
    });
    await waitFor(() => run.grounds.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual([...run.grounds].sort(), ["QUI-1", "QUI-2"]);
    run.release();
    const results = await run.done;
    assert.equal(run.max(), 2);
    assert.equal(results.filter((row) => row.outcome === "landed").length, 3);
  });

  it("starts nothing further after a page stop", async () => {
    const run = parallelSweep({
      rows: [
        { id: "QUI-1", repos: "infra" },
        { id: "QUI-2", repos: "notes" },
        { id: "QUI-3", repos: "billing" },
      ],
      stopOn: "QUI-1",
    });
    await waitFor(() => run.grounds.length === 2);
    run.release();
    const results = await run.done;
    assert.deepEqual([...run.grounds].sort(), ["QUI-1", "QUI-2"]);
    assert.equal(results.some((row) => row.identifier === "QUI-3"), false);
  });
});
