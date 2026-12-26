import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { DeliveryState, ForgeAdapter, LinearProgramTracker, Ticket, TrackerAdapter, WorkerAdapter } from "../adapters/types.ts";
import type { ContractEdge, ProjectPack, PromotionStage, RepoSpec } from "../schema/pack.ts";
import type { CompileProgramResult } from "./linear-harness-policy.ts";
import { proofLinesFor } from "../../scripts/journey-proof.mjs";
import { handoffText, type HandoffDraft, type JourneyProof } from "./packet.ts";
import { gitAskpassPath } from "./credentials.ts";
import { auditEligibility, candidateFetchEnvironment, ciFixLimit, deliver, deliveryExitCode, formatTicketProgress, repoCheckoutDir, runTicket, ship, shipSweep, sortByPack, sweep, needsNextPage, stageCommandFailure, type LoopDeps, type StageVerifyInput } from "./loop.ts";
import { classifyQualityCause } from "./quality-cause.ts";
import type { RunObservation } from "./trace.ts";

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

function quotedEdit(prompt: string, owner = "api/src/owner.ts"): string {
  const reason = (prompt.split("\n\n")[1] ?? "").replace(/\s+/g, " ").trim();
  return JSON.stringify({ heal: "edit", cause: reason, owner });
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
  let lastPrompt = "";
  const worker: WorkerAdapter = {
    kind: "http",
    async start(input) {
      lastPrompt = input.prompt ?? "";
      return { runId: "run-1" };
    },
    async join() {
      const reply = lastPrompt.includes("Fix that owner") ? quotedEdit(lastPrompt) : text;
      return { status: "finished", branch: opts?.branch ?? "delivery/api-1", head: "abc", text: reply };
    },
  };
  let merged = false;
  const forge: ForgeAdapter = {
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
  return {
    comments,
    labels,
    merged: () => merged,
    state: () => state,
    deliveryState: () => deliveryState,
    statusRevisions,
    deps: {
      pack,
      tracker,
      worker,
      forge,
      invariantsMarkdown: invariants,
      maxQualityPolls: 1,
      async ownerChange() {
        return "changed" as const;
      },
      report() {},
    },
  };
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

function audit(repos: string, journey: HandoffDraft["journeyEvidence"] = "not-applicable", proofs: JourneyProof[] = []): string {
  return handoffText((draft) => {
    draft.workOrder!.repos = repos.split(/[,\s]+/).map((name) => name.trim()).filter(Boolean);
    draft.journeyEvidence = journey;
    draft.journeyProofs = proofs;
  });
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

const BUILDABLE = handoffText();

function revise(base: string, patch: (draft: HandoffDraft) => void): string {
  const draft = JSON.parse(base) as HandoffDraft;
  patch(draft);
  if (draft.workOrder) draft.repos = [...draft.workOrder.repos];
  return JSON.stringify(draft);
}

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
  return revise(BUILDABLE, (draft) => {
    draft.journeyEvidence = "recorded";
    draft.journeyProofs = [{ kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" }];
  });
}

describe("loop", () => {
  it("labels every worker dispatch with its model lifecycle phase", async () => {
    const env = harness(BUILDABLE);
    const phases: (string | undefined)[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      phases.push(input.phase);
      return start(input);
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.deepEqual(phases, ["ground", "build"]);
  });

  it("runs policy with normalized input but no mutation credentials before the lease and worker", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
      const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
      const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
    assert.match(prompt, /priorRequest/);
    assert.match(prompt, /criteria is the acceptance matrix/);
    assert.match(prompt, /reuse those ids and that text/);
    assert.match(prompt, /journeyEvidence/);
    assert.match(prompt, /Classify journeyEvidence from the outcome a person finishes in the code/);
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
    assert.match(result.detail, /next page resumes/);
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
      if (input.prompt.includes("Resolve the merge conflict")) moved = true;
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

  it("resolves a dirty pull request instead of healing a missing quality run", async () => {
    const env = harness(BUILDABLE);
    env.deps.sleep = async () => {};
    env.deps.qualityNoRunMs = 0;
    let moved = false;
    env.deps.lookupHead = () => (moved ? "def" : "abc");
    const prompts: string[] = [];
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      if (input.prompt.includes("Resolve the merge conflict")) moved = true;
      return start(input);
    };
    env.deps.forge.quality = async (input) =>
      input.headSha === "def"
        ? { state: "success", detail: "quality success" }
        : { state: "pending", detail: "no Actions runs yet for abc1234" };
    env.deps.forge.mergeability = async () =>
      moved
        ? { state: "clean", headSha: "def" }
        : { state: "conflict", headSha: "abc" };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(prompts.some((prompt) => prompt.includes("Resolve the merge conflict")), true);
    assert.equal(prompts.some((prompt) => prompt.includes("Quality returned no")), false);
  });

  it("resumes a conflict on the next page when this page's budget is spent", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 1;
    env.deps.sleep = async () => {};
    env.deps.forge.mergeability = async () => ({ state: "conflict", headSha: "abc" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /next page resumes/);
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

  it("stops the page after a refused merge edits the runner", async () => {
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
    const results = await sweep(env.deps);
    assert.deepEqual(
      results.map((row) => row.outcome),
      ["land-blocked"],
    );
    assert.equal(env.deps.pageControl?.stop, true);
    assert.equal(merged, 0);
    assert.equal(needsNextPage(results), true);
  });

  describe("services", () => {
    function withDatabase() {
      const env = harness(BUILDABLE);
      const events: string[] = [];
      let up = false;
      env.deps.pack = {
        ...env.deps.pack,
        services: [{ name: "db", check: { host: "127.0.0.1", port: 5432 }, start: "start-db" }],
      };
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
      env.deps.serviceRuntime = {
        ...env.deps.serviceRuntime,
        spawn: () => ({ pid: 8, once: (_event, listener) => void listener() }),
        open: async () => false,
      };
      env.deps.tracker.listIntake = async () => {
        events.push("intake");
        return [];
      };
      await assert.rejects(sweep(env.deps), /service db exited before it came up/);
      assert.equal(events.includes("intake"), false, "no ticket work happened");
    });

    it("leaves a run without services, and a grounding-only run, alone", async () => {
      const plain = harness(BUILDABLE);
      plain.deps.serviceRuntime = {
        spawn: () => {
          throw new Error("must not start anything");
        },
      };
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

  it("does not start another sweep worker after a queried diagnosis", async () => {
    const env = harness(handoffText((draft) => {
      draft.verdict = "NEEDS DIAGNOSIS";
      draft.evidence = "queried";
    }));
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    const first = await sweep(env.deps);
    assert.deepEqual(first.map((row) => row.outcome), ["verdict"]);
    assert.equal(starts, 1);
    assert.equal(env.comments.length, 1);
    const second = await sweep(env.deps);
    assert.deepEqual(second.map((row) => `${row.outcome}:${row.detail}`), ["skipped-settled:diagnosis-queried"]);
    assert.equal(starts, 1);
    assert.equal(env.comments.length, 1);
    const delivered = await runTicket(env.deps, ticket());
    assert.equal(delivered.outcome, "verdict");
    assert.equal(starts, 2);
  });

  it("starts the sweep again when the diagnosis did not read a live system", async () => {
    const env = harness(handoffText((draft) => {
      draft.verdict = "NEEDS DIAGNOSIS";
      draft.evidence = null;
    }));
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    await sweep(env.deps);
    await sweep(env.deps);
    assert.equal(starts, 2);
  });

  it("starts the sweep again when the ticket text changes after a queried diagnosis", async () => {
    const env = harness(handoffText((draft) => {
      draft.verdict = "NEEDS DIAGNOSIS";
      draft.evidence = "queried";
    }));
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    await sweep(env.deps);
    const revision = "b".repeat(64);
    env.deps.tracker.listIntake = async () => [ticket({ criteriaRevision: revision })];
    env.deps.tracker.get = async (id) => ticket({ identifier: id, criteriaRevision: revision });
    const again = await sweep(env.deps);
    assert.equal(starts, 2);
    assert.deepEqual(again.map((row) => row.outcome), ["verdict"]);
  });

  it("copies a duplicate card onto the owner before canceling it", async () => {
    const env = harness(handoffText((draft) => { draft.ringJoin = "QUI-1900"; }));
    const notes: { id: string; body: string }[] = [];
    env.deps.tracker.comment = async (id, body) => {
      notes.push({ id, body });
      env.comments.push(body);
    };
    const card = ticket({ title: "Payment failed", body: "stripe:in_1 stack" });
    const result = await runTicket(env.deps, card);
    assert.equal(result.detail, "DUPLICATE");
    assert.equal(env.state(), "Canceled");
    const kept = notes.filter((row) => row.id === "QUI-1900");
    assert.equal(kept.length, 1);
    assert.match(kept[0]?.body ?? "", /^Evidence kept from API-1\./);
    assert.match(kept[0]?.body ?? "", /stripe:in_1 stack/);
    assert.match(kept[0]?.body ?? "", /Payment failed/);
    env.deps.tracker.get = async (id) => ticket({
      identifier: id,
      comments: notes.filter((row) => row.id === id).map((row) => ({ body: row.body })),
    });
    await runTicket(env.deps, card);
    assert.equal(notes.filter((row) => row.id === "QUI-1900").length, 1);
  });

  it("leaves the duplicate open when the owner note fails", async () => {
    const env = harness(handoffText((draft) => { draft.ringJoin = "QUI-1900"; }));
    env.deps.tracker.comment = async (id, body) => {
      if (id === "QUI-1900") throw new Error("linear down");
      env.comments.push(body);
    };
    await assert.rejects(() => runTicket(env.deps, ticket()), /linear down/);
    assert.equal(env.state(), "Todo");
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
    assert.match(build, /The install owns the concrete proof/);
    assert.ok(build.indexOf("The install owns the concrete proof") < build.indexOf("INSTALL BUILD DOC"));
  });

  it("marks comments before the latest handoff as historical and includes the program", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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

  it("records a worker receipt without the worker text", async () => {
    const seen: RunObservation[] = [];
    const env = harness("no handoff here");
    env.deps.trace = { async record(observation) { seen.push(observation); } };
    env.deps.worker.join = async () => ({
      status: "finished",
      branch: "delivery/api-1",
      head: "abc",
      vendor: "cursor",
      vendorRunId: "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337",
      text: "secret worker text that must stay off the receipt",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.phase, "ground");
    assert.equal(seen[0]?.ticket, "API-1");
    assert.equal(seen[0]?.vendorRunId, "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337");
    assert.equal(JSON.stringify(seen[0]).includes("secret worker text"), false);
  });

  it("keeps the ticket moving when the receipt sink throws", async () => {
    const env = harness("no handoff here");
    env.deps.trace = { async record() { throw new Error("sink down"); } };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
  });

  it("records a heal edit with the cause, the owner, and that the file changed", async () => {
    const seen: RunObservation[] = [];
    const env = harness(BUILDABLE, { quality: "failure" });
    env.deps.trace = { async record(observation) { seen.push(observation); } };
    env.deps.ciFixMax = 1;
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      const started = await start(input);
      env.deps.worker.join = async () => ({
        status: "finished",
        branch: "cursor/api-1-api",
        head: "abc",
        vendor: "cursor",
        vendorRunId: "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337",
        text: input.prompt.includes("Fix that owner") ? quotedEdit(input.prompt) : BUILDABLE,
      });
      return started;
    };
    const result = await runTicket(env.deps, ticket());
    const heal = seen.find((observation) => observation.phase === "heal");
    assert.equal(result.outcome, "land-blocked");
    assert.equal(heal?.heal?.counted, true);
    assert.equal(heal?.heal?.owner, "api/src/owner.ts");
    assert.equal(heal?.heal?.ownerChange, "changed");
    assert.equal((heal?.heal?.cause ?? "").length > 11, true);
    assert.equal(JSON.stringify(heal).includes("Fix that owner"), false);
  });

  it("hands a still-pending quality check to the next page", async () => {
    const env = harness(BUILDABLE, { quality: "pending" });
    let healing = false;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      healing = input.prompt.includes("Fix that owner");
      return start(input);
    };
    env.deps.worker.join = async () => ({
      status: "finished",
      branch: "delivery/api-1",
      head: "abc",
      text: healing ? '{"heal":"wait"}' : BUILDABLE,
    });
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
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return { runId: "run-1" };
    };
    const result = await runTicket(env.deps, ticket());
    const fix = prompts.find((text) => text.includes("Fix that owner"));
    assert.ok(fix);
    assert.match(fix ?? "", /cursor\/api-1-api/);
    assert.equal(prompts.some((text) => text.includes("Push these branches")), false);
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /next page resumes/);
    assert.equal(env.merged(), false);
  });

  it("repairs a red pull request on the same branch when the worker returns a patch", async () => {
    const env = harness(BUILDABLE, { quality: "failure" });
    env.deps.ciFixMax = 1;
    env.deps.pack = { ...pack, branchTemplate: "cursor/{issue}-{repo}" };
    env.deps.lookupHead = (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null);
    env.deps.worker.contractFor = () => ({
      lease: "none",
      publication: "runner",
      scope: "fake",
    });
    const starts: { prompt: string; phase?: string; targetBranch?: string }[] = [];
    env.deps.worker.start = async (input) => {
      starts.push(input);
      return { runId: "run-1" };
    };
    const result = await runTicket(env.deps, ticket());
    const fix = starts.find((input) => input.phase === "repair");
    assert.ok(fix);
    assert.match(fix.prompt, /Fix the failing candidate check/);
    assert.equal(fix.targetBranch, "cursor/api-1-api");
    assert.equal(result.outcome, "land-blocked");
  });

  it("merges after a quality fix pushes a new head", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 2;
    let head = "abc";
    env.deps.lookupHead = () => head;
    env.deps.forge.mergeability = async () => ({ state: "clean", headSha: "" });
    env.deps.forge.quality = async (input) => {
      const state = input.headSha === "def" || input.headSha === "trunk" ? "success" : "failure";
      return { state, detail: `quality ${state}` };
    };
    env.deps.worker.start = async (input) => {
      if (input.prompt.includes("Fix that owner")) head = "def";
      return { runId: "run-1" };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.equal(env.deps.pageControl?.stop, true);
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
    env.deps.worker.join = async () => ({
      status: "finished",
      branch: "delivery/api-1",
      head: "abc",
      text: healing ? '{"heal":"wait"}' : BUILDABLE,
    });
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
    assert.equal(result.outcome, "land-blocked");
    assert.equal(env.deps.pageControl?.stop, true);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.merged(), false);
  });

  it("lands owned code and holds the ticket when the grant is still outside the repo", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.outsideGrant = "open"; }));
    env.deps.pack = { ...pack, status: { ...pack.status, hold: "Waiting" } };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Waiting");
  });

  it("stays in intake and names the land repos when the handoff names the checkout", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.workOrder!.repos = ["workspace"]; }));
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
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
    const env = harness(revise(BUILDABLE, (draft) => { draft.priorRequest = { kind: "ask" }; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.match(env.comments.join("\n"), /\*\*Prior request:\*\* kept/);
  });

  it("closes an ask with no symbols as already done", async () => {
    const env = harness(
      revise(BUILDABLE, (draft) => {
        draft.priorRequest = { kind: "ask" };
        draft.workOrder!.symbols = [];
      }),
    );
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(result.detail, "prior-request-kept");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Canceled");
  });

  it("stays in intake when replaced names no ticket", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.priorRequest = { kind: "replaced", identifier: "" }; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "prior-request-replaced");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("lands when replaced names a ticket", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.priorRequest = { kind: "replaced", identifier: "ACME-100" }; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("stays in intake when a buildable handoff omits the prior request line", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.priorRequest = null; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "prior-request-missing");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("stays in intake when a buildable handoff omits the journey line", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.journeyEvidence = null; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "journey-missing");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("builds a blocked journey and stays off complete until the walk is real", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.journeyEvidence = "blocked"; }));
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
  });

  it("marks completion when the recording URL is in the build receipt", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "recording", url }];
    });
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      const text = joins === 1 ? ground : url;
      return { status: "finished", branch: "delivery/api-1", head: "abc", text };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Dev Complete");
  });

  it("does not complete a recorded journey when the quality check on that commit failed", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "recording", url }];
    });
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      const text = joins === 1 ? ground : url;
      return { status: "finished", branch: "delivery/api-1", head: "abc", text };
    };
    let probes = 0;
    env.deps.forge.quality = async () => {
      probes += 1;
      if (probes === 1) return { state: "success", detail: "quality success" };
      return { state: "failure", detail: "quality failure" };
    };
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
    const result = await runTicket(env.deps, ticket());
    assert.notEqual(result.outcome, "landed");
    assert.notEqual(env.state(), "Dev Complete");
    assert.equal(probes > 1, true);
  });

  it("leaves a recorded journey in intake when the build receipt omits the recording URL", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "recording", url }];
    });
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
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
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "blocked";
      draft.journeyProofs = [{ kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" }];
    });
    const env = harness(ground);
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "api" && ref === "trunk" && path === "integration_test/signup_route_test.dart";
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("marks completion when the route test is on the merge commit", async () => {
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" }];
    });
    const env = harness(ground);
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "api" && ref === "trunk" && path === "integration_test/signup_route_test.dart";
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("leaves the ticket in intake when the route test is not on the merge commit", async () => {
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" }];
    });
    const env = harness(ground);
    env.deps.journeyFileAt = () => false;
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
  });

  it("tells the build worker to publish the journey URL and omit only the proof prefix", async () => {
    const ground = revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; });
    const env = harness(ground);
    const prompts: string[] = [];
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return { runId: "run-1" };
    };
    env.deps.worker.join = async () => ({
      status: "finished" as const,
      branch: "delivery/api-1",
      head: "abc",
      text: prompts.length < 2 ? ground : "Walked `https://example.test/artifacts/signup.png`",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    const build = prompts[1] ?? "";
    assert.match(build, /screenshot or a short video of the done state/);
    assert.match(build, /\/artifacts\//);
    assert.match(build, /journeyProofs/);
    assert.match(build, /kind: recording/);
    assert.match(build, /non-mutating view or test data/);
    assert.match(build, /Raise not-applicable to recorded or blocked/);
    assert.match(build, /Do not lower recorded or blocked/);
    assert.doesNotMatch(build, /real booking/);
  });

  it("stays off complete when the build raises a skipped journey and the proof is missing", async () => {
    const ground = BUILDABLE;
    const raised = revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; });
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      return { status: "finished", branch: "delivery/api-1", head: "abc", text: joins === 1 ? ground : raised };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
  });

  it("marks completion when the build raises a skipped journey and the recording URL is in the receipt", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = BUILDABLE;
    const raised = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "recording", url }];
    });
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      return { status: "finished", branch: "delivery/api-1", head: "abc", text: joins === 1 ? ground : `${raised}\n${url}` };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("still requires proof when the build lowers a recorded journey to not-applicable", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "recording", url }];
    });
    const lowered = revise(BUILDABLE, (draft) => { draft.journeyEvidence = "not-applicable"; });
    const env = harness(ground);
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      return { status: "finished", branch: "delivery/api-1", head: "abc", text: joins === 1 ? ground : lowered };
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.state(), "Todo");
  });

  it("heals missing post-land journey proof once and does not start a second build", async () => {
    const ground = audit("api", "recorded");
    const env = harness(ground);
    const prompts: string[] = [];
    let starts = 0;
    env.deps.worker.start = async (input) => {
      starts += 1;
      prompts.push(input.prompt);
      return { runId: `run-${starts}` };
    };

    const result = await runTicket(env.deps, ticket());

    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Todo");
    assert.equal(starts, 3);
    assert.equal(prompts.filter((prompt) => prompt.includes("Fix that owner")).length, 1);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "proof-receipt"), false);
  });

  it("heals a resumed land that has no durable recording and does not start a capture worker", async () => {
    const env = harness(BUILDABLE);
    env.deps.lookupHead = () => "trunk";
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "The saved-days journey is not visible." });
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }], audit("api", "recorded"));
    const prompts: string[] = [];
    let starts = 0;
    env.deps.worker.start = async (input) => {
      starts += 1;
      prompts.push(input.prompt);
      return { runId: `run-${starts}` };
    };
    env.deps.worker.join = async () => ({ status: "finished", text: "edited the owner" });

    const waiting = await runTicket(env.deps, ticket());

    assert.equal(waiting.outcome, "land-blocked");
    assert.equal(needsNextPage([waiting]), true);
    assert.equal(env.state(), "Todo");
    assert.equal(starts, 1);
    assert.equal(prompts.some((prompt) => prompt.includes("does not change code")), false);
  });

  it("lands when the build receipt already cites a durable recording", async () => {
    const url = "https://us.posthog.com/embedded/Bi48yMpp9pFCZJMmGe_h3-gMDwlBrQ";
    const env = harness(BUILDABLE);
    const ground = audit("api", "recorded");
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = (_command, _cwd, stdin) => ({
      status: 0,
      stdout: JSON.stringify(
        [...stdin.matchAll(/`(https?:\/\/[^`\s]+)`/g)].map((match) => ({ kind: "recording", url: match[1] })),
      ),
    });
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
    const ground = audit("api", "recorded");
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = (_command, _cwd, stdin) => ({ status: 0, stdout: proofLinesFor(stdin).join("\n") });
    await seedLandResume(env, false, [{ repo: "api", sha: MERGED_SHA }], ground, `\`${url}\``);
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: `run-${starts}` };
    };
    env.deps.worker.join = async () => ({ status: "finished", text: "edited the owner" });

    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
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

  it("lands when the saved receipt repeats the ground and contents is 200", async () => {
    const body = JSON.stringify(JSON.parse(audit("api", "blocked")), null, 2);
    const fenced = `Audit\n\n\`\`\`json\n${body}\n\`\`\``;
    const receipt = `${fenced}\n\n${fenced}\nbuild finished`;
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      journeyCommand: "node scripts/journey-proof.mjs",
      journeySpec: "{e2e,integration_test,journey,test/e2e}/**",
    };
    env.deps.runPackCommand = () => ({
      status: 0,
      stdout: JSON.stringify([{
        kind: "route-test",
        repo: "api",
        path: "integration_test/choose_navigation_app_sheet_test.dart",
      }]),
    });
    env.deps.forge.readTextFile = async () => ({ status: 200, text: "test\n" });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
    };
    await seedLandResume(env, false, [{ repo: "api", sha: MERGED_SHA }], fenced, receipt);
    const result = await runTicket(env.deps, ticket());
    assert.equal(heals, 0, result.detail);
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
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
    const env = harness(revise(BUILDABLE, (draft) => {
      draft.evidence = "queried";
      draft.killedAlternatives = ["not-applicable"];
    }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "investigation-unkilled");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("stays in intake when a buildable handoff omits the outside grant line", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.outsideGrant = null; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "outside-grant");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("holds an already-shipped ticket when the grant is still open", async () => {
    const env = harness(handoffText((draft) => {
      draft.verdict = "ALREADY SHIPPED";
      draft.workOrder = null;
      draft.repos = ["api"];
      draft.outsideGrant = "open";
    }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.state(), "Shaping");
  });

  it("lands a buildable ticket after quality is green", async () => {
    const env = harness(BUILDABLE);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.merged(), true);
    assert.equal(env.state(), "Dev Complete");
  });

  it("does not build when the verdict is not BUILDABLE", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.merged(), false);
    assert.equal(env.state(), "Todo");
  });

  it("cancels a wrong diagnosis and starts the agent on the workspace", async () => {
    const env = harness(handoffText((draft) => {
      draft.verdict = "WRONG DIAGNOSIS";
      draft.comment = "The code already does this.";
    }));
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
    const env = harness(handoffText((draft) => {
      draft.verdict = "NEEDS RESCOPE";
      draft.harnessPacket = true;
      draft.comment = "no safe default remains.";
    }));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(env.state(), "Shaping");
  });

  it("loads each ticket's project into the ground prompt", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    env.deps.tracker.listIntake = async () => [ticket({ projectName: "Billing" })];
    let saw = "";
    const linearTracker = env.deps.tracker as TrackerAdapter & LinearProgramTracker;
    linearTracker.kind = "linear";
    linearTracker.projectSnapshot = async (name) => {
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
    const text = revise(BUILDABLE, (draft) => { draft.workOrder!.connector = "database"; });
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
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 2, expiresAt: future, ghaRunId: null, cursorAgentId: null, cursorRunId: "pending", cursorPhase: "ground" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    const lease = env.deliveryState().markers.filter((marker) => marker.kind === "delivery-lease").at(-1);
    assert.equal(JSON.parse(lease?.body ?? "{}").released, true);
    assert.equal(env.comments.some((body) => body.includes("DELIVERY_LEASE")), false);
  });

  it("starts a new operation when a durable lease has no local worker route", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 2, expiresAt: future, ghaRunId: "999", cursorAgentId: null, cursorRunId: "gone", cursorPhase: "ground" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    env.deps.githubRunActive = () => false;
    let starts = 0;
    const start = env.deps.worker.start;
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    env.deps.worker.resumeRun = () => null;
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "verdict");
    assert.equal(starts, 1);
  });

  it("retries a leased ticket in the same sweep after the holder releases it", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    let held = true;
    env.deps.githubRunActive = () => held;
    env.deps.sleep = async () => {
      held = false;
    };
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 2, expiresAt: future, ghaRunId: "42", cursorAgentId: null, cursorRunId: "run-9", cursorPhase: "ground" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    let starts = 0;
    const start = env.deps.worker.start.bind(env.deps.worker);
    env.deps.worker.start = async (input) => {
      starts += 1;
      return start(input);
    };
    const results = await sweep(env.deps);
    assert.equal(starts, 1);
    assert.deepEqual(results.map((row) => row.outcome), ["verdict"]);
    assert.equal(needsNextPage(results), false);
  });

  it("rejoins its own live run's worker instead of treating the lease as foreign", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    const previousRun = process.env.GITHUB_RUN_ID;
    process.env.GITHUB_RUN_ID = "42";
    try {
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
        ...env.deliveryState(),
        markers: [{
          kind: "delivery-lease",
          body: JSON.stringify({ schemaVersion: 2, expiresAt: future, ghaRunId: "42", cursorAgentId: null, cursorRunId: "run-9", cursorPhase: "ground" }),
          createdAt: new Date(0).toISOString(),
        }],
      });
      const resumed: string[] = [];
      env.deps.worker.resumeRun = (id) => `resumed:${id}`;
      env.deps.worker.join = async (runId, context) => {
        resumed.push(runId);
        assert.deepEqual(context, {
          criteriaRevision: ticket().criteriaRevision,
          identifier: "API-1",
        });
        return { status: "running", text: "" };
      };
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "worker-running");
      assert.deepEqual(resumed, ["resumed:run-9"]);
    } finally {
      if (previousRun === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previousRun;
    }
  });

  it("keeps a v2 lease whose Actions run is still live", async () => {
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
    env.deps.githubRunActive = () => true;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...env.deliveryState(),
      markers: [{
        kind: "delivery-lease",
        body: JSON.stringify({ schemaVersion: 2, expiresAt: future, ghaRunId: "42", cursorAgentId: null, cursorRunId: "run-9", cursorPhase: "ground" }),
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
      revise(BUILDABLE, (draft) => { draft.workOrder!.repos = ["customer-app", "api"]; }),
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
      revise(BUILDABLE, (draft) => { draft.workOrder!.repos = ["api", "admin-web"]; }),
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

  it("accepts a green trunk tip for a stale fast-forward land resume", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, landingStrategy: "fast-forward" };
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

  it("waits on the current trunk tip while its workflow is pending", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = { ...pack, landingStrategy: "fast-forward" };
    await seedLandResume(env, false, [{ repo: "api", sha: "oldred" }]);
    env.deps.lookupHead = () => "pendingtip";
    env.deps.forge.compare = async () => "ahead";
    env.deps.forge.quality = async (input) => input.headSha === "pendingtip"
      ? { state: "pending", detail: "queued" }
      : { state: "failure", detail: "old red" };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "trunk-waiting");
    const marker = JSON.parse(env.deliveryState().markers.find((item) => item.kind === "land-resume")!.body) as { rows: { repo: string; sha: string }[] };
    assert.deepEqual(marker.rows, [{ repo: "api", sha: "pendingtip" }]);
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
        'test "$CI" = "1"',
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
      assert.equal(events.includes("workflow:newer-trunk-tip"), false);
      assert.ok(events.indexOf("promote") > events.lastIndexOf(`workflow:${candidateSha}`));
      assert.equal(env.deliveryState().stageReceipts[0]?.deployed[0]?.sha, candidateSha);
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
    const ground = revise(BUILDABLE, (draft) => {
      draft.workOrder!.criteria = [
        { id: "api-path", text: "Preserve one charge path.", source: "Issue description", stages: ["shared"], repos: ["api"] },
        { id: "handset-path", text: "Keep the handset path.", source: "Issue description", stages: ["handset"], repos: ["mobile"] },
      ];
    });
    const env = harness(ground);
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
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

    const both = revise(BUILDABLE, (draft) => {
      draft.workOrder!.criteria = [
        { id: "first-path", text: "Preserve one charge path.", source: "Issue description", stages: ["stage-one"] },
        { id: "second-path", text: "Keep the second path.", source: "Issue description", stages: ["stage-two"] },
      ];
    });
    const split = harness(both);
    split.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    verifyEnv.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
    };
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
        env.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    failed.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    unprepared.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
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
    env.deps.ownerHeal = async () => '{"heal":"wait"}';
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

  it("keeps a blocked promotion blocked when its owner edit has no candidate", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      promotionStages: [
        { id: "first", target: "alpha", authorization: "deliver", promoteCommand: "promote-first", repos: ["api"], verifyCommand: "verify-first" },
      ],
    };
    env.deps.ownerHeal = async () => '{"heal":"edit"}';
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
    assert.equal(result.outcome, "blocked");
    assert.match(result.detail, /live evidence is unavailable/);
    assert.equal(needsNextPage([result]), false);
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
      return '{"heal":"edit"}';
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
      return '{"heal":"wait"}';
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
      return '{"heal":"wait"}';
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
      env.deps.ownerHeal = async () => '{"heal":"wait"}';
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

  it("reports worker-failed when the worker join exceeds its wait", async () => {
    const env = harness(BUILDABLE);
    env.deps.worker.join = async () => ({ status: "failed", text: "http worker join exceeded maxWaitMs" });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "worker-failed");
    assert.match(result.detail ?? "", /exceeded maxWaitMs/);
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
    assert.match(result.detail, /next page resumes/);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "owner-heal"), true);
    assert.equal(starts, 3);
    assert.equal(env.merged(), false);
  });

  it("does not adopt a commit that repeats the previous hypothesis", async () => {
    const env = harness(BUILDABLE);
    env.deps.ciFixMax = 3;
    env.deps.sleep = async () => {};
    let reads = 0;
    env.deps.forge.quality = async (input) => {
      reads += 1;
      if (reads > 3) return { state: "success", detail: "quality success" };
      return { state: "failure", detail: `quality failure ${input.headSha}` };
    };
    let lookups = 0;
    env.deps.lookupHead = (_url, branch) => {
      if (branch === "main") return "trunk";
      lookups += 1;
      return `sha-${lookups}`;
    };
    let joins = 0;
    env.deps.worker.join = async () => {
      joins += 1;
      return {
        status: "finished",
        branch: "delivery/api-1",
        head: "abc",
        text: joins <= 2 ? BUILDABLE : "{\"hypothesis\":\"retry the suite\"}",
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
    assert.equal(env.deps.pageControl?.stop, true);
    assert.equal(joins, 3);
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
    const env = harness(revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; }));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: JSON.stringify([{ kind: "recording", url }]) });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), "Dev Complete");
  });

  it("rejects journey proof whose repo is not in the pack", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; }));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({
      status: 0,
      stdout: JSON.stringify([{ repo: "nope", path: "e2e/signup.spec.ts", sha: "trunk" }]),
    });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.match(result.detail, /unknown repo nope/);
    assert.equal(heals, 1);
    assert.notEqual(env.state(), pack.status.complete);
    assert.equal(deliveryExitCode(result), 0);
  });

  it("opens one heal and exits non-zero when proof is missing after land", async () => {
    const env = harness(revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; }));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "[]" });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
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
    const ground = revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; });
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
      return '{"heal":"wait"}';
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
    const ground = revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; });
    const env = harness(ground);
    env.deps.cwd = root;
    env.deps.pack = {
      ...pack,
      journeyCommand: "node scripts/journey-proof.mjs",
      journeySpec: "{e2e,integration_test,journey,test/e2e}/**",
    };
    env.deps.forge.squashMerge = async () => sha;
    env.deps.runPackCommand = () => ({
      status: 0,
      stdout: JSON.stringify([{ kind: "route-test", repo: "api", path: "test/e2e/onboarding_package_summaries_test.dart" }]),
    });
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
    };
    try {
      const result = await runTicket(env.deps, ticket({
        body: "The task names integration_test/onboarding_network_package_copy_test.dart, which is not the landed route test.",
      }));
      assert.equal(result.outcome, "landed");
      assert.equal(heals, 0);
      assert.equal(env.state(), pack.status.complete);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists the validated proof receipt before the completion status", async () => {
    const url = "https://example.test/artifacts/signup.mp4";
    const env = harness(revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; }));
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: JSON.stringify([{ kind: "recording", url }]) });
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
    const ground = revise(BUILDABLE, (draft) => { draft.journeyEvidence = "recorded"; });
    const env = harness(ground);
    env.deps.pack = { ...pack, journeyCommand: "node scripts/journey-proof.mjs" };
    env.deps.runPackCommand = () => ({ status: 0, stdout: "no token\n" });
    const prompts: string[] = [];
    env.deps.ownerHeal = async ({ prompt }) => {
      prompts.push(prompt);
      return '{"heal":"wait"}';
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
      return '{"heal":"wait"}';
    };
    const skipped = await runTicket(quiet.deps, ticket());
    assert.equal(skipped.outcome, "land-blocked");
    assert.equal(needsNextPage([skipped]), true);
    assert.equal(heals, 1);
  });

  it("does not accept an api unit spec as journey proof", async () => {
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "route-test", repo: "api", path: "test/pay.spec.ts" }];
    });
    const env = harness(ground);
    env.deps.journeyFileAt = () => true;
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(result.detail, "recorded proof missing");
    assert.equal(env.state(), "Todo");
    assert.equal(needsNextPage([result]), true);
  });

  it("keeps healing a missing proof after earlier attempts", async () => {
    const ground = revise(BUILDABLE, (draft) => {
      draft.journeyEvidence = "recorded";
      draft.journeyProofs = [{ kind: "route-test", repo: "api", path: "test/pay.spec.ts" }];
    });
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
      return '{"heal":"wait"}';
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
    const ground = handoffText((draft) => {
      draft.verdict = "ALREADY SHIPPED";
      draft.workOrder = null;
      draft.repos = ["api"];
      draft.outsideGrant = "none";
      draft.journeyEvidence = "blocked";
      draft.citedCommits = [sha.slice(0, 7)];
      draft.comment = `The landed commit is ${sha.slice(0, 7)}.`;
    });
    const env = harness(ground);
    env.deps.cwd = dir;
    env.deps.lookupHead = () => sha;
    let heals = 0;
    env.deps.ownerHeal = async () => {
      heals += 1;
      return '{"heal":"wait"}';
    };
    const result = await runTicket(env.deps, ticket());
    rmSync(dir, { recursive: true, force: true });
    assert.equal(result.outcome, "journey-missing");
    assert.equal(heals, 1);
    assert.equal(env.state(), "Todo");
  });

  it("heals an already-shipped blocked ticket and does not start a second walk", async () => {
    const ground = handoffText((draft) => {
      draft.verdict = "ALREADY SHIPPED";
      draft.workOrder = null;
      draft.repos = ["api"];
      draft.outsideGrant = "none";
      draft.journeyEvidence = "blocked";
    });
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
      return '{"heal":"wait"}';
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.state(), "Todo");
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0] ?? "", /Open the running build/);
    assert.equal(heals, 1);
  });

  it("completes an already-shipped ticket that has no build acceptance matrix", async () => {
    const env = harness(handoffText((draft) => {
      draft.verdict = "ALREADY SHIPPED";
      draft.workOrder = null;
      draft.repos = ["api"];
      draft.outsideGrant = "none";
      draft.journeyEvidence = "not-applicable";
    }));
    env.deps.ticketOnTrunk = () => "shipped";
    env.deps.lookupHead = () => "shipped";
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(result.detail, "already on trunk");
    assert.equal(env.state(), "Dev Complete");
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
      if (command !== "verify") return { status: 0, stdout: JSON.stringify([{ kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" }]) };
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
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "recorded"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.deepEqual(sequence, ["verify", "file:abc", "file:canary-ref"]);
    assert.deepEqual(env.deliveryState().stageReceipts[0]?.deployed, [{ repo: "api", sha: "abc" }]);
    const proof = JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "{}") as { landed: { repo: string; sha: string }[]; validated: boolean; receipt: string };
    assert.deepEqual(proof.landed, [{ repo: "api", sha: "abc" }]);
    assert.equal(proof.validated, true);
    assert.match(proof.receipt, /e2e\/signup\.spec\.ts/);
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
      stdout: JSON.stringify([{ kind: "route-test", repo: "customer-web", path: "test/e2e/storefront-calendar.spec.ts" }]),
    });
    env.deps.journeyFileAt = ({ repo, ref, path }) =>
      repo === "customer-web" && ref === "development" && path === "test/e2e/storefront-calendar.spec.ts";
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "recorded"));
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
  });

  it("does not treat a bare path in prose as journey proof", async () => {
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
    const ground = audit("api", "recorded");
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], ground);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.notEqual(env.state(), pack.status.complete);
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
    const ground = audit("api", "recorded", [{ kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" }]);
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], ground);
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    assert.equal(runs, 0);
  });

  it("reuses a validated proof receipt for its exact landed SHA and criteria", async () => {
    const url = "https://example.test/artifacts/signup.png";
    const env = harness(BUILDABLE);
    const ground = audit("api", "recorded", [{ kind: "recording", url }]);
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
        return '{"heal":"wait"}';
      };
      await seedLandResume(env, false, [{ repo: "api", sha }], audit("api", "recorded"));
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "landed");
      assert.equal(env.state(), pack.status.complete);
      assert.equal(heals, 0);
      const proof = env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "";
      assert.match(proof, /"repo":"api"/);
      assert.match(proof, /test\/e2e\/orders\.spec\.ts/);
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
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "recorded"));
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
    await seedLandResume(env, false, [{ repo: "api", sha: "abc" }], audit("api", "recorded"));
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
    env.deps.runPackCommand = () => ({ status: 0, stdout: JSON.stringify([{ kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" }]) });
    await seedLandResume(env, false, [{ repo: "api", sha: "trunk" }], audit("api", "recorded"));
    const first = await runTicket(env.deps, ticket());
    assert.equal(first.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
    const proof = env.deliveryState().markers.find((marker) => marker.kind === "proof-receipt")?.body ?? "";
    assert.match(proof, /e2e\/signup\.spec\.ts/);
    env.deps.runPackCommand = () => ({ status: 1, stdout: "" });
    const again = await runTicket(env.deps, ticket({ stateName: pack.status.complete }));
    assert.equal(again.outcome, "landed");
    assert.equal(env.deliveryState().markers.filter((marker) => marker.kind === "proof-receipt").length, 1);
  });


  it("fails closed when an owner edit has no committed repair candidate", async () => {
    const env = harness(BUILDABLE);
    delete env.deps.ownerChange;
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
    assert.match(result.detail, /Heal did not return/);
    assert.match(result.detail, /Nothing was edited/);
    assert.equal(env.deps.pageControl?.stop, true);
    const heals = prompts.filter((prompt) => prompt.includes("Fix that owner"));
    assert.equal(heals.length, 1);
    assert.match(heals[0], /owner of the behavior/);
    assert.equal(prompts.some((prompt) => prompt.includes("Checkout")), false);
    assert.equal(env.merged(), false);
  });

  it("edits the runner once when a conflict is still stuck after the fix budget", async () => {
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
    assert.equal(env.deps.pageControl?.stop, true);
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
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    const result = await runTicket(env.deps, ticket({ labels: ["heal-exhausted", "quality-red"] }));
    assert.equal(result.outcome, "land-blocked");
    assert.equal(needsNextPage([result]), true);
    assert.equal(prompts.filter((prompt) => prompt.includes("Fix that owner")).length, 1);
  });

  it("does not treat a cause that is not in the failure as a decision", async () => {
    const env = harness(BUILDABLE);
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    env.deps.ownerHeal = async () => JSON.stringify({
      heal: "edit",
      cause: "reworded sentence about the owner",
      owner: "api/src/owner.ts",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /Nothing was edited/);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "owner-heal"), false);
    assert.equal(env.merged(), false);
  });

  it("does not write a marker when the quoted cause does not change an existing file", async () => {
    const diffs = ["new-file", "comment-only", "test-only", "missing"] as const;
    for (const diff of diffs) {
      const env = harness(BUILDABLE);
      let checks = 0;
      env.deps.forge.quality = async () => {
        checks += 1;
        return { state: "failure", detail: "quality failure" };
      };
      env.deps.ownerChange = async () => diff;
      env.deps.ownerHeal = async () => JSON.stringify({
        heal: "edit",
        cause: "quality failure",
        owner: "api/src/owner.ts",
      });
      const result = await runTicket(env.deps, ticket());
      assert.equal(result.outcome, "land-blocked", diff);
      assert.match(result.detail, /did not quote a new line/);
      assert.match(result.detail, /check is not run again/);
      assert.equal(env.deliveryState().markers.some((marker) => marker.kind === "owner-heal"), false, diff);
      assert.equal(checks, 2, diff);
      assert.equal(env.merged(), false, diff);
    }
  });

  it("stores the first edit cause and owner and pauses for the next page", async () => {
    const env = harness(BUILDABLE);
    let checks = 0;
    env.deps.forge.quality = async () => {
      checks += 1;
      return { state: "failure", detail: "quality failure" };
    };
    env.deps.ownerHeal = async () => JSON.stringify({
      heal: "edit",
      cause: "quality failure",
      owner: "api/src/owner.ts",
    });
    const result = await runTicket(env.deps, ticket({ labels: ["heal-exhausted", "quality-red"] }));
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /procedure owner was edited/);
    assert.match(result.detail, /next page resumes/);
    assert.equal(needsNextPage([result]), true);
    assert.equal(env.deps.pageControl?.stop, true);
    const heals = env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal");
    assert.equal(heals.length, 1);
    const body = JSON.parse(heals[0]?.body ?? "{}") as { key: string; type: string; reason: string; cause: string; owner: string; approach?: string };
    assert.equal(body.key, "heal:quality:api:quality failure");
    assert.equal(body.type, "quality-red");
    assert.equal(body.cause, "quality failure");
    assert.equal(body.owner, "api/src/owner.ts");
    assert.equal(body.approach, undefined);
    assert.match(body.reason, /quality failure/);
    assert.equal(checks, 2);
  });

  it("says nothing about a failure trace when the install produces none", async () => {
    const env = harness(BUILDABLE, { quality: "failure" });
    let prompt = "";
    env.deps.ownerHeal = async (input) => {
      prompt = input.prompt;
      return JSON.stringify({ heal: "edit", cause: "quality failure", owner: "api/src/owner.ts" });
    };
    await runTicket(env.deps, ticket());
    assert.match(prompt, /Quality returned no/);
    assert.doesNotMatch(prompt, /failure trace/i);
  });

  it("names the claim emit only for a repo that commits one", async () => {
    const groundPrompt = async (cwd: string) => {
      const env = harness(BUILDABLE);
      const prompts: string[] = [];
      const start = env.deps.worker.start.bind(env.deps.worker);
      env.deps.worker.start = async (input) => {
        prompts.push(input.prompt);
        return start(input);
      };
      await runTicket({ ...env.deps, cwd }, ticket());
      return prompts[0] ?? "";
    };
    const root = mkdtempSync(join(tmpdir(), "claim-emit-"));
    assert.doesNotMatch(await groundPrompt(root), /design-claims\.json/);
    for (const repo of pack.repos) {
      mkdirSync(join(root, repo.name, "tools/quality"), { recursive: true });
      writeFileSync(join(root, repo.name, "tools/quality/design-claims.json"), "{}");
    }
    assert.match(await groundPrompt(root), /design-claims\.json/);
  });

  it("accepts a cause quoted from the client failure report", async () => {
    const env = harness(BUILDABLE, { quality: "failure" });
    const report = "Element /titles did not render the season column.";
    env.deps.ownerHealContext = async () => `## Verifier failure report\n${report}`;
    env.deps.ownerHeal = async () => JSON.stringify({
      heal: "edit",
      cause: report,
      owner: "api/src/owner.ts",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /procedure owner was edited/);
    const heals = env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal");
    assert.equal(heals.length, 1);
    const body = JSON.parse(heals[0]?.body ?? "{}") as { cause: string; owner: string };
    assert.equal(body.cause, report);
    assert.equal(body.owner, "api/src/owner.ts");
  });

  it("does not write a second marker when the same cause and owner are repeated", async () => {
    const env = harness(BUILDABLE);
    const key = "heal:quality:api:quality failure";
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [{
        kind: "owner-heal",
        body: JSON.stringify({ key, type: "quality-red", reason: "no", cause: "quality failure", owner: "api/src/owner.ts" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    let checks = 0;
    env.deps.forge.quality = async () => {
      checks += 1;
      return { state: "failure", detail: "quality failure" };
    };
    env.deps.ownerChange = async () => "changed";
    const prompts: string[] = [];
    env.deps.ownerHeal = async ({ prompt }) => {
      prompts.push(prompt);
      return JSON.stringify({ heal: "edit", cause: "quality   failure", owner: "api/src/owner.ts" });
    };
    const result = await runTicket(env.deps, ticket({ labels: ["heal-exhausted"] }));
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /did not quote a new line/);
    assert.match(result.detail, /check is not run again/);
    assert.match(result.detail, /next page heals again/);
    assert.equal(needsNextPage([result]), true);
    assert.equal(checks, 2);
    assert.equal(env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal").length, 1);
    assert.match(prompts[0] ?? "", /The previous edit quoted "quality failure" in `api\/src\/owner.ts`/);
    assert.equal(env.merged(), false);
  });

  it("records a different line from the failure as a new edit when that file changed", async () => {
    const env = harness(BUILDABLE);
    const key = "heal:quality:api:quality failure";
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [{
        kind: "owner-heal",
        body: JSON.stringify({ key, type: "quality-red", reason: "no", cause: "quality failure", owner: "api/src/owner.ts" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    let checks = 0;
    env.deps.forge.quality = async () => {
      checks += 1;
      return { state: "failure", detail: "quality failure" };
    };
    env.deps.ownerChange = async () => "changed";
    env.deps.ownerHeal = async () => JSON.stringify({
      heal: "edit",
      cause: "Quality returned no on `api` branch `delivery/api-1`.",
      owner: "api/src/owner.ts",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /procedure owner was edited/);
    assert.equal(needsNextPage([result]), true);
    assert.equal(checks, 2);
    const heals = env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal");
    assert.equal(heals.length, 2);
    const body = JSON.parse(heals[1]?.body ?? "{}") as { cause: string; owner: string; key: string };
    assert.equal(body.key, key);
    assert.equal(body.cause, "Quality returned no on `api` branch `delivery/api-1`.");
    assert.equal(body.owner, "api/src/owner.ts");
  });

  it("records a different existing file as a new edit when that file changed", async () => {
    const env = harness(BUILDABLE);
    const key = "heal:quality:api:quality failure";
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [{
        kind: "owner-heal",
        body: JSON.stringify({ key, type: "quality-red", reason: "no", cause: "quality failure", owner: "api/src/owner.ts" }),
        createdAt: new Date(0).toISOString(),
      }],
    });
    let checks = 0;
    const seen: string[] = [];
    env.deps.forge.quality = async () => {
      checks += 1;
      return { state: "failure", detail: "quality failure" };
    };
    env.deps.ownerChange = async ({ owner }) => {
      seen.push(owner);
      return "changed";
    };
    env.deps.ownerHeal = async () => JSON.stringify({
      heal: "edit",
      cause: "quality failure",
      owner: "api/src/other.ts",
    });
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "land-blocked");
    assert.match(result.detail, /procedure owner was edited/);
    assert.equal(checks, 2);
    assert.deepEqual(seen, ["api/src/other.ts"]);
    const heals = env.deliveryState().markers.filter((marker) => marker.kind === "owner-heal");
    assert.equal(heals.length, 2);
    const body = JSON.parse(heals[1]?.body ?? "{}") as { cause: string; owner: string };
    assert.equal(body.cause, "quality failure");
    assert.equal(body.owner, "api/src/other.ts");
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

  it("resumes an open pull request recorded without a branch template", async () => {
    const env = harness(BUILDABLE);
    const branch = "delivery-loop/worker/op-1";
    await seedWorkOrder(env, audit("api"));
    const state = await env.deps.tracker.stateStore.readDeliveryState("API-1");
    await env.deps.tracker.stateStore.writeDeliveryState("API-1", {
      ...state,
      markers: [
        ...state.markers,
        {
          kind: "land-pulls",
          body: JSON.stringify([{
            repo: "api",
            branch,
            number: 4,
            url: "https://github.com/acme/api/pull/4",
            headSha: OPEN_SHA,
          }]),
          createdAt: new Date(0).toISOString(),
        },
      ],
    });
    let starts = 0;
    env.deps.worker.start = async () => {
      starts += 1;
      return { runId: "run-1" };
    };
    env.deps.forge.listPullRequests = async (input) =>
      input.head === branch
        ? [listedPull({ number: 4, branch, base: input.base, state: "open", headSha: OPEN_SHA })]
        : [];
    env.deps.forge.mergeability = async () => ({ state: "clean", headSha: OPEN_SHA });
    env.deps.forge.squashMerge = async () => MERGED_SHA;
    const result = await runTicket(env.deps, ticket());
    assert.equal(starts, 0);
    assert.equal(result.outcome, "landed");
    assert.equal(env.state(), pack.status.complete);
  });

  it("resumes an open pull request when the saved journey is still blocked", async () => {
    const env = harness(BUILDABLE);
    surfaceBoard(env);
    const ground = audit("api, mobile", "blocked");
    let merges = 0;
    env.deps.forge.squashMerge = async () => {
      merges += 1;
      return MERGED_SHA;
    };
    env.deps.forge.listPullRequests = async (input) =>
      input.repoUrl.endsWith("/api")
        ? [listedPull({ number: 1, branch: input.head, base: input.base, state: "merged" })]
        : [listedPull({ number: 2, branch: input.head, base: input.base, state: "open", headSha: OPEN_SHA })];
    env.deps.forge.mergeability = async () => ({ state: "clean", headSha: OPEN_SHA });
    env.deps.journeyFileAt = () => false;
    const prompts: string[] = [];
    env.deps.worker.start = async (input) => {
      prompts.push(input.prompt);
      return { runId: "run-1" };
    };
    await seedWorkOrder(env, ground);
    const result = await runTicket(env.deps, ticket());
    assert.equal(prompts.filter((prompt) => prompt.includes("Do not edit files")).length, 0);
    assert.equal(prompts.filter((prompt) => prompt.includes("Fix that owner")).length, 1);
    assert.equal(merges, 1);
    assert.equal(result.outcome, "journey-missing");
    assert.equal(env.state(), "Todo");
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
    const env = harness(handoffText((draft) => { draft.verdict = "NEEDS DIAGNOSIS"; }));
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
    const commands: string[] = [];
    env.deps.runPackCommand = (command) => {
      commands.push(command);
      return { status: 0, stdout: "" };
    };
    const blocked = await ship(env.deps, "API-1");
    assert.equal(blocked.exitCode, 0);
    assert.equal(blocked.shipped, false);
    assert.match(blocked.lines.join("\n"), /BLOCKED delivery-receipt/);
    assert.deepEqual(commands, ["promote", "verify"]);
    const again = await ship(env.deps, "API-1");
    assert.equal(again.exitCode, 0);
    assert.equal(env.comments.filter((body) => body.startsWith("Ship did not run. Delivery stage delivery-stage did not pass:")).length, 1);

    commands.length = 0;
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      commands.push(`${command}`);
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const recorded = await ship(env.deps, "API-1");
    assert.equal(recorded.exitCode, 0);
    assert.match(recorded.lines.join("\n"), /COMPLETE/);
    assert.equal(env.state(), "Shipped");
    assert.ok(commands.includes("verify"));
  });

  it("recovers landed commits from trunk when a finished ticket has no land marker", async () => {
    const env = harness(BUILDABLE);
    env.comments.push(BUILDABLE);
    const deliverStage: PromotionStage = {
      id: "delivery-stage",
      target: "dev",
      authorization: "deliver",
      promoteCommand: "promote",
      repos: ["api"],
      verifyCommand: "verify",
    };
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
    env.deps.pack = {
      ...pack,
      status: { ...pack.status, complete: "Delivery Complete", shipped: "Shipped" },
      promotionStages: [deliverStage, shipStage],
    };
    env.deps.ticketOnTrunk = () => "landedsha";
    await env.deps.tracker.setState("API-1", "Delivery Complete", "a".repeat(64));
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.match(result.lines.join("\n"), /COMPLETE/);
    const landed = env.deliveryState().markers.find((marker) => marker.kind === "landed-commits")?.body ?? "";
    assert.match(landed, /landedsha/);
    assert.equal(env.state(), "Shipped");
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
      return '{"heal":"wait"}';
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
  it("observes a parked ship stage through continueCommand on the next ship", async () => {
    const env = harness(BUILDABLE);
    const stage: PromotionStage = {
      id: "approval",
      target: "approval-gate",
      authorization: "ship",
      promoteCommand: "promote",
      continueCommand: "continue",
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
    const commands: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      commands.push(command);
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command === "promote") {
        return { status: 0, stdout: `${JSON.stringify({ outcome: "parked", reason: "store release is still open" })}\n` };
      }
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
    const parked = await ship(env.deps, "API-1");
    assert.equal(parked.parked, true);
    assert.equal(env.state(), "Delivery Complete");
    const observed = await ship(env.deps, "API-1");
    assert.match(observed.lines.join("\n"), /COMPLETE/);
    assert.equal(observed.parked, false);
    assert.equal(env.state(), "Shipped");
    assert.equal(commands.includes("continue"), true);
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
        return '{"heal":"wait"}';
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
      let heldBy = "";
      env.deps.sleep = async () => { sleeps += 1; };
      env.deps.runPackCommand = (command, _cwd, stdin) => {
        const lockBody = env.deliveryState().markers.find((item) => item.kind === "ship-lock")?.body ?? "";
        heldBy = lockBody ? (JSON.parse(lockBody) as { runId: string }).runId : "";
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
      return { env, commands: () => commands, sleeps: () => sleeps, heldBy: () => heldBy };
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
      assert.equal(same.heldBy(), "run-a");
      assert.equal(same.env.deliveryState().markers.some((item) => item.kind === "ship-lock"), false);

      process.env.DELIVERY_LOOP_RUN_ID = "run-b";
      const other = await ready();
      await hold(other.env, "run-a", new Date(now + 60 * 60 * 1000).toISOString());
      const held = await ship(other.env.deps, "API-1");
      assert.equal(held.exitCode, 0);
      assert.match(held.lines.join("\n"), /waiting/);
      assert.equal(other.commands(), 0);
      assert.equal(other.sleeps(), 0);
      const stillHeld = JSON.parse(other.env.deliveryState().markers.find((item) => item.kind === "ship-lock")?.body ?? "{}") as { runId: string };
      assert.equal(stillHeld.runId, "run-a");

      const finished = await ready();
      finished.env.deps.githubRunActive = (runId) => (runId === "47550162133" ? false : null);
      await hold(finished.env, "47550162133", new Date(now + 60 * 60 * 1000).toISOString());
      const stole = await ship(finished.env.deps, "API-1");
      assert.equal(stole.exitCode, 0);
      assert.ok(finished.commands() > 0);
      assert.equal(finished.heldBy(), "run-b");
      assert.equal(finished.env.deliveryState().markers.some((item) => item.kind === "ship-lock"), false);

      const expired = await ready();
      await hold(expired.env, "run-a", new Date(now - 1).toISOString());
      const taken = await ship(expired.env.deps, "API-1");
      assert.equal(taken.exitCode, 0);
      assert.ok(expired.commands() > 0);
      assert.equal(expired.heldBy(), "run-b");
      assert.equal(expired.env.deliveryState().markers.some((item) => item.kind === "ship-lock"), false);

      delete process.env.DELIVERY_LOOP_RUN_ID;
      process.env.GITHUB_RUN_ID = "4242";
      const gha = await ready();
      const fromGithub = await ship(gha.env.deps, "API-1");
      assert.equal(fromGithub.exitCode, 0);
      assert.equal(gha.heldBy(), "4242");
      assert.equal(gha.env.deliveryState().markers.some((item) => item.kind === "ship-lock"), false);
    } finally {
      if (previousRun === undefined) delete process.env.DELIVERY_LOOP_RUN_ID;
      else process.env.DELIVERY_LOOP_RUN_ID = previousRun;
      if (previousGithub === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = previousGithub;
    }
  });

  it("does not sleep for 30 seconds in the ship path", async () => {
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
    const slept: number[] = [];
    env.deps.sleep = async (ms) => { slept.push(ms); };
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.equal(slept.includes(30_000), false);
  });

  it("renews an expired AWS session before a ship stage command copies it", async () => {
    const { createServer } = await import("node:http");
    const { chmodSync } = await import("node:fs");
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
    const bin = mkdtempSync(join(tmpdir(), "aws-stage-"));
    const log = join(bin, "aws.log");
    const seen = join(bin, "seen-key");
    writeFileSync(join(bin, "aws"), `#!/bin/sh
echo "$@" >> "${log}"
case "$*" in
  *get-caller-identity*) echo "An error occurred (ExpiredTokenException) when calling the GetCallerIdentity operation: The security token included in the request is expired" >&2; exit 255 ;;
  *assume-role-with-web-identity*) echo '{"Credentials":{"AccessKeyId":"ASIANEW","SecretAccessKey":"new-secret","SessionToken":"new-session"}}' ;;
  *) exit 1 ;;
esac
`);
    chmodSync(join(bin, "aws"), 0o755);
    const oidc = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: "oidc-jwt" }));
    });
    await new Promise<void>((resolve) => oidc.listen(0, "127.0.0.1", resolve));
    const address = oidc.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const previous = {
      PATH: process.env.PATH,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN: process.env.AWS_SESSION_TOKEN,
      AWS_ROLE_ARN: process.env.AWS_ROLE_ARN,
      ACTIONS_ID_TOKEN_REQUEST_URL: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    };
    process.env.PATH = `${bin}:${previous.PATH ?? ""}`;
    process.env.AWS_ACCESS_KEY_ID = "ASIAOLD";
    process.env.AWS_SECRET_ACCESS_KEY = "old-secret";
    process.env.AWS_SESSION_TOKEN = "old-session";
    process.env.AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/qws-gha-workspace";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = `http://127.0.0.1:${port}/token`;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "request-token";
    const order: string[] = [];
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      order.push(`${command}:${process.env.AWS_ACCESS_KEY_ID ?? ""}`);
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command === "promote") writeFileSync(seen, process.env.AWS_ACCESS_KEY_ID ?? "");
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    try {
      const result = await ship(env.deps, "API-1");
      assert.equal(result.exitCode, 0);
      assert.equal(readFileSync(seen, "utf8"), "ASIANEW");
      assert.match(readFileSync(log, "utf8"), /get-caller-identity/);
      assert.match(readFileSync(log, "utf8"), /assume-role-with-web-identity/);
      assert.equal(order.some((row) => row.startsWith("promote:ASIANEW")), true);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await new Promise<void>((resolve, reject) => oidc.close((error) => error ? reject(error) : resolve()));
    }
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

  it("ships from the stored work order when a later comment is not a work order", async () => {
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
    await env.deps.tracker.comment("API-1", "Trunk already has the fix.");
    env.deps.runPackCommand = (command, _cwd, stdin) => {
      const planned = shipPlan(stdin);
      if (planned) return planned;
      if (command !== "verify") return { status: 0, stdout: "" };
      const input = JSON.parse(stdin) as { stageId: string; target: string; criteriaRevision?: string; landedShas?: { repo: string; sha: string }[] };
      return { status: 0, stdout: receiptFor({ stageId: input.stageId, target: input.target, criteriaRevision: input.criteriaRevision ?? "", deployed: input.landedShas ?? [] }) };
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.doesNotMatch(result.lines.join("\n"), /acceptance-matrix/);
    const restored = JSON.parse(env.deliveryState().markers.find((marker) => marker.kind === "work-order")?.body ?? "{}") as { ground?: string };
    assert.match(restored.ground ?? "", /single-charge/);
  });

  it("blocks a ship whose record has no acceptance matrix without throwing", async () => {
    const env = harness("no packet");
    env.deps.pack = {
      ...pack,
      promotionStages: [{
        id: "manual-record",
        target: "completion-record",
        authorization: "ship",
        promoteCommand: "promote",
        repos: ["api"],
        verifyCommand: "verify",
        parkSuccess: false,
        writeStatus: false,
        approval: { source: "list", issues: ["API-1"] },
      }],
    };
    const result = await ship(env.deps, "API-1");
    assert.equal(result.exitCode, 0);
    assert.match(result.lines.join("\n"), /BLOCKED acceptance-matrix/);
    assert.equal(env.comments.filter((body) => body.startsWith("Ship did not run.")).length, 1);
    const again = await ship(env.deps, "API-1");
    assert.equal(again.exitCode, 0);
    assert.equal(env.comments.filter((body) => body.startsWith("Ship did not run.")).length, 1);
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
    env.deps.ownerHeal = async () => "edit";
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
    const blocked = await ship(env.deps, "API-1");
    assert.equal(blocked.exitCode, 0);
    assert.equal(blocked.shipped, false);
    assert.match(blocked.lines.join("\n"), /BLOCKED delivery-receipt/);
    assert.equal(commands, 2);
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
    const staleRevision = await ship(env.deps, "API-1");
    assert.equal(staleRevision.exitCode, 0);
    assert.match(staleRevision.lines.join("\n"), /BLOCKED delivery-receipt/);
    assert.equal(commands, 4);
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
      assert.equal(childEnv?.GH_TOKEN, "stage-git-token");
      assert.equal(childEnv?.GITHUB_TOKEN, "stage-git-token");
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

  it("sends the minted stage password as GH_TOKEN", async () => {
    const env = harness(BUILDABLE);
    env.deps.pack = {
      ...pack,
      identity: "mint",
      promotionStages: [
        { id: "stage-one", target: "green-ring", authorization: "deliver", promoteCommand: "promote-one", repos: ["api"], verifyCommand: "verify-one" },
      ],
    };
    const previousToken = process.env.GH_TOKEN;
    const previousMint = process.env.DELIVERY_LOOP_GITHUB_MINT;
    process.env.GH_TOKEN = "stale-parent-token";
    process.env.DELIVERY_LOOP_GITHUB_MINT = "node -e \"process.stdout.write(JSON.stringify({token:'fresh-installation-token',expires_at:'2099-01-01T00:00:00.000Z'}))\"";
    env.deps.runPackCommand = (command, _cwd, stdin, childEnv) => {
      assert.equal(childEnv?.GH_TOKEN, "fresh-installation-token");
      assert.equal(childEnv?.GITHUB_TOKEN, "fresh-installation-token");
      assert.equal(childEnv?.DELIVERY_LOOP_GIT_PASSWORD, "fresh-installation-token");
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
      if (previousToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousToken;
      if (previousMint === undefined) delete process.env.DELIVERY_LOOP_GITHUB_MINT;
      else process.env.DELIVERY_LOOP_GITHUB_MINT = previousMint;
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
