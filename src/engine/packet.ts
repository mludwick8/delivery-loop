import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { matchesJourneySpec } from "../../scripts/journey-proof.mjs";
import { isDurableRecordingUrl } from "../../scripts/recording-url.mjs";
import type { InvariantHeading } from "../schema/pack.ts";
import { Read } from "./read.ts";

export const VERDICTS = [
  "BUILDABLE",
  "NEEDS DIAGNOSIS",
  "NEEDS RESCOPE",
  "WRONG DIAGNOSIS",
  "ALREADY SHIPPED",
  "DUPLICATE",
] as const;

export type Verdict = (typeof VERDICTS)[number];

export type AcceptanceCriterion = {
  id: string;
  text: string;
  source: string;
  /** Stage ids this criterion applies to. Omitted means every stage. */
  stages?: string[];
  /** Repo names this criterion applies to. Omitted means every repo that stage landed. */
  repos?: string[];
  /**
   * Required behavior of this criterion's check before the change lands.
   * Omitted means the criterion is not part of the baseline comparison.
   */
  baseline?: "pass" | "fail";
  /**
   * What the check may do to the verified system. Omitted means `read`.
   */
  effects?: "read" | "write";
};

export type WorkOrder = {
  repos: string[];
  allowlist: string[];
  invariant: string;
  decision: string;
  symbols: string[];
  validation: string[];
  criteria: AcceptanceCriterion[];
  stop: string;
  connector?: string;
};

export type PriorRequest =
  | { kind: "none" }
  | { kind: "kept" }
  | { kind: "replaced"; identifier: string }
  | { kind: "ask" };

export type JourneyEvidence = "recorded" | "not-applicable" | "blocked";

/**
 * How the ground worker accounted for the ticket's named artifacts.
 * `inspected` means every required artifact was read or covered by one that was.
 */
export type ArtifactAccount =
  | { state: "inspected"; detail: string }
  | { state: "none"; detail: string }
  | { state: "blocked"; detail: string };

export type JourneyProof =
  | { kind: "recording"; url: string }
  | { kind: "route-test"; repo: string; path: string };

export type StructuredJourneyProof = { repo: string; path: string; sha: string };

/**
 * The worker record. Prose around it is not a field.
 * A missing optional field is null or empty. The runner does not infer it.
 */
export type Handoff = {
  verdict: Verdict;
  comment: string;
  ringJoin: string | null;
  priorRequest: PriorRequest | null;
  outsideGrant: "none" | "open" | null;
  evidence: "queried" | "not-applicable" | null;
  killedAlternatives: string[];
  journeyEvidence: JourneyEvidence | null;
  journeyProofs: JourneyProof[];
  /** Artifact coverage for this ticket's attachments and linked documents. */
  artifacts: ArtifactAccount | null;
  citedCommits: string[];
  harnessPacket: boolean;
  designSource: string | null;
  repos: string[];
  workOrder: WorkOrder | null;
};

const HANDOFF_KEYS = [
  "verdict",
  "comment",
  "ringJoin",
  "priorRequest",
  "outsideGrant",
  "evidence",
  "killedAlternatives",
  "journeyEvidence",
  "journeyProofs",
  "artifacts",
  "citedCommits",
  "harnessPacket",
  "designSource",
  "repos",
  "workOrder",
] as const;

const WORK_ORDER_KEYS = [
  "repos",
  "allowlist",
  "invariant",
  "decision",
  "symbols",
  "validation",
  "criteria",
  "stop",
  "connector",
] as const;

const TICKET_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const SHA = /^[0-9a-f]{7,40}$/i;

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function knownKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
  const names = value.map((item) => item.trim()).filter(Boolean);
  if (names.length !== value.length) return null;
  if (new Set(names).size !== names.length) return null;
  return names;
}

/** One JSON object, or one fenced JSON object. Prose around more than one fence is not a record. */
export function readJsonRecord(text: string): Record<string, unknown> | null {
  const value = jsonValue(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function jsonValue(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const fences = [...trimmed.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n```/g)];
  if (fences.length !== 1) return null;
  try {
    return JSON.parse((fences[0]?.[1] ?? "").trim());
  } catch {
    return null;
  }
}

/** First JSON object or array, even when later text follows a pretty-printed value. */
function firstJsonValue(text: string): unknown {
  const src = text.trimStart();
  if (!src.startsWith("{") && !src.startsWith("[")) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(src.slice(0, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function priorRequest(value: unknown): PriorRequest | null {
  const row = record(value);
  if (!row || !knownKeys(row, ["kind", "identifier"])) return null;
  const kind = row.kind;
  const identifier = typeof row.identifier === "string" ? row.identifier.trim() : "";
  if (kind === "replaced") return { kind: "replaced", identifier };
  if ((kind === "none" || kind === "kept" || kind === "ask") && !identifier) return { kind };
  return null;
}

function journeyProof(value: unknown): JourneyProof | null {
  const row = record(value);
  if (!row || !knownKeys(row, ["kind", "url", "repo", "path"])) return null;
  if (row.kind === "recording" && typeof row.url === "string" && isDurableRecordingUrl(row.url.trim())) {
    return { kind: "recording", url: row.url.trim() };
  }
  if (row.kind === "route-test" && typeof row.repo === "string" && typeof row.path === "string") {
    const repo = row.repo.trim();
    const path = row.path.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!repo || !path || path.split("/").includes("..")) return null;
    return { kind: "route-test", repo, path };
  }
  return null;
}

function workOrder(value: unknown): WorkOrder | null {
  const row = record(value);
  if (!row || !knownKeys(row, WORK_ORDER_KEYS)) return null;
  const repos = stringList(row.repos);
  const allowlist = stringList(row.allowlist);
  const symbols = stringList(row.symbols);
  const validation = stringList(row.validation);
  const invariant = typeof row.invariant === "string" ? row.invariant.trim() : "";
  const decision = typeof row.decision === "string" ? row.decision.trim() : "";
  const stop = typeof row.stop === "string" ? row.stop.trim() : "";
  const connector = typeof row.connector === "string" ? row.connector.trim() : "";
  if (!repos?.length || !allowlist || !symbols || !validation || !invariant || !decision || !stop) return null;
  if (!Array.isArray(row.criteria)) return null;
  const criteria: AcceptanceCriterion[] = [];
  const ids = new Set<string>();
  for (const item of row.criteria) {
    const criterion = record(item);
    if (!criterion || !knownKeys(criterion, ["id", "text", "source", "stages", "repos", "baseline", "effects"])) return null;
    const id = typeof criterion.id === "string" ? criterion.id.trim() : "";
    const text = typeof criterion.text === "string" ? criterion.text.trim() : "";
    const source = typeof criterion.source === "string" ? criterion.source.trim() : "";
    const key = id.toLowerCase();
    if (!id || !text || !source || ids.has(key)) return null;
    const next: AcceptanceCriterion = { id, text, source };
    if ("stages" in criterion) {
      const stages = stringList(criterion.stages);
      if (!stages) return null;
      if (stages.length) next.stages = stages;
    }
    if ("repos" in criterion) {
      const scope = stringList(criterion.repos);
      if (!scope) return null;
      if (scope.length) next.repos = scope;
    }
    if ("baseline" in criterion) {
      if (criterion.baseline !== "pass" && criterion.baseline !== "fail") return null;
      next.baseline = criterion.baseline;
    }
    if ("effects" in criterion) {
      if (criterion.effects !== "read" && criterion.effects !== "write") return null;
      next.effects = criterion.effects;
    }
    ids.add(key);
    criteria.push(next);
  }
  if (!criteria.length) return null;
  return {
    repos,
    allowlist,
    invariant,
    decision,
    symbols,
    validation,
    criteria,
    stop,
    ...(connector ? { connector } : {}),
  };
}

function handoffFromValue(value: unknown): Handoff | null {
  const row = record(value);
  if (!row || !knownKeys(row, HANDOFF_KEYS)) return null;
  const verdict = typeof row.verdict === "string" ? row.verdict.trim().toUpperCase() : "";
  if (!(VERDICTS as readonly string[]).includes(verdict)) return null;
  const comment = "comment" in row ? row.comment : "";
  if (typeof comment !== "string") return null;
  let ringJoin: string | null = null;
  if ("ringJoin" in row && row.ringJoin !== null) {
    if (typeof row.ringJoin !== "string") return null;
    const join = row.ringJoin.trim();
    if (join && join.toLowerCase() !== "none") {
      if (!TICKET_ID.test(join)) return null;
      ringJoin = join.toUpperCase();
    }
  }
  let prior: PriorRequest | null = null;
  if ("priorRequest" in row && row.priorRequest !== null) {
    prior = priorRequest(row.priorRequest);
    if (!prior) return null;
  }
  let outsideGrant: Handoff["outsideGrant"] = null;
  if ("outsideGrant" in row && row.outsideGrant !== null) {
    if (row.outsideGrant !== "none" && row.outsideGrant !== "open") return null;
    outsideGrant = row.outsideGrant;
  }
  let evidence: Handoff["evidence"] = null;
  if ("evidence" in row && row.evidence !== null) {
    if (row.evidence !== "queried" && row.evidence !== "not-applicable") return null;
    evidence = row.evidence;
  }
  const killed = "killedAlternatives" in row ? stringList(row.killedAlternatives) : [];
  if (!killed) return null;
  let journeyEvidence: JourneyEvidence | null = null;
  if ("journeyEvidence" in row && row.journeyEvidence !== null) {
    if (row.journeyEvidence !== "recorded" && row.journeyEvidence !== "not-applicable" && row.journeyEvidence !== "blocked") {
      return null;
    }
    journeyEvidence = row.journeyEvidence;
  }
  const proofs: JourneyProof[] = [];
  if ("journeyProofs" in row) {
    if (!Array.isArray(row.journeyProofs)) return null;
    for (const item of row.journeyProofs) {
      const proof = journeyProof(item);
      if (!proof) return null;
      proofs.push(proof);
    }
  }
  let artifacts: ArtifactAccount | null = null;
  if ("artifacts" in row && row.artifacts !== null) {
    const account = record(row.artifacts);
    if (!account || !knownKeys(account, ["state", "detail"])) return null;
    if (account.state !== "inspected" && account.state !== "none" && account.state !== "blocked") return null;
    if (typeof account.detail !== "string") return null;
    artifacts = { state: account.state, detail: account.detail.trim() };
  }
  const commits = "citedCommits" in row ? stringList(row.citedCommits) : [];
  if (!commits || commits.some((sha) => !SHA.test(sha))) return null;
  if ("harnessPacket" in row && typeof row.harnessPacket !== "boolean") return null;
  if ("designSource" in row && row.designSource !== null && typeof row.designSource !== "string") return null;
  const repos = "repos" in row ? stringList(row.repos) : [];
  if (!repos) return null;
  let order: WorkOrder | null = null;
  if ("workOrder" in row && row.workOrder !== null) {
    order = workOrder(row.workOrder);
    if (order && repos.length > 0 && repos.join("\0") !== order.repos.join("\0")) return null;
  }
  return {
    verdict: verdict as Verdict,
    comment: comment.trim(),
    ringJoin,
    priorRequest: prior,
    outsideGrant,
    evidence,
    killedAlternatives: killed,
    journeyEvidence,
    journeyProofs: proofs,
    artifacts,
    citedCommits: commits.map((sha) => sha.toLowerCase()),
    harnessPacket: row.harnessPacket === true,
    designSource: typeof row.designSource === "string" && row.designSource.trim() ? row.designSource.trim() : null,
    repos: order?.repos ?? repos,
    workOrder: order,
  };
}

/** Exactly one distinct handoff among direct, fenced, or one-line JSON values. */
export function readHandoff(text: string): Handoff | null {
  const found = new Map<string, Handoff>();
  const add = (value: unknown) => {
    const handoff = handoffFromValue(value);
    if (handoff) found.set(JSON.stringify(handoff), handoff);
  };
  add(jsonValue(text));
  // A worker may explain its reasoning around the one valid handoff object.
  // Accept exactly one distinct handoff among any fenced or one-line JSON
  // values; ambiguity stays a failed parse.
  for (const match of text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n```/g)) {
    try {
      add(JSON.parse((match[1] ?? "").trim()));
    } catch {
      /* not JSON */
    }
  }
  for (const line of text.split("\n")) add(jsonValue(line));
  return found.size === 1 ? [...found.values()][0]! : null;
}

export type HandoffDraft = Handoff;

/** A buildable handoff with the fixture work order. Tests patch the draft. */
export function handoffText(patch?: (draft: HandoffDraft) => void): string {
  const work: WorkOrder = {
    repos: ["api"],
    allowlist: ["api/src/pay.ts"],
    invariant: "charges-are-idempotent",
    decision: "Extend the charge handler.",
    symbols: ["api/src/pay.ts#charge"],
    validation: ["npm test"],
    criteria: [{ id: "single-charge", text: "Preserve one charge path.", source: "Issue description" }],
    stop: "One charge path remains.",
  };
  const draft: HandoffDraft = {
    verdict: "BUILDABLE",
    comment: "",
    ringJoin: null,
    priorRequest: { kind: "none" },
    outsideGrant: "none",
    evidence: "not-applicable",
    killedAlternatives: [],
    journeyEvidence: "not-applicable",
    journeyProofs: [],
    artifacts: null,
    citedCommits: [],
    harnessPacket: false,
    designSource: null,
    repos: ["api"],
    workOrder: work,
  };
  patch?.(draft);
  if (draft.workOrder) draft.repos = [...draft.workOrder.repos];
  return JSON.stringify(draft);
}

const ARTIFACTS_LINE = /\*\*Artifacts:\*\*[ \t]*(inspected|none|blocked)\b[ \t]*([^\n]*)/i;

/** Read a legacy prose artifact account. New handoffs use the typed `artifacts` field. */
export function parseArtifacts(text: string): ArtifactAccount | null {
  const match = text.match(ARTIFACTS_LINE);
  if (!match) return null;
  return {
    state: match[1].toLowerCase() as ArtifactAccount["state"],
    detail: match[2].trim(),
  };
}

/** Why a typed artifact account cannot proceed to build. */
export function artifactsBlockHandoff(
  handoff: Handoff,
  attachmentCount: number,
): "missing" | "contradicted" | null {
  if (!handoff.artifacts) return attachmentCount > 0 ? "missing" : null;
  if (handoff.artifacts.state === "none" && attachmentCount > 0) return "contradicted";
  return null;
}

/** Compatibility check for callers that still validate a prose ground handoff. */
export function artifactsBlockBuild(text: string, attachmentCount: number): "missing" | "contradicted" | null {
  const account = parseArtifacts(text);
  if (!account) return attachmentCount > 0 ? "missing" : null;
  if (account.state === "none" && attachmentCount > 0) return "contradicted";
  return null;
}

function handoffRepos(handoff: Handoff): string[] {
  return handoff.workOrder?.repos ?? handoff.repos;
}

/** Repo names on the handoff. A sentence is not a repo list. */
export function repoNames(text: string): string[] {
  return readHandoff(text) ? handoffRepos(readHandoff(text)!) : [];
}

function priorLabel(prior: PriorRequest | null): string {
  if (!prior) return "";
  if (prior.kind === "replaced") return `replaced ${prior.identifier}`.trim();
  return prior.kind;
}

function proofLabel(proof: JourneyProof): string {
  return proof.kind === "recording" ? proof.url : `${proof.repo}/${proof.path}`;
}

/** Human comment rendered from the object. The rendering is not read back. */
export function publishedHandoff(text: string): string {
  const handoff = readHandoff(text);
  if (!handoff) return text;
  const lines = [`**Verdict:** ${handoff.verdict}`];
  if (handoff.comment) lines.push("", handoff.comment);
  if (handoff.ringJoin) lines.push(`**RING join:** ${handoff.ringJoin}`);
  const prior = priorLabel(handoff.priorRequest);
  if (prior) lines.push(`**Prior request:** ${prior}`);
  if (handoff.outsideGrant) lines.push(`**Outside grant:** ${handoff.outsideGrant}`);
  if (handoff.evidence) lines.push(`**Evidence:** ${handoff.evidence}`);
  if (handoff.killedAlternatives.length) lines.push(`**Killed alternatives:** ${handoff.killedAlternatives.join("; ")}`);
  if (handoff.journeyEvidence) lines.push(`**Journey evidence:** ${handoff.journeyEvidence}`);
  for (const proof of handoff.journeyProofs) lines.push(`**Journey proof:** \`${proofLabel(proof)}\``);
  if (handoff.designSource) lines.push(`**Design source:** ${handoff.designSource}`);
  if (handoff.harnessPacket) lines.push("**Harness packet:** cited");
  const repos = handoffRepos(handoff);
  if (repos.length) lines.push(`**Repos:** ${repos.map((name) => `\`${name}\``).join(", ")}`);
  for (const sha of handoff.citedCommits) lines.push(`**Cited commit:** \`${sha}\``);
  const order = handoff.workOrder;
  if (order) {
    lines.push(
      `**Invariant:** \`${order.invariant}\``,
      `**Decision:** ${order.decision}`,
      `**Symbols:** ${order.symbols.map((name) => `\`${name}\``).join(", ")}`,
      `**Allowlist:** ${order.allowlist.map((name) => `\`${name}\``).join(", ")}`,
      `**Validation:** ${order.validation.map((name) => `\`${name}\``).join(", ")}`,
      `**Stop:** ${order.stop}`,
    );
    if (order.connector) lines.push(`**Connector:** \`${order.connector}\``);
    lines.push("", "## Acceptance criteria");
    for (const criterion of order.criteria) {
      const scope = [
        criterion.stages?.length ? `stages ${criterion.stages.join(", ")}` : "",
        criterion.repos?.length ? `repos ${criterion.repos.join(", ")}` : "",
      ].filter(Boolean).join("; ");
      lines.push(`- \`${criterion.id}\` ${criterion.text} (${criterion.source}${scope ? `; ${scope}` : ""})`);
    }
  }
  return lines.join("\n");
}

export function parseVerdict(text: string): Verdict | null {
  return readHandoff(text)?.verdict ?? null;
}

/** Another open ticket named as the owner of this incident. */
export function foreignRingJoin(text: string, identifier: string): string | null {
  const join = readHandoff(text)?.ringJoin ?? null;
  if (!join || join === identifier.trim().toUpperCase()) return null;
  return join;
}

/** A foreign RING join cancels this card. The named ticket stays the owner. */
export function verdictForGround(identifier: string, text: string): Verdict | null {
  if (foreignRingJoin(text, identifier)) return "DUPLICATE";
  return parseVerdict(text);
}

/** Plain text. An audit heading is removed by the install janitor. */
export function joinedEvidenceNote(identifier: string, title: string, body: string, handoff: string): string {
  return [`Evidence kept from ${identifier.trim()}.`, "", title.trim(), "", body.trim(), "", publishedHandoff(handoff).trim()].join("\n");
}

export function parseWorkOrder(text: string): WorkOrder | null {
  return readHandoff(text)?.workOrder ?? null;
}

/** The first text that contains a work order. A later note that is not a work order is not the matrix. */
export function acceptanceMatrixText(candidates: readonly string[]): string | null {
  for (const text of candidates) {
    if (text.trim() && parseWorkOrder(text)) return text;
  }
  return null;
}

export function parseOutsideGrant(text: string): "none" | "open" | null {
  return readHandoff(text)?.outsideGrant ?? null;
}

export function parsePriorRequest(text: string): PriorRequest | null {
  return readHandoff(text)?.priorRequest ?? null;
}

/**
 * Why a BUILDABLE handoff must not build.
 * A missing request, and `replaced` without a ticket id, stay in intake.
 */
export function priorRequestBlocksBuild(text: string): "missing" | "replaced" | null {
  const parsed = parsePriorRequest(text);
  if (!parsed) return "missing";
  if (parsed.kind === "replaced" && !TICKET_ID.test(parsed.identifier)) return "replaced";
  return null;
}

export function parseJourneyEvidence(text: string): JourneyEvidence | null {
  return readHandoff(text)?.journeyEvidence ?? null;
}

/** `recorded` and `blocked` both wait on real proof. `not-applicable` does not. */
export function journeyRequiresProof(text: string): boolean {
  const kind = journeyEvidenceIn(text);
  return kind === "recorded" || kind === "blocked";
}

/** Commit ids the handoff lists. A sentence is not a commit. */
export function citedCommitShas(text: string): string[] {
  return readHandoff(text)?.citedCommits ?? [];
}

/** The handoff says a live system was read. */
export function citesQuery(text: string): boolean {
  return readHandoff(text)?.evidence === "queried";
}

export const INTAKE_ANSWER_KIND = "intake-answer";

/**
 * A queried diagnosis is a finished answer. A missing read is an unfinished attempt.
 * The sweep uses that split so a disagreement does not start another worker.
 */
export function diagnosisSettled(text: string): boolean {
  const handoff = readHandoff(text);
  return handoff?.verdict === "NEEDS DIAGNOSIS" && handoff.evidence === "queried";
}

export function intakeAnswerBody(criteriaRevision: string): string {
  return JSON.stringify({ criteriaRevision, kind: "diagnosis-queried" });
}

export function intakeAnswerCurrent(body: string, criteriaRevision: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object") return false;
  const row = parsed as { criteriaRevision?: unknown; kind?: unknown };
  return row.criteriaRevision === criteriaRevision && row.kind === "diagnosis-queried";
}

/**
 * Why a BUILDABLE handoff that read a live system must not build.
 * A query with no killed alternative, or with `none` / `not-applicable`, stays in intake.
 */
export function investigationBlocksBuild(text: string): "unkilled" | null {
  const handoff = readHandoff(text);
  if (!handoff || handoff.evidence !== "queried") return null;
  if (handoff.killedAlternatives.length === 0) return "unkilled";
  if (handoff.killedAlternatives.some((line) => /^(?:none|not-applicable)\b/i.test(line) || !/probe:/i.test(line))) {
    return "unkilled";
  }
  return null;
}

/** Why a BUILDABLE handoff must not build. Null means the field allows a build. */
export function journeyEvidenceBlocksBuild(text: string): "missing" | null {
  if (!parseJourneyEvidence(text)) return "missing";
  return null;
}

function routeProofAllowed(proof: JourneyProof, journeySpec?: string): boolean {
  if (proof.kind === "recording") return true;
  if (!/(?:_test\.dart|\.test\.tsx?|\.spec\.tsx?|\.test\.js|\.spec\.js)$/.test(proof.path)) return false;
  return matchesJourneySpec(proof.path, journeySpec);
}

function proofsFromValue(value: unknown): JourneyProof[] | null {
  if (!Array.isArray(value)) return null;
  const proofs: JourneyProof[] = [];
  for (const item of value) {
    const proof = journeyProof(item);
    if (!proof) return null;
    proofs.push(proof);
  }
  return proofs;
}

/**
 * Journey command stdout. A JSON list of `{ repo, path, sha }` is the file proof.
 * Any other text is not that list.
 */
export function parseStructuredJourneyProof(text: string): StructuredJourneyProof[] | null {
  const value = jsonValue(text);
  if (!Array.isArray(value)) return null;
  const proofs: StructuredJourneyProof[] = [];
  for (const item of value) {
    const row = record(item);
    if (!row || Object.keys(row).sort().join(",") !== "path,repo,sha") return null;
    if (typeof row.repo !== "string" || typeof row.path !== "string" || typeof row.sha !== "string") return null;
    const repo = row.repo.trim();
    const path = row.path.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    const sha = row.sha.trim();
    if (!repo || !path || !sha || path.split("/").includes("..")) return null;
    proofs.push({ repo, path, sha });
  }
  return proofs;
}

/** Proofs named on a handoff or a JSON proof list. A sentence is not proof. */
export function parseJourneyProofs(text: string, journeySpec?: string): JourneyProof[] {
  const chunks = [text.trim(), ...text.split("\n").map((line) => line.trim())].filter(Boolean);
  const proofs: JourneyProof[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    const handoff = readHandoff(chunk);
    const listed = handoff ? handoff.journeyProofs : proofsFromValue(jsonValue(chunk));
    if (!listed) continue;
    for (const proof of listed) {
      if (!routeProofAllowed(proof, journeySpec)) continue;
      const key = proof.kind === "recording" ? proof.url : `${proof.repo}/${proof.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      proofs.push(proof);
    }
  }
  return proofs;
}

/**
 * Journey evidence in one text.
 * A ground and a receipt are joined before the proof check. Each part can
 * carry its own handoff, so the join is not one record. `recorded` and
 * `blocked` outrank `not-applicable`, so a later walk cannot be skipped by
 * an earlier skip, and a later skip cannot drop a walk already named.
 */
function journeyEvidenceIn(text: string): JourneyEvidence | null {
  const kinds: JourneyEvidence[] = [];
  const take = (kind: JourneyEvidence | null) => {
    if (kind) kinds.push(kind);
  };
  take(handoffFromValue(jsonValue(text))?.journeyEvidence ?? null);
  take(handoffFromValue(firstJsonValue(text))?.journeyEvidence ?? null);
  for (const line of text.split("\n")) {
    take(handoffFromValue(jsonValue(line))?.journeyEvidence ?? null);
  }
  for (const match of text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n```/g)) {
    take(readHandoff(match[1] ?? "")?.journeyEvidence ?? null);
  }
  if (kinds.includes("recorded")) return "recorded";
  if (kinds.includes("blocked")) return "blocked";
  if (kinds.includes("not-applicable")) return "not-applicable";
  return null;
}

/**
 * `recorded` and `blocked` are proven when the quality check passed on that
 * commit and every cited proof is real. A recording URL is in the build receipt.
 * A route test is on the commit and matches `journeySpec`. File presence or a
 * URL in the receipt is not proof when the quality check did not pass.
 */
export function journeyEvidenceProven(
  declared: string,
  receipt: string,
  fileOnCommit: (repo: string, path: string) => boolean,
  journeySpec?: string,
  qualityPassed = false,
): boolean {
  const evidence = journeyEvidenceIn(`${declared}\n${receipt}`);
  if (evidence === "not-applicable") return true;
  if (!qualityPassed) return false;
  if (evidence !== "recorded" && evidence !== "blocked") return false;
  const proofs = parseJourneyProofs(`${declared}\n${receipt}`, journeySpec);
  if (proofs.length === 0) return false;
  return proofs.every((proof) => {
    if (proof.kind === "recording") return receipt.includes(proof.url);
    return fileOnCommit(proof.repo, proof.path);
  });
}

/** Status to move to after a non-BUILDABLE verdict. Null stays in intake. */
export function parkStateForVerdict(input: {
  verdict: Verdict;
  text: string;
  priorComments: readonly string[];
  completeStatus: string;
  holdStatus?: string | null;
  trunkCommit?: boolean | null;
  journeyProven?: boolean | null;
}): string | null {
  const handoff = readHandoff(input.text);
  if (input.verdict === "WRONG DIAGNOSIS" || input.verdict === "DUPLICATE") return "Canceled";
  if (input.verdict === "NEEDS RESCOPE") {
    const cited = handoff?.harnessPacket === true || input.priorComments.some((comment) => readHandoff(comment)?.harnessPacket === true);
    return cited ? Read.required("status.hold", input.holdStatus).value : null;
  }
  if (input.verdict === "ALREADY SHIPPED") {
    if (!handoff) return null;
    if (handoff.outsideGrant === "open") return Read.required("status.hold", input.holdStatus).value;
    const journey = handoff.journeyEvidence;
    if (journey !== "not-applicable" && journey !== "recorded") return null;
    if (journey === "recorded" && input.journeyProven !== true) return null;
    if (handoffRepos(handoff).length === 0) return "Canceled";
    if (input.trunkCommit === true) return input.completeStatus;
    if (input.trunkCommit === false) return "Canceled";
    return null;
  }
  return null;
}

function headingSlug(heading: string): string {
  return heading
    .replace(/\{#[^}]+\}/g, "")
    .replace(/\([^)]*\)/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function headingMatches(markdown: string, id: string): boolean {
  const needle = id.trim().toLowerCase();
  if (!needle) return false;
  const slug = headingSlug(id);
  return markdown.split("\n").some((line) => {
    const heading = line.replace(/^#+\s*/, "").trim();
    if (!heading || heading === line.trim()) return false;
    const text = heading.toLowerCase();
    return text === needle || headingSlug(heading) === slug;
  });
}

/** `prefix/slug` against a heading file the install listed. */
export function resolveInvariantHeading(
  id: string,
  root: string,
  headings: InvariantHeading[] = [],
): string | null {
  const wanted = id.trim().toLowerCase();
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(wanted)) return null;
  for (const heading of headings) {
    if (!heading.prefix || !heading.file) continue;
    const file = join(root, heading.file);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    if (text.includes(`{#${wanted}}`)) return heading.file;
    for (const match of text.matchAll(/^#{1,4}\s+(.+)$/gm)) {
      if (`${heading.prefix}/${headingSlug(match[1])}`.toLowerCase() === wanted) {
        return heading.file;
      }
    }
  }
  return null;
}

export function invariantExists(
  markdown: string,
  id: string,
  root?: string,
  headings: InvariantHeading[] = [],
): boolean {
  if (headingMatches(markdown, id)) return true;
  if (root && resolveInvariantHeading(id, root, headings)) return true;
  return false;
}
