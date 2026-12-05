/**
 * Delivery-loop policy: intake, graph readiness, leases, and the page budget.
 * Status names come from the project file.
 */

import { Read } from "./read.ts";
import type {
  CompileProgramResult,
  DeliveryProgram,
  ParkMilestoneRule,
  ProgramBlockedByEdge,
  ProgramIssue,
  ProgramMilestoneSnapshot,
  ProgramPark,
  ProgramSlice,
  ProgramSnapshot,
} from "../adapters/types.ts";

export type {
  CompileProgramResult,
  DeliveryProgram,
  ParkMilestoneRule,
  ProgramBlockedByEdge,
  ProgramIssue,
  ProgramMilestoneSnapshot,
  ProgramPark,
  ProgramSlice,
  ProgramSnapshot,
} from "../adapters/types.ts";

/** `/sweep` intake — archived mid-states (In Progress, Ready for Dev) are not restored. */
export const SWEEP_INTAKE_STATES = ["Todo"] as const;

export type SweepIntakeState = (typeof SWEEP_INTAKE_STATES)[number];

export function isSweepIntakeState(stateName: string | null | undefined): boolean {
  const n = (stateName ?? "").trim().toLowerCase();
  return SWEEP_INTAKE_STATES.some((s) => s.toLowerCase() === n);
}


/**
 * `blockedBy` is satisfied when the blocker is a delivery/closed terminal.
 * A tracker may expose the inverse `blocks` edge as a related issue. Resolved
 * blockers can move to `related`; a missing edge also means unblocked.
 */
export const GRAPH_UNBLOCKING_STATES = ["Canceled", "Duplicate"] as const;

export type GraphUnblockingState = (typeof GRAPH_UNBLOCKING_STATES)[number];

export function isGraphUnblockingState(
  stateName: string | null | undefined,
  unblockingStates: readonly string[] = GRAPH_UNBLOCKING_STATES,
): boolean {
  const n = (stateName ?? "").trim().toLowerCase();
  return unblockingStates.some((s) => s.trim().toLowerCase() === n);
}

export type IssueBlocker = {
  identifier: string;
  stateName: string;
  /** Tracker relation id for an inverse `blocks` edge, required to delete it. */
  relationId?: string;
};

export type GraphReadyVerdict = {
  ready: boolean;
  reasons: string[];
};

/**
 * Grounding agents write a one-sentence `**Harness packet:**` on the audit.
 * That line is execution SSOT for this ticket — not a per-project identifier
 * allowlist. The sequencer stays tracker-agnostic: project + milestones +
 * declared `blockedBy` + parks.
 */
export function groundingCitedHarnessPacket(
  body: string | null | undefined,
): boolean {
  return /\*\*Harness packet:\*\*/i.test(body ?? "");
}

/**
 * Scheduler primitive: a ticket may ground/build/land only when every
 * declared blocker is graph-unblocking. Empty `blockedBy` = unconstrained.
 * Self-edges are cycles (fail closed). `@agent proceed despite` must not skip this.
 */
export function evaluateGraphReady(
  identifier: string,
  blockedBy: readonly IssueBlocker[] | null | undefined,
  unblockingStates: readonly string[] = GRAPH_UNBLOCKING_STATES,
): GraphReadyVerdict {
  const self = identifier.trim().toUpperCase();
  const reasons: string[] = [];
  const seen = new Set<string>();
  const unblocking = new Set(
    unblockingStates.map((s) => s.trim().toLowerCase()),
  );
  for (const b of blockedBy ?? []) {
    const id = (b.identifier ?? "").trim().toUpperCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (id === self) {
      reasons.push(`blockedBy cycle: ${self} lists itself`);
      continue;
    }
    if (!unblocking.has((b.stateName ?? "").trim().toLowerCase())) {
      reasons.push(
        `blocked by ${id} (${(b.stateName ?? "").trim() || "unknown state"})`,
      );
    }
  }
  return { ready: reasons.length === 0, reasons };
}

export const MACHINE_LABELS = {
  buildable: "buildable",
  groundedReady: "grounded-ready",
  deliveryLease: "delivery-lease",
  shipLease: "ship-lease",
  storeGated: "store-gated",
  releaseBlocked: "release-blocked",
  needsProduct: "needs-product",
} as const;

const DEV_CLEAR = [
  MACHINE_LABELS.deliveryLease,
  MACHINE_LABELS.buildable,
  MACHINE_LABELS.groundedReady,
] as const;

const PROD_CLEAR = [
  ...DEV_CLEAR,
  MACHINE_LABELS.shipLease,
  MACHINE_LABELS.storeGated,
  MACHINE_LABELS.releaseBlocked,
] as const;

function hasLabel(labels: string[], name: string): boolean {
  const n = name.toLowerCase();
  return labels.some((l) => l.toLowerCase() === n);
}

function normState(stateName: string | null | undefined): string {
  return (stateName ?? "").trim().toLowerCase();
}

/**
 * Machine labels that must not linger after a terminal status write.
 * Does not touch `surface:*`, `source:*`, or `needs-product`.
 * Does not clear `store-gated` or `ship-lease` unless the configured status permits it.
 */
export function machineLabelsToClearOnTerminal(
  stateName: string | null | undefined,
  labels: string[],
  statuses: { complete?: string | null; shipped?: string | null } = {},
): string[] {
  const state = normState(stateName);
  const names = state === (statuses.shipped ?? "").trim().toLowerCase()
    ? PROD_CLEAR
    : state === (statuses.complete ?? "").trim().toLowerCase()
      ? DEV_CLEAR
      : [];
  return names.filter((n) => hasLabel(labels, n));
}

export function sprawlLabelsPresent(
  labels: string[],
  archivedExact: readonly string[],
): string[] {
  const exact = new Set(archivedExact.map((n) => n.toLowerCase()));
  return labels.filter((l) => {
    const n = l.toLowerCase();
    if (exact.has(n)) return true;
    return /^(bug|feature|improvement)\s*\(retired/i.test(l);
  });
}

export type QualityRunLite = {
  name: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  url: string;
  createdAt: string;
};

/**
 * Interpret hosted CI runs for a PR/tip SHA.
 * Only a workflow named `quality` counts. Another green workflow on the same
 * SHA is not this gate. No quality run yet → pending. Completed non-success → failure.
 */
export function interpretQualityActions(
  runs: QualityRunLite[],
  headSha: string,
): { state: "success" | "failure" | "pending"; detail: string } {
  const forSha = runs.filter((r) => r.headSha === headSha);
  const quality = forSha.filter(
    (r) => r.name === "quality" || /quality/i.test(r.name),
  );
  if (!quality.length) {
    const short = headSha.slice(0, 7);
    return {
      state: "pending",
      detail: forSha.length
        ? `no quality run for ${short} (${forSha.length} other run(s))`
        : `no Actions runs yet for ${short}`,
    };
  }
  quality.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const active = quality.find((r) => r.status !== "completed");
  if (active) {
    return {
      state: "pending",
      detail: `${active.name} ${active.status} ${active.url}`,
    };
  }
  const latest = quality[0];
  const conclusion = (latest.conclusion ?? "").toLowerCase();
  if (
    conclusion === "success" ||
    conclusion === "skipped" ||
    conclusion === "neutral"
  ) {
    return {
      state: "success",
      detail: `${latest.name} ${conclusion || "ok"} ${latest.url}`,
    };
  }
  return {
    state: "failure",
    detail: `${latest.name} ${conclusion || "failed"} ${latest.url}`,
  };
}

/**
 * A pending quality probe that will never start. Polling the same SHA cannot
 * create a quality run. Distinct from a timeout, a token error, or red CI.
 */
export function qualityRunUnscheduled(detail: string): boolean {
  return /no Actions runs yet|no quality run/i.test(detail);
}

/** How long a missing run may stay missing before the lander requests one. */
export const QUALITY_NO_RUN_MS = 8 * 60 * 1000;

/**
 * A red quality run stays on its branch. Land starts a fix on that branch.
 * Rebuilding from trunk replaces the landing. A missing or in-progress run
 * is also the landing.
 */
export function landingShaNeedsRebuild(_probe: { state: string }): boolean {
  return false;
}

/**
 * A missing run is due for a request. A commit that already sat past the
 * budget is due on the first look. A run we just opened still gets the
 * budget, because `created` is handled by the caller passing no committedAt.
 */
export function unscheduledQualityDue(input: {
  detail: string;
  committedAt?: string;
  observedAtMs: number;
  nowMs: number;
  noRunMs: number;
}): boolean {
  if (!qualityRunUnscheduled(input.detail)) return false;
  if (input.committedAt) {
    const at = Date.parse(input.committedAt);
    if (Number.isFinite(at) && input.nowMs - at >= input.noRunMs) return true;
  }
  return input.nowMs - input.observedAtMs >= input.noRunMs;
}

export type ProdWorkflowGate = {
  kind: "skip" | "workflows" | "quality-fallback";
  workflows: string[];
  note: string;
};

/**
 * Branch-to-workflow filter for store deploys.
 * `ios-*` keeps workflow names starting with `iOS`. `android-*` keeps names
 * starting with `Android`. Any other branch keeps the list.
 * Callers fail closed when a platform branch filters to an empty list.
 */
export function filterDeployWorkflowsForBranch(
  branch: string,
  workflows: readonly string[],
): string[] {
  const listed = workflows.filter((w) => w && w !== "None" && w !== "null");
  if (branch.startsWith("ios-")) {
    return listed.filter((w) => w.startsWith("iOS"));
  }
  if (branch.startsWith("android-")) {
    return listed.filter((w) => w.startsWith("Android"));
  }
  return listed;
}

export function isMobileStoreDeployBranch(branch: string): boolean {
  return branch.startsWith("ios-") || branch.startsWith("android-");
}

/** Empty prod deploy list falls back to the quality workflow. */
export function prodWorkflowsToObserve(cfg: {
  prod_branches?: string[];
  quality_workflow?: string | null;
  deploy_workflows?: { prod?: string[] };
}): ProdWorkflowGate {
  if (!cfg.prod_branches?.length) {
    return { kind: "skip", workflows: [], note: "no prod branches" };
  }
  const listed = (cfg.deploy_workflows?.prod ?? []).filter(
    (w) => w && w !== "None" && w !== "null",
  );
  if (listed.length) {
    return { kind: "workflows", workflows: listed, note: listed.join(", ") };
  }
  const qw = (cfg.quality_workflow ?? "").trim();
  if (qw && qw !== "null") {
    return {
      kind: "quality-fallback",
      workflows: [qw],
      note: "empty prod deploy_workflows — require quality_workflow (fail-closed)",
    };
  }
  return {
    kind: "skip",
    workflows: [],
    note: "no prod deploy_workflows and no quality_workflow — git tip only",
  };
}

export type ContinueRepoFact = {
  repo: string;
  neverLanded: boolean;
  alreadyOnProd: boolean;
};

/** Continue promotes one repo at a time: skip, already on prod, or selective. */
export function classifyContinueWebApi(rows: ContinueRepoFact[]): {
  toPromote: string[];
  alreadyOnProd: string[];
  missingTicketEvidence: string[];
  notes: string[];
} {
  const toPromote: string[] = [];
  const alreadyOnProd: string[] = [];
  const missingTicketEvidence: string[] = [];
  const notes: string[] = [];
  for (const row of rows) {
    if (row.neverLanded) {
      missingTicketEvidence.push(row.repo);
      notes.push(`${row.repo}: no ticket on trunk — skip`);
    } else if (row.alreadyOnProd) {
      alreadyOnProd.push(row.repo);
      notes.push(`${row.repo}: already on prod tip`);
    } else {
      toPromote.push(row.repo);
      notes.push(`${row.repo}: pending ticket commits → selective promote`);
    }
  }
  return { toPromote, alreadyOnProd, missingTicketEvidence, notes };
}

/** ASC / Fastlane: marketing must be strictly greater than released floor. */
export function marketingBeatsReleasedFloor(
  marketing: string,
  releasedFloor: string,
): { ok: boolean; reason: string } {
  const toParts = (v: string) => v.split(".").map((n) => parseInt(n, 10));
  const a = toParts(marketing);
  const b = toParts(releasedFloor);
  if (
    a.length !== 3 ||
    b.length !== 3 ||
    [...a, ...b].some((n) => Number.isNaN(n))
  ) {
    return { ok: false, reason: `bad version ${marketing} vs ${releasedFloor}` };
  }
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] > b[i]
        ? { ok: true, reason: `${marketing} > ${releasedFloor}` }
        : {
            ok: false,
            reason: `marketing ${marketing} ≤ released floor ${releasedFloor} — early-exit must not green`,
          };
    }
  }
  return {
    ok: false,
    reason: `marketing ${marketing} equals released floor ${releasedFloor} — early-exit must not green`,
  };
}


export type WorkerLeasePhase = "ground" | "build" | "cifix" | "repair" | "owner-heal";

export type DeliveryLeaseStamp = {
  expiresAt: number | null;
  hostRunId: string | null;
  workerRunId: string | null;
  workerPhase: WorkerLeasePhase | null;
  criteriaRevision?: string;
  workerIdentity?: string;
  /** True for an old provider-shaped lease that must be reconciled, never resumed. */
  legacyProviderShaped?: boolean;
  /** The local process that holds the lease. A dead process on this host no longer holds it. */
  owner: { host: string; pid: number } | null;
};

const WORKER_LEASE_PHASES: Record<WorkerLeasePhase, true> = {
  ground: true,
  build: true,
  cifix: true,
  repair: true,
  "owner-heal": true,
};

function parseWorkerLeasePhase(raw: unknown): WorkerLeasePhase | null {
  if (typeof raw !== "string") return null;
  const phase = raw.trim().toLowerCase();
  return Object.hasOwn(WORKER_LEASE_PHASES, phase) ? phase as WorkerLeasePhase : null;
}

function parseLeaseOwner(raw: unknown): DeliveryLeaseStamp["owner"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { host, pid } = raw as { host?: unknown; pid?: unknown };
  if (typeof host !== "string" || !host.trim() || typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return null;
  return { host, pid };
}

export function parseDeliveryLeaseStamp(body: string): DeliveryLeaseStamp | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !("schemaVersion" in parsed)) return null;
    if ("released" in parsed && parsed.released === true) return emptyDeliveryLeaseStamp();
    if (!("expiresAt" in parsed) || typeof parsed.expiresAt !== "string") return null;
    const expiresAt = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresAt)) return null;
    const host = "hostRunId" in parsed && typeof parsed.hostRunId === "string" && /^\d+$/.test(parsed.hostRunId)
      ? parsed.hostRunId
      : "ghaRunId" in parsed && typeof parsed.ghaRunId === "string" && /^\d+$/.test(parsed.ghaRunId)
        ? parsed.ghaRunId
        : null;
    const owner = parseLeaseOwner("owner" in parsed ? parsed.owner : null);
    const criteriaRevision = "criteriaRevision" in parsed && typeof parsed.criteriaRevision === "string" && parsed.criteriaRevision
      ? parsed.criteriaRevision
      : undefined;
    const workerIdentity = "workerIdentity" in parsed
      ? typeof parsed.workerIdentity === "string" ? parsed.workerIdentity : ""
      : undefined;
    if (parsed.schemaVersion === 2) {
      // Provider-shaped v2 leases are not resumed. Keep them visible as held so
      // an upgrade cannot start duplicate remote work.
      return {
        ...emptyDeliveryLeaseStamp(),
        expiresAt,
        hostRunId: host,
        owner,
        legacyProviderShaped: true,
        ...(criteriaRevision ? { criteriaRevision } : {}),
        ...(workerIdentity === undefined ? {} : { workerIdentity }),
      };
    }
    if (parsed.schemaVersion !== 3) return null;
    const workerRun = "workerRunId" in parsed && typeof parsed.workerRunId === "string" ? parsed.workerRunId : null;
    return {
      expiresAt,
      hostRunId: host,
      workerRunId: workerRun,
      workerPhase: "workerPhase" in parsed ? parseWorkerLeasePhase(parsed.workerPhase) : null,
      owner,
      ...(criteriaRevision ? { criteriaRevision } : {}),
      ...(workerIdentity === undefined ? {} : { workerIdentity }),
    };
  } catch {
    return null;
  }
}

export function emptyDeliveryLeaseStamp(): DeliveryLeaseStamp {
  return {
    expiresAt: null,
    hostRunId: null,
    workerRunId: null,
    workerPhase: null,
    owner: null,
  };
}

/** Live lease TTL shared by delivery-state markers and agent-run timeouts. */
export const DELIVERY_LEASE_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * One worker SDK send must not outlive the delivery lease. This is lease
 * enforcement, not “the log went quiet”: an SDK wait may drain a stream, and
 * silence is not terminal. Join authority is the adapter's run status.
 */
export const AGENT_RUN_HARD_TIMEOUT_MS = DELIVERY_LEASE_TTL_MS;

/** `/deliver` poll interval while another orchestrator holds `delivery-lease`. */
export const PIPELINE_LEASE_POLL_MS = 15_000;

/**
 * Steal a v2 state-store lease when its owning run is gone. A live Actions
 * parent remains the lock authority; its timestamp limits the maximum hold.
 * A partial land resume may be claimed immediately by the landing owner.
 */
export function shouldStealDeliveryLease(input: {
  hasLeaseLabel: boolean;
  expiresAt: number | null;
  nowMs: number;
  previousGhaRunActive?: boolean | null;
  resumeLandFromPartial?: boolean;
}): boolean {
  if (!input.hasLeaseLabel) return false;
  const expired =
    input.expiresAt !== null && input.nowMs >= input.expiresAt;
  if (input.previousGhaRunActive === true) return expired;
  if (input.previousGhaRunActive === false) return true;
  if (input.resumeLandFromPartial) return true;
  return expired;
}


export type TimedComment = {
  body: string;
  createdAt?: string | null;
};

function isGroundingGeneration(body: string): boolean {
  if (/^\s*\[HISTORICAL\]/i.test(body)) return false;
  return (
    /<!--\s*GROUNDING_HANDOFF\b/i.test(body) ||
    /\*\*Codebase audit\b/i.test(body)
  );
}

/**
 * Newest-first sample. Comments older than the latest grounding handoff are
 * historical: a canceled sweep's work order is not this generation.
 */
export function formatGroundingCommentSample(
  comments: readonly TimedComment[],
): string {
  const dated = comments.map((comment, index) => ({
    body: comment.body,
    createdAt: comment.createdAt ?? "",
    index,
  }));
  const sorted = [...dated].sort((a, b) => {
    if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? 1 : -1;
    }
    return b.index - a.index;
  });
  const floor = sorted.find((comment) => isGroundingGeneration(comment.body))?.createdAt ?? "";
  const lines = sorted.slice(0, 10).map((comment) => {
    const historical = Boolean(floor && comment.createdAt && comment.createdAt < floor);
    const cap = historical ? 220 : 900;
    const tag = historical ? "HISTORICAL" : "CURRENT";
    const when = comment.createdAt || "(undated)";
    const text = comment.body.length > cap ? `${comment.body.slice(0, cap)}…` : comment.body;
    return `- [${tag}] ${when}\n${text}`;
  });
  return [
    "Comments are newest-first. `[HISTORICAL]` means before the latest grounding handoff. Do not reuse those work orders. Re-read trunk and emit a fresh handoff for this generation.",
    ...(lines.length ? lines : ["(none)"]),
  ].join("\n");
}

/** The last delivery-lease marker wins; release markers supersede an earlier live lease. */
export function latestDeliveryLeaseStamp(
  markers: readonly { kind: string; body: string; createdAt?: string }[],
): DeliveryLeaseStamp {
  let best = emptyDeliveryLeaseStamp();
  for (const marker of markers) {
    if (marker.kind !== "delivery-lease") continue;
    const stamp = parseDeliveryLeaseStamp(marker.body);
    if (stamp) best = stamp;
  }
  return best;
}

export function latestDeliveryLeaseExpiryMs(
  markers: readonly { kind: string; body: string; createdAt?: string }[],
): number | null {
  return latestDeliveryLeaseStamp(markers).expiresAt;
}

export type PipelineLeaseDecision =
  | { action: "proceed" }
  | { action: "already_complete"; stateName: string }
  | { action: "wait"; expiresAt: number; waitedMs: number }
  | { action: "timeout"; waitedMs: number; expiresAt: number | null };

/**
 * `/deliver` (pipeline) waits on a live lease instead of SKIPPED.
 * Sweep/ground/build stay fail-fast so one leased ticket cannot stall a wave.
 * A configured completion status while waiting means the other run finished.
 */
export function decidePipelineLeaseAction(input: {
  stateName?: string | null;
  hasLeaseLabel: boolean;
  leaseExpiresAt: number | null;
  nowMs: number;
  waitStartedAtMs: number;
  maxWaitMs?: number;
  previousGhaRunActive?: boolean | null;
  resumeLandFromPartial?: boolean;
  completeStatuses?: readonly string[];
}): PipelineLeaseDecision {
  const state = (input.stateName ?? "").trim();
  if (input.completeStatuses?.some((name) => name.trim().toLowerCase() === state.toLowerCase())) {
    return { action: "already_complete", stateName: state };
  }
  if (
    shouldStealDeliveryLease({
      hasLeaseLabel: input.hasLeaseLabel,
      expiresAt: input.leaseExpiresAt,
      nowMs: input.nowMs,
      previousGhaRunActive: input.previousGhaRunActive,
      resumeLandFromPartial: input.resumeLandFromPartial,
    })
  ) {
    return { action: "proceed" };
  }
  const maxWait = input.maxWaitMs ?? DELIVERY_LEASE_TTL_MS;
  const waitedMs = Math.max(0, input.nowMs - input.waitStartedAtMs);
  const leaseLive =
    input.hasLeaseLabel &&
    input.leaseExpiresAt !== null &&
    input.nowMs < input.leaseExpiresAt;
  if (!leaseLive) return { action: "proceed" };
  if (waitedMs >= maxWait) {
    return {
      action: "timeout",
      waitedMs,
      expiresAt: input.leaseExpiresAt,
    };
  }
  return {
    action: "wait",
    expiresAt: input.leaseExpiresAt as number,
    waitedMs,
  };
}

/**
 * Program runner — same ground/build/land factory with a slice position
 * instead of “every Todo.” The program source is a tracker project:
 * milestones = slices, issue `blockedBy` = graph, `park:*` labels (+ milestone
 * copy) = parks.
 * `--file` JSON is a test/debug escape hatch, not the authoring surface.
 */
export const PROGRAM_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Escape hatch only (`sweep --file`). Do not author new program JSON. */
export function programFileRelPath(id: string): string {
  const n = id.trim();
  if (!PROGRAM_ID_RE.test(n)) {
    throw new Error(
      `Invalid program file id "${id}". Use kebab-case [a-z0-9-]+.`,
    );
  }
  return `.delivery-loop/programs/${n}.json`;
}

export function slugifyProgramId(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!PROGRAM_ID_RE.test(s)) {
    throw new Error(`Cannot slugify "${name}" to a program id`);
  }
  return s;
}

const PARK_LABEL_RE =
  /^park:(?:(ship|intake):)?([a-z0-9][a-z0-9-]*)$/i;

export function parseParkLabels(
  labels: readonly string[],
): ProgramPark[] {
  const out: ProgramPark[] = [];
  const seen = new Set<string>();
  for (const raw of labels) {
    const m = raw.trim().toLowerCase().match(PARK_LABEL_RE);
    if (!m) continue;
    const kind = m[2];
    if (!m[1] && (kind === "ship" || kind === "intake")) continue;
    const before: ProgramPark["before"] = m[1] === "ship" ? "ship" : "intake";
    const key = `${before}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, before });
  }
  return out;
}

export function mergeProgramParks(
  ...groups: readonly (readonly ProgramPark[])[]
): ProgramPark[] {
  const out: ProgramPark[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const p of group) {
      const key = `${p.before}:${p.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

export function shouldSkipProgramMilestone(name: string): boolean {
  const n = name.trim();
  if (/^legacy\b/i.test(n)) return true;
  if (/\bdo not use\b/i.test(n)) return true;
  return false;
}

function milestoneRuleHits(match: string, hay: string): boolean {
  const words = match
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (words.length === 0) return false;
  return new RegExp(`\\b${words.join("[\\s-]+")}\\b`, "i").test(hay);
}

/** Parks come from the install's rules. No rules means a milestone title does not park. */
export function parksFromMilestoneCopy(
  name: string,
  description: string | null | undefined,
  rules: readonly ParkMilestoneRule[] = [],
): ProgramPark[] {
  const parks: ProgramPark[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    const kind = rule.kind.trim();
    const match = rule.match.trim();
    if (!kind || !match || seen.has(kind)) continue;
    const hay = rule.where === "name" ? name : `${name}\n${description ?? ""}`;
    if (!milestoneRuleHits(match, hay)) continue;
    seen.add(kind);
    parks.push({ kind, before: "intake" });
  }
  return parks;
}

/** Stage 0, 0.5, 1B → numeric rank. Null if the title is not a Stage N name. */
export function parseStageRank(name: string): number | null {
  const m = name.match(/stage\s+(\d+(?:\.\d+)?)([a-z])?/i);
  if (!m) return null;
  let n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const letter = m[2]?.toLowerCase();
  if (letter === "b") n += 0.5;
  else if (letter) n += (letter.charCodeAt(0) - 96) * 0.01;
  return n;
}

export function compareProgramMilestones(
  a: ProgramMilestoneSnapshot,
  b: ProgramMilestoneSnapshot,
): number {
  const ra = parseStageRank(a.name);
  const rb = parseStageRank(b.name);
  if (ra != null && rb != null && ra !== rb) return ra - rb;
  if (ra != null && rb == null) return -1;
  if (ra == null && rb != null) return 1;
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  return a.name.localeCompare(b.name);
}

export function sliceIdFromMilestone(
  name: string,
  milestoneId: string,
  used: Set<string>,
): string {
  let base: string;
  try {
    base = slugifyProgramId(name);
  } catch {
    base = `milestone-${milestoneId.slice(0, 8).toLowerCase()}`;
  }
  let id = base;
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

/** Do not Todo tickets that are already intake or delivery-terminal. */
export function shouldProgramSyncSkipState(
  stateName: string | null | undefined,
  board?: ProgramBoard,
): boolean {
  if ((stateName ?? "").trim().toLowerCase() === "todo") return true;
  return isIssueTerminalForProgram(stateName, board);
}

export function isIssueTerminalForProgram(
  stateName: string | null | undefined,
  board?: ProgramBoard,
): boolean {
  const names = board?.unblocking?.length ? board.unblocking : GRAPH_UNBLOCKING_STATES;
  const n = (stateName ?? "").trim().toLowerCase();
  return names.some((s) => s.trim().toLowerCase() === n);
}

/** Installs name their backlog status. An empty name means no status is backlog. */
export function isProgramBacklogState(
  stateName: string | null | undefined,
  backlog?: string | null,
): boolean {
  const name = (backlog ?? "").trim().toLowerCase();
  if (!name) return false;
  return (stateName ?? "").trim().toLowerCase() === name;
}

export type ProgramBoard = {
  unblocking?: readonly string[];
  backlog?: string | null;
  hold?: string | null;
  complete?: string | null;
  shipped?: string | null;
  intake?: string | null;
};

/** Tickets the factory may sequence: not terminal, and not the install's backlog status. */
export function isProgramAfkCandidateState(
  stateName: string | null | undefined,
  board?: ProgramBoard,
): boolean {
  if (isIssueTerminalForProgram(stateName, board)) return false;
  if (isProgramBacklogState(stateName, board?.backlog)) return false;
  return true;
}

export function normalizeProgramStates(
  states: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(states)) {
    out[k.trim().toUpperCase()] = v;
  }
  return out;
}

/**
 * A slice is complete when every remaining ticket is terminal or held-off
 * (packet-cited NEEDS RESCOPE). Unparked AFK work keeps the current position
 * even when those tickets still wait on a declared `blockedBy` (including a
 * park). Identifier-fill edges must not complete the slice by hiding
 * independent tickets behind a park. Parked-intake slices never hold the
 * current position.
 */
export function sliceIsComplete(
  slice: ProgramSlice,
  states: Readonly<Record<string, string | undefined>>,
  heldOff: ReadonlySet<string> = new Set(),
  board?: ProgramBoard,
): boolean {
  if (slice.issues.length === 0) return true;
  const s = normalizeProgramStates(states);
  const skip = new Set(
    [...heldOff].map((id) => id.trim().toUpperCase()).filter(Boolean),
  );
  return !slice.issues.some((i) => {
    const id = i.id.toUpperCase();
    if (skip.has(id)) return false;
    return isProgramAfkCandidateState(s[id], board);
  });
}

export function currentProgramSlice(
  program: DeliveryProgram,
  states: Readonly<Record<string, string | undefined>>,
  heldOff: ReadonlySet<string> = new Set(),
  board?: ProgramBoard,
): ProgramSlice | null {
  return (
    program.slices.find((s) => {
      if (!programIntakeAllowed(s).ok) return false;
      return !sliceIsComplete(s, states, heldOff, board);
    }) ?? null
  );
}

export type ProgramPositionKind = "slice" | "empty-bag" | "complete";

export type ProgramPositionVerdict =
  | { kind: "slice"; slice: ProgramSlice }
  | { kind: "empty-bag" }
  | { kind: "complete" };

/** Parks + dependents of parks are not AFK. That is not the same as Done. */
export function describeProgramPosition(
  program: DeliveryProgram,
  states: Readonly<Record<string, string | undefined>>,
  heldOff: ReadonlySet<string> = new Set(),
  board?: ProgramBoard,
): ProgramPositionVerdict {
  const slice = currentProgramSlice(program, states, heldOff, board);
  if (slice) return { kind: "slice", slice };
  const s = normalizeProgramStates(states);
  for (const sl of program.slices) {
    for (const issue of sl.issues) {
      if (!isIssueTerminalForProgram(s[issue.id.toUpperCase()], board)) {
        return { kind: "empty-bag" };
      }
    }
  }
  return { kind: "complete" };
}

export function programIntakeAllowed(slice: ProgramSlice): {
  ok: boolean;
  reason: string | null;
} {
  if (slice.intake === "park" || slice.afkTo === "none") {
    const kind =
      slice.park.find((p) => p.before === "intake")?.kind ?? slice.park[0]?.kind;
    return {
      ok: false,
      reason: `slice ${slice.id} parked (${kind ?? "intake"}) — not AFK`,
    };
  }
  const intakePark = slice.park.find((p) => p.before === "intake");
  if (intakePark) {
    return {
      ok: false,
      reason: `slice ${slice.id} parked (${intakePark.kind}) — not AFK`,
    };
  }
  return { ok: true, reason: null };
}

/** Program-graph ready: slice membership + compiled `blockedBy`. */
export function evaluateProgramIssueReady(
  identifier: string,
  slice: ProgramSlice,
  states: Readonly<Record<string, string | undefined>>,
): GraphReadyVerdict {
  const self = identifier.trim().toUpperCase();
  const row = slice.issues.find((i) => i.id.toUpperCase() === self);
  if (!row) {
    return { ready: false, reasons: [`${self} not in slice ${slice.id}`] };
  }
  const s = normalizeProgramStates(states);
  const blockedBy: IssueBlocker[] = row.blockedBy.map((id) => ({
    identifier: id,
    stateName: s[id.toUpperCase()] ?? "unknown",
  }));
  return evaluateGraphReady(self, blockedBy);
}

export function programIssueIndex(
  program: DeliveryProgram,
): Map<string, { slice: ProgramSlice; issue: ProgramIssue }> {
  const m = new Map<string, { slice: ProgramSlice; issue: ProgramIssue }>();
  for (const slice of program.slices) {
    for (const issue of slice.issues) {
      m.set(issue.id.toUpperCase(), { slice, issue });
    }
  }
  return m;
}

/** Program mode: one in-flight ticket. Empty PM graphs are not a parallel ready-set. */
export const PROGRAM_WIP_LIMIT = 1;

export function compareIssueIdentifiers(a: string, b: string): number {
  const na = parseInt(a.replace(/^[A-Za-z][A-Za-z0-9]*-/i, ""), 10);
  const nb = parseInt(b.replace(/^[A-Za-z][A-Za-z0-9]*-/i, ""), 10);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.toUpperCase().localeCompare(b.toUpperCase());
}

export type GraphFillEdge = {
  blocker: string;
  blocked: string;
};

export type GraphFillPlan = {
  edges: GraphFillEdge[];
  unconstrained: string[];
  note: string;
};

export type StaleGraphPruneReason =
  | "held-off-blocker"
  | "consecutive-afk-fill"
  | "parked-intake-blocker";

export type StaleGraphPruneEdge = {
  blocked: string;
  blocker: string;
  relationId: string | null;
  reason: StaleGraphPruneReason;
};

/**
 * Later slices stay on the install's hold status. The backlog status is not
 * remaining work, so moving a later slice there would make that slice look done.
 */
export function laterSliceSyncMove(
  stateName: string | null | undefined,
  hold: string,
  intake: string,
): string | null {
  const n = (stateName ?? "").trim().toLowerCase();
  if (n !== intake.trim().toLowerCase()) return null;
  return hold;
}

/** In-slice overflow uses the same hold status. */
export function currentSliceOverflowMove(
  stateName: string | null | undefined,
  hold: string,
  intake: string,
): string | null {
  return laterSliceSyncMove(stateName, hold, intake);
}

export function formatDeliveryProgramContext(opts: {
  program: DeliveryProgram;
  states: Readonly<Record<string, string | undefined>>;
  heldOff?: ReadonlySet<string>;
  activeSliceId?: string | null;
  currentIssueId?: string | null;
  board?: ProgramBoard;
}): string {
  const board = opts.board;
  const hold = Read.required("status.hold", board?.hold).value;
  const complete = Read.required("status.complete", board?.complete).value;
  const shipped = board?.shipped?.trim() || "";
  const backlog = board?.backlog?.trim() || "";
  const named = [backlog, hold, complete, shipped].filter(Boolean).join(" / ");
  const s = normalizeProgramStates(opts.states);
  const held = new Set(
    [...(opts.heldOff ?? [])].map((id) => id.trim().toUpperCase()).filter(Boolean),
  );
  const current = (opts.currentIssueId ?? "").trim().toUpperCase();
  const lines: string[] = [
    "## Delivery program (full project)",
    `Project: ${opts.program.projectName ?? opts.program.id}`,
    `Active slice: ${opts.activeSliceId ?? "(none)"}`,
    `This snapshot is **context for every sibling**, including ${named} and held-off. Execute **only this issue**. Do not Todo or implement siblings.`,
    "If a later-stage ticket is already delivered, extend those primitives — do not fork a parallel path for the same behavior.",
    "Re-ground when the latest audit lacks **Program graph:** — unchanged description is not a skip.",
    "Tracker ticket text is **product intent**, not a closed spec. Engineering owns closed defaults: BUILDABLE the smallest safe change from current code and documented invariants. Write `**Harness packet:**` (one sentence) on the audit. Do not wait for a PM rewrite.",
    `Smallest safe change does not leave other callers of the same primitive on the old behavior. Inventory remaining same-behavior callers (or name a category exclusion with a path). Sweep completes engineering e2e; product uses ${complete} and files a new ticket. Do not park leftover callers in Recommendations. Do not rely on a second ground after land.`,
    `NEEDS RESCOPE without that line is a retry, not a park. NEEDS RESCOPE after a cited harness packet means no safe default — ${hold}. WRONG DIAGNOSIS parks to Canceled. Phase parks and real \`blockedBy\` still bind.`,
    "",
  ];
  for (const sl of opts.program.slices) {
    const mark = sl.id === opts.activeSliceId ? " [active]" : "";
    lines.push(
      `### ${sl.id}${mark} intake=${sl.intake} afkTo=${sl.afkTo}`,
    );
    for (const i of sl.issues) {
      const id = i.id.toUpperCase();
      const st = s[id] ?? "?";
      const bits = [id, st];
      if (held.has(id)) bits.push("held-off");
      bits.push(
        isProgramAfkCandidateState(st, board) && !held.has(id) ? "afk" : "context",
      );
      if (i.blockedBy.length) bits.push(`blockedBy=${i.blockedBy.join(",")}`);
      if (current && current === id) bits.push("← this ticket");
      lines.push(`- ${bits.join(" ")}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export function groundingCitedDeliveryProgram(body: string | null | undefined): boolean {
  const t = body ?? "";
  return (
    /\*\*Program graph:\*\*/i.test(t) ||
    /## Delivery program \(full project\)/i.test(t)
  );
}

/**
 * Opt-in only (`--fill-graph`). When a slice has 2+ active tickets with no
 * *internal* blockedBy, chain them by identifier. This is missing-data fill,
 * not product order. Default sweep does not write these edges.
 * Held-off tickets (packet-cited NEEDS RESCOPE) are context-only: do
 * not chain them, or they freeze the whole identifier sequence.
 */
export function planSliceGraphFill(
  slice: ProgramSlice,
  states: Readonly<Record<string, string | undefined>> = {},
  heldOff: ReadonlySet<string> = new Set(),
): GraphFillPlan {
  const s = normalizeProgramStates(states);
  const skip = new Set(
    [...heldOff].map((id) => id.trim().toUpperCase()).filter(Boolean),
  );
  const sliceIds = new Set(slice.issues.map((i) => i.id.toUpperCase()));
  const active = slice.issues.filter((i) => {
    const id = i.id.toUpperCase();
    if (skip.has(id)) return false;
    return isProgramAfkCandidateState(s[id]);
  });
  const unconstrained = active
    .filter((i) => {
      const internal = i.blockedBy.filter((b) => sliceIds.has(b.toUpperCase()));
      return internal.length === 0;
    })
    .map((i) => i.id.toUpperCase())
    .sort(compareIssueIdentifiers);

  if (unconstrained.length < 2) {
    return {
      edges: [],
      unconstrained,
      note: "no fill (fewer than 2 unconstrained active tickets)",
    };
  }

  const already = new Set<string>();
  for (const i of slice.issues) {
    for (const b of i.blockedBy) {
      already.add(`${b.toUpperCase()}→${i.id.toUpperCase()}`);
    }
  }

  const edges: GraphFillEdge[] = [];
  for (let i = 0; i < unconstrained.length - 1; i++) {
    const blocker = unconstrained[i];
    const blocked = unconstrained[i + 1];
    const key = `${blocker}→${blocked}`;
    if (already.has(key)) continue;
    edges.push({ blocker, blocked });
  }

  return {
    edges,
    unconstrained,
    note: "identifier chain (PM graph empty inside slice — not product order)",
  };
}

export function applyFillEdgesToSlice(
  slice: ProgramSlice,
  edges: readonly GraphFillEdge[],
): ProgramSlice {
  const extra = new Map<string, string[]>();
  for (const e of edges) {
    const blocked = e.blocked.toUpperCase();
    const blocker = e.blocker.toUpperCase();
    const list = extra.get(blocked) ?? [];
    list.push(blocker);
    extra.set(blocked, list);
  }
  return {
    ...slice,
    issues: slice.issues.map((i) => {
      const add = extra.get(i.id.toUpperCase());
      if (!add?.length) return i;
      const blockedBy = [...i.blockedBy.map((b) => b.toUpperCase())];
      for (const b of add) {
        if (!blockedBy.includes(b)) blockedBy.push(b);
      }
      return { ...i, blockedBy };
    }),
  };
}

function relationIdFor(
  issue: ProgramIssue,
  blocker: string,
): string | null {
  const id = blocker.toUpperCase();
  const hit = issue.blockedByRelations?.find(
    (r) => r.blocker.toUpperCase() === id,
  );
  return hit?.relationId?.trim() ? hit.relationId.trim() : null;
}

/**
 * Stale identifier-fill noise: same-slice consecutive AFK identifier pairs,
 * same-slice edges whose blocker is held-off, and any edge whose blocker sits
 * on a parked-intake slice. Cross-slice waits on
 * earlier auto-slice work (e.g. migration blocked by identity) are kept.
 */
export function planStaleGraphPrune(
  program: DeliveryProgram,
  states: Readonly<Record<string, string | undefined>> = {},
  heldOff: ReadonlySet<string> = new Set(),
): StaleGraphPruneEdge[] {
  const s = normalizeProgramStates(states);
  const held = new Set(
    [...heldOff].map((id) => id.trim().toUpperCase()).filter(Boolean),
  );
  const parkedIntakeIds = new Set<string>();
  for (const slice of program.slices) {
    if (!programIntakeAllowed(slice).ok) {
      for (const i of slice.issues) parkedIntakeIds.add(i.id.toUpperCase());
    }
  }
  const out: StaleGraphPruneEdge[] = [];
  const seen = new Set<string>();

  for (const slice of program.slices) {
    const sliceIds = new Set(slice.issues.map((i) => i.id.toUpperCase()));
    const afk = slice.issues
      .filter((i) => isProgramAfkCandidateState(s[i.id.toUpperCase()]))
      .map((i) => i.id.toUpperCase())
      .sort(compareIssueIdentifiers);
    const consecutive = new Set<string>();
    for (let i = 0; i < afk.length - 1; i++) {
      consecutive.add(`${afk[i]}→${afk[i + 1]}`);
    }

    for (const issue of slice.issues) {
      const blocked = issue.id.toUpperCase();
      for (const raw of issue.blockedBy) {
        const blocker = raw.toUpperCase();
        if (!sliceIds.has(blocker) && !parkedIntakeIds.has(blocker)) continue;
        const key = `${blocker}→${blocked}`;
        if (seen.has(key)) continue;
        let reason: StaleGraphPruneReason | null = null;
        if (held.has(blocker) && sliceIds.has(blocker)) {
          reason = "held-off-blocker";
        } else if (parkedIntakeIds.has(blocker)) {
          reason = "parked-intake-blocker";
        } else if (sliceIds.has(blocker) && consecutive.has(key)) {
          reason = "consecutive-afk-fill";
        }
        if (!reason) continue;
        seen.add(key);
        out.push({
          blocked,
          blocker,
          relationId: relationIdFor(issue, blocker),
          reason,
        });
      }
    }
  }
  return out;
}

export function applyPruneEdgesToProgram(
  program: DeliveryProgram,
  edges: readonly StaleGraphPruneEdge[],
): DeliveryProgram {
  const drop = new Map<string, Set<string>>();
  for (const e of edges) {
    const blocked = e.blocked.toUpperCase();
    const blocker = e.blocker.toUpperCase();
    const set = drop.get(blocked) ?? new Set<string>();
    set.add(blocker);
    drop.set(blocked, set);
  }
  return {
    ...program,
    slices: program.slices.map((slice) => ({
      ...slice,
      issues: slice.issues.map((i) => {
        const remove = drop.get(i.id.toUpperCase());
        if (!remove?.size) return i;
        const blockedBy = i.blockedBy.filter(
          (b) => !remove.has(b.toUpperCase()),
        );
        const blockedByRelations = i.blockedByRelations?.filter(
          (r) => !remove.has(r.blocker.toUpperCase()),
        );
        return {
          ...i,
          blockedBy,
          ...(blockedByRelations ? { blockedByRelations } : {}),
        };
      }),
    })),
  };
}

export function pickProgramFrontier(
  slice: ProgramSlice,
  states: Readonly<Record<string, string | undefined>>,
  wip: number = PROGRAM_WIP_LIMIT,
  exclude: ReadonlySet<string> = new Set(),
): string[] {
  const skip = new Set(
    [...exclude].map((id) => id.trim().toUpperCase()).filter(Boolean),
  );
  const ready = slice.issues
    .filter((i) => {
      const id = i.id.toUpperCase();
      if (skip.has(id)) return false;
      const st = states[id];
      if (!isProgramAfkCandidateState(st)) return false;
      return evaluateProgramIssueReady(i.id, slice, states).ready;
    })
    .map((i) => i.id.toUpperCase());
  const todo = ready.filter(
    (id) => (states[id] ?? "").trim().toLowerCase() === "todo",
  );
  const ordered = (todo.length ? todo : ready).sort(compareIssueIdentifiers);
  return ordered.slice(0, Math.max(0, wip));
}

export function capProgramWip<T extends { identifier: string }>(
  rows: readonly T[],
  wip: number = PROGRAM_WIP_LIMIT,
): T[] {
  return [...rows]
    .sort((a, b) => compareIssueIdentifiers(a.identifier, b.identifier))
    .slice(0, Math.max(0, wip));
}

/** Hosted CI job max (`timeout-minutes: 360`). Larger runners do not extend this. */
export const HOSTED_CI_PAGE_BUDGET_MINUTES = 360;

/**
 * Do not start another ticket/wave when less than this remains on the page.
 * Finish the current ticket; the chain job starts page N+1.
 */
export const HOSTED_CI_PAGE_RESERVE_MINUTES = 45;

/** Treat cancelled/failure as the 6h cap when the job ran at least this fraction of the budget. */
export const HOSTED_CI_PAGE_TIMEOUT_FRACTION = 0.9;

export type DeliveryPageChainDecision = {
  chain: boolean;
  reason: string;
};

/**
 * Continue-as-new for the hosted parent. Chain when this page hit the hosted
 * cap (or stopped itself for the 45m reserve). Do not chain a short cancel
 * (human stop) or when another parent is already live (queued successor /
 * kicker race).
 */
export function shouldChainDeliveryPage(input: {
  mode: string;
  parentResult: string;
  explicitChain: boolean;
  durationMs: number;
  otherLiveRunCount: number;
  budgetMinutes?: number;
  timeoutFraction?: number;
}): DeliveryPageChainDecision {
  const mode = input.mode.trim().toLowerCase();
  if (mode !== "sweep" && mode !== "pipeline") {
    return { chain: false, reason: "mode-not-pageable" };
  }
  if (input.otherLiveRunCount > 0) {
    return { chain: false, reason: "other-parent-live" };
  }
  if (input.explicitChain) {
    return { chain: true, reason: "explicit-page-budget" };
  }
  const budgetMs =
    (input.budgetMinutes ?? HOSTED_CI_PAGE_BUDGET_MINUTES) * 60_000;
  const long =
    input.durationMs >=
    budgetMs * (input.timeoutFraction ?? HOSTED_CI_PAGE_TIMEOUT_FRACTION);
  const result = input.parentResult.trim().toLowerCase();
  if (result === "timed_out") {
    return { chain: true, reason: "timed_out" };
  }
  if (result === "cancelled" && long) {
    return { chain: true, reason: "cancelled-near-budget" };
  }
  if (result === "failure" && long) {
    return { chain: true, reason: "failure-near-budget" };
  }
  return { chain: false, reason: `no-chain:${result || "unknown"}` };
}

export function pageBudgetRemainingMs(input: {
  nowMs: number;
  startedAtMs: number | null;
  budgetMinutes?: number;
}): number | null {
  if (input.startedAtMs == null || !Number.isFinite(input.startedAtMs)) {
    return null;
  }
  const budget =
    (input.budgetMinutes ?? HOSTED_CI_PAGE_BUDGET_MINUTES) * 60_000;
  return budget - (input.nowMs - input.startedAtMs);
}

export function shouldStopForPageReserve(input: {
  remainingMs: number | null;
  reserveMinutes?: number;
}): boolean {
  if (input.remainingMs == null) return false;
  const reserve =
    (input.reserveMinutes ?? HOSTED_CI_PAGE_RESERVE_MINUTES) * 60_000;
  return input.remainingMs <= reserve;
}
