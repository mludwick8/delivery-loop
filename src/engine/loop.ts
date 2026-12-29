import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_JOURNEY_SPEC, matchesJourneySpec } from "../../scripts/journey-proof.mjs";
import { interpretMintOutput, runMintCommand } from "../adapters/github-mint.ts";
import { retryKey } from "./retry.ts";
import { ensureAwsSession } from "./aws-session.ts";
import { assertReferencedCredentials, stageAskpassEnv, stageGitPassword } from "./credentials.ts";
import { noteMint } from "./credential-log.ts";
import { parseTypedStageOutcome, transientReason, transientWaitMs, type StageCommandResult } from "./step-outcome.ts";
import { githubRepoFromUrl, type CompareStatus, type ConnectorEnvironment, type DeliveryState, type DesignCheckProbe, type FetchLike, type ForgeAdapter, type JsonValue, type ListedPull, type LinearProgramTracker, type RuntimeConnector, type StageVerificationReceipt, type Ticket, type TrackerAdapter, type WorkerAdapter, type WorkerPhase, type WorkerResult, type WorkerRuntimeContract, type WorkerStart } from "../adapters/types.js";
import { agentHome, holdStatus, repoByName, unblockingStates, workerKeyNames, type ProjectPack, type PromotionStage, type RepoSpec } from "../schema/pack.js";
import {
  designRepairText,
  designRepo,
  designWorkOrderStop,
  figmaReadStop,
  figmaTokenValue,
  ticketFigmaUrls,
} from "./design-gate.ts";
import { releaseVersionFromTag } from "./engine-heal.ts";
import { parseFailureTraceText } from "../quality/failure-trace.ts";
import { selectIntakeStarts, type IntakeCandidate } from "./intake-parallel.ts";
import { isGithubActionsRunActive } from "./github-run-status.js";
import {
  compileDeliveryProgramFromLinear,
  currentProgramSlice,
  evaluateGraphReady,
  formatDeliveryProgramContext,
  formatGroundingCommentSample,
  latestDeliveryLeaseStamp,
  landingShaNeedsRebuild,
  machineLabelsToClearOnTerminal,
  pageBudgetRemainingMs,
  PIPELINE_LEASE_POLL_MS,
  qualityRunUnscheduled,
  QUALITY_NO_RUN_MS,
  shouldStealDeliveryLease,
  shouldStopForPageReserve,
  unscheduledQualityDue,
  DELIVERY_LEASE_TTL_MS,
  type CompileProgramResult,
  type DeliveryLeaseStamp,
} from "./linear-harness-policy.js";
import { confirmLandBranches, lookupRemoteHead, renderBranch } from "./land-branches.js";
import {
  citedCommitShas,
  diagnosisSettled,
  INTAKE_ANSWER_KIND,
  intakeAnswerBody,
  intakeAnswerCurrent,
  invariantExists,
  investigationBlocksBuild,
  journeyEvidenceBlocksBuild,
  journeyEvidenceProven,
  journeyRequiresProof,
  parkStateForVerdict,
  parseJourneyEvidence,
  parseJourneyProofs,
  publishedHandoff,
  foreignRingJoin,
  joinedEvidenceNote,
  parseStructuredJourneyProof,
  parseOutsideGrant,
  parsePriorRequest,
  parseVerdict,
  verdictForGround,
  acceptanceMatrixText,
  parseWorkOrder,
  priorRequestBlocksBuild,
  repoNames,
  type AcceptanceCriterion,
} from "./packet.js";
import {
  parseHypothesis,
  sameHypothesis,
  type QualityCause,
  type QualitySample,
} from "./quality-cause.js";
import { startServices, type ServiceRuntime } from "./services.ts";
import {
  classifyOwnerDiff,
  editCounts,
  failureTypeForHealKey,
  healChoice,
  HEAL_DECISION_JSON,
  ownerHealPrompt,
  parseHealOwner,
  recordedDiagnosis,
  shipNoSignature,
  UNCHANGED_APPROACH,
  type HealDiagnosis,
  type HealVerdict,
  type OwnerChangeKind,
} from "./stall.js";
import { buildRunObservation, recordTrace, traceSink, type RunObservation, type TraceSink } from "./trace.js";

/** A committed owner edit the runner is about to land. Text alone never proves that the owner changed. */
export type OwnerRepairCandidate = {
  repoUrl: string;
  branch: string;
  head: string;
};

export type LoopDeps = {
  pack: ProjectPack;
  tracker: TrackerAdapter & Partial<LinearProgramTracker>;
  worker: WorkerAdapter;
  forge: ForgeAdapter;
  /** Selected cloud/runtime connector. Absent keeps the engine's default runtime behavior. */
  runtime?: RuntimeConnector;
  nowMs?: number;
  pageStartedAtMs?: number | null;
  invariantsMarkdown?: string;
  cwd?: string;
  /** Override for tests. Default starts pack services around deliver and sweep. */
  serviceRuntime?: Partial<ServiceRuntime>;
  maxQualityPolls?: number;
  /** Tracker project name. Limits intake and loads the sibling snapshot. */
  project?: string | null;
  /** Stop after the ground verdict. The build and land path does not run. */
  until?: "ground";
  /** Compiled once per sweep. Ground and build prompts include it. */
  program?: CompileProgramResult | null;
  /** Override for tests. Default asks `gh` whether the stamped run is still live. */
  githubRunActive?: (runId: string | null) => boolean | null;
  /** Override for tests. Default is `git ls-remote` for refs/heads/<branch>. */
  lookupHead?: (repoUrl: string, branch: string) => string | null;
  /** Override for tests. Default waits 30s between quality checks. */
  sleep?: (ms: number) => Promise<void>;
  qualityPollMs?: number;
  /** How long a missing Actions run stays missing before the lander requests one. */
  qualityNoRunMs?: number;
  /** Fix attempts after a red quality check. This override wins, then `DELIVERY_LOOP_CI_FIX_MAX`, then 5. */
  ciFixMax?: number;
  /**
   * Shared with every ticket on this page. An owner edit sets `stop` so the
   * page ends and the next page loads the edited trunk.
   */
  pageControl?: { stop: boolean; healed: string[]; verdicts?: Record<string, HealVerdict> };
  /**
   * An explicit command may open the same owner edit; sweep otherwise uses
   */
  ownerHeal?: (input: {
    prompt: string;
    repoUrl: string;
    baseRef: string;
    identifier: string;
    criteriaRevision: string;
    deadline: number;
  }) => Promise<WorkerResult | string | void>;
  /** Client policy that must allow the exact owner repair before landing. */
  validateOwnerRepair?: (input: {
    identifier: string;
    criteriaRevision: string;
    repo: RepoSpec;
    candidate: OwnerRepairCandidate;
    base: string;
  }) => Promise<void>;
  /**
   * Set only when `validateOwnerRepair` independently rejects a test change that
   * proves less. A test file can then be the owner of a failure.
   */
  checkRepairsReviewed?: boolean;
  /**
   * Whether the named owner file changed on the landed commit.
   * Tests pass this. The default reads git and returns `missing` when it cannot.
   */
  ownerChange?: (input: { owner: string; ticket: string }) => Promise<OwnerChangeKind> | OwnerChangeKind;
  /** Client-owned failure evidence for an owner-heal prompt. */
  ownerHealContext?: (input: {
    identifier: string;
    criteriaRevision: string;
    reason: string;
  }) => Promise<string | undefined>;
  /** Override for tests. Default comes from `pack.trace` and drops the receipt when that is `none`. */
  trace?: TraceSink;
  /** Runs `qualityCommand` when `check` is `command`. Default runs it in the checkout. */
  runCommand?: (
    command: string,
    cwd: string,
    env?: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => { status: number | null; stdout?: string; stderr?: string };
  /**
   * Figma REST token. `null` means the token is absent. Unset reads
   * `design.figmaTokenEnv`, which defaults to FIGMA_ACCESS_TOKEN.
   */
  figmaToken?: string | null;
  /** Override for tests. Default is global fetch. The token is not written into prompts. */
  figmaFetch?: FetchLike;
  /** Frame read for the ground prompt. Set for the current ticket only. */
  figmaGroundBlock?: string;
  /**
   * Runs a pack command with stdin. Default is a shell in the checkout.
   * Symbol and journey commands use this.
   */
  runPackCommand?: (
    command: string,
    cwd: string,
    stdin: string,
    env?: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => { status: number | null; stdout: string; stderr?: string; timedOut?: boolean } | Promise<{ status: number | null; stdout: string; stderr?: string; timedOut?: boolean }>;
  /**
   * Second read of a red SHA, the trunk tip, and whether the worker image
   * matches the workflow. Null fields mean this install did not measure them.
   * Default is all null, so the cause is read from the log text.
   */
  qualityContext?: (input: {
    repoUrl: string;
    headSha: string;
    detail: string;
  }) => Promise<{
    rerun: QualitySample | null;
    trunk: QualitySample | null;
    commandMatchesWorkflow: boolean | null;
  }>;
  /**
   * True when a route-test proof is on `ref`. Default reads the checkout with git.
   * A recording URL is not a file.
   */
  journeyFileAt?: (input: { repo: string; ref: string; path: string }) => boolean;
  /**
   * Commit on `repo.trunk` whose subject names the ticket. Null means none.
   * Default reads the checkout with git.
   */
  ticketOnTrunk?: (input: { repo: RepoSpec; identifier: string }) => string | null;
  /**
   * True when `ref` already contains `sha`. Default is `git merge-base --is-ancestor`
   * in the checkout. A missing checkout is false, so promote still runs.
   */
  deployRefContains?: (input: { repoUrl: string; ref: string; sha: string }) => boolean;
  /**
   * Receives one event when a ticket enters ground, build, or land, and one
   * when that ticket finishes. Default writes a single line to stdout.
   */
  report?: (event: TicketProgress) => void;
  /**
   * Proof, promote, ship, and land success lines. Default writes to stderr.
   * Credential calls use the process credential log.
   */
  engineLog?: (line: string) => void;
  /** Must exclude all other runners for this ticket until the callback finishes. */
  withTicketLock?: (identifier: string, run: () => Promise<TicketResult>) => Promise<TicketResult>;
};

const deliveryStateCache = new WeakMap<LoopDeps, Map<string, DeliveryState>>();

async function readDeliveryState(deps: LoopDeps, ticket: Ticket): Promise<DeliveryState> {
  let states = deliveryStateCache.get(deps);
  if (!states) deliveryStateCache.set(deps, (states = new Map()));
  const cached = states.get(ticket.identifier);
  if (cached) return cached;
  const stored = await deps.tracker.stateStore.readDeliveryState(ticket.identifier);
  const workOrder = stored.markers.find((marker) => marker.kind === "work-order");
  let savedRevision: string | null = null;
  if (workOrder) {
    try {
      const parsed: unknown = JSON.parse(workOrder.body);
      if (parsed !== null && typeof parsed === "object" && "criteriaRevision" in parsed && typeof parsed.criteriaRevision === "string") {
        savedRevision = parsed.criteriaRevision;
      }
    } catch {
      savedRevision = null;
    }
  }
  const staleWorkOrder = Boolean(workOrder && savedRevision !== ticket.criteriaRevision);
  const intakeAnswer = stored.markers.find((marker) => marker.kind === INTAKE_ANSWER_KIND);
  const staleIntake = Boolean(intakeAnswer && !intakeAnswerCurrent(intakeAnswer.body, ticket.criteriaRevision));
  const dropKinds = new Set<string>();
  if (staleWorkOrder) {
    for (const kind of ["work-order", "land-resume", "land-pulls", "landed-commits", "proof-receipt", "active-promotion-stage"]) {
      dropKinds.add(kind);
    }
  }
  if (staleIntake) dropKinds.add(INTAKE_ANSWER_KIND);
  const markers = dropKinds.size > 0
    ? stored.markers.filter((marker) => !dropKinds.has(marker.kind))
    : stored.markers;
  const stageReceipts = stored.stageReceipts.filter((receipt) => receipt.criteriaRevision === ticket.criteriaRevision);
  const changed = staleWorkOrder || staleIntake || stageReceipts.length !== stored.stageReceipts.length;
  const state: DeliveryState = changed ? { ...stored, markers, stageReceipts } : stored;
  if (changed) await deps.tracker.stateStore.writeDeliveryState(ticket.identifier, state);
  states.set(ticket.identifier, state);
  return state;
}

async function keepJoinedEvidence(deps: LoopDeps, ticket: Ticket, ownerId: string, handoff: string): Promise<void> {
  const owner = await deps.tracker.get(ownerId);
  const note = joinedEvidenceNote(ticket.identifier, ticket.title, ticket.body, handoff);
  const marker = note.split("\n", 1)[0] ?? "";
  if (owner.comments.some((comment) => comment.body.includes(marker))) return;
  await deps.tracker.comment(ownerId, note);
}

async function diagnosisAnswerHeld(deps: LoopDeps, ticket: Ticket): Promise<boolean> {
  const state = await readDeliveryState(deps, ticket);
  const marker = state.markers.find((item) => item.kind === INTAKE_ANSWER_KIND);
  return Boolean(marker && intakeAnswerCurrent(marker.body, ticket.criteriaRevision));
}

async function writeDeliveryState(deps: LoopDeps, ticket: Ticket, state: DeliveryState): Promise<void> {
  await deps.tracker.stateStore.writeDeliveryState(ticket.identifier, state);
  deliveryStateCache.get(deps)?.set(ticket.identifier, state);
}

async function writeMarker(deps: LoopDeps, ticket: Ticket, kind: string, body: string): Promise<void> {
  const state = await readDeliveryState(deps, ticket);
  const markers = state.markers.filter((marker) => marker.kind !== kind);
  markers.push({ kind, body, createdAt: new Date(deps.nowMs ?? Date.now()).toISOString() });
  await writeDeliveryState(deps, ticket, { ...state, markers });
}

async function removeMarker(deps: LoopDeps, ticket: Ticket, kind: string): Promise<void> {
  const state = await readDeliveryState(deps, ticket);
  const markers = state.markers.filter((marker) => marker.kind !== kind);
  if (markers.length !== state.markers.length) await writeDeliveryState(deps, ticket, { ...state, markers });
}

function visibleComments(ticket: Ticket): Ticket["comments"] {
  return ticket.comments.filter(({ body }) => !/<!--\s*delivery-loop-state:v2:/i.test(body));
}

/** ground, build, and land are in progress. done is the ticket result. */
export type TicketProgress =
  | { identifier: string; phase: "ground" | "build" | "land" }
  | {
      identifier: string;
      phase: "done";
      outcome: TicketResult["outcome"];
      detail: string;
    };
export type EligibilityResult = {
  outcome: "eligible" | "blocked" | "already-complete";
  reasonCode: string;
  reason: string;
};

type PolicyResult = EligibilityResult | {
  outcome: "policy-error";
  reasonCode: "policy-error";
  reason: string;
};

type EligibilityAuditResult = { identifier: string } & PolicyResult;
class EligibilityGateError extends Error {
  constructor(readonly decision: PolicyResult) {
    super(`${decision.reasonCode}: ${decision.reason}`);
  }
}



export type TicketResult = {
  identifier: string;
  outcome:
    | "skipped-graph"
    | "skipped-lease"
    | "skipped-page"
    | "skipped-settled"
    | "verdict"
    | "missing-connector"
    | "missing-credential"
    | "invalid-packet"
    | "landed"
    | "quality-failed"
    | "quality-pending"
    | "quality-unscheduled"
    | "land-blocked"
    | "land-empty"
    | "trunk-waiting"
    | "ship-blocked"
    | "journey-missing"
    | "worker-failed"
    | "worker-running"
    | "worker-uncertain"
    | "blocked"
    | "already-complete"
    | "policy-error";
  detail: string;
  reasonCode?: string;
};

/**
 * A designed pause writes `chain=true` and the next page loads the trunk.
 * That pause is not a failed run. Only a policy error fails the process.
 */
export function deliveryExitCode(result: { outcome: string }): number {
  return result.outcome === "policy-error" ? 1 : 0;
}

const PROGRESS_DETAIL_MAX = 200;

/** One log line. Phase lines name the wait. The done line names the result. */
export function formatTicketProgress(event: TicketProgress): string {
  if (event.phase !== "done") return `${event.identifier} ${event.phase}`;
  const detail = event.detail.replace(/\s+/g, " ").trim();
  if (!detail) return `${event.identifier} ${event.outcome}`;
  const short = detail.length > PROGRESS_DETAIL_MAX ? `${detail.slice(0, PROGRESS_DETAIL_MAX - 3)}...` : detail;
  return `${event.identifier} ${event.outcome} ${short}`;
}

function noteTicket(deps: LoopDeps, event: TicketProgress): void {
  if (deps.report) {
    deps.report(event);
    return;
  }
  process.stdout.write(`${formatTicketProgress(event)}\n`);
}

function noteEngine(deps: LoopDeps, line: string): void {
  const text = `[delivery-loop] ${line}`;
  if (deps.engineLog) {
    deps.engineLog(text);
    return;
  }
  process.stderr.write(`${text}\n`);
}

function noteDone(deps: LoopDeps, result: TicketResult): void {
  noteTicket(deps, {
    identifier: result.identifier,
    phase: "done",
    outcome: result.outcome,
    detail: result.detail,
  });
}

function leaseRunToken(runId: string): string {
  try {
    const parsed = JSON.parse(runId) as { agentId?: string };
    if (parsed.agentId && /^[A-Za-z0-9_.-]+$/.test(parsed.agentId)) return parsed.agentId;
  } catch {
    /* plain id */
  }
  if (/^[A-Za-z0-9_.-]+$/.test(runId)) return runId;
  return "pending";
}

const activeTicketLock = new AsyncLocalStorage<{ deps: LoopDeps; identifier: string }>();

function workerContract(worker: WorkerAdapter, phase?: string): WorkerRuntimeContract {
  if (typeof worker.contractFor !== "function") {
    return { lease: "none", publication: "worker", scope: worker.kind };
  }
  const contractPhase =
    phase === "ground" || phase === "build" || phase === "owner-heal" || phase === "repair"
      ? phase
      : undefined;
  return worker.contractFor({
    prompt: "",
    repoUrl: "",
    baseRef: "",
    ...(contractPhase ? { phase: contractPhase } : {}),
  });
}

/**
 * A runner-published worker returns a patch; it cannot push a fix itself.
 * Red candidate checks therefore use the runner's same-branch repair path.
 */
function runnerPublished(deps: LoopDeps): boolean {
  return workerContract(deps.worker).publication === "runner";
}

function requireActiveTicketLock(deps: LoopDeps, ticket: Ticket, phase?: string): void {
  const held = activeTicketLock.getStore();
  if (
    workerContract(deps.worker, phase).lease === "atomic" &&
    (held?.deps !== deps || held.identifier !== ticket.identifier)
  ) {
    throw new Error("This worker requires an active atomic ticket lock");
  }
}

class WorkerUncertainError extends Error {
  constructor(detail?: string) {
    const text = detail?.trim();
    super(
      text
        ? `Worker status is uncertain: ${text.slice(0, 500)}`
        : "Worker status is uncertain; no replacement was started",
    );
  }
}

const WORKER_PHASE = {
  ground: "ground",
  build: "build",
  repair: "repair",
  cifix: "repair",
  "owner-heal": "owner-heal",
} as const satisfies Record<string, WorkerPhase>;

type WorkerLifecyclePhase = keyof typeof WORKER_PHASE;

async function startWorker(
  deps: LoopDeps,
  ticket: Ticket,
  phase: WorkerLifecyclePhase,
  input: WorkerStart,
): Promise<{ runId: string }> {
  requireActiveTicketLock(deps, ticket, phase);
  let reserved = "";
  let started: { runId: string };
  try {
    started = await deps.worker.start({
      ...input,
      phase: WORKER_PHASE[phase],
      criteriaRevision: ticket.criteriaRevision,
      identifier: ticket.identifier,
      onDispatch: async (runId) => {
        if (reserved) throw new WorkerUncertainError();
        if (leaseRunToken(runId) === "pending") throw new Error("Invalid worker dispatch ID");
        await noteLiveRun(deps, ticket, phase, runId);
        reserved = runId;
      },
    });
  } catch (error) {
    if (reserved) throw new WorkerUncertainError();
    throw error;
  }
  if (reserved && started.runId !== reserved) throw new WorkerUncertainError();
  if (!reserved) await noteLiveRun(deps, ticket, phase, started.runId);
  return started;
}

async function noteLiveRun(
  deps: LoopDeps,
  ticket: Ticket,
  phase: string,
  runId: string,
): Promise<void> {
  const token = leaseRunToken(runId);
  if (token === "pending") return;
  const now = deps.nowMs ?? Date.now();
  await writeMarker(deps, ticket, "delivery-lease", leaseMarkerBody(now, phase, token));
}

/** 401 and 403 from the forge. Message text is not a signal. */
export function ownerOnlyLandFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { httpStatus?: unknown }).httpStatus;
  return status === 401 || status === 403;
}

function leaseMarkerBody(nowMs: number, phase: string, runId: string): string {
  const gha = process.env.GITHUB_RUN_ID?.trim() ?? "";
  return JSON.stringify({
    schemaVersion: 2,
    expiresAt: new Date(nowMs + DELIVERY_LEASE_TTL_MS).toISOString(),
    ghaRunId: /^\d+$/.test(gha) ? gha : null,
    cursorAgentId: /^bc-[a-z0-9-]+$/i.test(runId) ? runId : null,
    cursorRunId: runId,
    cursorPhase: phase,
  });
}

const RELEASE_LEASE = JSON.stringify({ schemaVersion: 2, released: true });

/** A pending run id is the placeholder written before a child exists. */
function previousOwnerActive(
  stamp: DeliveryLeaseStamp,
  deps: LoopDeps,
): boolean | null {
  if (stamp.ghaRunId) {
    // A page of this same hosted run owns the lease and may rejoin its worker.
    // A different run must prove this one is gone before taking over.
    if (stamp.ghaRunId === (process.env.GITHUB_RUN_ID?.trim() ?? "")) return false;
    const ask = deps.githubRunActive ?? ((id) => isGithubActionsRunActive(id));
    return ask(stamp.ghaRunId);
  }
  if (stamp.cursorRunId === "pending") return false;
  return null;
}

function leaseIsHeld(stamp: DeliveryLeaseStamp, nowMs: number, deps: LoopDeps): boolean {
  if (stamp.expiresAt === null || nowMs >= stamp.expiresAt) return false;
  return !shouldStealDeliveryLease({
    hasLeaseLabel: true,
    expiresAt: stamp.expiresAt,
    nowMs,
    previousGhaRunActive: previousOwnerActive(stamp, deps),
  });
}

function readIfPresent(cwd: string, rel: string): string {
  const abs = join(cwd, rel);
  return existsSync(abs) ? readFileSync(abs, "utf8") : "";
}

function listedDocs(cwd: string, paths: string[] | undefined): string[] {
  return (paths ?? []).map((rel) => readIfPresent(cwd, rel)).filter(Boolean);
}

/** Package-owned law. Install prompt files come after this and do not replace it. */
function universalConduct(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(join(here, "../../conduct/conduct/SKILL.md"), "utf8");
}

const GENERIC_GROUND = [
  "Check the ticket against the code. Do not edit files. Do not call the tracker.",
  "Reason in prose. End with one JSON object, the handoff. The prose is not a field.",
  "The object has verdict, comment, ringJoin, priorRequest, outsideGrant, evidence, killedAlternatives, journeyEvidence, journeyProofs, citedCommits, harnessPacket, designSource, repos, and workOrder.",
  "verdict is BUILDABLE, NEEDS DIAGNOSIS, NEEDS RESCOPE, WRONG DIAGNOSIS, ALREADY SHIPPED, or DUPLICATE.",
  "ringJoin is none or another open ticket id for this same incident. Title wording is not the key.",
  "workOrder has repos, allowlist, invariant, decision, symbols, validation, criteria, and stop. criteria is a list of { id, text, source }.",
].join("\n");

function criteriaMatrix(criteria: readonly AcceptanceCriterion[]): string {
  const stages = criteria.some((row) => row.stages && row.stages.length > 0);
  const repos = criteria.some((row) => row.repos && row.repos.length > 0);
  const head = ["ID", "Text", "Source", ...(stages ? ["Stages"] : []), ...(repos ? ["Repos"] : [])];
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    "## Acceptance criteria",
    line(head),
    line(head.map(() => "---")),
    ...criteria.map((row) => line([
      row.id,
      row.text.replaceAll("|", "\\|"),
      row.source.replaceAll("|", "\\|"),
      ...(stages ? [row.stages?.join(", ") ?? ""] : []),
      ...(repos ? [row.repos?.join(", ") ?? ""] : []),
    ])),
  ].join("\n");
}

function groundPrompt(ticket: Ticket, deps: LoopDeps): string {
  const cwd = deps.cwd ?? process.cwd();
  const docs = listedDocs(cwd, deps.pack.prompts?.ground);
  return [
    universalConduct(),
    ...(docs.length > 0 ? docs : [GENERIC_GROUND]),
    programBlock(ticket, deps, "ground"),
    `Ticket ${ticket.identifier}: ${ticket.title}`,
    ticket.body,
    "",
    "## Existing comments",
    formatGroundingCommentSample(visibleComments(ticket)),
    "",
    "This send is for this issue only. Do not edit files. Do not call the tracker.",
    "Follow the documents above. Reason in prose, then end with one JSON handoff. The prose is not a field. One fence is accepted. A second object is not.",
    "When verdict is BUILDABLE, workOrder is the work order. The invariant is a heading in the invariants file, or prefix/slug from a heading file the install lists.",
    "decision is one sentence that cites that id. symbols are repo/path#symbol. repos are names from the land-repo list.",
    "criteria is the acceptance matrix: stable unique ids, exact text, and source. Preserve every distinct requirement from the ticket and linked evidence.",
    "Build and stage verification reuse those ids and that text.",
    "A criterion may name stages and repos. An omitted list applies it to every stage, or to every repo that stage landed. A stage receipt covers exactly the criteria that apply to it. Evidence from another stage is not reused.",
    "Every BUILDABLE handoff sets priorRequest to { kind: none }, { kind: kept }, { kind: replaced, identifier }, or { kind: ask }.",
    "none means no written rule asked for the current behavior. kept means one did and this ticket keeps it. replaced names the ticket this one undoes. ask means a rule asked for the current behavior and this ticket does not undo it. The runner records ask as kept.",
    "A missing priorRequest, or replaced without a ticket id, stays in intake. ask does not. With no symbols, ask closes the ticket as already done. With symbols, the same land path continues. The verdict stays BUILDABLE.",
    "Look only at the install's invariant and decision documents and at commit subjects that already name a ticket. No sentence means none.",
    "Every BUILDABLE handoff sets outsideGrant to none or open.",
    "none means the done-state is code this repository can land.",
    "open means that anything blocked by the external grant remains incomplete. The runner will not mark the ticket complete; build the code this repository owns.",
    "A missing outsideGrant stays in intake. Reading a vendor's documentation is not the grant.",
    "Every BUILDABLE handoff that read a live system sets evidence to queried and killedAlternatives to one string per explanation, each containing probe:.",
    "A cited query is the start of the investigation. While two records disagree, the verdict stays NEEDS DIAGNOSIS. A code change waits until a probe shows the outside system did what we asked and this repository's code did something else.",
    "evidence not-applicable means nothing is already wrong. not-applicable is unfinished when a live system was read. A cited query without a killed alternative stays in intake.",
    "Every BUILDABLE handoff sets journeyEvidence to recorded, not-applicable, or blocked.",
    "Classify journeyEvidence from the outcome a person finishes in the code, not from whether the ticket named a screen.",
    "A criterion is an outcome a person finishes on that journey. The proof performs that outcome. Showing that the reported symptom is gone is not that proof.",
    "not-applicable means the done-state is not a journey a person walks.",
    `recorded means journeyProofs names the proof. A web proof is { kind: recording, url } for an https recording or screenshot (png, jpg, jpeg, webp, gif, mp4, webm, mov, or an /artifacts/ URL). A mobile proof is { kind: route-test, repo, path } on the exact landed commit whose path matches \`${deps.pack.journeySpec?.trim() || DEFAULT_JOURNEY_SPEC}\`. A sentence is not proof. A PostHog replay or embedded link on posthog.com counts. A presigned link that expires does not. A spec outside that pattern stays in intake. If the route test is not on the landed commit, the engine checks configured delivery-stage refs (or the repo trunk when refs are not configured); promotion receipts remain bound to the exact landed SHAs and criteria revision.`,
    "blocked means this run did not produce the proof. The build still verifies it, and the ticket stays off complete until the proof is real. A missing journeyEvidence stays in intake. not-applicable is the only value that skips the walk. The build re-checks the change and may raise not-applicable. It does not lower recorded or blocked.",
    `Enabled connectors: ${deps.pack.connectors.join(", ") || "(none)"}`,
    landRepoLine(deps.pack),
    designPromptLines(ticket, deps),
  ].join("\n\n");
}

function designPromptLines(ticket: Ticket, deps: LoopDeps): string {
  const frames = ticketFigmaUrls(ticket);
  const repos = deps.pack.design?.repos ?? [];
  const lines = [
    "When a Figma frame is listed below, designSource is that URL. The runner stops when the field is missing.",
    "When no Figma frame is listed and a land repo is a UI repo, workOrder.validation includes that repo's UI check command. The runner reads the check on the pull request head and stops when it is missing or red.",
  ];
  const emitsClaims = deps.pack.repos.some((repo) =>
    existsSync(join(repoCheckoutDir(deps.cwd ?? process.cwd(), repo, deps.pack), "tools/quality/design-claims.json")));
  if (emitsClaims) {
    lines.push("Ground and build read the committed claim emit at tools/quality/design-claims.json. They do not parse a Figma node, a ticket spec, or a zip in a feature file. A wrong claim is fixed in the adapter or the design source, then the emit is regenerated.");
  }
  if (repos.length > 0) {
    lines.push(repos.map((repo) => `${repo.name}: \`${repo.check}\` (check \`${repo.checkName}\`)`).join("\n"));
  }
  if (deps.figmaGroundBlock) lines.push(deps.figmaGroundBlock);
  else if (frames.length > 0) lines.push(frames.map((url) => `- ${url}`).join("\n"));
  return lines.join("\n\n");
}

function journeyWalkText(spec: string): string {
  return [
    "After the change, set journeyEvidence again from the outcome a person finishes.",
    "The ground value does not lock that field. Raise not-applicable to recorded or blocked when the change is a journey a person walks. Do not lower recorded or blocked to not-applicable.",
    "End with one JSON handoff that names journeyEvidence and journeyProofs.",
    "When journeyEvidence is recorded or blocked, this build walk is the verification.",
    "A criterion is an outcome a person finishes on that journey. The proof performs that outcome. Showing that the reported symptom is gone is not that proof.",
    "Use the computer on this agent. Open the running build that contains this change.",
    "A web journey publishes one durable https URL: a screenshot or a short video of the done state ending in png, jpg, jpeg, webp, gif, mp4, webm, or mov, a URL whose path contains /artifacts/, or a PostHog replay or embedded link on posthog.com.",
    "Put that URL on journeyProofs as { kind: recording, url }. The journey command prints a JSON list of those proofs.",
    "A presigned link that expires is not proof. A sentence that names no URL is not proof.",
    `A mobile token is the route test on the exact landed commit whose path matches \`${spec}\`.`,
    "Use a non-mutating view or test data.",
    "The runner does not mark delivery complete without that proof. A missing proof is the same heal as any required step that returned no. A later run does not start a second worker to paste a sentence.",
  ].join(" ");
}

function buildPrompt(
  ticket: Ticket,
  orderText: string,
  deps: LoopDeps,
  repos: string[],
  retry: string,
): string {
  const cwd = deps.cwd ?? process.cwd();
  const docs = listedDocs(cwd, deps.pack.prompts?.build);
  const template = deps.pack.branchTemplate;
  const branches = template
    ? repos.map((repo) => `${repo}: \`${renderBranch(template, ticket.identifier, repo)}\``)
    : [];
  return [
    universalConduct(),
    ...docs,
    programBlock(ticket, deps, "build"),
    `Implement only this work order for ${ticket.identifier}.`,
    orderText,
    `Acceptance matrix for implementation:\n${criteriaMatrix(parseWorkOrder(orderText)?.criteria ?? [])}`,
    branches.length
      ? `Push these branches from each repo trunk: ${branches.join(", ")}. Include repo and branch in the handoff. Do not merge.`
      : "Stay inside the allowlist. Run the validation commands. Push a branch and report the branch name and commit. Do not merge.",
    "Stay inside the allowlist. Run the validation commands.",
    journeyWalkText(deps.pack.journeySpec?.trim() || DEFAULT_JOURNEY_SPEC),
    retry,
  ].filter((part) => part.length > 0).join("\n\n");
}

/** Fix attempts after a red quality check. A caller override wins, then `DELIVERY_LOOP_CI_FIX_MAX`, then 5. */
export function ciFixLimit(deps: LoopDeps): number {
  if (deps.ciFixMax != null) return deps.ciFixMax;
  const raw = process.env.DELIVERY_LOOP_CI_FIX_MAX ?? "5";
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

function causeInstruction(cause: QualityCause): string {
  if (cause === "flake") {
    return "This SHA went green on rerun. The check is a flake. Fix that check. A product patch is not the fix. The land continues after two green runs.";
  }
  if (cause === "environment") {
    return "The worker command or image differs from the workflow. The next edit is the environment. A product patch is rejected until the failure reproduces in the CI image.";
  }
  if (cause === "contract") {
    return "The log is generated-client drift. The next edit is the regen in the repo the log names.";
  }
  return "This failure reproduces on this SHA and is green on trunk. End with { \"hypothesis\": \"one sentence\" }. A repeat of the previous hypothesis is not a fix.";
}

function fixPrompt(
  ticket: Ticket,
  orderText: string,
  deps: LoopDeps,
  pr: OpenPull,
  attempt: number,
  max: number,
  detail: string,
  cause: QualityCause,
  previousHypothesis: string | null,
): string {
  const cwd = deps.cwd ?? process.cwd();
  const docs = listedDocs(cwd, deps.pack.prompts?.build);
  return [
    universalConduct(),
    ...docs,
    `Fix the failing quality check on \`${pr.repo.name}\` branch \`${pr.branch}\` for ${ticket.identifier}.`,
    `Attempt ${attempt} of ${max}.`,
    `**Cause:** ${cause}`,
    causeInstruction(cause),
    previousHypothesis
      ? `The previous hypothesis was: ${previousHypothesis}. A repeat of that hypothesis is not pushed.`
      : "End with { \"hypothesis\": \"one sentence\" } naming the layer this edit changes.",
    `The check said: ${detail}`,
    orderText,
    `Checkout \`${pr.branch}\` in \`${pr.repo.name}\`. Fix the failure. Commit and push that same branch.`,
    `Do not open a pull request. Do not merge. Do not push \`${pr.repo.trunk}\`.`,
    "Stay inside the work order allowlist.",
    "If this branch is ahead of trunk, do not replace it with the older trunk copy. Push the fix forward on this branch.",
  ].filter((part) => part.length > 0).join("\n\n");
}

function conflictPrompt(
  ticket: Ticket,
  orderText: string,
  deps: LoopDeps,
  pr: OpenPull,
  attempt: number,
  max: number,
  reason: string,
): string {
  const cwd = deps.cwd ?? process.cwd();
  const docs = listedDocs(cwd, deps.pack.prompts?.build);
  return [
    universalConduct(),
    ...docs,
    `Resolve the merge conflict on \`${pr.repo.name}\` branch \`${pr.branch}\` for ${ticket.identifier}.`,
    `Attempt ${attempt} of ${max}.`,
    reason,
    orderText,
    `Checkout \`${pr.branch}\` in \`${pr.repo.name}\`. Rebase it onto \`${pr.repo.trunk}\` and resolve every conflict.`,
    `Commit and push that same branch. Do not open a pull request. Do not merge. Do not push \`${pr.repo.trunk}\`.`,
    "Keep the branch's own commits. Do not replace the branch with a copy of trunk.",
  ].filter((part) => part.length > 0).join("\n\n");
}

function qualityFixPrompt(
  ticket: Ticket,
  orderText: string,
  deps: LoopDeps,
  pr: OpenPull,
  attempt: number,
  max: number,
  reason: string,
): string {
  const cwd = deps.cwd ?? process.cwd();
  const docs = listedDocs(cwd, deps.pack.prompts?.build);
  return [
    universalConduct(),
    ...docs,
    `Fix the failing candidate check on \`${pr.repo.name}\` branch \`${pr.branch}\` for ${ticket.identifier}.`,
    `Attempt ${attempt} of ${max}.`,
    reason,
    orderText,
    `Checkout \`${pr.branch}\` in \`${pr.repo.name}\`. Fix the failure. Commit and push that same branch.`,
    `Do not open a pull request. Do not merge. Do not push \`${pr.repo.trunk}\`.`,
    "Stay inside the work order allowlist.",
    "If this branch is ahead of trunk, do not replace it with the older trunk copy. Push the fix forward on this branch.",
  ].filter((part) => part.length > 0).join("\n\n");
}

function commentBodies(ticket: Ticket, deps: LoopDeps): string[] {
  const persisted = deliveryStateCache.get(deps)?.get(ticket.identifier)?.markers.map(({ body }) => body) ?? [];
  return [...visibleComments(ticket).map(({ body }) => body), ...persisted];
}

function programBlock(ticket: Ticket, deps: LoopDeps, phase: "ground" | "build"): string {
  const compiled = deps.program;
  if (!compiled) return "";
  const board = {
    unblocking: unblockingStates(deps.pack),
    backlog: deps.pack.status.backlog ?? null,
    hold: holdStatus(deps.pack),
    complete: deps.pack.status.complete,
    shipped: deps.pack.status.shipped ?? null,
    intake: deps.pack.status.intake,
  };
  const slice = currentProgramSlice(compiled.program, compiled.states, new Set(), board);
  const snapshot = formatDeliveryProgramContext({
    program: compiled.program,
    states: compiled.states,
    cursorSliceId: slice?.id ?? null,
    currentIssueId: ticket.identifier,
    board,
  });
  const conduct =
    phase === "ground"
      ? "When this snapshot is present, include **Program graph:** in the audit (current slice, plus the blockers and siblings you relied on). Re-ground unless the latest audit already has **Program graph:** and the ids and states match."
      : "Extend primitives already delivered on other slices. Do not implement sibling tickets.";
  return `${snapshot}\n\n${conduct}`;
}

/** The agent checkout is the process directory. Every other repo is a subdirectory. */
export function repoCheckoutDir(cwd: string, spec: RepoSpec, pack: ProjectPack): string {
  if (pack.agent?.url && githubSlug(pack.agent.url) === githubSlug(spec.url)) return cwd;
  return join(cwd, spec.name);
}

function landRepoLine(pack: ProjectPack): string {
  const land = pack.repos.map((repo) => repo.name).join(", ");
  const checkout = agentCheckoutName(pack);
  const checkoutIsLand = pack.repos.some((repo) => repo.name === checkout);
  const extra =
    checkout && !checkoutIsLand
      ? ` The checkout \`${checkout}\` is where this agent starts. It is not a land repo. **Repos:** must not name it.`
      : "";
  return `Land repos: ${land}. **Repos:** names only these.${extra}`;
}

function agentCheckoutName(pack: ProjectPack): string {
  const match = (pack.agent?.url ?? "").match(/github\.com[:/][^/]+\/([^/.]+)/i);
  return match?.[1] ?? "";
}

function githubSlug(url: string): string {
  const match = url.match(/github\.com[:/]([^/]+)\/([^/.]+)/i);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : url.toLowerCase();
}

function landingTargets(
  pack: ProjectPack,
  orderRepos: string[],
  branches: { repoUrl: string; branch: string }[] | undefined,
  fallbackBranch: string | undefined,
  fallbackRepo: RepoSpec,
): { repo: RepoSpec; branch: string }[] | null {
  const pushed = (branches ?? []).filter((row) => row.branch);
  if (pushed.length === 0) {
    return fallbackBranch ? [{ repo: fallbackRepo, branch: fallbackBranch }] : null;
  }
  const targets: { repo: RepoSpec; branch: string }[] = [];
  for (const name of orderRepos) {
    const repo = repoByName(pack, name);
    if (!repo) return null;
    const hit = pushed.find((row) => githubSlug(row.repoUrl) === githubSlug(repo.url));
    if (!hit) return null;
    targets.push({ repo, branch: hit.branch });
  }
  return targets.length ? targets : null;
}

function trunkCommitSha(dir: string, trunk: string, identifier: string, text: string): string | null {
  if (!existsSync(join(dir, ".git"))) return null;
  const named = spawnSync(
    "git",
    ["-C", dir, "log", trunk, "--grep", identifier, "-1", "--format=%H"],
    { encoding: "utf8" },
  );
  if (named.status === 0 && named.stdout.trim()) return named.stdout.trim();
  for (const sha of citedCommitShas(text)) {
    const resolved = spawnSync("git", ["-C", dir, "rev-parse", "--verify", `${sha}^{commit}`], { encoding: "utf8" });
    if (resolved.status !== 0) continue;
    const full = resolved.stdout.trim();
    const ancestor = spawnSync("git", ["-C", dir, "merge-base", "--is-ancestor", full, trunk], { encoding: "utf8" });
    if (ancestor.status === 0) return full;
  }
  return null;
}

/** Commits for the repos named in the audit. Null means a checkout was missing and none matched. */
function trunkTicketCommits(
  deps: LoopDeps,
  identifier: string,
  text: string,
): { repo: RepoSpec; sha: string }[] | null {
  const named = repoNames(text);
  if (named.length === 0) return [];
  const cwd = deps.cwd ?? process.cwd();
  const rows: { repo: RepoSpec; sha: string }[] = [];
  let unknown = false;
  for (const name of named) {
    const spec = repoByName(deps.pack, name);
    if (!spec) {
      unknown = true;
      continue;
    }
    const sha = deps.ticketOnTrunk
      ? deps.ticketOnTrunk({ repo: spec, identifier })
      : trunkCommitSha(repoCheckoutDir(cwd, spec, deps.pack), spec.trunk, identifier, text);
    if (sha) {
      rows.push({ repo: spec, sha });
      continue;
    }
    if (!deps.ticketOnTrunk && !existsSync(join(repoCheckoutDir(cwd, spec, deps.pack), ".git"))) {
      unknown = true;
    }
  }
  if (rows.length === 0 && unknown) return null;
  return rows;
}

function traceOf(deps: LoopDeps): TraceSink {
  return deps.trace ?? traceSink(deps.pack.trace, process.env);
}

async function observeWorker(
  deps: LoopDeps,
  input: {
    ticket: string;
    phase: string;
    runId: string;
    result?: WorkerResult;
    status?: "finished" | "failed";
    heal?: RunObservation["heal"];
  },
): Promise<void> {
  const status = input.result?.status === "finished" || input.result?.status === "failed"
    ? input.result.status
    : input.status;
  if (status !== "finished" && status !== "failed") return;
  await recordTrace(traceOf(deps), buildRunObservation({
    install: agentHome(deps.pack).url,
    ticket: input.ticket,
    phase: input.phase,
    runId: input.runId,
    status,
    result: input.result,
    heal: input.heal,
  }));
}

async function finishWorker(
  deps: LoopDeps,
  ticket: Ticket,
  phase: string,
  runId: string,
  record: "always" | "failure",
): Promise<WorkerResult> {
  let joined: WorkerResult;
  try {
    joined = await deps.worker.join(runId, {
      criteriaRevision: ticket.criteriaRevision,
      identifier: ticket.identifier,
    });
  } catch (error) {
    await observeWorker(deps, { ticket: ticket.identifier, phase, runId, status: "failed" });
    throw new WorkerUncertainError(
      error instanceof Error ? error.message : String(error),
    );
  }
  if (joined.status === "failed") {
    await observeWorker(deps, { ticket: ticket.identifier, phase, runId, result: joined });
    if (joined.failure === "uncertain") throw new WorkerUncertainError(joined.text);
    throw new Error(joined.text || "worker failed");
  }
  if (record === "always") {
    await observeWorker(deps, { ticket: ticket.identifier, phase, runId, result: joined });
  }
  return joined;
}

function policyError(reason: string): PolicyResult {
  return { outcome: "policy-error", reasonCode: "policy-error", reason };
}

function parseEligibilityResult(stdout: string): EligibilityResult {
  const value: unknown = JSON.parse(stdout);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid result");
  }
  const result = value as Record<string, unknown>;
  const keys = Object.keys(result).sort();
  if (keys.length !== 3 || keys[0] !== "outcome" || keys[1] !== "reason" || keys[2] !== "reasonCode" ||
    !["eligible", "blocked", "already-complete"].includes(String(result.outcome)) ||
    typeof result.reasonCode !== "string" || !result.reasonCode.trim() ||
    typeof result.reason !== "string" || !result.reason.trim()) {
    throw new Error("invalid result");
  }
  return {
    outcome: result.outcome as EligibilityResult["outcome"],
    reasonCode: result.reasonCode.trim(),
    reason: result.reason.trim(),
  };
}

async function checkEligibility(
  deps: Pick<LoopDeps, "pack" | "cwd" | "runPackCommand">,
  ticket: Ticket,
): Promise<PolicyResult> {
  if (deps.pack.eligibility.mode === "none") {
    return {
      outcome: "eligible",
      reasonCode: "explicit-none",
      reason: "Eligibility policy is explicitly disabled by the project pack.",
    };
  }
  if (ticket.issueType === undefined || ticket.assigneeId === undefined ||
    !ticket.fieldValues || typeof ticket.fieldValues !== "object" || Array.isArray(ticket.fieldValues) ||
    !Array.isArray(ticket.attachments) || typeof ticket.criteriaRevision !== "string") {
    return policyError("Eligibility requires a normalized ticket.");
  }
  try {
    const command = deps.pack.eligibility.command.trim();
    if (!command) return policyError("Eligibility command is missing.");
    const run = deps.runPackCommand ?? defaultRunPackCommand;
    const result = await Promise.resolve(run(command, deps.cwd ?? process.cwd(), `${JSON.stringify(ticket)}\n`, commandEnvironment(deps.pack)));
    if (result.status !== 0) {
      return policyError(`Eligibility command exited with status ${result.status ?? "unknown"}.`);
    }
    return parseEligibilityResult(result.stdout);
  } catch {
    return policyError("Eligibility command returned an invalid result or could not be run.");
  }
}

export async function runTicket(deps: LoopDeps, ticket: Ticket): Promise<TicketResult> {
  const eligibility = await checkEligibility(deps, ticket);
  if (eligibility.outcome !== "eligible") {
    const result: TicketResult = {
      identifier: ticket.identifier,
      outcome: eligibility.outcome,
      detail: eligibility.reason,
      reasonCode: eligibility.reasonCode,
    };
    noteDone(deps, result);
    return result;
  }
  const atomic = workerContract(deps.worker).lease === "atomic";
  if (atomic && !deps.withTicketLock) {
    const result: TicketResult = {
      identifier: ticket.identifier,
      outcome: "policy-error",
      reasonCode: "policy-error",
      detail: "This worker requires an atomic ticket lock",
    };
    noteDone(deps, result);
    return result;
  }
  try {
    let entered = false;
    const run = async (): Promise<TicketResult> => {
      if (entered) throw new Error("Ticket lock callback was invoked more than once");
      entered = true;
      return activeTicketLock.run({ deps, identifier: ticket.identifier }, async () => {
        if (!atomic) return executeTicket(deps, ticket);
        const fresh = await deps.tracker.get(ticket.identifier);
        if (fresh.identifier !== ticket.identifier) {
          return {
            identifier: ticket.identifier,
            outcome: "policy-error",
            reasonCode: "policy-error",
            detail: "Tracker returned a different ticket",
          };
        }
        if (fresh.criteriaRevision !== ticket.criteriaRevision) {
          return {
            identifier: ticket.identifier,
            outcome: "blocked",
            reasonCode: "requirements-changed",
            detail: "Ticket requirements changed before worker admission",
          };
        }
        const decision = await checkEligibility(deps, fresh);
        if (decision.outcome !== "eligible") {
          return {
            identifier: ticket.identifier,
            outcome: decision.outcome,
            reasonCode: decision.reasonCode,
            detail: decision.reason,
          };
        }
        return executeTicket(deps, fresh);
      });
    };
    const result = deps.withTicketLock
      ? await deps.withTicketLock(ticket.identifier, run)
      : await run();
    noteDone(deps, result);
    return result;
  } catch (error) {
    if (error instanceof WorkerUncertainError) {
      const result: TicketResult = {
        identifier: ticket.identifier,
        outcome: "worker-uncertain",
        detail: error.message,
      };
      noteDone(deps, result);
      return result;
    }
    if (error instanceof EligibilityGateError) {
      const result: TicketResult = {
        identifier: ticket.identifier,
        outcome: error.decision.outcome,
        detail: error.decision.reason,
        reasonCode: error.decision.reasonCode,
      };
      noteDone(deps, result);
      return result;
    }
    throw error;
  }
}

async function executeTicket(deps: LoopDeps, ticket: Ticket): Promise<TicketResult> {

  deliveryStateCache.delete(deps);
  await readDeliveryState(deps, ticket);
  const now = deps.nowMs ?? Date.now();
  const remaining = pageBudgetRemainingMs({
    nowMs: now,
    startedAtMs: deps.pageStartedAtMs ?? null,
  });
  if (shouldStopForPageReserve({ remainingMs: remaining })) {
    return { identifier: ticket.identifier, outcome: "skipped-page", detail: "page reserve" };
  }

  const graph = evaluateGraphReady(
    ticket.identifier,
    ticket.blockedBy,
    unblockingStates(deps.pack),
  );
  if (!graph.ready) {
    return {
      identifier: ticket.identifier,
      outcome: "skipped-graph",
      detail: graph.reasons.join("; "),
    };
  }

  const leaseMarkers = deliveryStateCache.get(deps)?.get(ticket.identifier)?.markers.filter((marker) => marker.kind === "delivery-lease") ?? [];
  const lease = latestDeliveryLeaseStamp(leaseMarkers);
  if (leaseIsHeld(lease, now, deps)) {
    return { identifier: ticket.identifier, outcome: "skipped-lease", detail: "lease held" };
  }
  if (await alreadyFinished(deps, ticket)) {
    return { identifier: ticket.identifier, outcome: "landed", detail: "already finished" };
  }

  const home = agentHome(deps.pack);
  if (lease.cursorRunId && lease.cursorRunId !== "pending") {
    const resumeId = deps.worker.resumeRun
      ? deps.worker.resumeRun(lease.cursorRunId)
      : JSON.stringify({
          agentId: lease.cursorRunId,
          runId: lease.cursorRunId,
          status: "running",
        });
    if (resumeId === null) {
      // A durable lease can outlive the runner-local worker route. That is a
      // stale lease, not a crash: fall through and start a new operation.
      noteEngine(deps, "worker route is gone; starting a new operation");
    } else {
      const joined = await deps.worker.join(resumeId, {
        criteriaRevision: ticket.criteriaRevision,
        identifier: ticket.identifier,
      });
      if (joined.status === "finished" || joined.status === "failed") {
        await observeWorker(deps, {
          ticket: ticket.identifier,
          phase: lease.cursorPhase ?? "ground",
          runId: lease.cursorRunId,
          result: joined,
        });
      }
      if (joined.status === "running") {
        return { identifier: ticket.identifier, outcome: "worker-running", detail: lease.cursorRunId };
      }
      if (joined.status === "finished" && joined.text.trim() && journeyProofReceiptState(deps, ticket)?.attempted) {
        await rememberJourneyReceipt(deps, ticket, joined.text);
      }
    }
  }
  await writeMarker(deps, ticket, "delivery-lease", leaseMarkerBody(now, "ground", "pending"));
  let keepLease = false;
  try {
    const result = await runHeldTicket(deps, ticket, home);
    keepLease = result.outcome === "worker-running";
    return result;
  } finally {
    if (!keepLease) await writeMarker(deps, ticket, "delivery-lease", RELEASE_LEASE).catch(() => undefined);
  }
}

async function runHeldTicket(
  deps: LoopDeps,
  ticket: Ticket,
  home: { url: string; trunk: string },
): Promise<TicketResult> {
  const credential = await stopForMissingFigmaToken(deps, ticket);
  if (credential) return credential;
  const marker = deliveryStateCache.get(deps)?.get(ticket.identifier)?.markers.find((item) => item.kind === "land-resume")?.body ?? null;
  const resumed = await resumeMarkedLand(deps, ticket, marker);
  if (resumed) return resumed;
  const existing = await resumeExistingPulls(deps, ticket);
  if (existing) return existing;
  let ground;
  noteTicket(deps, { identifier: ticket.identifier, phase: "ground" });
  try {
    const started = await startWorker(deps, ticket, "ground", {
      prompt: groundPrompt(ticket, deps),
      repoUrl: home.url,
      baseRef: home.trunk,
    });
    ground = await finishWorker(deps, ticket, "ground", started.runId, "always");
    if (ground.status === "running") {
      return {
        identifier: ticket.identifier,
        outcome: "worker-running",
        detail: `cursor_run=${started.runId}`,
      };
    }
  } catch (error) {
    return {
      identifier: ticket.identifier,
      outcome: "worker-failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const verdict: Verdict | null = verdictForGround(ticket.identifier, ground.text);
  if (verdict !== "BUILDABLE") {
    await deps.tracker.comment(
      ticket.identifier,
      `**Verdict:** ${verdict ?? "MISSING"}\n\n${publishedHandoff(ground.text)}`,
    );
    if (verdict) {
      if (diagnosisSettled(ground.text)) {
        await writeMarker(deps, ticket, INTAKE_ANSWER_KIND, intakeAnswerBody(ticket.criteriaRevision));
      }
      const commits =
        verdict === "ALREADY SHIPPED"
          ? trunkTicketCommits(deps, ticket.identifier, ground.text)
          : null;
      const parked = parkStateForVerdict({
        verdict,
        text: ground.text,
        priorComments: commentBodies(ticket, deps),
        completeStatus: deps.pack.status.complete,
        holdStatus: deps.pack.status.hold,
        trunkCommit: verdict === "ALREADY SHIPPED" ? trunkCommitFlag(commits) : null,
        journeyProven:
          verdict === "ALREADY SHIPPED"
            ? await journeyEvidenceOnRefs(
                deps,
                ground.text,
                (repo) => repoByName(deps.pack, repo)?.trunk ?? "",
              )
            : null,
      });
      const unverified =
        verdict === "ALREADY SHIPPED" &&
        parked === null &&
        commits !== null &&
        commits.length > 0 &&
        parseOutsideGrant(ground.text) !== "open" &&
        journeyRequiresProof(ground.text);
      if (unverified && commits) {
        await writeWorkOrder(deps, ticket, ground.text, ground.text);
        return settleTrunk(deps, ticket, false, commits, "already on trunk", ground.text, ground.text);
      }
      if (parked === deps.pack.status.complete && commits && commits.length > 0) {
        await writeWorkOrder(deps, ticket, ground.text, ground.text);
        return settleTrunk(
          deps,
          ticket,
          false,
          commits,
          "already on trunk",
          ground.text,
          ground.text,
        );
      }
      const owner = verdict === "DUPLICATE" ? foreignRingJoin(ground.text, ticket.identifier) : null;
      if (owner) await keepJoinedEvidence(deps, ticket, owner, ground.text);
      if (parked) await deps.tracker.setState(ticket.identifier, parked, ticket.criteriaRevision);
    }
    return {
      identifier: ticket.identifier,
      outcome: "verdict",
      detail: verdict ?? "missing verdict",
    };
  }

  const grant = parseOutsideGrant(ground.text);
  if (!grant) {
    await deps.tracker.comment(
      ticket.identifier,
      "BUILDABLE requires **Outside grant:** none | open. The ticket stays in intake.",
    );
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: "outside-grant" };
  }

  const journey = journeyEvidenceBlocksBuild(ground.text);
  if (journey) {
    await deps.tracker.comment(
      ticket.identifier,
      "BUILDABLE requires **Journey evidence:** recorded | not-applicable | blocked. The ticket stays in intake.",
    );
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: `journey-${journey}` };
  }

  const investigation = investigationBlocksBuild(ground.text);
  if (investigation) {
    await deps.tracker.comment(
      ticket.identifier,
      "BUILDABLE cited a query and did not name a killed alternative with a probe. The ticket stays in intake.",
    );
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: "investigation-unkilled" };
  }

  const prior = priorRequestBlocksBuild(ground.text);
  if (prior) {
    const reason =
      prior === "replaced"
        ? "BUILDABLE **Prior request:** replaced requires a ticket id. The ticket stays in intake."
        : "BUILDABLE requires **Prior request:** none | kept | replaced <id> | ask. The ticket stays in intake.";
    await deps.tracker.comment(ticket.identifier, reason);
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: `prior-request-${prior}` };
  }
  if (parsePriorRequest(ground.text)?.kind === "ask") {
    const preview = parseWorkOrder(ground.text);
    await deps.tracker.comment(
      ticket.identifier,
      "**Prior request:** kept. A written rule already asked for the current behavior.",
    );
    if (!preview || preview.symbols.length === 0) {
      const commits = trunkTicketCommits(deps, ticket.identifier, ground.text);
      if (commits && commits.length > 0) {
        await writeMarker(deps, ticket, "work-order", JSON.stringify({ ground: ground.text, receipt: ground.text, criteriaRevision: ticket.criteriaRevision }));
        return settleTrunk(deps, ticket, false, commits, "prior request already on trunk", ground.text, ground.text);
      }
      await deps.tracker.setState(ticket.identifier, "Canceled", ticket.criteriaRevision);
      return { identifier: ticket.identifier, outcome: "verdict", detail: "prior-request-kept" };
    }
  }

  const order = parseWorkOrder(ground.text);
  if (!order) {
    await deps.tracker.comment(
      ticket.identifier,
      `BUILDABLE without a complete work order.\n\n${publishedHandoff(ground.text).slice(0, 4000)}`,
    );
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: "packet" };
  }
  const invariants =
    deps.invariantsMarkdown ??
    readFileSync(deps.pack.invariantsFile, "utf8");
  if (
    !invariantExists(
      invariants,
      order.invariant,
      deps.cwd ?? process.cwd(),
      deps.pack.invariantHeadings,
    )
  ) {
    return {
      identifier: ticket.identifier,
      outcome: "invalid-packet",
      detail: `unknown invariant ${order.invariant}`,
    };
  }
  if (!(await symbolsResolve(deps, order.symbols))) {
    await deps.tracker.comment(
      ticket.identifier,
      "A **Symbols:** line did not resolve. The packet is incomplete. The next page re-grounds. This comment is not a buildable stamp.",
    );
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: "symbols" };
  }
  const unknownRepos = order.repos.filter((name) => !repoByName(deps.pack, name));
  if (unknownRepos.length > 0) {
    const land = deps.pack.repos.map((repo) => `\`${repo.name}\``).join(", ");
    const named = unknownRepos.map((name) => `\`${name}\``).join(", ");
    await deps.tracker.comment(
      ticket.identifier,
      `**Repos:** names ${named}, which is not a land repo. Land repos are ${land}. The ticket stays in intake.`,
    );
    return {
      identifier: ticket.identifier,
      outcome: "invalid-packet",
      detail: `repo ${unknownRepos.join(", ")} is not in the pack`,
    };
  }
  const designStop = designWorkOrderStop({
    ticket,
    orderText: ground.text,
    repos: order.repos,
    design: deps.pack.design,
  });
  if (!designStop.ok) {
    await deps.tracker.comment(ticket.identifier, designStop.comment);
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: designStop.detail };
  }
  if (order.connector && !deps.pack.connectors.includes(order.connector)) {
    const command = `npx @delivery-loop/cli connector add ${order.connector}`;
    await deps.tracker.comment(
      ticket.identifier,
      `Missing connector \`${order.connector}\`. Add it with \`${command}\`. The rest of the backlog still runs.`,
    );
    return {
      identifier: ticket.identifier,
      outcome: "missing-connector",
      detail: command,
    };
  }

  await writeMarker(deps, ticket, "work-order", JSON.stringify({ ground: ground.text, receipt: "", criteriaRevision: ticket.criteriaRevision }));
  if (deps.tracker.groundingComment !== false) {
    await deps.tracker.comment(ticket.identifier, publishedHandoff(ground.text));
  }
  if (deps.until === "ground") {
    return {
      identifier: ticket.identifier,
      outcome: "verdict",
      detail: verdict ?? "BUILDABLE",
    };
  }

  const target = repoByName(deps.pack, order.repos[0])!;
  const lookup = deps.lookupHead ?? lookupRemoteHead;
  let landings: { repo: RepoSpec; branch: string; sha?: string }[] | null = deps.pack.branchTemplate
    ? confirmLandBranches({
        issue: ticket.identifier,
        repos: order.repos,
        packRepos: deps.pack.repos,
        template: deps.pack.branchTemplate,
        text: ground.text,
        reported: [],
        lookup,
      })
    : null;
  let retry = "";
  let builtReceipt = "";
  if (landings && deps.pack.landingStrategy === "pull-request") {
    const probes = await Promise.all(
      landings.map(async (landing) => ({
        landing,
        probe: landing.sha
          ? await deps.forge.quality({
              repoUrl: landing.repo.url,
              headSha: landing.sha,
              workflow: deps.pack.qualityWorkflow,
            })
          : { state: "failure" as const, detail: "no sha" },
      })),
    );
    const failed = probes.filter((row) => landingShaNeedsRebuild(row.probe));
    if (failed.length > 0) {
      landings = null;
      retry = failed
        .map(
          (row) =>
            `Quality failed on \`${row.landing.repo.name}\` branch \`${row.landing.branch}\` at \`${row.landing.sha ?? ""}\`. Push a new commit on that branch. A no-op leaves the red check in place.`,
        )
        .join("\n");
    }
  }
  if (!landings) {
    let built;
    noteTicket(deps, { identifier: ticket.identifier, phase: "build" });
    try {
      const started = await startWorker(deps, ticket, "build", {
        prompt: buildPrompt(ticket, ground.text, deps, order.repos, retry),
        repoUrl: home.url,
        baseRef: home.trunk,
      });
      built = await finishWorker(deps, ticket, "build", started.runId, "always");
      if (built.status === "running") {
        return {
          identifier: ticket.identifier,
          outcome: "worker-running",
          detail: `cursor_run=${started.runId}`,
        };
      }
      builtReceipt = built.text;
      await writeMarker(deps, ticket, "work-order", JSON.stringify({ ground: ground.text, receipt: builtReceipt, criteriaRevision: ticket.criteriaRevision }));
    } catch (error) {
      return {
        identifier: ticket.identifier,
        outcome: "worker-failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    const reported = landingTargets(deps.pack, order.repos, built.branches, built.branch, target);
    landings = reported?.map((row) => ({ repo: row.repo, branch: row.branch })) ?? null;
    if (!landings) {
      landings = confirmLandBranches({
        issue: ticket.identifier,
        repos: order.repos,
        packRepos: deps.pack.repos,
        template: deps.pack.branchTemplate,
        text: `${ground.text}\n${built.text}`,
        reported: built.branches ?? [],
        lookup,
      });
    }
    if (!landings) {
      return { identifier: ticket.identifier, outcome: "worker-failed", detail: "no branch" };
    }
  }
  if (deps.pack.landingStrategy === "fast-forward") {
    const landed = await landFastForward(deps, ticket, landings, grant === "open", ground.text, builtReceipt);
    if (!Array.isArray(landed)) return landed;
    return finishMerged(deps, ticket, grant === "open", landed, ground.text, builtReceipt);
  }

  const opened: OpenPull[] = [];
  const empty: { repo: string; sha: string }[] = [];
  for (const landing of sortByPack(deps.pack, landings, (row) => row.repo.name)) {
    const head = landing.sha || landing.branch;
    let compared: CompareStatus = "unknown";
    try {
      compared = await deps.forge.compare({
        repoUrl: landing.repo.url,
        base: landing.repo.trunk,
        head,
      });
    } catch {
      compared = "unknown";
    }
    if (compared === "identical" || compared === "behind") {
      const lookup = deps.lookupHead ?? lookupRemoteHead;
      const sha = landing.sha || lookup(landing.repo.url, landing.branch) || head;
      empty.push({ repo: landing.repo.name, sha });
      continue;
    }
    const pr = await deps.forge.openPullRequest({
      repoUrl: landing.repo.url,
      title: `${ticket.identifier}: ${order.decision}`,
      body: ground.text,
      head: landing.branch,
      base: landing.repo.trunk,
    });
    opened.push({
      repo: landing.repo,
      number: pr.number,
      url: pr.url,
      headSha: landing.sha || pr.headSha,
      branch: landing.branch,
      created: pr.created,
    });
  }
  if (opened.length > 0) {
    await writeMarker(deps, ticket, "land-pulls", JSON.stringify(
      opened.map((row) => ({
        repo: row.repo.name,
        branch: row.branch,
        number: row.number,
        url: row.url,
        headSha: row.headSha,
      })),
    ));
  }
  if (opened.length === 0) {
    await writeMarker(deps, ticket, "land-resume", JSON.stringify({ kind: "empty", hold: false, rows: empty, declared: ground.text, receipt: builtReceipt } satisfies LandResume));
    return {
      identifier: ticket.identifier,
      outcome: "land-empty",
      detail: empty.map((row) => `${row.repo} ${row.sha}`).join(" "),
    };
  }
  noteTicket(deps, { identifier: ticket.identifier, phase: "land" });
  const ready: OpenPull[] = [];
  for (const pr of opened) {
    const prepared = await settleLand(deps, ticket, pr, ground.text);
    if ("outcome" in prepared) return prepared;
    ready.push({ ...pr, headSha: prepared.headSha });
  }
  const merged: MergedHead[] = [];
  for (const pr of ready) {
    const landed = await commitLand(deps, ticket, pr);
    if ("outcome" in landed) return landed;
    merged.push({ repo: pr.repo, sha: landed.mergedSha, url: pr.url });
  }
  return finishMerged(deps, ticket, grant === "open", merged, ground.text, builtReceipt);
}

async function settleLand(
  deps: LoopDeps,
  ticket: Ticket,
  pr: OpenPull,
  orderText: string,
): Promise<TicketResult | { headSha: string }> {
  try {
    return await landPull(deps, ticket, pr, orderText);
  } catch (error) {
    const paused = pauseLand(
      ticket.identifier,
      pr.url,
      error instanceof Error ? error.message : String(error),
    );
    await deps.tracker.comment(ticket.identifier, paused.detail);
    return paused;
  }
}

const QUALITY_POLL_MS = 30_000;

/** Land heal wait. Ship does not use this loop. */
const HEAL_WAIT_MS = 30_000;

/** Crash bound for a ship lock. A finished call releases it. A finished Actions run is not a holder. */
const SHIP_LOCK_TTL_MS = 60 * 60 * 1000;
const MERGE_SETTLE_MS = 2_000;
const MAX_BRANCH_UPDATES = 2;

type OpenPull = {
  repo: RepoSpec;
  number: number;
  url: string;
  headSha: string;
  branch: string;
  created: boolean;
};

type MergedHead = { repo: RepoSpec; sha: string; url: string };

type LandPullResult = TicketResult | { mergedSha: string };

/** Pack order. Names the pack does not list sort last. Work-order order does not win. */
export function sortByPack<T>(pack: ProjectPack, rows: readonly T[], name: (row: T) => string): T[] {
  const rank = new Map(pack.repos.map((repo, index) => [repo.name, index]));
  return [...rows].sort((a, b) => {
    const left = rank.get(name(a)) ?? Number.MAX_SAFE_INTEGER;
    const right = rank.get(name(b)) ?? Number.MAX_SAFE_INTEGER;
    return left - right;
  });
}

function trunkCommitFlag(commits: { sha: string }[] | null): boolean | null {
  if (commits === null) return null;
  return commits.length > 0;
}

function deployRefContains(deps: LoopDeps, repo: RepoSpec, ref: string, sha: string): boolean {
  if (!ref || !sha) return false;
  if (deps.deployRefContains) return deps.deployRefContains({ repoUrl: repo.url, ref, sha });
  const dir = repoCheckoutDir(deps.cwd ?? process.cwd(), repo, deps.pack);
  if (!existsSync(join(dir, ".git"))) return false;
  return (
    spawnSync("git", ["-C", dir, "merge-base", "--is-ancestor", sha, ref], { encoding: "utf8" })
      .status === 0
  );
}



type JourneyCommit = { repo: string; sha: string };
type JourneyProofReceipt = {
  schemaVersion: 2;
  criteriaRevision: string;
  landed: JourneyCommit[];
  pullRequests: { repo: string; sha: string; url: string }[];
  attempted: boolean;
  validated: boolean;
  receipt: string;
};

function parseJourneyCommits(body: string | undefined): JourneyCommit[] | null {
  if (!body) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (!Array.isArray(value) || !value.every((row) => row && typeof row === "object" && !Array.isArray(row) &&
      typeof (row as Record<string, unknown>).repo === "string" && typeof (row as Record<string, unknown>).sha === "string")) return null;
    return value as JourneyCommit[];
  } catch {
    return null;
  }
}

function sameLandedCommits(left: readonly JourneyCommit[], right: readonly JourneyCommit[]): boolean {
  if (left.length !== right.length) return false;
  const key = (row: JourneyCommit) => `${row.repo} ${row.sha}`;
  const a = left.map(key).sort();
  const b = right.map(key).sort();
  return a.every((value, index) => value === b[index]);
}

function journeyProofReceiptState(deps: LoopDeps, ticket: Ticket): JourneyProofReceipt | null {
  const markers = deliveryStateCache.get(deps)?.get(ticket.identifier)?.markers ?? [];
  const marker = markers.find((item) => item.kind === "proof-receipt");
  const current = parseJourneyCommits(markers.find((item) => item.kind === "landed-commits")?.body);
  if (!marker || !current) return null;
  try {
    const value: unknown = JSON.parse(marker.body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const proof = value as Record<string, unknown>;
    const landed = Array.isArray(proof.landed) ? parseJourneyCommits(JSON.stringify(proof.landed)) : null;
    const pullRequests = Array.isArray(proof.pullRequests) && proof.pullRequests.every((row) => row && typeof row === "object" && !Array.isArray(row) &&
      typeof (row as Record<string, unknown>).repo === "string" && typeof (row as Record<string, unknown>).sha === "string" &&
      typeof (row as Record<string, unknown>).url === "string")
      ? proof.pullRequests as JourneyProofReceipt["pullRequests"]
      : null;
    if (proof.schemaVersion !== 2 || proof.criteriaRevision !== ticket.criteriaRevision || !landed || !pullRequests ||
      typeof proof.attempted !== "boolean" || typeof proof.validated !== "boolean" || typeof proof.receipt !== "string" ||
      !sameLandedCommits(landed, current)) return null;
    return proof as unknown as JourneyProofReceipt;
  } catch {
    return null;
  }
}

function publishedProofReceipt(deps: LoopDeps, ticket: Ticket): string | null {
  const proof = journeyProofReceiptState(deps, ticket);
  return proof?.validated ? proof.receipt : null;
}


async function rememberJourneyReceipt(deps: LoopDeps, ticket: Ticket, receipt: string): Promise<void> {
  const saved = receipt.trim();
  const proof = journeyProofReceiptState(deps, ticket);
  if (!saved || !proof?.attempted || proof.receipt.split("\n").includes(saved)) return;
  await writeMarker(deps, ticket, "proof-receipt", JSON.stringify({
    ...proof,
    receipt: [proof.receipt, saved].filter(Boolean).join("\n"),
  } satisfies JourneyProofReceipt));
}

async function publishProofReceipt(
  deps: LoopDeps,
  ticket: Ticket,
  proof: { receipt: string; rows: { repo: string; sha: string; url?: string }[] } | null,
): Promise<void> {
  if (publishedProofReceipt(deps, ticket) || !proof?.receipt.trim()) return;
  const prior = journeyProofReceiptState(deps, ticket);
  await writeMarker(deps, ticket, "proof-receipt", JSON.stringify({
    schemaVersion: 2,
    criteriaRevision: ticket.criteriaRevision,
    landed: proof.rows.map(({ repo, sha }) => ({ repo, sha })),
    pullRequests: proof.rows.flatMap(({ repo, sha, url }) => url ? [{ repo, sha, url }] : []),
    attempted: prior?.attempted ?? false,
    validated: true,
    receipt: proof.receipt.trim(),
  } satisfies JourneyProofReceipt));
}

async function writeWorkOrder(deps: LoopDeps, ticket: Ticket, text: string, receipt: string): Promise<void> {
  const state = await readDeliveryState(deps, ticket);
  let markerGround = "";
  const marker = state.markers.find((item) => item.kind === "work-order");
  if (marker) {
    try {
      const parsed: unknown = JSON.parse(marker.body);
      if (parsed && typeof parsed === "object" && "ground" in parsed && typeof parsed.ground === "string") {
        markerGround = parsed.ground;
      }
    } catch {
      markerGround = "";
    }
  }
  const published = visibleComments(ticket).map((comment) => comment.body).reverse();
  const kept = acceptanceMatrixText([text, markerGround, ...published]);
  if (!kept) return;
  await writeMarker(deps, ticket, "work-order", JSON.stringify({
    ground: kept,
    receipt,
    criteriaRevision: ticket.criteriaRevision,
  }));
}

function resumeProofTexts(deps: LoopDeps, ticket: Ticket): { declared: string; receipt: string } {
  const body = deliveryStateCache.get(deps)?.get(ticket.identifier)?.markers.find((marker) => marker.kind === "work-order")?.body;
  let ground = "";
  let buildReceipt = "";
  try {
    const parsed: unknown = body ? JSON.parse(body) : null;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
      "criteriaRevision" in parsed && parsed.criteriaRevision === ticket.criteriaRevision &&
      "ground" in parsed && typeof parsed.ground === "string" &&
      "receipt" in parsed && typeof parsed.receipt === "string") {
      ground = parsed.ground;
      buildReceipt = parsed.receipt;
    }
  } catch {
    ground = "";
    buildReceipt = "";
  }
  const receipt = [buildReceipt, journeyProofReceiptState(deps, ticket)?.receipt ?? ""].filter(Boolean).join("\n");
  return { declared: ground, receipt };
}

type LandResume = {
  kind: "wait" | "empty";
  hold: boolean;
  rows: { repo: string; sha: string }[];
  declared: string;
  receipt: string;
};

function parseLandResume(body: string | null): LandResume | null {
  if (!body) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const marker = value as Record<string, unknown>;
    if ((marker.kind !== "wait" && marker.kind !== "empty") || typeof marker.hold !== "boolean" ||
      !Array.isArray(marker.rows) || !marker.rows.every((row) => row && typeof row === "object" &&
        typeof (row as Record<string, unknown>).repo === "string" && typeof (row as Record<string, unknown>).sha === "string") ||
      typeof marker.declared !== "string" || typeof marker.receipt !== "string") return null;
    return marker as unknown as LandResume;
  } catch {
    return null;
  }
}

type CommandOutput = { status: number | null; stdout?: string; stderr?: string; output: string };

function commandOutput(result: { status: number | null; stdout?: string; stderr?: string }): CommandOutput {
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return { status: result.status, stdout, stderr, output: `${stdout}\n${stderr}` };
}

async function runWithTransient<T extends { status: number | null; output: string; timedOut?: boolean }>(
  deps: LoopDeps,
  runOnce: () => Promise<T>,
): Promise<T> {
  const maxAttempts = deps.pack.transient?.maxAttempts ?? 3;
  const maxWaitMs = deps.pack.transient?.maxWaitMs ?? 60_000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let completed = 0;
  let spent = 0;
  let last = { status: 1 as number | null, output: "" } as T;
  for (;;) {
    last = await runOnce();
    completed += 1;
    if (last.timedOut) return last;
    const reason = transientReason(last.status, last.output);
    if (!reason) return last;
    const wait = transientWaitMs({ completedAttempts: completed, spentMs: spent, maxAttempts, maxWaitMs });
    if (wait === null) {
      noteEngine(deps, `transient exhausted: ${reason}`);
      throw new Error(`transient exhausted: ${reason}`);
    }
    spent += wait;
    if (wait > 0) await sleep(wait);
  }
}


type StageProblem = {
  outcome: "blocked" | "parked" | "failed" | "broken" | "waiting" | "needs-step" | "prerequisite";
  stage: PromotionStage;
  reason: string;
  evidence: string[];
  step?: string;
  timedOut?: boolean;
};

type StageRun =
  | { outcome: "complete" }
  | (StageProblem & { problems: StageProblem[] });

type ActivePromotion = {
  stageId: string;
  target: string;
  authorization: "deliver" | "ship";
  criteriaRevision: string;
};

const deliveryQueue = new WeakMap<LoopDeps, Promise<unknown>>();

function enqueueDelivery<T>(deps: LoopDeps, task: () => Promise<T>): Promise<T> {
  const previous = deliveryQueue.get(deps) ?? Promise.resolve();
  const run = previous.then(task, task);
  deliveryQueue.set(deps, run.then(() => undefined, () => undefined));
  return run;
}

async function mutateDelivery(
  deps: LoopDeps,
  ticket: Ticket,
  change: (state: DeliveryState) => DeliveryState,
): Promise<void> {
  await enqueueDelivery(deps, async () => {
    const state = await readDeliveryState(deps, ticket);
    await writeDeliveryState(deps, ticket, change(state));
  });
}

/** JSON on a stage verifier's stdin. `landedShas` is that stage's landed repos only. */
export type StageVerifyInput = {
  ticketId: string;
  stageId: string;
  target: string;
  criteriaRevision: string;
  landedShas: { repo: string; sha: string }[];
  criteria: AcceptanceCriterion[];
  releaseSet: Record<string, string>;
  /** What the stage's fixture prepare command printed, when it printed JSON. */
  fixture?: JsonValue;
};

function parseFixtureHandle(stdout: string): JsonValue | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

function releaseSetFrom(rows: readonly { repo: string; sha: string }[]): Record<string, string> {
  const set: Record<string, string> = {};
  for (const row of sortedLanded(rows)) set[row.repo] = row.sha;
  return set;
}

type ShipPlan = { carries: string[]; untracked: string[] };

/** The promote or continue command's plan. Anything else is not a plan. */
function parseShipPlan(stdout: string): ShipPlan | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "carries,untracked") return null;
  if (!Array.isArray(record.carries) || !Array.isArray(record.untracked)) return null;
  if (record.carries.some((item) => typeof item !== "string" || !item.trim())) return null;
  if (record.untracked.some((item) => typeof item !== "string" || !item.trim())) return null;
  return {
    carries: [...new Set(record.carries.map((item) => (item as string).trim()))],
    untracked: [...new Set(record.untracked.map((item) => (item as string).trim()))],
  };
}

const shipReleaseNotes = new WeakMap<LoopDeps, ShipPlan>();

function noteShipRelease(deps: LoopDeps, plan: ShipPlan): void {
  const prev = shipReleaseNotes.get(deps) ?? { carries: [], untracked: [] };
  shipReleaseNotes.set(deps, {
    carries: [...new Set([...prev.carries, ...plan.carries])],
    untracked: [...new Set([...prev.untracked, ...plan.untracked])],
  });
}

function sortedLanded(rows: readonly { repo: string; sha: string }[]): { repo: string; sha: string }[] {
  return [...rows].sort((a, b) => a.repo.localeCompare(b.repo));
}

/** Repos this stage lists that the ticket actually landed, in stage order, once each. */
function stageLandedRows(
  stage: PromotionStage,
  landed: readonly { repo: string; sha: string }[],
): { repo: string; sha: string }[] {
  const seen = new Set<string>();
  const rows: { repo: string; sha: string }[] = [];
  for (const name of stage.repos) {
    if (seen.has(name)) continue;
    seen.add(name);
    const row = landed.find((item) => item.repo === name && item.sha);
    if (row) rows.push({ repo: row.repo, sha: row.sha });
  }
  return rows;
}

function criterionApplies(
  criterion: AcceptanceCriterion,
  stage: PromotionStage,
  scoped: readonly { repo: string; sha: string }[],
): boolean {
  if (scoped.length === 0) return false;
  if (criterion.stages && !criterion.stages.includes(stage.id)) return false;
  if (criterion.repos && !criterion.repos.some((repo) => scoped.some((row) => row.repo === repo))) return false;
  return true;
}

/** Criteria this stage must prove. Undeclared stages and repos apply to every stage and every landed repo. */
function criteriaForStage(
  criteria: readonly AcceptanceCriterion[],
  stage: PromotionStage,
  scoped: readonly { repo: string; sha: string }[],
): AcceptanceCriterion[] {
  return criteria.filter((criterion) => criterionApplies(criterion, stage, scoped));
}

function uncoveredCriteria(
  criteria: readonly AcceptanceCriterion[],
  authorizationStages: readonly PromotionStage[],
  allStages: readonly PromotionStage[],
  landed: readonly { repo: string; sha: string }[],
): AcceptanceCriterion[] {
  return criteria.filter((criterion) => {
    if (criterion.stages?.some((id) => !allStages.some((stage) => stage.id === id))) return true;
    const inThis = !criterion.stages || criterion.stages.some((id) => authorizationStages.some((stage) => stage.id === id));
    if (!inThis) return false;
    return !authorizationStages.some((stage) => criterionApplies(criterion, stage, stageLandedRows(stage, landed)));
  });
}

function authorizationSatisfied(
  stages: readonly PromotionStage[],
  allStages: readonly PromotionStage[],
  receipts: readonly StageVerificationReceipt[],
  ticket: { criteriaRevision: string },
  landed: readonly { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
): boolean {
  if (stages.length === 0) return true;
  if (stages.every((stage) => stageLandedRows(stage, landed).length === 0)) return false;
  if (!stages.every((stage) => {
    const receipt = receipts.find((item) => item.stageId === stage.id);
    return currentStageReceipt(receipt, stage, ticket, landed, criteria);
  })) return false;
  return uncoveredCriteria(criteria, stages, allStages, landed).length === 0;
}

function notApplicableReceipt(stage: PromotionStage, ticket: { criteriaRevision: string }): StageVerificationReceipt {
  return {
    stageId: stage.id,
    target: stage.target,
    outcome: "not-applicable",
    reason: `stage ${stage.id} does not apply to the landed repos`,
    criteriaRevision: ticket.criteriaRevision,
    deployed: [],
    criteria: [],
  };
}

function currentStageReceipt(
  receipt: StageVerificationReceipt | undefined,
  stage: PromotionStage,
  ticket: { criteriaRevision: string },
  landed: readonly { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
): boolean {
  const scoped = stageLandedRows(stage, landed);
  if (scoped.length === 0) {
    return Boolean(
      receipt &&
      receipt.outcome === "not-applicable" &&
      receipt.stageId === stage.id &&
      receipt.target === stage.target &&
      receipt.criteriaRevision === ticket.criteriaRevision &&
      receipt.deployed.length === 0 &&
      receipt.criteria.length === 0 &&
      receipt.reason.trim(),
    );
  }
  return Boolean(receipt && stageReceiptPasses(receipt, stage, ticket, sortedLanded(scoped), criteriaForStage(criteria, stage, scoped)));
}

async function writeStageReceipt(deps: LoopDeps, ticket: Ticket, receipt: StageVerificationReceipt): Promise<void> {
  await mutateDelivery(deps, ticket, (current) => ({
    ...current,
    stageReceipts: [...current.stageReceipts.filter((item) => item.stageId !== receipt.stageId), receipt],
  }));
}

function readActivePromotions(state: DeliveryState): ActivePromotion[] {
  const body = state.markers.find((marker) => marker.kind === "active-promotion-stage")?.body;
  if (!body) return [];
  try {
    const parsed = JSON.parse(body) as { stages?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.stages)) return [];
    return parsed.stages.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (typeof row.stageId !== "string" || typeof row.target !== "string" ||
        (row.authorization !== "deliver" && row.authorization !== "ship") ||
        typeof row.criteriaRevision !== "string") return [];
      return [{
        stageId: row.stageId,
        target: row.target,
        authorization: row.authorization,
        criteriaRevision: row.criteriaRevision,
      }];
    });
  } catch {
    return [];
  }
}

function withActivePromotions(state: DeliveryState, active: ActivePromotion[], now: string): DeliveryState {
  const markers = state.markers.filter((marker) => marker.kind !== "active-promotion-stage");
  if (active.length > 0) {
    markers.push({ kind: "active-promotion-stage", body: JSON.stringify({ stages: active }), createdAt: now });
  }
  return { ...state, markers };
}

function receiptEvidence(receipt: StageVerificationReceipt): string[] {
  return receipt.criteria.flatMap((row) => row.evidence.filter((item) => item.trim()).map((item) => `${row.id}: ${item}`));
}

function stageProblemText(problem: StageProblem): string {
  const evidence = problem.evidence.length ? ` Evidence: ${problem.evidence.join("; ")}` : "";
  return `Promotion stage ${problem.stage.id} returned no: ${problem.reason}${evidence}`;
}

function stageRunFrom(problems: StageProblem[]): StageRun {
  if (problems.length === 0) return { outcome: "complete" };
  const rank: Record<StageProblem["outcome"], number> = {
    broken: 0,
    failed: 1,
    prerequisite: 1.5,
    blocked: 2,
    waiting: 3,
    "needs-step": 4,
    parked: 5,
  };
  const primary = [...problems].sort((a, b) => rank[a.outcome] - rank[b.outcome] || a.stage.id.localeCompare(b.stage.id))[0]!;
  return { ...primary, problems };
}

export function validateStageReceipt(
  value: unknown,
  stage: { id: string; target: string },
  ticket: { criteriaRevision: string },
  landed: readonly { repo: string; sha: string }[],
  criteria: readonly { id: string }[],
): StageVerificationReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid receipt");
  const receipt = value as Record<string, unknown>;
  const expectedKeys = ["criteria", "criteriaRevision", "deployed", "outcome", "reason", "stageId", "target"];
  if (Object.keys(receipt).sort().join("|") !== expectedKeys.join("|")) throw new Error("invalid receipt fields");
  if (receipt.stageId !== stage.id || receipt.target !== stage.target || receipt.criteriaRevision !== ticket.criteriaRevision) {
    throw new Error("receipt stage, target, or criteria revision does not match");
  }
  if (!["passed", "blocked", "parked"].includes(String(receipt.outcome)) || typeof receipt.reason !== "string") {
    throw new Error("invalid receipt outcome");
  }
  if (receipt.outcome !== "passed" && !receipt.reason.trim()) throw new Error("blocked and parked receipts require a reason");
  if (!Array.isArray(receipt.deployed) || !Array.isArray(receipt.criteria)) throw new Error("invalid receipt arrays");
  const deployed = receipt.deployed as unknown[];
  const expectedDeployed = [...landed].sort((a, b) => a.repo.localeCompare(b.repo));
  if (deployed.length !== expectedDeployed.length) throw new Error("receipt deployed SHA set does not match");
  const seenRepos = new Set<string>();
  for (let index = 0; index < deployed.length; index += 1) {
    const row = deployed[index];
    const expected = expectedDeployed[index];
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("invalid deployed row");
    const item = row as Record<string, unknown>;
    if (Object.keys(item).sort().join("|") !== "repo|sha" || typeof item.repo !== "string" || typeof item.sha !== "string" ||
      item.repo !== expected?.repo || item.sha !== expected.sha || seenRepos.has(item.repo)) {
      throw new Error("receipt deployed SHA set does not match");
    }
    seenRepos.add(item.repo);
  }
  const rows = receipt.criteria as unknown[];
  if (rows.length !== criteria.length) throw new Error("receipt criteria IDs do not match");
  const seenIds = new Set<string>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const expected = criteria[index];
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("invalid criterion row");
    const item = row as Record<string, unknown>;
    if (Object.keys(item).sort().join("|") !== "evidence|id|outcome" || item.id !== expected?.id ||
      !["verified", "blocked"].includes(String(item.outcome)) || !Array.isArray(item.evidence) ||
      !(item.evidence as unknown[]).every((entry) => typeof entry === "string") || seenIds.has(String(item.id))) {
      throw new Error("receipt criteria IDs or rows do not match");
    }
    if (receipt.outcome === "passed" && (item.outcome !== "verified" || (item.evidence as string[]).length === 0)) {
      throw new Error("passed receipt requires evidence for every criterion");
    }
    seenIds.add(String(item.id));
  }
  return receipt as unknown as StageVerificationReceipt;
}

function stageReceiptPasses(
  receipt: StageVerificationReceipt,
  stage: PromotionStage,
  ticket: Ticket,
  landed: { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
): boolean {
  try {
    return validateStageReceipt(receipt, stage, ticket, landed, criteria).outcome === "passed";
  } catch {
    return false;
  }
}

export function stageCommandFailure(command: string, status: number | null, output: string): string {
  const detail = output.split("\n").map((line) => line.trim()).filter(Boolean).pop()?.replace(/\s+/g, " ").slice(0, 400) ?? "";
  const exit = `${command} exited ${status ?? "unknown"}`;
  return detail ? `${exit}: ${detail}` : exit;
}

async function runStageCommand(
  deps: LoopDeps,
  command: string,
  repo: RepoSpec,
  input: object,
  timeoutMs?: number,
): Promise<{ stdout: string; failed: string | null; timedOut: boolean; outcome: StageCommandResult | null }> {
  const run = deps.runPackCommand ?? spawnPackCommand;
  try {
    if (deps.runtime) await deps.runtime.refreshEnvironment?.(process.env);
    else await ensureAwsSession(process.env);
    const result = await runWithTransient(deps, async () => {
      const value = await Promise.resolve(run(
        command,
        repoCheckoutDir(deps.cwd ?? process.cwd(), repo, deps.pack),
        `${JSON.stringify(input)}\n`,
        { ...commandEnvironmentFor(deps, true), ...stageAskpassEnv(stageGitPassword(deps.pack)) },
        timeoutMs,
      ));
      return { status: value.status, output: `${value.stdout}\n${value.stderr ?? ""}`, stdout: value.stdout, timedOut: value.timedOut === true };
    });
    const outcome = parseTypedStageOutcome(result.stdout ?? "");
    if (result.timedOut) return { stdout: result.stdout, failed: null, timedOut: true, outcome };
    return result.status === 0
      ? { stdout: result.stdout, failed: null, timedOut: false, outcome }
      : { stdout: result.stdout, failed: stageCommandFailure(command, result.status, result.output ?? ""), timedOut: false, outcome };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("DELIVERY_LOOP_GITHUB_MINT")) throw error;
    return { stdout: "", failed: `${command} ${message}`, timedOut: false, outcome: null };
  }
}

async function blockTimedOutStage(
  deps: LoopDeps,
  ticket: Ticket,
  stage: PromotionStage,
  kind: "promote" | "verify" | "continue" | "fixture",
  timeoutMs: number,
  landedHere: { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
): Promise<StageProblem> {
  const reason = `stage ${stage.id} ${kind} timed out after ${timeoutMs}ms`;
  const receipt = validateStageReceipt({
    stageId: stage.id,
    target: stage.target,
    outcome: "blocked",
    reason,
    criteriaRevision: ticket.criteriaRevision,
    deployed: landedHere,
    criteria: criteria.map((item) => ({ id: item.id, outcome: "blocked", evidence: [] })),
  }, stage, ticket, landedHere, criteria);
  await writeStageReceipt(deps, ticket, receipt);
  return { outcome: "blocked", stage, reason, evidence: [], timedOut: true };
}

async function finishTypedShipOutcome(
  deps: LoopDeps,
  ticket: Ticket,
  stage: PromotionStage,
  outcome: StageCommandResult,
  landedHere: { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
): Promise<StageProblem> {
  const reason = outcome.reason.trim() || outcome.outcome;
  const step = outcome.step?.trim() ? outcome.step : undefined;
  if (outcome.outcome === "parked") {
    const receipt = validateStageReceipt({
      stageId: stage.id,
      target: stage.target,
      outcome: "parked",
      reason,
      criteriaRevision: ticket.criteriaRevision,
      deployed: landedHere,
      criteria: criteria.map((item) => ({ id: item.id, outcome: "blocked", evidence: [] })),
    }, stage, ticket, landedHere, criteria);
    await writeStageReceipt(deps, ticket, receipt);
    return { outcome: "parked", stage, reason, evidence: [], ...(step ? { step } : {}) };
  }
  if (outcome.outcome === "broken" || outcome.outcome === "waiting" || outcome.outcome === "needs-step") {
    return { outcome: outcome.outcome, stage, reason, evidence: [], ...(step ? { step } : {}) };
  }
  return { outcome: "failed", stage, reason, evidence: [], ...(step ? { step } : {}) };
}

async function runOneStage(
  deps: LoopDeps,
  ticket: Ticket,
  stage: PromotionStage,
  authorization: "deliver" | "ship",
  scoped: { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
  options: { continueStageId?: string; step?: string; releaseSet?: Record<string, string>; selection?: ShipSelection },
): Promise<{ outcome: "passed"; stage: PromotionStage } | StageProblem> {
  const landedHere = sortedLanded(scoped);
  const expected = criteriaForStage(criteria, stage, scoped);
  const repos = scoped.map((row) => ({ name: row.repo, spec: repoByName(deps.pack, row.repo) }));
  const missingSpec = repos.find((row) => !row.spec);
  if (missingSpec) return { outcome: "failed", stage, reason: `stage ${stage.id} has no checkout for ${missingSpec.name}`, evidence: [] };
  const now = new Date(deps.nowMs ?? Date.now()).toISOString();
  const activeStage: ActivePromotion = { stageId: stage.id, target: stage.target, authorization, criteriaRevision: ticket.criteriaRevision };
  await mutateDelivery(deps, ticket, (state) => withActivePromotions(state, [
    ...readActivePromotions(state).filter((item) => item.stageId !== stage.id),
    activeStage,
  ], now));
  await mutateDelivery(deps, ticket, (state) => ({
    ...state,
    stageReceipts: state.stageReceipts.filter((receipt) => receipt.stageId !== stage.id),
  }));
  const continuing = options.continueStageId === stage.id;
  const command = continuing ? stage.continueCommand : stage.promoteCommand;
  const commandKind = continuing ? "continue" : "promote";
  const commandTimeout = continuing ? stage.continue?.timeoutMs : stage.promote?.timeoutMs;
  if (!command) return { outcome: "failed", stage, reason: `stage ${stage.id} has no continueCommand`, evidence: [] };
  const releaseSet = options.releaseSet ?? releaseSetFrom(landedHere);
  if (stage.preflightCommand) {
    const checked = await runStageCommand(deps, stage.preflightCommand, repos[0]!.spec!, {
      phase: "preflight",
      ticketId: ticket.identifier,
      stageId: stage.id,
      target: stage.target,
      criteriaRevision: ticket.criteriaRevision,
      landedShas: landedHere,
      releaseSet,
    }, stage.preflight?.timeoutMs);
    if (checked.timedOut || checked.failed) {
      const reason = checked.timedOut
        ? `preflight timed out after ${stage.preflight!.timeoutMs}ms`
        : `preflight failed: ${checked.failed}`;
      return { outcome: "prerequisite", stage, reason, evidence: [] };
    }
  }
  if (authorization === "ship") {
    const planRepo = repos[0]!;
    const planSha = scoped.find((item) => item.repo === planRepo.name)!.sha;
    const planned = await runStageCommand(deps, command, planRepo.spec!, {
      phase: "plan",
      ticketId: ticket.identifier,
      stageId: stage.id,
      target: stage.target,
      repo: planRepo.name,
      sourceSha: planSha,
      releaseSet,
      ...(selectionIds(options.selection) ? { selection: selectionIds(options.selection) } : {}),
    }, commandTimeout);
    if (planned.timedOut) return blockTimedOutStage(deps, ticket, stage, commandKind, commandTimeout!, landedHere, expected);
    if (planned.outcome && planned.outcome.outcome !== "passed" && planned.outcome.outcome !== "transient") {
      return finishTypedShipOutcome(deps, ticket, stage, planned.outcome, landedHere, expected);
    }
    const plan = parseShipPlan(planned.stdout ?? "");
    if (planned.failed || !plan) return { outcome: "failed", stage, reason: "ship plan is required", evidence: [] };
    noteShipRelease(deps, plan);
    const missing: string[] = [];
    for (const carriedId of plan.carries) {
      const carried = carriedId === ticket.identifier ? ticket : await deps.tracker.get(carriedId);
      if (!ticketApproved(carried, [stage], options.selection)) missing.push(carried.identifier);
    }
    if (missing.length > 0) return { outcome: "failed", stage, reason: "approval-missing", evidence: missing };
  }
  for (const row of repos) {
    const repo = row.spec!;
    const source = scoped.find((item) => item.repo === row.name)!;
    const refs = stage.refs?.[row.name] ?? [];
    if (!continuing && refs.length > 0 && refs.every((ref) => deployRefContains(deps, repo, ref, source.sha))) continue;
    const promoted = await runStageCommand(deps, command, repo, {
      ticketId: ticket.identifier,
      stageId: stage.id,
      target: stage.target,
      repo: row.name,
      sourceSha: source.sha,
      releaseSet,
      ...(selectionIds(options.selection) ? { selection: selectionIds(options.selection) } : {}),
      ...(options.step ? { step: options.step } : {}),
    }, commandTimeout);
    if (promoted.timedOut) return blockTimedOutStage(deps, ticket, stage, commandKind, commandTimeout!, landedHere, expected);
    if (authorization === "ship" && promoted.outcome && promoted.outcome.outcome !== "passed" && promoted.outcome.outcome !== "transient") {
      return finishTypedShipOutcome(deps, ticket, stage, promoted.outcome, landedHere, expected);
    }
    if (promoted.failed) return { outcome: "failed", stage, reason: promoted.failed, evidence: [] };
    noteEngine(deps, "promote ok");
  }
  const verifyRepo = repos[0]!.spec!;
  const verifyInput: StageVerifyInput = {
    ticketId: ticket.identifier,
    stageId: stage.id,
    target: stage.target,
    criteriaRevision: ticket.criteriaRevision,
    landedShas: landedHere,
    criteria: expected,
    releaseSet,
    ...(selectionIds(options.selection) ? { selection: selectionIds(options.selection) } : {}),
  };
  let fixture: JsonValue | undefined;
  if (stage.fixtureCommand) {
    const prepared = await runStageCommand(deps, stage.fixtureCommand, verifyRepo, { ...verifyInput, phase: "prepare" }, stage.fixture?.timeoutMs);
    if (prepared.timedOut) return blockTimedOutStage(deps, ticket, stage, "fixture", stage.fixture!.timeoutMs, landedHere, expected);
    if (prepared.failed) return { outcome: "failed", stage, reason: `fixture prepare failed: ${prepared.failed}`, evidence: [] };
    fixture = parseFixtureHandle(prepared.stdout);
  }
  const verified = await runStageCommand(
    deps,
    stage.verifyCommand,
    verifyRepo,
    fixture === undefined ? verifyInput : { ...verifyInput, fixture },
    stage.verify?.timeoutMs,
  );
  if (stage.fixtureCommand) {
    const cleaned = await runStageCommand(
      deps,
      stage.fixtureCommand,
      verifyRepo,
      { ...verifyInput, phase: "cleanup", ...(fixture === undefined ? {} : { fixture }) },
      stage.fixture?.timeoutMs,
    );
    if (cleaned.timedOut) {
      return { outcome: "failed", stage, reason: `fixture cleanup timed out after ${stage.fixture!.timeoutMs}ms`, evidence: [] };
    }
    if (cleaned.failed) return { outcome: "failed", stage, reason: `fixture cleanup failed: ${cleaned.failed}`, evidence: [] };
  }
  if (verified.timedOut) return blockTimedOutStage(deps, ticket, stage, "verify", stage.verify!.timeoutMs, landedHere, expected);
  if (authorization === "ship" && verified.outcome && verified.outcome.outcome !== "passed" && verified.outcome.outcome !== "transient") {
    return finishTypedShipOutcome(deps, ticket, stage, verified.outcome, landedHere, expected);
  }
  if (verified.failed) return { outcome: "failed", stage, reason: verified.failed, evidence: [] };
  let receipt: StageVerificationReceipt;
  try {
    const parsed: unknown = JSON.parse(verified.stdout.trim());
    receipt = validateStageReceipt(parsed, stage, ticket, landedHere, expected);
  } catch (error) {
    return { outcome: "failed", stage, reason: `invalid stage receipt: ${error instanceof Error ? error.message : String(error)}`, evidence: [] };
  }
  const passed = receipt.outcome === "passed";
  await mutateDelivery(deps, ticket, (state) => {
    const active = readActivePromotions(state).filter((item) => !passed || item.stageId !== stage.id);
    return {
      ...withActivePromotions(state, active, new Date(deps.nowMs ?? Date.now()).toISOString()),
      stageReceipts: [...state.stageReceipts.filter((item) => item.stageId !== stage.id), receipt],
    };
  });
  if (passed) {
    noteEngine(deps, "verify ok");
    return { outcome: "passed", stage };
  }
  const evidence = receiptEvidence(receipt);
  if (authorization === "deliver" && receipt.outcome === "parked") {
    return { outcome: "blocked", stage, reason: receipt.reason, evidence };
  }
  if (receipt.outcome === "not-applicable") {
    return { outcome: "failed", stage, reason: "invalid stage receipt: not-applicable", evidence };
  }
  return { outcome: receipt.outcome, stage, reason: receipt.reason, evidence };
}

async function runPromotionStages(
  deps: LoopDeps,
  ticket: Ticket,
  authorization: "deliver" | "ship",
  landed: { repo: string; sha: string }[],
  criteria: readonly AcceptanceCriterion[],
  options: { continueStageId?: string; step?: string; selection?: ShipSelection } = {},
): Promise<StageRun> {
  const stages = deps.pack.promotionStages.filter((stage) => stage.authorization === authorization);
  const allLanded = sortedLanded(landed);
  const done = new Set<string>();
  const pending = new Set(stages.map((stage) => stage.id));
  const problems: StageProblem[] = [];
  let applicable = 0;
  for (const stage of stages) {
    const scoped = stageLandedRows(stage, allLanded);
    const fresh = await readDeliveryState(deps, ticket);
    const old = fresh.stageReceipts.find((receipt) => receipt.stageId === stage.id);
    if (scoped.length === 0) {
      if (!currentStageReceipt(old, stage, ticket, allLanded, criteria)) {
        await writeStageReceipt(deps, ticket, notApplicableReceipt(stage, ticket));
      }
      done.add(stage.id);
      pending.delete(stage.id);
      continue;
    }
    applicable += 1;
    const expected = criteriaForStage(criteria, stage, scoped);
    if (old && stageReceiptPasses(old, stage, ticket, sortedLanded(scoped), expected)) {
      done.add(stage.id);
      pending.delete(stage.id);
    }
  }
  while (pending.size > 0) {
    const ready = stages.filter((stage) => pending.has(stage.id) && (stage.dependsOn ?? []).every((id) => done.has(id)));
    if (ready.length === 0) break;
    const releaseSet = releaseSetFrom(allLanded);
    const results = await Promise.all(ready.map((stage) => runOneStage(
      deps,
      ticket,
      stage,
      authorization,
      stageLandedRows(stage, allLanded),
      criteria,
      { ...options, releaseSet },
    )));
    for (const result of results) {
      pending.delete(result.stage.id);
      if (result.outcome === "passed") done.add(result.stage.id);
      else problems.push(result);
    }
  }
  const recorded = await readDeliveryState(deps, ticket);
  if (problems.length === 0 && stages.length > 0 && !authorizationSatisfied(stages, deps.pack.promotionStages, recorded.stageReceipts, ticket, allLanded, criteria)) {
    const uncovered = uncoveredCriteria(criteria, stages, deps.pack.promotionStages, allLanded);
    const reason = applicable === 0
      ? "no promotion stage applies to the landed repos"
      : `acceptance criteria not covered: ${uncovered.map((item) => item.id).join(", ")}`;
    problems.push({ outcome: "failed", stage: stages[0]!, reason, evidence: [] });
  }
  return stageRunFrom(problems);
}

function rememberedVerdict(deps: LoopDeps, key: string): HealVerdict | undefined {
  return deps.pageControl?.verdicts?.[key];
}

function rememberVerdict(deps: LoopDeps, key: string, verdict: HealVerdict): void {
  if (!deps.pageControl) deps.pageControl = { stop: false, healed: [] };
  if (!deps.pageControl.verdicts) deps.pageControl.verdicts = {};
  deps.pageControl.verdicts[key] = verdict;
}

export type ShipRun = { exitCode: number; lines: string[]; parked: boolean; shipped?: boolean };

/** The tickets this ship command named. `all` is the whole trunk. */
export type ShipSelection = { mode: "ids"; ids: string[] } | { mode: "all" };

function selectionIds(selection: ShipSelection | undefined): string[] | undefined {
  if (!selection) return undefined;
  if (selection.mode === "all") return ["*"];
  return selection.ids;
}

export type ShipRetryMarker = {
  ticket: string;
  stage: string;
  reason: string;
  notBefore: string;
  outcome: string;
  step?: string;
};

function refreshGithubToken(env: NodeJS.ProcessEnv, pack: ProjectPack): boolean {
  const command = env.DELIVERY_LOOP_GITHUB_MINT?.trim();
  if (!command) {
    if (pack.identity === "mint") throw new Error("ship: DELIVERY_LOOP_GITHUB_MINT is required");
    return false;
  }
  const result = runMintCommand(command);
  const now = Date.now();
  const minted = result.status === 0 ? interpretMintOutput(result.stdout, now) : null;
  const ok = Boolean(minted && minted.expiresAtMs > now);
  noteMint({ exitStatus: result.status, ok });
  if (!minted || !ok) {
    if (pack.identity === "mint") {
      throw new Error("ship: DELIVERY_LOOP_GITHUB_MINT did not return an installation token that is still valid.");
    }
    return false;
  }
  if (pack.identity === "mint") return true;
  env.GH_TOKEN = minted.token;
  env.GITHUB_TOKEN = minted.token;
  process.env.GH_TOKEN = minted.token;
  process.env.GITHUB_TOKEN = minted.token;
  return true;
}


function spawnPackCommand(
  command: string,
  cwd: string,
  stdin: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const child = spawn(command, { shell: true, cwd, env, detached: true });
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", () => finish(1));
    child.on("close", (status) => finish(status));
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

function defaultRunPackCommand(
  command: string,
  cwd: string,
  stdin: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): { status: number | null; stdout: string; stderr: string; timedOut: boolean } {
  const result = spawnSync(command, {
    shell: true,
    cwd,
    input: stdin,
    encoding: "utf8",
    env,
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
  });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", timedOut };
}

/** A symbol command that is unset accepts every line. A failing command does not. */
async function symbolsResolve(deps: LoopDeps, symbols: string[]): Promise<boolean> {
  const command = deps.pack.symbolsCommand?.trim();
  if (!command || symbols.length === 0) return true;
  const run = deps.runPackCommand ?? defaultRunPackCommand;
  const result = await Promise.resolve(run(command, deps.cwd ?? process.cwd(), `${symbols.join("\n")}\n`, commandEnvironment(deps.pack)));
  return result.status === 0;
}

type JourneyCommandPrint =
  | { ok: true; stdout: string }
  | { ok: false; reason: "failed"; status: number | null; stdout: string }
  | { ok: false; reason: "empty"; stdout: string };

/**
 * The pack command prints the proof token. An unset command prints nothing
 * and leaves the recorded text to stand on its own. A failing command or
 * stdout with no token is `ok: false`.
 */
async function journeyCommandProof(deps: LoopDeps, stdin: string): Promise<JourneyCommandPrint> {
  const command = deps.pack.journeyCommand?.trim();
  if (!command) return { ok: true, stdout: "" };
  const run = deps.runPackCommand ?? defaultRunPackCommand;
  const result = await Promise.resolve(run(command, deps.cwd ?? process.cwd(), stdin, commandEnvironment(deps.pack)));
  const stdout = result.stdout ?? "";
  if (result.status !== 0) return { ok: false, reason: "failed", status: result.status, stdout };
  if (parseStructuredJourneyProof(stdout)) return { ok: true, stdout };
  if (parseJourneyProofs(stdout, deps.pack.journeySpec).length === 0) {
    return { ok: false, reason: "empty", stdout };
  }
  return { ok: true, stdout };
}

function journeySpecText(deps: LoopDeps): string {
  return deps.pack.journeySpec?.trim() || DEFAULT_JOURNEY_SPEC;
}

/** Names the command, the ticket, and the token the command should print. */
function journeyTokenMissing(deps: LoopDeps, identifier: string, printed: JourneyCommandPrint): string {
  const spec = journeySpecText(deps);
  const command = deps.pack.journeyCommand?.trim() || "";
  const expected = `Expected an https recording or screenshot URL, or a route test \`repo/path\` whose path matches \`${spec}\`.`;
  if (!printed.ok && printed.reason === "failed") {
    return `Journey command \`${command}\` exited ${printed.status ?? "null"} for ${identifier}. ${expected} The ticket stays in intake.`;
  }
  if (command) {
    return `Journey command \`${command}\` printed no JSON proof for ${identifier}. ${expected} The ticket stays in intake.`;
  }
  return `No journey command is set for ${identifier}. ${expected} The ticket stays in intake.`;
}

async function trunkQuality(
  deps: LoopDeps,
  row: { repo: RepoSpec; sha: string },
): Promise<QualityWait> {
  return waitForQuality(
    deps,
    {
      repo: row.repo,
      url: row.repo.url,
      headSha: row.sha,
      branch: row.repo.trunk,
      created: false,
    },
    { requestRun: false },
  );
}

async function waitForExactWorkflow(deps: LoopDeps, repo: RepoSpec, sha: string): Promise<QualityWait> {
  const polls = deps.maxQualityPolls ?? 60;
  const sleep = deps.sleep ?? ((ms: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  });
  for (let index = 0; index < polls; index += 1) {
    const probe = await deps.forge.quality({ repoUrl: repo.url, headSha: sha, workflow: deps.pack.qualityWorkflow });
    if (probe.state === "success" || probe.state === "failure") return { state: probe.state, detail: probe.detail };
    const remainingMs = pageBudgetRemainingMs({ nowMs: deps.nowMs ?? Date.now(), startedAtMs: deps.pageStartedAtMs ?? null });
    if (shouldStopForPageReserve({ remainingMs }) || index === polls - 1) return { state: "pending", detail: probe.detail };
    await sleep(deps.qualityPollMs ?? QUALITY_POLL_MS);
  }
  return { state: "pending", detail: "workflow has no result for exact landed SHA" };
}

async function trunkTip(
  deps: LoopDeps,
  repo: RepoSpec,
  mergeSha: string,
): Promise<string> {
  const lookup = deps.lookupHead ?? lookupRemoteHead;
  const tip = lookup(repo.url, repo.trunk) || mergeSha;
  if (tip === mergeSha) return tip;
  try {
    const status = await deps.forge.compare({
      repoUrl: repo.url,
      base: mergeSha,
      head: repo.trunk,
    });
    if (status === "ahead" || status === "identical") return tip;
  } catch {
    return mergeSha;
  }
  return mergeSha;
}

type JourneyFileState = "present" | "absent" | "unavailable";

function noteJourneyFile(
  deps: LoopDeps,
  repo: string,
  ref: string,
  path: string,
  reason: string,
): void {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown";
  noteEngine(
    deps,
    `journey file repo=${repo} ref=${ref} path=${path} result=unavailable reason=${clean}`,
  );
}

/**
 * A route-test file on `ref`. The forge contents API is used when the forge
 * has one. A missing file is `absent`. A check that cannot run is
 * `unavailable` and the reason is logged. The two results stay distinct.
 */
async function journeyFileState(
  deps: LoopDeps,
  repo: string,
  ref: string,
  path: string,
): Promise<{ state: JourneyFileState; reason: string }> {
  if (deps.journeyFileAt) {
    return deps.journeyFileAt({ repo, ref, path })
      ? { state: "present", reason: "" }
      : { state: "absent", reason: "" };
  }
  const spec = repoByName(deps.pack, repo);
  if (!spec || !ref || !path) {
    const reason = "ref missing";
    noteJourneyFile(deps, repo, ref, path, reason);
    return { state: "unavailable", reason };
  }
  if (deps.forge.readTextFile) {
    let slug = "";
    try {
      const parsed = githubRepoFromUrl(spec.url);
      slug = `${parsed.owner}/${parsed.repo}`;
    } catch {
      slug = "";
    }
    if (slug) {
      try {
        const read = await deps.forge.readTextFile({
          repo: slug,
          branch: ref,
          path,
          endpoint: "contents",
        });
        if (read.status === 200) return { state: "present", reason: "" };
        if (read.status === 404) return { state: "absent", reason: "" };
        const reason = `contents status=${read.status}`;
        noteJourneyFile(deps, repo, ref, path, reason);
        return { state: "unavailable", reason };
      } catch {
        const reason = "contents error";
        noteJourneyFile(deps, repo, ref, path, reason);
        return { state: "unavailable", reason };
      }
    }
  }
  const dir = repoCheckoutDir(deps.cwd ?? process.cwd(), spec, deps.pack);
  if (!existsSync(join(dir, ".git"))) {
    const reason = "checkout missing";
    noteJourneyFile(deps, repo, ref, path, reason);
    return { state: "unavailable", reason };
  }
  const present = (at: string) =>
    spawnSync("git", ["-C", dir, "cat-file", "-e", `${at}:${path}`], { encoding: "utf8" }).status === 0;
  const commitHere = (at: string) =>
    spawnSync("git", ["-C", dir, "cat-file", "-e", `${at}^{commit}`], { encoding: "utf8" }).status === 0;
  if (present(ref)) return { state: "present", reason: "" };
  const local = commitHere(ref);
  const fetched = spawnSync("git", ["-C", dir, "fetch", "--depth=1", "origin", ref], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (present(ref)) return { state: "present", reason: "" };
  const fetchedTrunk = spawnSync("git", ["-C", dir, "fetch", "origin", spec.trunk], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (present(ref)) return { state: "present", reason: "" };
  if (commitHere(ref)) return { state: "absent", reason: "" };
  if (!local && fetched.status !== 0 && fetchedTrunk.status !== 0) {
    const reason = `fetch status=${fetched.status ?? "null"}`;
    noteJourneyFile(deps, repo, ref, path, reason);
    return { state: "unavailable", reason };
  }
  if (commitHere(ref)) return { state: "absent", reason: "" };
  const reason = `fetch status=${fetched.status ?? "null"}`;
  noteJourneyFile(deps, repo, ref, path, reason);
  return { state: "unavailable", reason };
}

async function journeyEvidenceOnRefs(
  deps: LoopDeps,
  text: string,
  refFor: (repo: string) => string,
): Promise<boolean> {
  const proofs = parseJourneyProofs(text, deps.pack.journeySpec);
  const present = new Map<string, boolean>();
  for (const proof of proofs) {
    if (proof.kind !== "route-test") continue;
    const ref = refFor(proof.repo);
    const found = await journeyFileState(deps, proof.repo, ref, proof.path);
    present.set(`${proof.repo}\n${ref}\n${proof.path}`, found.state === "present");
  }
  const qualityPassed = await qualityPassedOnRefs(deps, proofs, refFor);
  return journeyEvidenceProven(
    text,
    text,
    (repo, path) => present.get(`${repo}\n${refFor(repo)}\n${path}`) === true,
    deps.pack.journeySpec,
    qualityPassed,
  );
}

async function qualityPassedOnRefs(
  deps: LoopDeps,
  proofs: ReturnType<typeof parseJourneyProofs>,
  refFor: (repo: string) => string,
): Promise<boolean> {
  const repos = new Set(proofs.flatMap((proof) => proof.kind === "route-test" ? [proof.repo] : []));
  if (repos.size === 0) {
    for (const repo of deps.pack.repos) repos.add(repo.name);
  }
  for (const name of repos) {
    const repo = repoByName(deps.pack, name);
    const ref = refFor(name);
    if (!repo || !ref) return false;
    const dir = repoCheckoutDir(deps.cwd ?? process.cwd(), repo, deps.pack);
    const resolved = spawnSync("git", ["-C", dir, "rev-parse", ref], { encoding: "utf8" });
    const headSha = resolved.status === 0 ? resolved.stdout.trim() : ref;
    const probe = await deps.forge.quality({
      repoUrl: repo.url,
      headSha,
      workflow: deps.pack.qualityWorkflow,
    });
    if (probe.state !== "success") return false;
  }
  return repos.size > 0;
}

type JourneyFileLookup = {
  onMerge: (repo: string, path: string) => boolean;
  onTargets: (repo: string, path: string) => boolean;
  unavailable: string[];
};

/** Resolve each route-test proof once against landed and configured delivery refs. */
async function journeyFileLookup(
  deps: LoopDeps,
  evidence: string,
  rows: { repo: RepoSpec; sha: string }[],
): Promise<JourneyFileLookup> {
  const proofs = parseJourneyProofs(evidence, deps.pack.journeySpec);
  const cache = new Map<string, JourneyFileState>();
  const unavailable: string[] = [];
  const load = async (repo: string, ref: string, path: string) => {
    const key = `${repo}\n${ref}\n${path}`;
    if (cache.has(key)) return;
    const found = await journeyFileState(deps, repo, ref, path);
    cache.set(key, found.state);
    if (found.state === "unavailable") unavailable.push(`${repo} ${path} @ ${ref}: ${found.reason}`);
  };
  for (const proof of proofs) {
    if (proof.kind !== "route-test") continue;
    const row = rows.find((item) => item.repo.name === proof.repo);
    if (row) await load(proof.repo, row.sha, proof.path);
    for (const ref of promotionRefs(deps, proof.repo)) await load(proof.repo, ref, proof.path);
  }
  const onMerge = (repo: string, path: string) => {
    const row = rows.find((item) => item.repo.name === repo);
    return Boolean(row && cache.get(`${repo}\n${row.sha}\n${path}`) === "present");
  };
  const onTargets = (repo: string, path: string) => {
    const refs = promotionRefs(deps, repo);
    return refs.length > 0 && refs.every((ref) => cache.get(`${repo}\n${ref}\n${path}`) === "present");
  };
  return { onMerge, onTargets, unavailable };
}

function reposForMarker(
  deps: LoopDeps,
  rows: { repo: string; sha: string }[],
): { repo: RepoSpec; sha: string }[] {
  const out: { repo: RepoSpec; sha: string }[] = [];
  for (const row of rows) {
    const spec = repoByName(deps.pack, row.repo);
    if (spec) out.push({ repo: spec, sha: row.sha });
  }
  return out;
}

type RecordedProof =
  | { ok: true; recorded: boolean; proofReceipt: string }
  | { ok: false; result: TicketResult };

/** Promotion refs when configured. Otherwise the repo trunk. */
function promotionRefs(deps: LoopDeps, repoName: string): string[] {
  const named = deps.pack.promotionStages
    .filter((stage) => stage.authorization === "deliver" && stage.repos.includes(repoName))
    .flatMap((stage) => stage.refs?.[repoName] ?? []);
  if (named.length > 0) return named;
  const trunk = repoByName(deps.pack, repoName)?.trunk;
  return trunk ? [trunk] : [];
}


function proofSatisfies(
  deps: LoopDeps,
  evidence: string,
  receipt: string,
  fileOnCommit: (repo: string, path: string) => boolean,
  qualityPassed: boolean,
): boolean {
  return journeyEvidenceProven(evidence, receipt, fileOnCommit, deps.pack.journeySpec, qualityPassed);
}

async function landedQualityPassed(
  deps: LoopDeps,
  rows: { repo: RepoSpec; sha: string }[],
): Promise<boolean> {
  if (rows.length === 0) return false;
  for (const row of rows) {
    const probe = await deps.forge.quality({
      repoUrl: row.repo.url,
      headSha: row.sha,
      workflow: deps.pack.qualityWorkflow,
    });
    if (probe.state !== "success") return false;
  }
  return landedDesignPassed(deps, rows);
}

async function landedDesignPassed(
  deps: LoopDeps,
  rows: { repo: RepoSpec; sha: string }[],
): Promise<boolean> {
  for (const row of rows) {
    const spec = designRepo(deps.pack.design, row.repo.name);
    if (!spec) continue;
    if (!deps.forge.designCheck) return false;
    const probe = await deps.forge.designCheck({
      repoUrl: row.repo.url,
      headSha: row.sha,
      name: spec.checkName,
    });
    if (probe.state !== "success" || probe.headSha !== row.sha) return false;
  }
  return true;
}

/**
 * Recorded journey proof before completion. A fresh land and a resume both
 * use this; the state-store proof marker is reused when it already suffices.
 * When the merged commit does not contain the route test, configured promotion
 * target refs are checked; absent refs fall back to the repo trunk.
 * A spec outside the journey-spec pattern is not that proof.
 */
function journeyMissComment(
  deps: LoopDeps,
  identifier: string,
  evidence: string,
  receipt: string,
  unavailable: string[],
): string {
  const proofs = parseJourneyProofs(evidence, deps.pack.journeySpec);
  const route = proofs.some((proof) => proof.kind === "route-test");
  const recordingGap = proofs.some(
    (proof) => proof.kind === "recording" && !receipt.includes(proof.url),
  );
  if (unavailable.length > 0 && route && !recordingGap) {
    return `Journey evidence for ${identifier} is recorded. The route-test file check could not run: ${unavailable.join("; ")}. The ticket stays in intake.`;
  }
  return `Journey evidence for ${identifier} is recorded. The route test is absent from the landed commit and configured delivery-stage refs. A web journey needs the recording URL in the build receipt. A mobile journey needs the route test on those refs under \`${journeySpecText(deps)}\`. The ticket stays in intake.`;
}

/** A saved receipt that still does not parse asks the owner to heal. */
async function healUnparsedJourneyProof(
  deps: LoopDeps,
  ticket: Ticket,
  result: TicketResult,
  printed: Extract<JourneyCommandPrint, { ok: false }>,
): Promise<TicketResult> {
  const proof = journeyProofReceiptState(deps, ticket);
  const output = journeyCommandOutput(printed);
  const reason = [
    `Recorded journey proof did not parse. ${result.detail}`,
    `Command output: ${output || "(none)"}`,
    `Receipt reference: ${proof?.receipt.trim() || "(none)"}`,
  ].join("\n");
  await applyOwnerHeal(deps, ticket, "heal:journey:unparsed", reason);
  return {
    identifier: ticket.identifier,
    outcome: "land-blocked",
    detail: reason,
  };
}

async function judgeStructuredJourney(
  deps: LoopDeps,
  ticket: Ticket,
  proofs: { repo: string; path: string; sha: string }[],
  rows: { repo: RepoSpec; sha: string }[],
): Promise<{ ok: true } | { ok: false; detail: string; evidence: string }> {
  if (proofs.length === 0) {
    return { ok: false, detail: "recorded proof missing", evidence: `Journey command returned no proof for ${ticket.identifier}.` };
  }
  const names = new Set(deps.pack.repos.map((repo) => repo.name));
  for (const proof of proofs) {
    if (!names.has(proof.repo)) {
      return {
        ok: false,
        detail: `unknown repo ${proof.repo}`,
        evidence: `Journey proof repo ${proof.repo} is not in the pack repos for ${ticket.identifier}.`,
      };
    }
    if (!matchesJourneySpec(proof.path, deps.pack.journeySpec)) {
      return {
        ok: false,
        detail: "recorded proof missing",
        evidence: `Journey proof path ${proof.path} is outside the journey spec for ${ticket.identifier}.`,
      };
    }
    const landed = rows.find((row) => row.repo.name === proof.repo);
    if (!landed || landed.sha !== proof.sha) {
      return {
        ok: false,
        detail: "recorded proof missing",
        evidence: `Journey proof sha for ${proof.repo} does not match the landed commit for ${ticket.identifier}.`,
      };
    }
  }
  const unavailable: string[] = [];
  for (const proof of proofs) {
    const found = await journeyFileState(deps, proof.repo, proof.sha, proof.path);
    if (found.state === "unavailable") unavailable.push(`${proof.repo} ${proof.path} @ ${proof.sha}: ${found.reason}`);
    if (found.state === "absent") {
      return {
        ok: false,
        detail: "recorded proof missing",
        evidence: `Journey proof ${proof.repo}/${proof.path} is absent at ${proof.sha} for ${ticket.identifier}.`,
      };
    }
  }
  if (unavailable.length > 0) {
    return {
      ok: false,
      detail: "journey file unavailable",
      evidence: `Journey proof file check could not run for ${ticket.identifier}: ${unavailable.join("; ")}.`,
    };
  }
  return { ok: true };
}

const CITED_ROUTE_FILE = /(?:_test\.dart|\.test\.tsx?|\.spec\.tsx?|\.test\.js|\.spec\.js)$/;

/**
 * Route tests on the landed commit that name the ticket. The journey command
 * reads the page checkout, which is behind that commit, and prints nothing.
 * This read uses the landed SHA. A path outside the journey spec is not proof.
 */
function citedRouteTestsOnCommit(dir: string, sha: string, ticketId: string, spec: string | undefined): string[] {
  if (!sha || !ticketId || !existsSync(join(dir, ".git"))) return [];
  const have = spawnSync("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`], { encoding: "utf8" });
  if (have.status !== 0) {
    spawnSync("git", ["-C", dir, "fetch", "--depth=1", "origin", sha], { encoding: "utf8", timeout: 8000 });
    const again = spawnSync("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`], { encoding: "utf8" });
    if (again.status !== 0) {
      spawnSync("git", ["-C", dir, "fetch", "origin", "HEAD"], { encoding: "utf8", timeout: 8000 });
    }
  }
  const pattern = `(^|[^A-Za-z0-9])${ticketId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9])`;
  const run = spawnSync(
    "git",
    ["-C", dir, "grep", "-l", "-I", "-i", "-E", pattern, sha, "--", "e2e", "integration_test", "journey", "test"],
    { encoding: "utf8" },
  );
  if (run.status !== 0 || !run.stdout) return [];
  const paths: string[] = [];
  for (const line of run.stdout.split("\n")) {
    const text = line.trim();
    if (!text) continue;
    const path = text.startsWith(`${sha}:`) ? text.slice(sha.length + 1) : text;
    if (!CITED_ROUTE_FILE.test(path) || !matchesJourneySpec(path, spec)) continue;
    paths.push(path);
  }
  paths.sort();
  return paths;
}

async function proofFromLandedCommit(
  deps: LoopDeps,
  ticket: Ticket,
  rows: { repo: RepoSpec; sha: string }[],
): Promise<string | null> {
  for (const row of rows) {
    const dir = repoCheckoutDir(deps.cwd ?? process.cwd(), row.repo, deps.pack);
    for (const path of citedRouteTestsOnCommit(dir, row.sha, ticket.identifier, deps.pack.journeySpec)) {
      const found = await journeyFileState(deps, row.repo.name, row.sha, path);
      if (found.state !== "present") continue;
      return JSON.stringify([{ kind: "route-test", repo: row.repo.name, path }]);
    }
  }
  return null;
}

async function citedRouteSatisfies(
  deps: LoopDeps,
  rows: { repo: RepoSpec; sha: string; url?: string }[],
  declared: string,
  cited: string,
): Promise<boolean> {
  const recorded = `${declared}\n${cited}`;
  const files = await journeyFileLookup(deps, recorded, rows);
  const qualityPassed = await landedQualityPassed(deps, rows);
  return (
    proofSatisfies(deps, recorded, cited, files.onMerge, qualityPassed) ||
    proofSatisfies(deps, recorded, cited, files.onTargets, qualityPassed)
  );
}

async function applyRecordedProof(
  deps: LoopDeps,
  ticket: Ticket,
  rows: { repo: RepoSpec; sha: string; url?: string }[],
  declared: string,
  receipt: string,
): Promise<RecordedProof> {
  const recorded = journeyRequiresProof(declared) || journeyRequiresProof(receipt);
  if (!recorded) return { ok: true, recorded: false, proofReceipt: receipt };
  const evidence = `${declared}\n${receipt}`;
  const existing = publishedProofReceipt(deps, ticket);
  let files = await journeyFileLookup(deps, `${evidence}\n${existing ?? ""}`, rows);
  const qualityPassed = await landedQualityPassed(deps, rows);
  if (
    existing &&
    (proofSatisfies(deps, `${evidence}\n${existing}`, existing, files.onMerge, qualityPassed) ||
      proofSatisfies(deps, `${evidence}\n${existing}`, existing, files.onTargets, qualityPassed))
  ) {
    noteEngine(deps, "proof ok");
    return { ok: true, recorded: true, proofReceipt: existing };
  }
  if (proofSatisfies(deps, evidence, receipt, files.onMerge, qualityPassed) || proofSatisfies(deps, evidence, receipt, files.onTargets, qualityPassed)) {
    noteEngine(deps, "proof ok");
    return { ok: true, recorded: true, proofReceipt: receipt.trim() ? receipt : declared };
  }
  const printed = await journeyCommandProof(deps, evidence);
  const structured = printed.ok ? parseStructuredJourneyProof(printed.stdout) : null;
  if (structured) {
    const judged = await judgeStructuredJourney(deps, ticket, structured, rows);
    if (!judged.ok) {
      await deps.tracker.comment(ticket.identifier, judged.detail);
      await healMissingJourney(deps, ticket, judged.evidence);
      return { ok: false, result: { identifier: ticket.identifier, outcome: "journey-missing", detail: judged.detail } };
    }
    noteEngine(deps, "proof ok");
    return { ok: true, recorded: true, proofReceipt: printed.stdout.trim() };
  }
  if (!printed.ok) {
    const cited = await proofFromLandedCommit(deps, ticket, rows);
    if (cited && await citedRouteSatisfies(deps, rows, declared, cited)) {
      noteEngine(deps, "proof ok");
      return { ok: true, recorded: true, proofReceipt: cited };
    }
    await deps.tracker.comment(ticket.identifier, journeyTokenMissing(deps, ticket.identifier, printed));
    const missing: TicketResult = {
      identifier: ticket.identifier,
      outcome: "journey-missing",
      detail: "recorded proof missing",
    };
    return { ok: false, result: await healUnparsedJourneyProof(deps, ticket, missing, printed) };
  }
  const combined = [receipt, printed.stdout].filter((part) => part.trim()).join("\n");
  const proofReceipt = combined.trim() ? combined : declared;
  const provenText = `${declared}\n${proofReceipt}`;
  if (printed.stdout.trim()) files = await journeyFileLookup(deps, `${provenText}\n${existing ?? ""}`, rows);
  const proven =
    proofSatisfies(deps, provenText, proofReceipt, files.onMerge, qualityPassed) ||
    proofSatisfies(deps, provenText, proofReceipt, files.onTargets, qualityPassed);
  const note = proven ? "" : journeyMissComment(deps, ticket.identifier, provenText, proofReceipt, files.unavailable);
  if (!proven) {
    const cited = await proofFromLandedCommit(deps, ticket, rows);
    if (cited && await citedRouteSatisfies(deps, rows, declared, cited)) {
      noteEngine(deps, "proof ok");
      return { ok: true, recorded: true, proofReceipt: cited };
    }
    await healMissingJourney(deps, ticket, note);
    await deps.tracker.comment(ticket.identifier, note);
    return {
      ok: false,
      result: {
        identifier: ticket.identifier,
        outcome: "journey-missing",
        detail: note.includes("could not run") ? "journey file unavailable" : "recorded proof missing",
      },
    };
  }
  noteEngine(deps, "proof ok");
  return { ok: true, recorded: true, proofReceipt };
}

function journeyCommandOutput(printed: Extract<JourneyCommandPrint, { ok: false }>): string {
  const body = printed.stdout.trim();
  if (printed.reason === "failed") return [`exit ${printed.status ?? "null"}`, body].filter(Boolean).join("\n");
  return body;
}

/** Missing or unavailable proof after land opens one heal. The landed work stays off status.complete. */
async function healMissingJourney(deps: LoopDeps, ticket: Ticket, evidence: string): Promise<void> {
  const reason = evidence.trim() || "Journey proof is missing.";
  await applyOwnerHeal(deps, ticket, "heal:journey:missing", reason);
}

async function publishCompletionProof(
  deps: LoopDeps,
  ticket: Ticket,
  recorded: boolean,
  proofReceipt: string,
  rows: { repo: string; sha: string; url?: string }[],
): Promise<void> {
  const existing = publishedProofReceipt(deps, ticket);
  await publishProofReceipt(deps, ticket, recorded ? { receipt: proofReceipt, rows } : existing ? { receipt: existing, rows } : null);
}


async function settleTrunk(
  deps: LoopDeps,
  ticket: Ticket,
  hold: boolean,
  rows: { repo: RepoSpec; sha: string; url?: string }[],
  doneDetail: string,
  declared = "",
  receipt = "",
): Promise<TicketResult> {
  const waiting: { repo: string; sha: string }[] = [];
  for (const row of rows) {
    let sha = deps.pack.landingStrategy === "fast-forward" ? row.sha : await trunkTip(deps, row.repo, row.sha);
    let quality = deps.pack.landingStrategy === "fast-forward"
      ? await waitForExactWorkflow(deps, row.repo, sha)
      : await trunkQuality(deps, { repo: row.repo, sha });
    // A follow-up commit can fix a red landed SHA without rewriting trunk. When
    // the current tip is a verified descendant, promote the tip instead of
    // waiting forever on the exact landed commit.
    if (quality.state !== "success" && deps.pack.landingStrategy === "fast-forward") {
      const tip = await trunkTip(deps, row.repo, sha);
      if (tip !== sha) {
        // Wait on the tip even while its workflow is pending. Keeping the old
        // red SHA would make every page re-check a commit that can never turn
        // green, instead of the commit that carries the fix.
        sha = tip;
        quality = await waitForExactWorkflow(deps, row.repo, tip);
      }
    }
    row.sha = sha;
    if (quality.state !== "success") waiting.push({ repo: row.repo.name, sha });
  }
  const candidates = rows.map((row) => ({ repo: row.repo.name, sha: row.sha }));
  await writeMarker(deps, ticket, "landed-commits", JSON.stringify(candidates));
  const carried = [declared, receipt].filter((part) => part.trim()).join("\n");
  if (waiting.length > 0) {
    await writeMarker(deps, ticket, "land-resume", JSON.stringify({ kind: "wait", hold, rows: candidates, declared, receipt: carried } satisfies LandResume));
    return { identifier: ticket.identifier, outcome: "trunk-waiting", detail: waiting.map((row) => `${row.repo} ${row.sha}`).join(" ") };
  }
  const order = parseWorkOrder(declared);
  const shippedWithoutPacket =
    !order &&
    (parseVerdict(declared) === "ALREADY SHIPPED" || parseVerdict(receipt) === "ALREADY SHIPPED");
  if (!order && !shippedWithoutPacket) {
    return { identifier: ticket.identifier, outcome: "invalid-packet", detail: "acceptance matrix missing from saved work order" };
  }
  if (order) {
  let stages = await runPromotionStages(deps, ticket, "deliver", candidates, order.criteria);
  // Read a failed delivery stage again before editing its owner. A timeout already
  // spent its budget, a missing prerequisite is not an owner defect, and a
  // recorded diagnosis already answered this exact failure.
  if (stages.outcome !== "complete" && stages.problems.every((problem) => problem.timedOut !== true && problem.outcome !== "prerequisite")) {
    const known = await Promise.all(stages.problems.map((problem) => recordedStepDiagnosis(deps, ticket, promoteHealKey(problem))));
    if (known.some((diagnosis) => !diagnosis)) {
      stages = await runPromotionStages(deps, ticket, "deliver", candidates, order.criteria);
    }
  }
  if (stages.outcome !== "complete") {
    await writeMarker(deps, ticket, "land-resume", JSON.stringify({ kind: "wait", hold, rows: candidates, declared, receipt: carried } satisfies LandResume));
    let resumed = false;
    let unchanged = false;
    for (const problem of stages.problems) {
      if (problem.outcome === "prerequisite") continue;
      const verdict = await applyOwnerHeal(deps, ticket, promoteHealKey(problem), stageProblemText(problem));
      if (verdict === "edit") resumed = true;
      if (verdict === "unchanged") unchanged = true;
      if (problem.outcome === "blocked" || problem.outcome === "parked") {
        await deps.tracker.comment(ticket.identifier, `Promotion stage ${problem.stage.id} is blocked: ${problem.reason}`);
      }
    }
    if (unchanged && !resumed) {
      await deps.tracker.comment(ticket.identifier, UNCHANGED_APPROACH);
      return {
        identifier: ticket.identifier,
        outcome: "land-blocked",
        detail: UNCHANGED_APPROACH,
      };
    }
    if (resumed) {
      return {
        identifier: ticket.identifier,
        outcome: "land-blocked",
        detail: "The procedure owner was edited. The next page resumes this branch.",
      };
    }
    if (stages.outcome === "prerequisite") {
      return { identifier: ticket.identifier, outcome: "blocked", detail: `stage ${stages.stage.id} needs its prerequisite: ${stages.reason}`, reasonCode: "prerequisite" };
    }
    if (stages.outcome === "failed") {
      return { identifier: ticket.identifier, outcome: "quality-failed", detail: `stage ${stages.stage.id}: ${stages.reason}` };
    }
    if (stages.outcome === "parked") {
      return { identifier: ticket.identifier, outcome: "blocked", detail: `stage ${stages.stage.id} parked: ${stages.reason}` };
    }
    return { identifier: ticket.identifier, outcome: "blocked", detail: stages.reason };
  }
  }
  const gate = await applyRecordedProof(deps, ticket, rows, declared, receipt);
  if (!gate.ok) return gate.result;
  if (!hold) {
    await publishCompletionProof(deps, ticket, gate.recorded, gate.proofReceipt, rows.map((row) => ({ repo: row.repo.name, sha: row.sha, url: row.url })));
  }
  await removeMarker(deps, ticket, "land-resume");
  await writeTicketStatus(deps, ticket, hold ? holdStatus(deps.pack) : deps.pack.status.complete);
  return { identifier: ticket.identifier, outcome: "landed", detail: doneDetail };
}

const SHIPPED_COMMENT =
  "**SHIP_COMPLETE** → Linear **Deployed to Prod**.\n\n<!-- SHIP_HANDOFF status=complete -->";

async function writeTicketStatus(deps: LoopDeps, ticket: Ticket, state: string): Promise<void> {
  const changed = ticket.stateName !== state;
  if (changed) {
    await deps.tracker.setState(ticket.identifier, state, ticket.criteriaRevision);
    ticket.stateName = state;
  }
  const clear = machineLabelsToClearOnTerminal(state, ticket.labels, {
    complete: deps.pack.status.complete,
    shipped: deps.pack.status.shipped,
  });
  for (const name of clear) {
    await deps.tracker.removeLabel(ticket.identifier, name);
  }
  if (clear.length > 0) {
    const gone = new Set(clear.map((name) => name.toLowerCase()));
    ticket.labels = ticket.labels.filter((label) => !gone.has(label.toLowerCase()));
  }
  if (changed && deps.pack.status.shipped && state === deps.pack.status.shipped) {
    await deps.tracker.comment(ticket.identifier, SHIPPED_COMMENT);
  }
}

function commandEnvironment(pack: ProjectPack, allowDeploymentCredentials = false): NodeJS.ProcessEnv {
  const workerKeys = Object.values(workerKeyNames(pack));
  const commitActor = pack.commitActorTokenEnv && !(allowDeploymentCredentials && ["GH_TOKEN", "GITHUB_TOKEN"].includes(pack.commitActorTokenEnv))
    ? pack.commitActorTokenEnv
    : undefined;
  const excluded = new Set([
    "LINEAR_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "WORKER_HTTP_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS", "AZURE_CLIENT_SECRET", "GIT_ASKPASS", "SSH_AUTH_SOCK", "SSH_AGENT_PID",
    "DOCKER_CONFIG", "DOCKER_AUTH_CONFIG", "NPM_CONFIG_USERCONFIG", "NETRC", "KUBECONFIG",
    pack.jira?.authHeaderEnv,
    pack.design?.figmaTokenEnv ?? "FIGMA_ACCESS_TOKEN",
    commitActor,
    ...workerKeys,
  ].filter((name): name is string => Boolean(name)));
  const credentialName = /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTHORIZATION|AUTH_HEADER|BEARER)/i;
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const awsCredential = name.startsWith("AWS_") && name !== "AWS_REGION" && name !== "AWS_DEFAULT_REGION";
    const deploymentCredential = name === "GH_TOKEN" || name === "GITHUB_TOKEN" || awsCredential;
    if (value === undefined || excluded.has(name) || name.startsWith("DELIVERY_LOOP_") || name.startsWith("GIT_CONFIG_") ||
      (deploymentCredential && !allowDeploymentCredentials) || (credentialName.test(name) && !(allowDeploymentCredentials && deploymentCredential))) continue;
    env[name] = value;
  }
  return env;
}

function commandEnvironmentFor(
  deps: LoopDeps,
  allowDeploymentCredentials = false,
): NodeJS.ProcessEnv {
  const env = commandEnvironment(deps.pack, allowDeploymentCredentials);
  const contract: ConnectorEnvironment | undefined = deps.runtime?.credentialEnvironment;
  if (!contract) return env;
  const names = new Set(contract.excludeNames ?? []);
  const prefixes = [...(contract.excludePrefixes ?? [])];
  if (allowDeploymentCredentials) {
    for (const name of contract.deploymentConfigNames ?? []) names.delete(name);
  } else {
    for (const name of contract.deploymentNames ?? []) names.add(name);
    prefixes.push(...(contract.deploymentPrefixes ?? []));
  }
  for (const name of Object.keys(env)) {
    if (names.has(name) || prefixes.some((prefix) => name.startsWith(prefix))) delete env[name];
  }
  return env;
}

export function candidateFetchEnvironment(pack: ProjectPack, repoUrl: string): NodeJS.ProcessEnv {
  const env = commandEnvironment(pack);
  let url: URL | null = null;
  try {
    url = new URL(repoUrl);
  } catch {
    url = null;
  }
  if (url?.hostname.toLowerCase() === "github.com" && url.protocol === "http:") {
    throw new Error("GitHub candidate fetch requires HTTPS");
  }
  if (url?.hostname.toLowerCase() === "github.com" && url.protocol === "https:") {
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
    const extraHeader = `http.${url.protocol}//${url.host}/.extraheader`;
    Object.assign(env, {
      GIT_CONFIG_COUNT: token ? "4" : "3",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_KEY_2: extraHeader,
      GIT_CONFIG_VALUE_2: "",
      GIT_TERMINAL_PROMPT: "0",
      ...(token ? {
        GIT_CONFIG_KEY_3: extraHeader,
        GIT_CONFIG_VALUE_3: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      } : {}),
    });
  } else {
    for (const name of ["SSH_AUTH_SOCK", "SSH_AGENT_PID"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
  }
  return env;
}

function runQualityAtCommit(
  deps: LoopDeps,
  repo: RepoSpec,
  branch: string,
  expectedSha: string,
  options: { cold?: boolean; timeoutMs?: number; deadline?: number } = {},
): { status: number | null; stdout?: string; stderr?: string } {
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    return { status: 1, stderr: "Owner repair deadline exhausted" };
  }
  const sourceDir = repoCheckoutDir(deps.cwd ?? process.cwd(), repo, deps.pack);
  if (!existsSync(join(sourceDir, ".git"))) return { status: 1, stderr: `${repo.name} has no git checkout for candidate quality` };
  const hooksPath = process.platform === "win32" ? "NUL" : "/dev/null";
  const git = (args: string[], env: NodeJS.ProcessEnv = process.env) =>
    spawnSync("git", ["-C", sourceDir, "-c", `core.hooksPath=${hooksPath}`, ...args], { encoding: "utf8", env });
  const present = git(["cat-file", "-e", `${expectedSha}^{commit}`]);
  if (present.status !== 0) {
    let fetchEnv: NodeJS.ProcessEnv;
    try {
      fetchEnv = candidateFetchEnvironment(deps.pack, repo.url);
    } catch (error) {
      return { status: 1, stderr: error instanceof Error ? error.message : String(error) };
    }
    const fetched = git(["fetch", "--depth=1", "--no-tags", repo.url, branch], fetchEnv);
    if (fetched.status !== 0) return { status: fetched.status, stderr: fetched.stderr ?? `could not fetch ${branch}` };
    const fetchedSha = git(["rev-parse", "FETCH_HEAD^{commit}"]);
    if (fetchedSha.status !== 0 || fetchedSha.stdout?.trim() !== expectedSha) {
      return { status: 1, stderr: `candidate branch ${branch} changed before quality verification` };
    }
  }
  const tempRoot = mkdtempSync(join(tmpdir(), "delivery-loop-quality-"));
  const worktree = join(tempRoot, "checkout");
  let added = false;
  let result: { status: number | null; stdout?: string; stderr?: string } = { status: 1, stderr: "candidate worktree was not created" };
  try {
    const created = git(["worktree", "add", "--detach", worktree, expectedSha]);
    if (created.status !== 0) return { status: created.status, stderr: created.stderr ?? "git worktree add failed" };
    added = true;
    const checked = spawnSync("git", ["-C", worktree, "-c", `core.hooksPath=${hooksPath}`, "rev-parse", "HEAD"], { encoding: "utf8" });
    if (checked.status !== 0 || checked.stdout?.trim() !== expectedSha) {
      return { status: 1, stderr: `isolated worktree does not match candidate ${expectedSha}` };
    }
    if (!options.cold) {
      const modules = join(sourceDir, "node_modules");
      if (existsSync(modules) && !existsSync(join(worktree, "node_modules"))) {
        symlinkSync(modules, join(worktree, "node_modules"), "dir");
      }
    }
    const run = deps.runCommand ?? defaultRunCommand;
    const qualityEnv = commandEnvironment(deps.pack);
    if (!qualityEnv.CI) qualityEnv.CI = "true";
    result = run(
      deps.pack.qualityCommand,
      worktree,
      qualityEnv,
      options.timeoutMs,
    );
    if (options.cold) {
      const status = spawnSync("git", ["-C", worktree, "status", "--porcelain"], {
        encoding: "utf8",
        env: process.env,
      });
      if (status.status !== 0 || status.stdout?.trim()) {
        result = { ...result, status: 1, stderr: `${result.stderr ?? ""}\nquality left the owner checkout dirty` };
      }
    }
  } finally {
    if (added) {
      const removed = git(["worktree", "remove", "--force", worktree]);
      if (removed.status !== 0) {
        git(["worktree", "prune"]);
        result = { ...result, status: 1, stderr: `${result.stderr ?? ""}\nfailed to clean candidate worktree: ${removed.stderr ?? "git worktree remove failed"}` };
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return result;
}

async function landFastForward(
  deps: LoopDeps,
  ticket: Ticket,
  landings: { repo: RepoSpec; branch: string; sha?: string }[],
  hold: boolean,
  declared: string,
  receipt: string,
): Promise<MergedHead[] | TicketResult> {
  const lookup = deps.lookupHead ?? lookupRemoteHead;
  const candidates: { repo: RepoSpec; branch: string; head: string; base: string }[] = [];
  for (const landing of sortByPack(deps.pack, landings, (row) => row.repo.name)) {
    const head = lookup(landing.repo.url, landing.branch);
    const base = lookup(landing.repo.url, landing.repo.trunk);
    if (!head || !base || (landing.sha && landing.sha !== head)) {
      return { identifier: ticket.identifier, outcome: "land-blocked", detail: `stale or missing fast-forward head/base for ${landing.repo.name}` };
    }
    const check = runQualityAtCommit(deps, landing.repo, landing.branch, head);
    if (check.status !== 0) {
      return { identifier: ticket.identifier, outcome: "quality-failed", detail: `${landing.repo.name}: ${deps.pack.qualityCommand} exited ${check.status ?? "unknown"}${check.stderr ? `: ${check.stderr}` : ""}` };
    }
    candidates.push({ repo: landing.repo, branch: landing.branch, head, base });
  }
  const merged: MergedHead[] = [];
  for (const candidate of candidates) {
    let relation: CompareStatus = "unknown";
    try {
      relation = await deps.forge.compare({ repoUrl: candidate.repo.url, base: candidate.base, head: candidate.head });
    } catch {
      relation = "unknown";
    }
    const sha = relation === "identical" || relation === "behind"
      ? candidate.head
      : await deps.forge.directLand({
          repoUrl: candidate.repo.url,
          branch: candidate.branch,
          base: candidate.repo.trunk,
          expectedHeadSha: candidate.head,
          expectedBaseSha: candidate.base,
        });
    merged.push({ repo: candidate.repo, sha, url: candidate.branch });
  }
  const landed = merged.map((row) => ({ repo: row.repo.name, sha: row.sha }));
  await writeMarker(deps, ticket, "landed-commits", JSON.stringify(landed));
  for (const row of merged) {
    const quality = await waitForExactWorkflow(deps, row.repo, row.sha);
    if (quality.state !== "success") {
      if (quality.state === "pending") {
        await writeMarker(deps, ticket, "land-resume", JSON.stringify({ kind: "wait", hold, rows: landed, declared, receipt } satisfies LandResume));
        return { identifier: ticket.identifier, outcome: "quality-pending", detail: `${row.repo.name} ${row.sha}: ${quality.detail}` };
      }
      return { identifier: ticket.identifier, outcome: "quality-failed", detail: `${row.repo.name} ${row.sha}: ${quality.detail}` };
    }
  }
  return merged;
}

async function finishMerged(
  deps: LoopDeps,
  ticket: Ticket,
  hold: boolean,
  merged: MergedHead[],
  declared: string,
  receipt: string,
): Promise<TicketResult> {
  return settleTrunk(
    deps,
    ticket,
    hold,
    merged.map((row) => ({ repo: row.repo, sha: row.sha, url: row.url })),
    merged.map((row) => row.url).join(" "),
    declared,
    receipt,
  );
}

type FoundPull = ListedPull & { repo: RepoSpec };

/** Repos named by the current v2 work order. */
function recordedLandRepos(deps: LoopDeps, ticket: Ticket): string[] | null {
  const texts = resumeProofTexts(deps, ticket);
  return parseWorkOrder(texts.declared)?.repos ?? null;
}

/**
 * Pull requests this ticket already has, one head per land repo.
 * Null when nothing has merged, or a named repo still has its own commits and no pull request.
 */
async function findTicketPulls(
  deps: LoopDeps,
  ticket: Ticket,
): Promise<{ merged: FoundPull[]; open: FoundPull[] } | null> {
  const list = deps.forge.listPullRequests;
  if (!list) return null;
  const template = deps.pack.branchTemplate;
  const targets: { repo: RepoSpec; branch: string }[] = [];
  if (template) {
    for (const repo of deps.pack.repos) {
      targets.push({ repo, branch: renderBranch(template, ticket.identifier, repo.name) });
    }
  } else {
    // A runner-published worker names its own branch. The opened PRs are
    // recorded so a later job can resume them without a branch template.
    const state = await readDeliveryState(deps, ticket);
    const marker = state.markers.find((item) => item.kind === "land-pulls")?.body;
    if (!marker) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(marker);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    for (const raw of parsed) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const row = raw as Record<string, unknown>;
      const repo = deps.pack.repos.find((item) => item.name === row.repo);
      if (!repo || typeof row.branch !== "string" || !row.branch) return null;
      targets.push({ repo, branch: row.branch });
    }
  }
  if (targets.length === 0) return null;
  const merged: FoundPull[] = [];
  const open: FoundPull[] = [];
  for (const { repo, branch } of targets) {
    const rows = await list({ repoUrl: repo.url, head: branch, base: repo.trunk });
    const mine = rows.filter((row) => row.branch === branch && row.base === repo.trunk);
    const mergedRow = mine.find((row) => row.state === "merged" && row.mergedSha);
    const openRow = mine.find((row) => row.state === "open" && row.headSha);
    if (mergedRow?.mergedSha) merged.push({ ...mergedRow, repo });
    if (openRow) open.push({ ...openRow, repo });
  }
  if (merged.length === 0 && open.length === 0) return null;
  const named = recordedLandRepos(deps, ticket);
  if (named) {
    for (const name of named) {
      const repo = repoByName(deps.pack, name);
      if (!repo) return null;
      const known =
        merged.some((row) => row.repo.name === name) || open.some((row) => row.repo.name === name);
      if (known) continue;
      if (!(await repoAlreadyOnTrunk(deps, ticket, repo))) return null;
    }
  }
  return { merged, open };
}

/** True when the land branch has no commits of its own. A missing branch is not on trunk. */
async function repoAlreadyOnTrunk(deps: LoopDeps, ticket: Ticket, repo: RepoSpec): Promise<boolean> {
  const template = deps.pack.branchTemplate;
  if (!template) return false;
  const branch = renderBranch(template, ticket.identifier, repo.name);
  const lookup = deps.lookupHead ?? lookupRemoteHead;
  const sha = lookup(repo.url, branch);
  if (!sha) return false;
  try {
    const compared = await deps.forge.compare({ repoUrl: repo.url, base: repo.trunk, head: sha });
    return compared === "identical" || compared === "behind";
  } catch {
    return false;
  }
}

async function alreadyFinished(deps: LoopDeps, ticket: Ticket): Promise<boolean> {
  if (ticket.stateName !== deps.pack.status.complete && ticket.stateName !== deps.pack.status.shipped) return false;
  const stages = deps.pack.promotionStages.filter((stage) => stage.authorization === "deliver");
  if (stages.length === 0) return true;
  const state = await readDeliveryState(deps, ticket);
  const rawRows = state.markers.find((marker) => marker.kind === "landed-commits")?.body;
  const texts = resumeProofTexts(deps, ticket);
  const order = parseWorkOrder(texts.declared);
  if (!rawRows || !order) return false;
  let landed: { repo: string; sha: string }[];
  try {
    landed = JSON.parse(rawRows) as { repo: string; sha: string }[];
  } catch {
    return false;
  }
  return authorizationSatisfied(stages, deps.pack.promotionStages, state.stageReceipts, ticket, landed, order.criteria);
}

/**
 * Land the pull requests this ticket already has. Merged ones count as landed.
 * Every open pull request is ready before the first squash. One that is not
 * ready leaves the others unmerged. A handoff with no journey line stays on
 * ground. `blocked` already built; proof is checked after these merges.
 */
async function resumeExistingPulls(deps: LoopDeps, ticket: Ticket): Promise<TicketResult | null> {
  const found = await findTicketPulls(deps, ticket);
  if (!found) return null;
  const texts = resumeProofTexts(deps, ticket);
  const source = parseJourneyEvidence(texts.declared) ? texts.declared : texts.receipt;
  const grant = parseOutsideGrant(texts.declared);
  if (journeyEvidenceBlocksBuild(source) || !grant) return null;
  noteTicket(deps, { identifier: ticket.identifier, phase: "land" });
  const merged: MergedHead[] = [];
  for (const row of sortByPack(deps.pack, found.merged, (item) => item.repo.name)) {
    if (!row.mergedSha) continue;
    merged.push({ repo: row.repo, sha: row.mergedSha, url: row.url });
  }
  const ready: OpenPull[] = [];
  for (const row of sortByPack(deps.pack, found.open, (item) => item.repo.name)) {
    const pr: OpenPull = {
      repo: row.repo,
      number: row.number,
      url: row.url,
      headSha: row.headSha,
      branch: row.branch,
      created: false,
    };
    const prepared = await settleLand(deps, ticket, pr, texts.declared);
    if ("outcome" in prepared) return prepared;
    ready.push({ ...pr, headSha: prepared.headSha });
  }
  for (const pr of ready) {
    const landed = await commitLand(deps, ticket, pr);
    if ("outcome" in landed) return landed;
    merged.push({ repo: pr.repo, sha: landed.mergedSha, url: pr.url });
  }
  return finishMerged(deps, ticket, grant === "open", merged, texts.declared, texts.receipt);
}

/**
 * A previous land already merged, or already saw there was nothing to merge.
 * Re-check that fact. A coding worker does not start while the recorded commit
 * is unchanged. Missing recorded proof heals that step. A second worker is not started.
 */
async function resumeMarkedLand(deps: LoopDeps, ticket: Ticket, body: string | null): Promise<TicketResult | null> {
  const marker = parseLandResume(body);
  if (!marker) return null;
  if (marker.kind === "empty") {
    const template = deps.pack.branchTemplate;
    if (!template || marker.rows.length === 0) return null;
    const lookup = deps.lookupHead ?? lookupRemoteHead;
    for (const row of marker.rows) {
      const repo = repoByName(deps.pack, row.repo);
      if (!repo || lookup(repo.url, renderBranch(template, ticket.identifier, row.repo)) !== row.sha) return null;
    }
    return { identifier: ticket.identifier, outcome: "land-empty", detail: "branch unchanged" };
  }
  const rows = reposForMarker(deps, marker.rows);
  if (rows.length !== marker.rows.length || rows.length === 0) return null;
  noteTicket(deps, { identifier: ticket.identifier, phase: "land" });
  const texts = resumeProofTexts(deps, ticket);
  return settleTrunk(
    deps,
    ticket,
    marker.hold,
    rows,
    "landed commits unchanged",
    marker.declared || texts.declared,
    marker.receipt || texts.receipt,
  );
}

let releaseTagCache: string[] | undefined | null = null;

/** Tags the opener can see with the checkout's existing remote. No new credential. */
function releaseTagsForHeal(): string[] | undefined {
  if (releaseTagCache !== null) return releaseTagCache;
  const listed = spawnSync("git", ["ls-remote", "--tags", "--refs", "origin"], {
    encoding: "utf8",
    timeout: 8000,
  });
  if (listed.status !== 0 || !listed.stdout?.trim()) {
    releaseTagCache = undefined;
    return undefined;
  }
  const tags = listed.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).pop() ?? "")
    .filter((ref) => releaseVersionFromTag(ref) !== null);
  releaseTagCache = tags.length > 0 ? tags : undefined;
  return releaseTagCache;
}

function healAlready(deps: LoopDeps, ticket: Ticket, key: string): boolean {
  void ticket;
  return deps.pageControl?.healed.includes(key) === true || rememberedVerdict(deps, key) !== undefined;
}

/**
 * One edit of the owner of a step that returned no.
 * A second call for the same key does not start a worker.
 * The page stops so the next page checks out the edited trunk.
 * An edit that does not quote a new failure line and change that file is not a new attempt.
 */
export async function applyOwnerHeal(
  deps: LoopDeps,
  ticket: Ticket,
  key: string,
  reason: string,
): Promise<HealVerdict | "unparsed" | "unchanged"> {
  if (healAlready(deps, ticket, key)) return "wait";
  const prior = await recordedStepDiagnosis(deps, ticket, key);
  const type = failureTypeForHealKey(key);
  const home = agentHome(deps.pack);
  const failureContext = await deps.ownerHealContext?.({
    identifier: ticket.identifier,
    criteriaRevision: ticket.criteriaRevision,
    reason,
  });
  const failure = failureContext ? `${reason}\n\n${failureContext}` : reason;
  const prompt = ownerHealPrompt({
    reason: failure,
    tokenEnv: deps.pack.commitActorTokenEnv,
    issue: ticket.identifier,
    releaseTags: releaseTagsForHeal(),
    previousCause: prior?.cause,
    previousOwner: prior?.owner,
    repoNames: deps.pack.repos.map((repo) => repo.name),
  });
  const eligibility = await checkEligibility(deps, ticket);
  if (eligibility.outcome !== "eligible") throw new EligibilityGateError(eligibility);
  const deadline = Date.now() + 3_600_000;
  let text = "";
  let joined: WorkerResult | null = null;
  let healRunId = "heal";
  let candidate: OwnerRepairCandidate | null = null;
  // Read the base before the worker starts. A trunk that moves during the heal
  // must not make the candidate's diff look like it removed other commits.
  let base = (deps.lookupHead ?? lookupRemoteHead)(home.url, home.trunk) ?? "";
  try {
    if (deps.ownerHeal) {
      const produced = await deps.ownerHeal({
        prompt,
        repoUrl: home.url,
        baseRef: home.trunk,
        identifier: ticket.identifier,
        criteriaRevision: ticket.criteriaRevision,
        deadline,
      });
      if (produced && typeof produced === "object" && typeof produced.text === "string" && typeof produced.status === "string") {
        joined = produced;
        text = produced.text;
        const producedRunId = (produced as { runId?: unknown }).runId;
        if (typeof producedRunId === "string" && producedRunId) healRunId = producedRunId;
        candidate = ownerCandidate(produced, home.url);
      } else {
        text = typeof produced === "string" ? produced : "";
      }
    } else {
      const started = await startWorker(deps, ticket, "owner-heal", {
        prompt,
        repoUrl: home.url,
        baseRef: home.trunk,
        phase: "owner-heal",
      });
      healRunId = started.runId;
      joined = await finishWorker(deps, ticket, "owner-heal", started.runId, "failure");
      text = joined.text;
      candidate = ownerCandidate(joined, home.url);
    }
  } catch {
    await observeWorker(deps, {
      ticket: ticket.identifier,
      phase: "heal",
      runId: healRunId,
      result: joined ?? undefined,
      status: "finished",
      heal: { key, choice: "unparsed", counted: false },
    });
    stopHealPage(deps);
    return "unparsed";
  }
  const choice = healChoice(text, failure, deps.pack.repos.map((repo) => repo.name));
  if (!choice) {
    await observeWorker(deps, {
      ticket: ticket.identifier,
      phase: "heal",
      runId: healRunId,
      result: joined ?? undefined,
      status: "finished",
      heal: { key, choice: "unparsed", counted: false },
    });
    stopHealPage(deps);
    return "unparsed";
  }
  let ownerChange: OwnerChangeKind | undefined;
  if (choice.heal === "edit") {
    if (deps.ownerChange) {
      // The worker or the installation lands the edit. The engine only verifies it.
      ownerChange = await deps.ownerChange({ owner: choice.owner, ticket: ticket.identifier });
    } else {
      if (!candidate || !base || !/^[a-f0-9]{40}$/.test(base)) {
        // Text alone never proves that the owner changed, so the page stops instead of landing.
        await observeWorker(deps, {
          ticket: ticket.identifier,
          phase: "heal",
          runId: healRunId,
          result: joined ?? undefined,
          status: "finished",
          heal: { key, choice: "unparsed", counted: false, cause: choice.cause, owner: choice.owner },
        });
        stopHealPage(deps);
        return "unparsed";
      }
      // Classify the candidate before landing so a bad edit never reaches trunk.
      ownerChange = candidateOwnerChange(deps, candidate, base, choice.owner);
      if (editCounts(prior, choice, ownerChange)) {
        try {
          await landOwnerRepair(deps, ticket, candidate, base, deadline, reason);
        } catch (error) {
          await observeWorker(deps, {
            ticket: ticket.identifier,
            phase: "heal",
            runId: healRunId,
            result: joined ?? undefined,
            status: "finished",
            heal: { key, choice: "unparsed", counted: false, cause: choice.cause, owner: choice.owner },
          });
          await deps.tracker.comment(
            ticket.identifier,
            `Owner repair did not land: ${error instanceof Error ? error.message : String(error)}`,
          );
          stopHealPage(deps);
          return "unparsed";
        }
      }
    }
    if (!editCounts(prior, choice, ownerChange)) {
      await observeWorker(deps, {
        ticket: ticket.identifier,
        phase: "heal",
        runId: healRunId,
        result: joined ?? undefined,
        status: "finished",
        heal: { key, choice: "unchanged", counted: false, cause: choice.cause, owner: choice.owner, ownerChange },
      });
      stopHealPage(deps);
      return "unchanged";
    }
  }
  const counted = choice.heal === "edit";
  await observeWorker(deps, {
    ticket: ticket.identifier,
    phase: "heal",
    runId: healRunId,
    result: joined ?? undefined,
    status: "finished",
    heal: {
      key,
      choice: choice.heal,
      counted,
      ...(choice.heal === "edit" ? { cause: choice.cause, owner: choice.owner, ownerChange } : {}),
    },
  });
  const diagnosis: HealDiagnosis | null = choice.heal === "edit" ? { cause: choice.cause, owner: choice.owner } : prior;
  const recorded = await readDeliveryState(deps, ticket);
  await writeDeliveryState(deps, ticket, {
    ...recorded,
    markers: [...recorded.markers, {
      kind: "owner-heal",
      body: JSON.stringify({
        key,
        type,
        reason,
        ...(diagnosis ? { cause: diagnosis.cause, owner: diagnosis.owner } : {}),
      }),
      createdAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
    }],
  });
  rememberVerdict(deps, key, choice.heal);
  if (choice.heal !== "edit") return choice.heal;
  if (!deps.pageControl) deps.pageControl = { stop: false, healed: [] };
  deps.pageControl.healed.push(key);
  deps.pageControl.stop = true;
  return "edit";
}

/**
 * A transport may return text, but only an exact committed candidate can
 * authorize an edit. Text alone never proves that the owner changed.
 */
function ownerCandidate(value: unknown, repoUrl: string): OwnerRepairCandidate | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.status !== undefined && row.status !== "finished") return null;
  const raw = row.candidate ?? { repoUrl, branch: row.branch, head: row.head };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.repoUrl !== repoUrl) return null;
  if (
    typeof candidate.branch !== "string" ||
    !/^[\w./-]+$/.test(candidate.branch) ||
    candidate.branch.startsWith("-") ||
    candidate.branch.startsWith("refs/") ||
    candidate.branch.includes("..")
  ) return null;
  if (typeof candidate.head !== "string" || !/^[a-f0-9]{40}$/.test(candidate.head)) return null;
  if (row.head !== undefined && row.head !== candidate.head) return null;
  if (row.branch !== undefined && row.branch !== candidate.branch) return null;
  if (Array.isArray(row.branches)) {
    const reported = row.branches[0] as Record<string, unknown> | undefined;
    if (row.branches.length !== 1) return null;
    if (reported?.repoUrl !== repoUrl || reported?.branch !== candidate.branch) return null;
  }
  return { repoUrl, branch: candidate.branch, head: candidate.head };
}

function gitText(dir: string, args: string[]): { status: number; stdout: string } | null {
  if (!existsSync(join(dir, ".git"))) return null;
  const run = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 15000 });
  if (run.error || run.status === null) return null;
  return { status: run.status, stdout: run.stdout ?? "" };
}

function gitOk(dir: string, args: string[]): boolean {
  const run = gitText(dir, args);
  return run !== null && run.status === 0;
}

/**
 * Whether the candidate changed the named owner file. Diffing the committed
 * branch lets a bad edit stop before it lands. A candidate the runner cannot
 * read is `missing`, so the edit does not count.
 */
function candidateOwnerChange(
  deps: LoopDeps,
  candidate: OwnerRepairCandidate,
  base: string,
  owner: string,
): OwnerChangeKind {
  const parsed = parseHealOwner(owner, deps.pack.repos.map((repo) => repo.name));
  if (!parsed || parsed.repo === "runner") return "missing";
  const spec = repoByName(deps.pack, parsed.repo);
  if (!spec || spec.url !== candidate.repoUrl) return "missing";
  const dir = repoCheckoutDir(deps.cwd ?? process.cwd(), spec, deps.pack);
  if (!gitOk(dir, ["fetch", "origin", candidate.branch])) return "missing";
  const head = `origin/${candidate.branch}`;
  if (!gitOk(dir, ["rev-parse", "--verify", base]) || !gitOk(dir, ["rev-parse", "--verify", head])) return "missing";
  const names = gitText(dir, ["diff", "--name-only", base, head]);
  const patch = gitText(dir, ["diff", "-U0", base, head, "--", parsed.path]);
  if (!names || !patch || names.status !== 0 || patch.status !== 0) return "missing";
  const parent = gitText(dir, ["cat-file", "-e", `${base}:${parsed.path}`]);
  const changedPaths = names.stdout.split("\n").map((line) => line.trim().replace(/^"|"$/g, "")).filter(Boolean);
  return classifyOwnerDiff({
    path: parsed.path,
    patch: patch.stdout,
    existedOnParent: parent?.status === 0,
    changedPaths,
    testsMayOwn: Boolean(deps.checkRepairsReviewed && deps.validateOwnerRepair),
  });
}

function stopHealPage(deps: LoopDeps): void {
  if (!deps.pageControl) deps.pageControl = { stop: false, healed: [] };
  deps.pageControl.stop = true;
}

async function recordedStepDiagnosis(deps: LoopDeps, ticket: Ticket, key: string): Promise<HealDiagnosis | null> {
  return recordedDiagnosis((await readDeliveryState(deps, ticket)).markers, key);
}

function promoteHealKey(problem: { stage: { id: string }; reason: string }): string {
  const signature = shipNoSignature(problem.reason) || problem.reason;
  return `heal:promote:${problem.stage.id}:${signature}`;
}

function unparsedHealDetail(): string {
  return `Heal did not return ${HEAL_DECISION_JSON}. Nothing was edited. The next page resumes this branch.`;
}

async function confirmFailedStep(
  deps: LoopDeps,
  ticket: Ticket,
  key: string,
  seen: Set<string>,
): Promise<boolean> {
  if (seen.has(key)) return false;
  if (await recordedStepDiagnosis(deps, ticket, key)) return false;
  seen.add(key);
  return true;
}

/**
 * Native owner landing updates native state and its cache; adapters never rebind releases.
 * A pull-request repair resolves the branch head at call time and settles through the
 * shared pull-request lander, so a moved trunk is handled there.
 */
export async function landOwnerRepair(
  deps: LoopDeps,
  ticket: Ticket,
  candidate: OwnerRepairCandidate,
  base: string,
  deadline: number,
  reason: string,
): Promise<void> {
  const home = agentHome(deps.pack);
  if (!ownerCandidate({ status: "finished", candidate }, home.url)) {
    throw new Error("An edit verdict requires a committed owner candidate");
  }
  if (!/^[a-f0-9]{40}$/.test(base) || !Number.isFinite(deadline) || deadline <= Date.now()) {
    throw new Error("Invalid owner repair base or deadline");
  }
  const repo = deps.pack.repos.find(
    (entry) => entry.url === home.url && entry.trunk === home.trunk,
  );
  if (
    !repo ||
    candidate.repoUrl !== repo.url ||
    candidate.branch === repo.trunk ||
    candidate.head === base
  ) {
    throw new Error("Owner edit requires a changed candidate for a configured owner repository");
  }
  const lookup = deps.lookupHead ?? lookupRemoteHead;
  const pullRequest = deps.pack.landingStrategy === "pull-request";
  const head = pullRequest ? lookup(repo.url, candidate.branch) : candidate.head;
  if (!head) {
    throw new Error(
      `Owner repair branch \`${candidate.branch}\` is missing from ${repo.name}; the next page rebuilds the candidate`,
    );
  }
  const resolved: OwnerRepairCandidate = { ...candidate, head };
  const checkpoint = async () => {
    if (Date.now() >= deadline) throw new Error("Owner repair deadline exhausted");
    const fresh = await deps.tracker.get(ticket.identifier);
    if (fresh.criteriaRevision !== ticket.criteriaRevision) {
      throw new Error("Owner repair requirements changed");
    }
    if (lookup(repo.url, candidate.branch) !== head) {
      throw new Error("Published owner candidate moved");
    }
  };
  const listed =
    pullRequest && deps.forge.listPullRequests
      ? await deps.forge.listPullRequests({
          repoUrl: repo.url,
          head: candidate.branch,
          base: repo.trunk,
        })
      : [];
  const alreadyMerged =
    listed.find((row) => row.state === "merged" && row.mergedSha)?.mergedSha ?? null;
  let landedSha: string;
  if (alreadyMerged) {
    landedSha = alreadyMerged;
  } else {
    await checkpoint();
    const trunk = lookup(repo.url, repo.trunk);
    if (!pullRequest && trunk !== base && trunk !== candidate.head) {
      throw new Error("Owner trunk moved; candidate must be rebuilt before landing");
    }
    await deps.validateOwnerRepair?.({
      identifier: ticket.identifier,
      criteriaRevision: ticket.criteriaRevision,
      repo,
      candidate: resolved,
      base,
    });
    const timeoutMs = Math.max(1, Math.min(600_000, deadline - Date.now()));
    const checked = runQualityAtCommit(deps, repo, candidate.branch, head, {
      cold: true,
      timeoutMs,
      deadline,
    });
    if (checked.status !== 0) throw new Error(`${repo.name}: owner candidate quality returned no`);
    await checkpoint();
    if (!pullRequest && lookup(repo.url, repo.trunk) !== trunk) {
      throw new Error("Owner trunk moved during quality");
    }
    if (pullRequest) {
      const orderText = [
        `Owner repair for ${ticket.identifier} on \`${candidate.branch}\`.`,
        reason.trim().slice(0, 200),
      ].filter((part) => part.length > 0).join(" ");
      const opened = await deps.forge.openPullRequest({
        repoUrl: repo.url,
        title: `${ticket.identifier}: owner repair`,
        body: `Owner repair for ${ticket.identifier} on \`${candidate.branch}\`.`,
        head: candidate.branch,
        base: repo.trunk,
      });
      const pr: OpenPull = {
        repo,
        number: opened.number,
        url: opened.url,
        headSha: head,
        branch: candidate.branch,
        created: opened.created,
      };
      const settled = await landPull(deps, ticket, pr, orderText);
      if ("outcome" in settled) throw new Error(settled.detail);
      const merged = await commitLand(deps, ticket, { ...pr, headSha: settled.headSha });
      if ("outcome" in merged) throw new Error(merged.detail);
      if (lookup(repo.url, repo.trunk) !== merged.mergedSha) {
        throw new Error("Owner repair merge is not the actual trunk");
      }
      landedSha = merged.mergedSha;
    } else {
      if (trunk !== candidate.head) {
        const compared = await deps.forge.compare({ repoUrl: repo.url, base, head: candidate.head });
        if (compared !== "ahead" || !deps.forge.directLand) {
          throw new Error("Owner candidate cannot be fast-forwarded");
        }
        const direct = await deps.forge.directLand({
          repoUrl: repo.url,
          branch: candidate.branch,
          base: repo.trunk,
          expectedHeadSha: candidate.head,
          expectedBaseSha: base,
        });
        if (direct !== candidate.head) throw new Error("Owner landing returned a different code identity");
      }
      await checkpoint();
      if (lookup(repo.url, repo.trunk) !== candidate.head) {
        throw new Error("Owner repair is not on the actual trunk");
      }
      landedSha = candidate.head;
    }
  }
  const state = await readDeliveryState(deps, ticket);
  const replaceRows = (rows: { repo: string; sha: string }[]) =>
    rows.map((row) => (row.repo === repo.name ? { ...row, sha: landedSha } : row));
  const markers = state.markers
    .filter((marker) => marker.kind !== "owner-repair-pending")
    .map((marker) => {
      if (marker.kind === "landed-commits") {
        const rows = JSON.parse(marker.body) as { repo: string; sha: string }[];
        return { ...marker, body: JSON.stringify(replaceRows(rows)) };
      }
      if (marker.kind === "land-resume") {
        const resume = parseLandResume(marker.body);
        if (resume?.kind === "wait") {
          return { ...marker, body: JSON.stringify({ ...resume, rows: replaceRows(resume.rows) }) };
        }
      }
      return marker;
    });
  await writeDeliveryState(deps, ticket, { ...state, markers });
  if (deps.forge.deleteBranch) {
    try {
      await deps.forge.deleteBranch({
        repoUrl: repo.url,
        branch: candidate.branch,
        expectedSha: candidate.head,
      });
    } catch {
      noteEngine(deps, "owner repair branch cleanup failed");
    }
  }
}

function pauseLand(identifier: string, url: string, reason: string, tail = "The sweep continues with the next ticket."): TicketResult {
  const detail = tail ? `Land paused on ${url}. ${reason} ${tail}` : `Land paused on ${url}. ${reason}`;
  return {
    identifier,
    outcome: "land-blocked",
    detail,
  };
}

async function explainQuality(
  deps: LoopDeps,
  ticket: Ticket,
  pr: OpenPull,
  quality: QualityWait,
): Promise<TicketResult | null> {
  if (quality.state === "pending" || quality.state === "unscheduled") {
    const signature = shipNoSignature(quality.detail) || quality.state;
    const key = `heal:${quality.state}:${signature}`;
    const reason = `Quality returned no on ${pr.url}. ${quality.detail}`;
    const verdict = rememberedVerdict(deps, key) ?? (await applyOwnerHeal(deps, ticket, key, reason));
    if (verdict === "edit" || verdict === "unparsed" || verdict === "unchanged") {
      const paused = pauseLand(
        ticket.identifier,
        pr.url,
        verdict === "edit"
          ? "The procedure owner was edited. The next page resumes this branch."
          : verdict === "unchanged"
            ? UNCHANGED_APPROACH
            : unparsedHealDetail(),
        "",
      );
      await deps.tracker.comment(ticket.identifier, paused.detail);
      return paused;
    }
    const body = qualityRunUnscheduled(quality.detail)
      ? `Quality did not start on ${pr.url}. ${quality.detail} The next page requests the workflow run.`
      : `Quality still running on ${pr.url}. The next page merges it when the check is green.`;
    await deps.tracker.comment(ticket.identifier, body);
    return {
      identifier: ticket.identifier,
      outcome: quality.state === "unscheduled" ? "quality-unscheduled" : "quality-pending",
      detail: pr.url,
    };
  }
  if (quality.state !== "success") {
    await deps.tracker.comment(ticket.identifier, `Quality ${quality.state} on ${pr.url}`);
    return { identifier: ticket.identifier, outcome: "quality-failed", detail: pr.url };
  }
  return null;
}

/**
 * One coding-worker attempt on the open branch. The next page resumes the
 * same branch when this page's budget is spent.
 */
async function spendFix(
  deps: LoopDeps,
  ticket: Ticket,
  current: OpenPull,
  fixes: number,
  fixMax: number,
  prompt: string,
  previousHypothesis: string | null,
  budget: "pause" | "runner" = "pause",
): Promise<{ fixes: number; headSha: string; hypothesis: string | null } | TicketResult> {
  if (fixes >= fixMax) {
    if (budget === "runner" && deps.pack.landingStrategy === "pull-request" && runnerPublished(deps)) {
      const paused = pauseLand(
        ticket.identifier,
        current.url,
        `Still blocked after ${fixMax} attempts on \`${current.branch}\`. The next page resumes this branch.`,
      );
      await deps.tracker.comment(ticket.identifier, paused.detail);
      return paused;
    }
    if (budget === "runner") {
      const healed = await applyOwnerHeal(
        deps,
        ticket,
        "runner:conflict",
        `Still blocked after ${fixMax} attempts on \`${current.branch}\`.`,
      );
      const paused = pauseLand(
        ticket.identifier,
        current.url,
        healed === "edit"
          ? "The procedure owner was edited. The next page resumes this branch."
          : healed === "unchanged"
            ? UNCHANGED_APPROACH
            : healed === "unparsed"
              ? unparsedHealDetail()
              : "This page already edited that owner. The next page edits it again.",
        "",
      );
      await deps.tracker.comment(ticket.identifier, paused.detail);
      return paused;
    }
    const paused = pauseLand(
      ticket.identifier,
      current.url,
      `Still blocked after ${fixMax} attempts on \`${current.branch}\`. The next page resumes this branch.`,
    );
    await deps.tracker.comment(ticket.identifier, paused.detail);
    return paused;
  }
  const home = agentHome(deps.pack);
  let text = "";
  try {
    const started = await startWorker(deps, ticket, "cifix", {
      prompt,
      repoUrl: home.url,
      baseRef: home.trunk,
      // A red PR is repaired on its own branch. The worker must not infer the
      // branch from prompt text, and the runner publishes back to this ref.
      targetBranch: current.branch,
    });
    text = (await finishWorker(deps, ticket, "fix", started.runId, "always")).text;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const paused = pauseLand(
      ticket.identifier,
      current.url,
      `Fix did not finish. ${reason} The next page resumes this branch.`,
    );
    await deps.tracker.comment(ticket.identifier, paused.detail);
    return paused;
  }
  const hypothesis = parseHypothesis(text) ?? previousHypothesis;
  if (sameHypothesis(previousHypothesis, parseHypothesis(text))) {
    await deps.tracker.comment(
      ticket.identifier,
      `Repeated hypothesis is not a fix: ${hypothesis}. The previous commit stays.`,
    );
    return { fixes: fixes + 1, headSha: current.headSha, hypothesis: previousHypothesis };
  }
  const lookup = deps.lookupHead ?? lookupRemoteHead;
  const next = lookup(current.repo.url, current.branch);
  return {
    fixes: fixes + 1,
    headSha: next && next !== current.headSha ? next : current.headSha,
    hypothesis,
  };
}

/**
 * Merge one pull request. A behind branch is updated onto trunk and quality
 * runs again on the new head. A conflict or a refused merge starts the coding
 * worker on that same branch. The caller keeps the rest of the sweep moving.
 * Returns the merge commit when this pull request merged.
 */
async function healNo(
  deps: LoopDeps,
  ticket: Ticket,
  current: OpenPull,
  key: string,
  reason: string,
  sleep: (ms: number) => Promise<void>,
  tries: { waits: number; login: boolean },
): Promise<TicketResult | null> {
  let verdict = rememberedVerdict(deps, key);
  if (!(verdict === "edit" && healAlready(deps, ticket, key))) {
    if (!verdict) {
      const produced = await applyOwnerHeal(deps, ticket, key, reason);
      if (produced === "unparsed" || produced === "unchanged") {
        const paused = pauseLand(
          ticket.identifier,
          current.url,
          produced === "unchanged" ? UNCHANGED_APPROACH : unparsedHealDetail(),
          "",
        );
        await deps.tracker.comment(ticket.identifier, paused.detail);
        return paused;
      }
      verdict = produced;
    }
  }
  if (verdict === "edit") {
    const paused = pauseLand(
      ticket.identifier,
      current.url,
      healAlready(deps, ticket, key)
        ? "The procedure owner was edited. The next page resumes this branch."
        : "This page already edited that owner. The next page edits it again.",
      "",
    );
    await deps.tracker.comment(ticket.identifier, paused.detail);
    return paused;
  }
  if (verdict === "login") {
    if (tries.login || !refreshShipGithubToken(process.env)) {
      const paused = pauseLand(
        ticket.identifier,
        current.url,
        "The step still returned no after the login was replaced. The next page heals again.",
        "",
      );
      await deps.tracker.comment(ticket.identifier, paused.detail);
      return paused;
    }
    tries.login = true;
    return null;
  }
  if (tries.waits >= 40) {
    const paused = pauseLand(
      ticket.identifier,
      current.url,
      "The step is still returning no. The next page heals again.",
      "",
    );
    await deps.tracker.comment(ticket.identifier, paused.detail);
    return paused;
  }
  tries.waits += 1;
  await sleep(HEAL_WAIT_MS);
  return null;
}

async function stopForMissingFigmaToken(deps: LoopDeps, ticket: Ticket): Promise<TicketResult | null> {
  deps.figmaGroundBlock = undefined;
  const frames = ticketFigmaUrls(ticket);
  if (frames.length === 0) return null;
  const token = figmaTokenValue({ figmaToken: deps.figmaToken, design: deps.pack.design });
  if (!token) {
    const envName = deps.pack.design?.figmaTokenEnv?.trim() || "FIGMA_ACCESS_TOKEN";
    await deps.tracker.comment(
      ticket.identifier,
      `missing-credential: figma. Set ${envName}. The ticket stays in intake.`,
    );
    return { identifier: ticket.identifier, outcome: "missing-credential", detail: "figma" };
  }
  const block = await designRepairText({
    ticket,
    design: deps.pack.design,
    repoName: "",
    repoDir: deps.cwd ?? process.cwd(),
    figmaToken: deps.figmaToken,
    figmaFetch: deps.figmaFetch,
  });
  const envName = deps.pack.design?.figmaTokenEnv?.trim() || "FIGMA_ACCESS_TOKEN";
  const stop = figmaReadStop(block, envName);
  if (stop) {
    await deps.tracker.comment(ticket.identifier, `${block}\n\n${stop.footer}`);
    return { identifier: ticket.identifier, outcome: stop.outcome, detail: stop.detail };
  }
  deps.figmaGroundBlock = block;
  return null;
}

async function repairContext(deps: LoopDeps, ticket: Ticket, pr: OpenPull): Promise<string> {
  const text = await designRepairText({
    ticket,
    design: deps.pack.design,
    repoName: pr.repo.name,
    repoDir: repoCheckoutDir(deps.cwd ?? process.cwd(), pr.repo, deps.pack),
    figmaToken: deps.figmaToken,
    figmaFetch: deps.figmaFetch,
  });
  return text ? `\n${text}` : "";
}

/** UI check on this head. A Figma frame does not skip it. Null means the repo is not a design repo. */
async function readDesignCheck(
  deps: LoopDeps,
  ticket: Ticket,
  pr: OpenPull,
): Promise<DesignCheckProbe | null> {
  const spec = designRepo(deps.pack.design, pr.repo.name);
  if (!spec) return null;
  if (!deps.forge.designCheck) {
    return {
      state: "missing",
      detail: `design check ${spec.checkName} missing on ${pr.headSha}`,
      headSha: null,
    };
  }
  const probe = await deps.forge.designCheck({
    repoUrl: pr.repo.url,
    headSha: pr.headSha,
    name: spec.checkName,
  });
  if (probe.headSha !== pr.headSha) {
    return {
      state: "missing",
      detail: probe.detail || `stale design check ${spec.checkName} ignored`,
      headSha: null,
    };
  }
  return probe;
}

async function commitLand(
  deps: LoopDeps,
  ticket: Ticket,
  current: OpenPull,
): Promise<TicketResult | { mergedSha: string }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const tries = { waits: 0, login: false };
  const rechecked = new Set<string>();
  for (let step = 0; step < 8; step++) {
    try {
      const mergedSha = await deps.forge.squashMerge({
        repoUrl: current.repo.url,
        number: current.number,
        branch: current.branch,
        base: current.repo.trunk,
        headSha: current.headSha,
      });
      if (!mergedSha?.trim()) throw new Error("merge did not return a commit");
      noteEngine(deps, "land ok");
      return { mergedSha };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const mergeKey = `heal:merge:${shipNoSignature(reason) || "merge"}`;
      if (!rechecked.has(mergeKey)) {
        rechecked.add(mergeKey);
        continue;
      }
      if (ownerOnlyLandFailure(error)) {
        const paused = pauseLand(
          ticket.identifier,
          current.url,
          "Needs the owner. The merge was refused for a token, scope, or protection failure. The next page does not start a coding worker.",
          "",
        );
        await deps.tracker.comment(ticket.identifier, paused.detail);
        return paused;
      }
      const paused = await healNo(
        deps,
        ticket,
        current,
        mergeKey,
        reason,
        sleep,
        tries,
      );
      if (paused) return paused;
    }
  }
  const paused = pauseLand(
    ticket.identifier,
    current.url,
    `Land did not finish on \`${current.branch}\`. The next page resumes this branch.`,
  );
  await deps.tracker.comment(ticket.identifier, paused.detail);
  return paused;
}

function readQualityFailureTrace(deps: LoopDeps, pr: OpenPull): string {
  const dir = repoCheckoutDir(deps.cwd ?? process.cwd(), pr.repo, deps.pack);
  const local = join(dir, "tools/quality/quality-failure-trace.json");
  const downloadedDir = join(tmpdir(), "quality-failure-trace", pr.repo.name, pr.headSha);
  const downloaded = join(downloadedDir, "quality-failure-trace.json");
  if (!existsSync(local) && !existsSync(downloaded)) {
    try {
      const repo = githubRepoFromUrl(pr.repo.url);
      mkdirSync(downloadedDir, { recursive: true });
      const listed = spawnSync("gh", ["run", "list", "--repo", `${repo.owner}/${repo.repo}`, "--commit", pr.headSha, "--workflow", deps.pack.qualityWorkflow, "--json", "databaseId,conclusion", "--limit", "5"], { encoding: "utf8" });
      const runs = JSON.parse(listed.stdout || "[]") as { databaseId?: number; conclusion?: string }[];
      const failed = runs.find((run) => run.conclusion === "failure" && run.databaseId);
      if (failed?.databaseId) {
        spawnSync("gh", ["run", "download", String(failed.databaseId), "--repo", `${repo.owner}/${repo.repo}`, "--dir", downloadedDir], { encoding: "utf8" });
      }
    } catch {
      // The missing-trace message below is the heal reason when the artifact cannot be read.
    }
  }
  const downloadedTrace = existsSync(downloaded)
    ? downloaded
    : existsSync(downloadedDir)
      ? readdirSync(downloadedDir, { recursive: true }).map((name) => join(downloadedDir, String(name))).find((name) => name.endsWith("quality-failure-trace.json")) ?? ""
      : "";
  const path = existsSync(local) ? local : downloadedTrace;
  if (!path) {
    return "";
  }
  try {
    const records = parseFailureTraceText(readFileSync(path, "utf8")).filter((record) => record.sha === pr.headSha);
    if (records.length === 0) {
      return `Quality failure trace has no record for ${pr.headSha}.`;
    }
    return `Quality failure trace:\n${JSON.stringify(records)}`;
  } catch (error) {
    return `Quality failure trace is unreadable: ${error instanceof Error ? error.message : "invalid"}`;
  }
}

async function landPull(
  deps: LoopDeps,
  ticket: Ticket,
  pr: OpenPull,
  orderText: string,
): Promise<TicketResult | { headSha: string }> {
  let current = pr;
  let updates = 0;
  let unknown = 0;
  let conflictFixes = 0;
  let conflictHypothesis: string | null = null;
  let qualityFixes = 0;
  let qualityHypothesis: string | null = null;
  let designFixes = 0;
  let designHypothesis: string | null = null;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const tries = { waits: 0, login: false };
  const rechecked = new Set<string>();
  for (let step = 0; step < 48; step++) {
    const quality = await waitForQuality(deps, current);
    if (quality.state === "failure") {
      const signature = shipNoSignature(quality.detail) || "quality";
      const qualityKey = retryKey("quality", current.repo.name, signature);
      if (!rechecked.has(qualityKey)) {
        rechecked.add(qualityKey);
        continue;
      }
      const repair = await repairContext(deps, ticket, current);
      const trace = readQualityFailureTrace(deps, current);
      const failed = `Quality returned no on \`${current.repo.name}\` branch \`${current.branch}\`.\n${trace ? `${trace}\n` : ""}${quality.detail}${repair}`;
      const limit = ciFixLimit(deps);
      if (runnerPublished(deps) && deps.pack.landingStrategy === "pull-request") {
        const spent = await spendFix(
          deps,
          ticket,
          current,
          qualityFixes,
          limit,
          qualityFixPrompt(
            ticket,
            orderText,
            deps,
            current,
            qualityFixes + 1,
            limit,
            failed,
          ),
          qualityHypothesis,
        );
        if ("outcome" in spent) return spent;
        qualityFixes = spent.fixes;
        qualityHypothesis = spent.hypothesis;
        if (spent.headSha !== current.headSha) {
          current = { ...current, headSha: spent.headSha };
        }
      } else {
        const paused = await healNo(
          deps,
          ticket,
          current,
          qualityKey,
          failed,
          sleep,
          tries,
        );
        if (paused) return paused;
      }
      continue;
    }
    const design = await readDesignCheck(deps, ticket, current);
    // A pull request host does not schedule pull_request workflows while the pull request conflicts.
    let conflictHidesChecks = false;
    if (qualityRunUnscheduled(quality.detail) || design?.state === "missing") {
      const peek = await deps.forge.mergeability({
        repoUrl: current.repo.url,
        number: current.number,
      });
      const peekHead = peek.headSha || current.headSha;
      if (peekHead !== current.headSha) {
        current = { ...current, headSha: peekHead };
        continue;
      }
      conflictHidesChecks = peek.state === "conflict";
    }
    if (design && design.state !== "success" && !conflictHidesChecks) {
      const designKey = retryKey("design", current.repo.name, `design-${design.state}`);
      if (!rechecked.has(designKey)) {
        rechecked.add(designKey);
        continue;
      }
      if (design.state === "pending") {
        const earlyDesign = await explainQuality(deps, ticket, current, {
          state: "pending",
          detail: design.detail,
        });
        if (earlyDesign) return earlyDesign;
      } else {
        const repair = await repairContext(deps, ticket, current);
        const limit = ciFixLimit(deps);
        if (runnerPublished(deps) && deps.pack.landingStrategy === "pull-request") {
          const spent = await spendFix(
            deps,
            ticket,
            current,
            designFixes,
            limit,
            qualityFixPrompt(
              ticket,
              orderText,
              deps,
              current,
              designFixes + 1,
              limit,
              `Design check returned no on \`${current.repo.name}\` branch \`${current.branch}\`.\n${design.detail}${repair}`,
            ),
            designHypothesis,
          );
          if ("outcome" in spent) return spent;
          designFixes = spent.fixes;
          designHypothesis = spent.hypothesis;
          if (spent.headSha !== current.headSha) {
            current = { ...current, headSha: spent.headSha };
          }
        } else {
          const paused = await healNo(
            deps,
            ticket,
            current,
            retryKey("design", current.repo.name, "design-check"),
            `Design check returned no on \`${current.repo.name}\` branch \`${current.branch}\`.\n${design.detail}${repair}`,
            sleep,
            tries,
          );
          if (paused) return paused;
        }
        continue;
      }
    }
    if ((quality.state === "pending" || quality.state === "unscheduled") && !conflictHidesChecks) {
      const pendingKey = `reread:${quality.state}:${shipNoSignature(quality.detail) || quality.state}`;
      if (!rechecked.has(pendingKey)) {
        rechecked.add(pendingKey);
        continue;
      }
    }
    if (!conflictHidesChecks) {
      const early = await explainQuality(deps, ticket, current, quality);
      if (early) return early;
    }
    const merge = await deps.forge.mergeability({
      repoUrl: current.repo.url,
      number: current.number,
    });
    const head = merge.headSha || current.headSha;
    if (head !== current.headSha) {
      current = { ...current, headSha: head };
      continue;
    }
    if (merge.state === "conflict" || (merge.state === "behind" && updates >= MAX_BRANCH_UPDATES)) {
      const why = `The branch ${merge.state === "conflict" ? "conflicts with" : "is still behind"} \`${current.repo.trunk}\`. Hand off to heal.`;
      const mergeKey = `heal:merge:${shipNoSignature(why) || merge.state}`;
      if (!rechecked.has(mergeKey)) {
        rechecked.add(mergeKey);
        continue;
      }
      const limit = ciFixLimit(deps);
      const spent = await spendFix(
        deps,
        ticket,
        current,
        conflictFixes,
        limit,
        conflictPrompt(
          ticket,
          orderText,
          deps,
          current,
          conflictFixes + 1,
          limit,
          why,
        ),
        conflictHypothesis,
        "runner",
      );
      if ("outcome" in spent) return spent;
      conflictFixes = spent.fixes;
      conflictHypothesis = spent.hypothesis;
      if (spent.headSha !== current.headSha) {
        current = { ...current, headSha: spent.headSha };
      }
      continue;
    }
    if (merge.state === "behind") {
      await deps.forge.updateBranch({
        repoUrl: current.repo.url,
        number: current.number,
        expectedHeadSha: head,
      });
      updates += 1;
      await sleep(MERGE_SETTLE_MS);
      continue;
    }
    if (merge.state === "unknown" && unknown < 4) {
      unknown += 1;
      await sleep(MERGE_SETTLE_MS);
      continue;
    }
    return { headSha: head };
  }
  const paused = pauseLand(
    ticket.identifier,
    current.url,
    `Land did not finish on \`${current.branch}\`. The next page resumes this branch.`,
  );
  await deps.tracker.comment(ticket.identifier, paused.detail);
  return paused;
}

const RERUN_QUALITY_MESSAGE = [
  "rerun quality",
  "",
  "The previous commit had no Actions run. This empty commit requests the pull request workflow.",
].join("\n");

type QualityWait = {
  state: "success" | "failure" | "pending" | "unscheduled";
  detail: string;
};

function defaultRunCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs?: number,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, {
    shell: true,
    cwd,
    encoding: "utf8",
    env,
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function waitForQuality(
  deps: LoopDeps,
  pr: { repo: RepoSpec; url: string; headSha: string; branch: string; created: boolean },
  opts?: { requestRun?: boolean },
): Promise<QualityWait> {
  if (deps.pack.check === "command") {
    const cwd = repoCheckoutDir(deps.cwd ?? process.cwd(), pr.repo, deps.pack);
    const run = deps.runCommand ?? defaultRunCommand;
    const result = run(deps.pack.qualityCommand, cwd, commandEnvironment(deps.pack));
    return result.status === 0
      ? { state: "success", detail: deps.pack.qualityCommand }
      : { state: "failure", detail: `${deps.pack.qualityCommand} exited ${result.status ?? "null"}` };
  }
  const polls = deps.maxQualityPolls ?? 60;
  const noRunMs = deps.qualityNoRunMs ?? QUALITY_NO_RUN_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let sha = pr.headSha;
  let nudged = false;
  let noRunSince: number | null = null;
  for (let i = 0; i < polls; i++) {
    const probe = await deps.forge.quality({
      repoUrl: pr.repo.url,
      headSha: sha,
      workflow: deps.pack.qualityWorkflow,
    });
    if (probe.state === "success" || probe.state === "failure") {
      return { state: probe.state, detail: probe.detail };
    }
    const now = deps.nowMs ?? Date.now();
    if (qualityRunUnscheduled(probe.detail)) {
      if (noRunSince === null) noRunSince = now;
      const due = unscheduledQualityDue({
        detail: probe.detail,
        committedAt: pr.created ? undefined : probe.committedAt,
        observedAtMs: noRunSince,
        nowMs: now,
        noRunMs,
      });
      if (due) {
        if (opts?.requestRun === false) {
          return { state: "pending", detail: probe.detail };
        }
        if (!nudged) {
          const next = await deps.forge.requestQualityRun({
            repoUrl: pr.repo.url,
            branch: pr.branch,
            headSha: sha,
            message: RERUN_QUALITY_MESSAGE,
          });
          nudged = true;
          if (next && next !== sha) {
            sha = next;
            noRunSince = null;
            continue;
          }
        }
        return { state: "unscheduled", detail: probe.detail };
      }
    } else {
      noRunSince = null;
    }
    const remaining = pageBudgetRemainingMs({
      nowMs: now,
      startedAtMs: deps.pageStartedAtMs ?? null,
    });
    if (shouldStopForPageReserve({ remainingMs: remaining })) {
      return { state: "pending", detail: probe.detail };
    }
    if (i === polls - 1) return { state: "pending", detail: probe.detail };
    await sleep(deps.qualityPollMs ?? QUALITY_POLL_MS);
  }
  return { state: "pending", detail: "" };
}

/**
 * One predicate for sweep and for a single-ticket deliver.
 * A resume, a pending check, or an owner edit ends this page and the runner
 * starts the next one. A repeated failure stays in that chain.
 */
export function needsNextPage(results: readonly { outcome: string }[]): boolean {
  return results.some(
    (result) =>
      result.outcome === "quality-pending" ||
      result.outcome === "quality-unscheduled" ||
      result.outcome === "quality-failed" ||
      result.outcome === "trunk-waiting" ||
      result.outcome === "land-blocked" ||
      result.outcome === "ship-blocked" ||
      result.outcome === "skipped-page" ||
      result.outcome === "skipped-lease" ||
      result.outcome === "worker-running" ||
      result.outcome === "journey-missing",
  );
}

async function loadProgram(deps: LoopDeps, projectName?: string | null): Promise<CompileProgramResult | null> {
  if (deps.program) return deps.program;
  const name = (projectName ?? deps.project)?.trim();
  if (!name) return null;
  if (!deps.tracker.projectSnapshot) return null;
  const snapshot = await deps.tracker.projectSnapshot(name);
  if (!snapshot) return null;
  return compileDeliveryProgramFromLinear(snapshot, deps.pack.program?.parkMilestones ?? []);
}

const MAX_SWEEP_PASSES = 50;

/**
 * Read the queue and start every ready ticket whose recorded land repos are
 * disjoint from the tickets already running. A ticket with no recorded repos
 * runs alone. Read the queue again when a ticket lands or a verdict moves it.
 * A pass that only skips blocked tickets stops.
 */
async function probeConfiguredCredentials(deps: LoopDeps): Promise<void> {
  assertReferencedCredentials(deps.pack);
  if (!deps.forge.probeCredentials) return;
  try {
    await deps.forge.probeCredentials();
  } catch (error) {
    if (deps.pack.identity === "mint") throw error;
    noteEngine(deps, "credential probe failed");
  }
}

async function intakeScope(deps: LoopDeps, ticket: Ticket): Promise<IntakeCandidate> {
  await readDeliveryState(deps, ticket);
  return { id: ticket.identifier, repos: recordedLandRepos(deps, ticket) };
}

/**
 * Run `run` with the pack's services up. They start before the first ticket,
 * stay warm, and stop when it ends, whatever it returned.
 */
async function withServices<T>(deps: LoopDeps, run: () => Promise<T>): Promise<T> {
  const specs = deps.pack.services ?? [];
  if (specs.length === 0) return run();
  const running = await startServices(specs, {
    cwd: deps.cwd ?? process.cwd(),
    env: commandEnvironmentFor(deps, true),
    runtime: deps.serviceRuntime,
  });
  for (const name of running.started) noteEngine(deps, `started service ${name}`);
  try {
    return await run();
  } finally {
    await running.stop();
  }
}

export async function sweep(deps: LoopDeps): Promise<TicketResult[]> {
  return withServices(deps, () => sweepTickets(deps));
}

async function sweepTickets(deps: LoopDeps): Promise<TicketResult[]> {
  await probeConfiguredCredentials(deps);
  if (!deps.pageControl) deps.pageControl = { stop: false, healed: [] };
  const settled = new Set<string>();
  const blocked = new Set<string>();
  const programs = new Map<string, CompileProgramResult | null>();
  const results: TicketResult[] = [];
  const inFlight = new Map<string, Promise<TicketResult>>();
  const scopeById = new Map<string, IntakeCandidate>();
  const edges = deps.pack.contractEdges ?? [];
  const leaseNext = new Map<string, number>();

  const settle = (result: TicketResult, moved: { value: boolean }): void => {
    if (result.outcome === "skipped-lease") {
      deliveryStateCache.get(deps)?.delete(result.identifier);
      leaseNext.set(result.identifier, (deps.nowMs ?? Date.now()) + PIPELINE_LEASE_POLL_MS);
      return;
    }
    results.push(result);
    if (result.outcome === "skipped-graph" || result.outcome === "blocked") {
      blocked.add(result.identifier);
      return;
    }
    if (result.outcome === "skipped-settled") {
      settled.add(result.identifier);
      return;
    }
    settled.add(result.identifier);
    if (result.outcome === "landed" || result.outcome === "verdict") {
      blocked.clear();
      moved.value = true;
    }
  };

  const finishOne = async (moved: { value: boolean }): Promise<void> => {
    const result = await Promise.race(inFlight.values());
    inFlight.delete(result.identifier);
    scopeById.delete(result.identifier);
    settle(result, moved);
  };

  const drain = async (moved: { value: boolean }): Promise<void> => {
    while (inFlight.size > 0) await finishOne(moved);
  };

  for (let pass = 0; pass < MAX_SWEEP_PASSES; pass++) {
    const tickets = await deps.tracker.listIntake(
      deps.project ? { project: deps.project } : undefined,
    );
    const moved = { value: false };
    let idle = false;
    while (!idle) {
      if (deps.pageControl?.stop) {
        await drain(moved);
        return results;
      }
      const remaining = pageBudgetRemainingMs({
        nowMs: deps.nowMs ?? Date.now(),
        startedAtMs: deps.pageStartedAtMs ?? null,
      });
      const waiting = tickets.filter(
        (ticket) => !settled.has(ticket.identifier) && !blocked.has(ticket.identifier) && !inFlight.has(ticket.identifier),
      );
      if (shouldStopForPageReserve({ remainingMs: remaining })) {
        if (inFlight.size > 0) {
          await finishOne(moved);
          if (deps.pageControl?.stop) {
            await drain(moved);
            return results;
          }
          if (moved.value) break;
          continue;
        }
        const next = waiting[0];
        if (next) {
          const result: TicketResult = {
            identifier: next.identifier,
            outcome: "skipped-page",
            detail: "page reserve",
          };
          noteDone(deps, result);
          results.push(result);
        }
        return results;
      }
      const ready: Ticket[] = [];
      for (const ticket of waiting) {
        const leaseDue = leaseNext.get(ticket.identifier);
        if (leaseDue !== undefined && (deps.nowMs ?? Date.now()) < leaseDue) continue;
        const graph = evaluateGraphReady(
          ticket.identifier,
          ticket.blockedBy,
          unblockingStates(deps.pack),
        );
        if (!graph.ready) {
          const result: TicketResult = {
            identifier: ticket.identifier,
            outcome: "skipped-graph",
            detail: graph.reasons.join("; "),
          };
          noteDone(deps, result);
          settle(result, moved);
          continue;
        }
        if (await diagnosisAnswerHeld(deps, ticket)) {
          const result: TicketResult = {
            identifier: ticket.identifier,
            outcome: "skipped-settled",
            detail: "diagnosis-queried",
          };
          noteDone(deps, result);
          settle(result, moved);
          continue;
        }
        ready.push(ticket);
      }
      const candidates = await Promise.all(ready.map((ticket) => intakeScope(deps, ticket)));
      const flying = [...inFlight.keys()].map((id) => scopeById.get(id)).filter((row): row is IntakeCandidate => Boolean(row));
      const starts = selectIntakeStarts(candidates, flying, edges);
      if (starts.length === 0) {
        if (inFlight.size === 0) {
          const nowMs = deps.nowMs ?? Date.now();
          const deferred = waiting.filter((ticket) => {
            const due = leaseNext.get(ticket.identifier);
            return due !== undefined && due > nowMs;
          });
          if (deferred.length > 0) {
            const remainingMs = pageBudgetRemainingMs({
              nowMs,
              startedAtMs: deps.pageStartedAtMs ?? null,
            });
            if (shouldStopForPageReserve({ remainingMs })) {
              for (const ticket of deferred) {
                const result: TicketResult = {
                  identifier: ticket.identifier,
                  outcome: "skipped-lease",
                  detail: "lease held",
                };
                noteDone(deps, result);
                results.push(result);
              }
              return results;
            }
            const wait = Math.min(
              ...deferred.map((ticket) => (leaseNext.get(ticket.identifier) ?? nowMs) - nowMs),
            );
            const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
            await sleep(Math.max(0, wait));
            for (const ticket of deferred) leaseNext.delete(ticket.identifier);
            continue;
          }
          idle = true;
          break;
        }
        await finishOne(moved);
        if (deps.pageControl?.stop) {
          await drain(moved);
          return results;
        }
        if (moved.value) break;
        continue;
      }
      for (const id of starts) {
        const ticket = ready.find((row) => row.identifier === id);
        const candidate = candidates.find((row) => row.id === id);
        if (!ticket || !candidate) continue;
        scopeById.set(id, candidate);
        const key = (deps.project ?? ticket.projectName ?? "").trim();
        let program = deps.program ?? null;
        if (!program && key) {
          if (!programs.has(key)) programs.set(key, await loadProgram(deps, key));
          program = programs.get(key) ?? null;
        }
        const runDeps = program ? { ...deps, program } : deps;
        inFlight.set(id, (async () => {
          try {
            return await runTicket(runDeps, ticket);
          } catch (error) {
            const result: TicketResult = {
              identifier: ticket.identifier,
              outcome: "worker-failed",
              detail: error instanceof Error ? error.message : String(error),
            };
            noteDone(deps, result);
            return result;
          }
        })());
      }
    }
    if (idle && inFlight.size === 0) break;
    if (!moved.value && inFlight.size === 0) break;
  }
  await drain({ value: false });
  return results;
}

export async function auditEligibility(
  deps: Pick<LoopDeps, "pack" | "project" | "cwd" | "runPackCommand"> & {
    tracker: Pick<TrackerAdapter, "listIntake">;
  },
): Promise<EligibilityAuditResult[]> {
  assertReferencedCredentials(deps.pack);
  const tickets = await deps.tracker.listIntake(
    deps.project ? { project: deps.project } : undefined,
  );
  const results: EligibilityAuditResult[] = [];
  for (const ticket of tickets) {
    results.push({ identifier: ticket.identifier, ...await checkEligibility(deps, ticket) });
  }
  return results;
}

export async function deliver(
  deps: LoopDeps,
  identifier: string,
  opts?: { until?: "ground" },
): Promise<TicketResult> {
  // Grounding verifies nothing, so it has no use for the services verification needs.
  return opts?.until
    ? deliverTicket(deps, identifier, opts)
    : withServices(deps, () => deliverTicket(deps, identifier, opts));
}

async function deliverTicket(
  deps: LoopDeps,
  identifier: string,
  opts?: { until?: "ground" },
): Promise<TicketResult> {
  await probeConfiguredCredentials(deps);
  const ticket = await deps.tracker.get(identifier);
  const program = await loadProgram(deps, deps.project ?? ticket.projectName ?? null);
  const next = opts?.until ? { ...deps, until: opts.until } : deps;
  return runTicket(program ? { ...next, program } : next, ticket);
}

function shipStageList(deps: LoopDeps): PromotionStage[] {
  return deps.pack.promotionStages.filter((stage) => stage.authorization === "ship");
}

/** Explicit run id wins, then the hosted runner id for a non-local runner. */
export function shipRunId(pack: ProjectPack, env: NodeJS.ProcessEnv = process.env): string {
  const named = env.DELIVERY_LOOP_RUN_ID?.trim() ?? "";
  if (named) return named;
  if (pack.runner === "local") return "";
  return env.DELIVERY_LOOP_HOST_RUN_ID?.trim() ?? env.GITHUB_RUN_ID?.trim() ?? "";
}

function parseShipRetry(state: DeliveryState): ShipRetryMarker | null {
  const body = state.markers.find((marker) => marker.kind === "ship-retry")?.body;
  if (!body) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.ticket !== "string" || typeof record.stage !== "string" ||
      typeof record.reason !== "string" || typeof record.notBefore !== "string") return null;
    return {
      ticket: record.ticket,
      stage: record.stage,
      reason: record.reason,
      notBefore: record.notBefore,
      outcome: typeof record.outcome === "string" ? record.outcome : "",
      ...(typeof record.step === "string" && record.step ? { step: record.step } : {}),
    };
  } catch {
    return null;
  }
}

function parseShipLock(state: DeliveryState): { runId: string; expiresAt: string; expiresAtMs: number } | null {
  const body = state.markers.find((marker) => marker.kind === "ship-lock")?.body;
  if (!body) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.runId !== "string" || typeof record.expiresAt !== "string") return null;
    const expiresAtMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAtMs)) return null;
    return { runId: record.runId, expiresAt: record.expiresAt, expiresAtMs };
  } catch {
    return null;
  }
}

function ticketApproved(
  ticket: Ticket,
  stages: readonly PromotionStage[],
  selection?: ShipSelection,
): boolean {
  if (stages.length === 0) return true;
  return stages.every((stage) => {
    const approval = stage.approval;
    if (!approval) return false;
    if (approval.source === "list") return approval.issues.includes(ticket.identifier);
    if (approval.source === "selection") {
      if (selection?.mode === "all") return true;
      return selection?.mode === "ids" && selection.ids.includes(ticket.identifier);
    }
    return ticket.labels.includes(approval.label);
  });
}

async function writeShipRetry(
  deps: LoopDeps,
  ticket: Ticket,
  stage: string,
  reason: string,
  outcome: string,
  notBeforeMs?: number,
  step?: string,
): Promise<void> {
  const notBefore = new Date(notBeforeMs ?? deps.nowMs ?? Date.now()).toISOString();
  const body: ShipRetryMarker = {
    ticket: ticket.identifier,
    stage,
    reason,
    notBefore,
    outcome,
    ...(step ? { step } : {}),
  };
  await writeMarker(deps, ticket, "ship-retry", JSON.stringify(body));
}

function shipLockHeld(
  existing: { runId: string; expiresAtMs: number },
  now: number,
  currentRunId: string,
  deps: LoopDeps,
): boolean {
  if (existing.expiresAtMs <= now || existing.runId === currentRunId) return false;
  const ask = deps.githubRunActive ?? ((id: string | null) => isGithubActionsRunActive(id));
  return ask(existing.runId) !== false;
}

async function takeShipLock(
  deps: LoopDeps,
  ticket: Ticket,
): Promise<{ ok: true } | { ok: false; expiresAt: string }> {
  const runId = shipRunId(deps.pack);
  const now = deps.nowMs ?? Date.now();
  const existing = parseShipLock(await readDeliveryState(deps, ticket));
  if (existing && shipLockHeld(existing, now, runId, deps)) {
    return { ok: false, expiresAt: existing.expiresAt };
  }
  const expiresAt = new Date(now + SHIP_LOCK_TTL_MS).toISOString();
  await writeMarker(deps, ticket, "ship-lock", JSON.stringify({ runId, expiresAt }));
  return { ok: true };
}

async function releaseShipLock(deps: LoopDeps, ticket: Ticket, runId: string): Promise<void> {
  const existing = parseShipLock(await readDeliveryState(deps, ticket));
  if (existing?.runId === runId) await removeMarker(deps, ticket, "ship-lock");
}

function parkedShipStage(deps: LoopDeps, ticket: Ticket, state: DeliveryState): PromotionStage | undefined {
  for (const stage of shipStageList(deps)) {
    const receipt = state.stageReceipts.find((item) => item.stageId === stage.id);
    if (receipt?.outcome === "parked" && receipt.criteriaRevision === ticket.criteriaRevision) return stage;
  }
  return undefined;
}

function sweepAction(
  deps: LoopDeps,
  retry: ShipRetryMarker | null,
  due: boolean,
  parked: PromotionStage | undefined,
): "ship" | "continue" {
  if (due && retry?.outcome === "needs-step") {
    const stage = shipStageList(deps).find((item) => item.id === retry.stage);
    if (stage?.continueCommand) return "continue";
  }
  if (due && retry) return "ship";
  if (parked?.continueCommand) return "continue";
  return "ship";
}

async function withReleaseSummary(deps: LoopDeps, ticket: Ticket, id: string, run: ShipRun): Promise<ShipRun> {
  const note = shipReleaseNotes.get(deps);
  shipReleaseNotes.delete(deps);
  if (!note) return run;
  await deps.tracker.comment(ticket.identifier, [
    "Release summary",
    `carried: ${note.carries.join(" ") || "(none)"}`,
    `untracked: ${note.untracked.join(" ") || "(none)"}`,
  ].join("\n"));
  return { ...run, lines: [...run.lines, ...note.untracked.map((sha) => `${id} untracked ${sha}`)] };
}

async function finishShipRun(deps: LoopDeps, ticket: Ticket, id: string, result: StageRun): Promise<ShipRun> {
  return withReleaseSummary(deps, ticket, id, await finishShipBody(deps, ticket, id, result));
}

async function finishShipBody(deps: LoopDeps, ticket: Ticket, id: string, result: StageRun): Promise<ShipRun> {
  const denied = result.outcome !== "complete" && result.problems.some((problem) => problem.reason === "approval-missing");
  if (!denied) await removeMarker(deps, ticket, "ship-retry");
  if (result.outcome === "complete") {
    if (shipStageList(deps).some((stage) => stage.writeStatus)) {
      if (!deps.pack.status.shipped) throw new Error("status.shipped is required by ship stages");
      await writeTicketStatus(deps, ticket, deps.pack.status.shipped);
    }
    return { exitCode: 0, lines: [`${id} COMPLETE`], parked: false };
  }
  const deniedProblems = result.problems.filter((problem) => problem.reason === "approval-missing");
  if (deniedProblems.length > 0) {
    const ids = [...new Set(deniedProblems.flatMap((problem) => problem.evidence))];
    return { exitCode: 1, lines: ids.map((item) => `${item} BLOCKED approval-missing`), parked: false, shipped: false };
  }
  const broken = result.problems.filter((problem) => problem.outcome === "broken");
  if (broken.length > 0) {
    const problem = broken[0]!;
    const signature = shipNoSignature(problem.reason) || problem.reason;
    const verdict = await applyOwnerHeal(
      deps,
      ticket,
      `install:ship:${problem.stage.id}:${signature}`,
      stageProblemText(problem),
    );
    if (verdict === "login") refreshGithubToken(process.env, deps.pack);
    await writeShipRetry(deps, ticket, problem.stage.id, problem.reason, "broken", undefined, problem.step);
    return { exitCode: 0, lines: [`${id} RETRY ${problem.reason}`], parked: false, shipped: false };
  }
  const deferred = result.problems.filter((problem) => problem.outcome === "waiting" || problem.outcome === "needs-step");
  if (deferred.length > 0) {
    for (const problem of deferred) {
      await writeShipRetry(deps, ticket, problem.stage.id, problem.reason, problem.outcome, undefined, problem.step);
    }
    return {
      exitCode: 0,
      lines: deferred.map((problem) => `${id} ${problem.outcome} ${problem.reason}`),
      parked: false,
      shipped: false,
    };
  }
  if (result.outcome === "parked") {
    return {
      exitCode: result.stage.parkSuccess ? 0 : 2,
      lines: [`${id} PARKED ${result.reason}`],
      parked: true,
      shipped: false,
    };
  }
  return { exitCode: 1, lines: [`${id} BLOCKED ${result.reason}`], parked: false, shipped: false };
}

async function shipOne(
  deps: LoopDeps,
  id: string,
  mode: "ship" | "continue",
  selection?: ShipSelection,
): Promise<ShipRun> {
  await probeConfiguredCredentials(deps);
  deliveryStateCache.delete(deps);
  shipReleaseNotes.delete(deps);
  const ticket = await deps.tracker.get(id);
  const state = await readDeliveryState(deps, ticket);
  const deliveryStages = deps.pack.promotionStages.filter((stage) => stage.authorization === "deliver");
  const shipStages = shipStageList(deps);
  const texts = resumeProofTexts(deps, ticket);
  const published = visibleComments(ticket).map((comment) => comment.body).reverse();
  const matrix = acceptanceMatrixText([texts.declared, ...published]);
  const order = matrix ? parseWorkOrder(matrix) : null;
  const rawLanded = state.markers.find((marker) => marker.kind === "landed-commits")?.body;
  let landed: { repo: string; sha: string }[] = [];
  try {
    if (rawLanded) landed = JSON.parse(rawLanded) as { repo: string; sha: string }[];
  } catch {
    throw new Error("landed commit state is invalid");
  }
  if ((deliveryStages.length > 0 || shipStages.length > 0) && !order) {
    const note = "Ship did not run. The saved record has no acceptance matrix.";
    if (!visibleComments(ticket).some((comment) => comment.body.startsWith(note))) {
      await deps.tracker.comment(
        ticket.identifier,
        `${note}\n\nGround has to publish the Acceptance criteria table before this ticket can ship.`,
      );
    }
    return { exitCode: 0, lines: [`${id} BLOCKED acceptance-matrix`], parked: false, shipped: false };
  }
  if (order && matrix && !parseWorkOrder(texts.declared)) {
    await writeMarker(deps, ticket, "work-order", JSON.stringify({
      ground: matrix,
      receipt: texts.receipt || matrix,
      criteriaRevision: ticket.criteriaRevision,
    }));
  }
  let receipts = state.stageReceipts;
  if (!authorizationSatisfied(deliveryStages, deps.pack.promotionStages, receipts, ticket, landed, order!.criteria)) {
    if (
      landed.length === 0 &&
      (ticket.stateName === deps.pack.status.complete || ticket.stateName === deps.pack.status.shipped)
    ) {
      const found = trunkTicketCommits(deps, ticket.identifier, matrix ?? "");
      if (found && found.length > 0) {
        landed = found.map((row) => ({ repo: row.repo.name, sha: row.sha }));
        await writeMarker(deps, ticket, "landed-commits", JSON.stringify(landed));
      }
    }
    if (landed.length > 0) {
      const delivered = await runPromotionStages(deps, ticket, "deliver", landed, order!.criteria);
      receipts = (await readDeliveryState(deps, ticket)).stageReceipts;
      if (delivered.outcome !== "complete" || !authorizationSatisfied(deliveryStages, deps.pack.promotionStages, receipts, ticket, landed, order!.criteria)) {
        const reason = delivered.outcome === "complete"
          ? "A delivery stage has no current passed receipt."
          : `Delivery stage ${delivered.stage.id} did not pass: ${delivered.reason}`;
        const note = `Ship did not run. ${reason}`;
        if (!visibleComments(ticket).some((comment) => comment.body.startsWith(note))) {
          await deps.tracker.comment(
            ticket.identifier,
            `${note}\n\nDelivery has to record a current passed receipt before this ticket can ship.`,
          );
        }
        return { exitCode: 0, lines: [`${id} BLOCKED delivery-receipt`], parked: false, shipped: false };
      }
    } else {
      const note = "Ship did not run. A delivery stage has no current passed receipt.";
      if (!visibleComments(ticket).some((comment) => comment.body.startsWith(note))) {
        await deps.tracker.comment(
          ticket.identifier,
          `${note}\n\nDelivery has to record a current passed receipt before this ticket can ship.`,
        );
      }
      return { exitCode: 0, lines: [`${id} BLOCKED delivery-receipt`], parked: false, shipped: false };
    }
  }
  if (shipStages.length === 0) return { exitCode: 0, lines: [`${id} has no ship stages`], parked: false };
  if (order && authorizationSatisfied(shipStages, deps.pack.promotionStages, state.stageReceipts, ticket, landed, order.criteria)) {
    return { exitCode: 0, lines: [`${id} already shipped`], parked: false };
  }
  let continueStageId: string | undefined;
  const parkedStage = mode === "ship" ? parkedShipStage(deps, ticket, state) : undefined;
  if (parkedStage?.continueCommand) continueStageId = parkedStage.id;
  if (mode === "continue") {
    const active = readActivePromotions(state)
      .filter((item) => item.authorization === "ship" && item.criteriaRevision === ticket.criteriaRevision);
    const stage = active.length === 1 ? shipStages.find((candidate) => candidate.id === active[0]?.stageId && candidate.target === active[0]?.target) : undefined;
    if (!stage) throw new Error("ship continue requires one active ship stage for the current criteria revision");
    if (!stage.continueCommand) throw new Error(`stage ${stage.id} has no continueCommand`);
    continueStageId = stage.id;
  }
  const lock = await takeShipLock(deps, ticket);
  if (!lock.ok) {
    await writeShipRetry(deps, ticket, continueStageId ?? shipStages[0]!.id, "ship-lock", "waiting", Date.parse(lock.expiresAt));
    return { exitCode: 0, lines: [`${id} waiting ship-lock`], parked: false, shipped: false };
  }
  try {
    const retry = parseShipRetry(await readDeliveryState(deps, ticket));
    const step = mode === "continue" && retry?.outcome === "needs-step" ? retry.step : undefined;
    const result = await runPromotionStages(deps, ticket, "ship", landed, order?.criteria ?? [], { continueStageId, step, selection });
    return finishShipRun(deps, ticket, id, result);
  } finally {
    await releaseShipLock(deps, ticket, shipRunId(deps.pack));
  }
}

async function eachShip(deps: LoopDeps, items: { id: string; action: "ship" | "continue" }[]): Promise<ShipRun> {
  const lines: string[] = [];
  let exitCode = 0;
  let parked = false;
  let shipped = true;
  for (const item of items) {
    const result = await ship(deps, item.id, item.action);
    lines.push(...result.lines);
    if (result.exitCode !== 0) exitCode = result.exitCode;
    if (result.parked) parked = true;
    if (result.shipped === false) shipped = false;
  }
  return { exitCode, lines, parked, shipped: shipped && exitCode === 0 };
}

async function releaseIds(deps: LoopDeps): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const stage of shipStageList(deps)) {
    if (stage.approval?.source === "list") {
      for (const id of stage.approval.issues) ids.add(id);
    }
  }
  const intake = await deps.tracker.listIntake(deps.project ? { project: deps.project } : undefined);
  for (const candidate of intake) ids.add(candidate.identifier);
  return ids;
}

export async function shipSweep(deps: LoopDeps): Promise<ShipRun> {
  await probeConfiguredCredentials(deps);
  deliveryStateCache.delete(deps);
  const now = deps.nowMs ?? Date.now();
  const items: { id: string; action: "ship" | "continue" }[] = [];
  for (const id of await releaseIds(deps)) {
    const ticket = await deps.tracker.get(id);
    const state = await readDeliveryState(deps, ticket);
    const retry = parseShipRetry(state);
    const due = Boolean(retry && Number.isFinite(Date.parse(retry.notBefore)) && Date.parse(retry.notBefore) <= now);
    const parked = parkedShipStage(deps, ticket, state);
    if (!due && !parked) continue;
    items.push({ id, action: sweepAction(deps, due ? retry : null, due, parked) });
  }
  if (items.length === 0) return { exitCode: 0, lines: ["ship sweep idle"], parked: false, shipped: false };
  return eachShip(deps, items);
}

async function shipContinueAll(deps: LoopDeps): Promise<ShipRun> {
  await probeConfiguredCredentials(deps);
  deliveryStateCache.delete(deps);
  const items: { id: string; action: "continue" }[] = [];
  for (const id of await releaseIds(deps)) {
    const ticket = await deps.tracker.get(id);
    const active = readActivePromotions(await readDeliveryState(deps, ticket))
      .filter((item) => item.authorization === "ship" && item.criteriaRevision === ticket.criteriaRevision);
    if (active.length === 1) items.push({ id, action: "continue" });
  }
  if (items.length === 0) return { exitCode: 0, lines: ["ship continue idle"], parked: false, shipped: false };
  return eachShip(deps, items);
}

export async function ship(
  deps: LoopDeps,
  identifier?: string,
  mode: "ship" | "continue" = "ship",
  selection?: ShipSelection,
): Promise<ShipRun> {
  const id = identifier?.trim() ?? "";
  const chosen: ShipSelection | undefined = selection ?? (id ? { mode: "ids", ids: [id] } : undefined);
  if (chosen?.mode === "all") {
    const record = id || [...await releaseIds(deps)][0] || "";
    if (!record) throw new Error("ship all needs a delivered ticket");
    return shipOne(deps, record, mode === "continue" ? "continue" : "ship", chosen);
  }
  if (!id) {
    if (mode === "continue") return shipContinueAll(deps);
    throw new Error("ship needs a ticket id");
  }
  return shipOne(deps, id, mode, chosen);
}
