import { createHash, randomUUID } from "node:crypto";
import type { WorkerAdapter, WorkerResult, WorkerStart } from "./types.ts";
import { validateDevinCreate, type DevinCreateRequest, type DevinSession, type devinApi } from "./devin-api.ts";
import type { DevinTurnOutcome, DevinTurnRunner } from "./devin-sdk.ts";
import { canonicalJson } from "./ticket-revision.ts";
import {
  WORKER_JOURNAL_MAX_OUTPUT_BYTES,
  WORKER_JOURNAL_MAX_TERMINAL_BYTES,
  type WorkerReceipt,
  type workerJournal,
} from "./worker-journal.ts";
import { DELIVERY_LEASE_TTL_MS } from "../engine/policy.ts";

type Binding = {
  repoUrl: string;
  baseRef: string;
  baseSha: string;
  revision: string;
  identifier: string;
  phase: NonNullable<WorkerStart["phase"]>;
  actor: string;
  deadline: number;
  profileId: string;
  providerRepo: string;
  /** Repair only: runner-owned branch whose exact head is the base. */
  targetBranch?: string;
  maxAcu?: number;
  maxRuntimeMs: number;
  /** Opaque client digest of the exact accepted requirements used by this operation. */
  acceptanceDigest?: string;
};

export type DevinFinalization = {
  prompt: string;
};

export type DevinFinalizeInput = {
  operationId: string;
  binding: Binding;
  session: DevinSession;
};

type FinalizeOption = string | ((input: DevinFinalizeInput) => string | Promise<string>);
type TurnsOption = DevinTurnRunner | { run: DevinTurnRunner };

function bindingFor(value: unknown): Binding {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Devin operation binding");
  const row = value as Record<string, unknown>;
  if (typeof row.repoUrl !== "string" || !row.repoUrl || typeof row.baseRef !== "string" || !row.baseRef ||
      typeof row.baseSha !== "string" || !/^[a-f0-9]{40}$/.test(row.baseSha) ||
      typeof row.revision !== "string" || !row.revision || typeof row.identifier !== "string" || !row.identifier ||
      typeof row.actor !== "string" || !row.actor ||
      typeof row.deadline !== "number" || !Number.isSafeInteger(row.deadline) || row.deadline <= 0 ||
      typeof row.profileId !== "string" || !row.profileId || typeof row.providerRepo !== "string" || !row.providerRepo ||
      (row.targetBranch !== undefined && (typeof row.targetBranch !== "string" || !row.targetBranch || row.targetBranch.length > 256 || !/^[A-Za-z0-9._/-]+$/.test(row.targetBranch) || row.targetBranch.startsWith("-") || row.targetBranch.includes(".."))) ||
      (row.maxAcu !== undefined && (typeof row.maxAcu !== "number" || !Number.isSafeInteger(row.maxAcu) || row.maxAcu <= 0)) ||
      typeof row.maxRuntimeMs !== "number" || !Number.isSafeInteger(row.maxRuntimeMs) || row.maxRuntimeMs <= 0 ||
      (row.acceptanceDigest !== undefined && (typeof row.acceptanceDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.acceptanceDigest))) ||
      !["ground", "build", "owner-heal", "repair"].includes(String(row.phase))) {
    throw new Error("Invalid Devin operation binding");
  }
  return { repoUrl: row.repoUrl, baseRef: row.baseRef, baseSha: row.baseSha,
    revision: row.revision, identifier: row.identifier, actor: row.actor, deadline: row.deadline,
    profileId: row.profileId, providerRepo: row.providerRepo,
    ...(row.targetBranch === undefined ? {} : { targetBranch: row.targetBranch }),
    ...(row.maxAcu === undefined ? {} : { maxAcu: row.maxAcu }), maxRuntimeMs: row.maxRuntimeMs,
    ...(row.acceptanceDigest === undefined ? {} : { acceptanceDigest: row.acceptanceDigest }),
    phase: row.phase as Binding["phase"] };
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  if (low > 0 && low < text.length) {
    const last = text.charCodeAt(low - 1);
    const next = text.charCodeAt(low);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) low--;
  }
  return text.slice(0, low);
}

function outputRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Devin finalization output is not an object");
  let size: number;
  try { size = Buffer.byteLength(canonicalJson(value)); } catch { throw new Error("Devin finalization output is invalid"); }
  if (size > WORKER_JOURNAL_MAX_OUTPUT_BYTES) throw new Error("Devin finalization output is too large");
  return value as Record<string, unknown>;
}

function finalityPrompt(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 64 * 1024) {
    throw new Error("Invalid Devin finalization request");
  }
  return value;
}

function runnerFor(turns: TurnsOption): DevinTurnRunner {
  if (typeof turns === "function") return turns;
  if (turns && typeof turns === "object" && typeof turns.run === "function") return turns.run.bind(turns);
  throw new Error("Devin worker requires a native turn runner");
}

/**
 * A candidate the client verified and rejected for a repairable reason, with the
 * bounded instruction the session needs. The client never runs the repair; the
 * adapter owns the session conversation and the journal.
 */
export type CandidateRepair = {
  status: "failed";
  failure: "repair";
  text: string;
  repair: string;
};

type CandidateAcceptance = WorkerResult | CandidateRepair;

const REPAIR_MESSAGE_MAX_CHARS = 2083;

function repairMessage(value: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Devin repair instruction required");
  return [...value.trim()].slice(0, REPAIR_MESSAGE_MAX_CHARS).join("");
}

/** Transport adapter. The client owns admission and independent result validation. */
export function devinWorker(options: {
  api: ReturnType<typeof devinApi>;
  journal: ReturnType<typeof workerJournal>;
  prepare(input: WorkerStart, operationId: string): Promise<{ request: DevinCreateRequest; binding: Binding }>;
  accept(input: { operationId: string; binding: Binding; session: DevinSession }): Promise<CandidateAcceptance>;
  /** Read-only revalidation of the original candidate, current policy and proof before reuse. */
  recoverAccepted?(input: { operationId: string; binding: Binding; session: DevinSession; receipt: WorkerReceipt }): Promise<WorkerResult>;
  /** Native ACP turn transport used to obtain explicit end_turn finality. */
  turns: TurnsOption;
  /** Finality-only prompt. Its text and any required structured-output call are ignored. */
  finalize: FinalizeOption;
  maxRuntimeMs: number;
  /** Bounded repair turns for a rejected candidate. Zero keeps the terminal behaviour. */
  maxCandidateRepairs?: number;
  /** Client readiness check before a repair message is sent. */
  repairReady?: () => Promise<void>;
  nowMs?: () => number;
  newId?: () => string;
}): WorkerAdapter {
  if (!Number.isSafeInteger(options.maxRuntimeMs) || options.maxRuntimeMs <= 0 || options.maxRuntimeMs > DELIVERY_LEASE_TTL_MS) {
    throw new Error("Devin worker runtime must fit within the delivery lease");
  }
  const maxCandidateRepairs = options.maxCandidateRepairs ?? 0;
  if (!Number.isInteger(maxCandidateRepairs) || maxCandidateRepairs < 0 || maxCandidateRepairs > 3) {
    throw new Error("Devin candidate repair bound must be an integer from 0 to 3");
  }
  const boundRepairs = (operationId: string): number => {
    let count = 0;
    for (let attempt = 1; attempt <= maxCandidateRepairs; attempt++) {
      let entry;
      try { entry = options.journal.lookup(`${operationId}-repair-${attempt}`); }
      catch { break; }
      if (entry.state !== "bound") break;
      count = attempt;
    }
    return count;
  };
  const runTurn = runnerFor(options.turns);
  const staticPrompt = typeof options.finalize === "function"
    ? null
    : finalityPrompt(options.finalize);
  const nowMs = options.nowMs ?? Date.now;
  const promptFor = async (input: DevinFinalizeInput): Promise<string> => {
    if (staticPrompt !== null) return staticPrompt;
    if (typeof options.finalize !== "function") throw new Error("Devin worker requires a finality prompt");
    return finalityPrompt(await options.finalize(input));
  };

  const finalityId = (operationId: string) => `${operationId}-final2`;
  const legacyFinalityId = (operationId: string) => `${operationId}-final`;

  const finalizeSession = async (input: {
    operationId: string;
    binding: Binding;
    operationBinding: string;
    session: DevinSession;
    allowNew: boolean;
  }): Promise<{ ok: true; session: DevinSession } | { ok: false; result: WorkerResult }> => {
    const { operationId, binding, operationBinding, session, allowNew } = input;
    const id = finalityId(operationId);
    const storedSession = (saved: { remoteId: string; binding?: string; output?: string }) => {
      if (saved.remoteId !== session.id || saved.binding !== operationBinding || saved.output === undefined) {
        return { ok: false as const, result: { status: "failed" as const, failure: "uncertain" as const,
          text: "Devin finalization does not match this session; reconcile it" } };
      }
      let output: unknown;
      try { output = JSON.parse(saved.output); } catch { throw new Error("Invalid Devin finalization journal output"); }
      return { ok: true as const, session: { ...session, structuredOutput: outputRecord(output) } };
    };
    let existing;
    try { existing = options.journal.lookup(id); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    // The journal is authoritative after finality, even if the provider later
    // removes the session or its REST structured-output projection.
    if (existing?.state === "bound") return storedSession(existing);
    if (existing?.state === "unknown") {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin finalization outcome is unknown; reconcile the session" } };
    }
    if (!allowNew) {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin accepted finalization is missing; reconcile the session" } };
    }

    let handoff: Record<string, unknown>;
    try {
      // This snapshot is the handoff. The finality turn cannot replace it.
      handoff = outputRecord(session.structuredOutput);
    } catch {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin work output is missing or invalid; reconcile the session" } };
    }
    const prompt = await promptFor({ operationId, binding, session });
    const fingerprint = createHash("sha256").update(canonicalJson({
      kind: "devin-finalization-v2",
      binding: operationBinding,
      session: session.id,
      handoff,
      prompt,
    })).digest("hex");
    const reservation = options.journal.reserve(id, fingerprint, operationBinding);
    if (reservation.state === "unknown") {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin finalization outcome is unknown; reconcile the session" } };
    }
    if (reservation.state === "bound") {
      const saved = options.journal.lookup(id);
      if (saved.state !== "bound") return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin finalization requires reconciliation" } };
      return storedSession(saved);
    }
    if (nowMs() >= binding.deadline) {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin finalization exceeded its deadline; reconcile the session" } };
    }
    const remaining = binding.deadline - nowMs();
    if (remaining <= 0) {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin finalization exceeded its deadline; reconcile the session" } };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Devin finalization turn timed out")), remaining);
    });
    let outcome: DevinTurnOutcome;
    try {
      outcome = await Promise.race([runTurn({
        sessionId: session.id,
        prompt,
        signal: AbortSignal.timeout(remaining),
      }), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (outcome.stopReason !== "end_turn") {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: `Devin finalization stopped with ${outcome.stopReason}` } };
    }
    // Journal the pre-finality snapshot only after the native turn ends. The
    // final message and any required structured-output call are irrelevant.
    options.journal.bindOutput(id, fingerprint, session.id, canonicalJson(handoff));
    return { ok: true, session: { ...session, structuredOutput: handoff } };
  };

  const finalizationState = (operationId: string): "missing" | "legacy" | "unknown" | "bound" => {
    try {
      return options.journal.lookup(finalityId(operationId)).state;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    try {
      options.journal.lookup(legacyFinalityId(operationId));
      // The pre-snapshot protocol journaled the finality turn's own output.
      // It cannot prove the handoff was captured before finality, so an
      // upgrade must reconcile it rather than silently reusing it.
      return "legacy";
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
      throw error;
    }
  };

  const repairStarted = (operationId: string): boolean => {
    try {
      return options.journal.lookup(`${operationId}-started`).state === "bound";
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  };

  const markRepairStarted = (operationId: string, operationBinding: string, sessionId: string): void => {
    const id = `${operationId}-started`;
    const fingerprint = createHash("sha256").update(canonicalJson({
      kind: "devin-repair-started", binding: operationBinding, session: sessionId,
    })).digest("hex");
    options.journal.reserve(id, fingerprint, operationBinding);
    if (!repairStarted(operationId)) options.journal.bind(id, fingerprint, sessionId);
  };

  const finalizedOutput = (operationId: string): string | null => {
    try {
      const saved = options.journal.lookup(finalityId(operationId));
      return saved.state === "bound" && saved.output !== undefined ? saved.output : null;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  };

  return {
    kind: "devin",
    contractFor: () => ({
      lease: "atomic",
      publication: "runner",
      scope: options.api.leaseScope,
    }),
    async start(input) {
      if (!input.onDispatch) throw new Error("Devin worker requires a durable dispatch lease");
      const id = (options.newId ?? randomUUID)();
      if (!/^[A-Za-z0-9_-]{1,93}$/.test(id)) throw new Error("Invalid Devin operation ID");
      const prepared = await options.prepare(input, id);
      const binding = bindingFor(prepared.binding);
      if (binding.deadline <= nowMs() || binding.deadline - nowMs() > options.maxRuntimeMs) {
        throw new Error("Devin operation deadline is outside the configured budget");
      }
      if (binding.repoUrl !== input.repoUrl || binding.baseRef !== input.baseRef || binding.phase !== input.phase ||
          binding.revision !== input.criteriaRevision || binding.identifier !== input.identifier ||
          binding.profileId !== prepared.request.profileId || binding.providerRepo !== prepared.request.repo ||
          binding.maxAcu !== prepared.request.maxAcu || binding.maxRuntimeMs !== options.maxRuntimeMs) {
        throw new Error("Devin worker binding does not match the request");
      }
      // Deterministic request and journal-shape errors must happen before the
      // durable lease is written; otherwise a failed create leaves a lease with
      // no corresponding local reservation to reconcile.
      validateDevinCreate(prepared.request);
      const operationBinding = JSON.stringify(binding);
      if (Buffer.byteLength(operationBinding) > 4096) throw new Error("Invalid Devin operation binding");
      await input.onDispatch(id);
      await options.api.createOnce(prepared.request, { id, binding: operationBinding, journal: options.journal });
      return { runId: id };
    },
    async join(id, context) {
      const saved = options.journal.lookup(id);
      if (saved.state !== "bound" || !saved.binding) return { status: "failed", failure: "uncertain", text: "Devin dispatch is not reconciled" };
      let raw: unknown;
      try { raw = JSON.parse(saved.binding); } catch { throw new Error("Invalid Devin operation binding"); }
      const binding = bindingFor(raw);
      if (!context || context.criteriaRevision !== binding.revision || context.identifier !== binding.identifier) {
        return { status: "failed", failure: "uncertain", text: "Devin operation belongs to different requirements" };
      }
      if (binding.maxRuntimeMs !== options.maxRuntimeMs) {
        return { status: "failed", failure: "uncertain", text: "Devin operation budget changed; reconcile the session" };
      }
      // A repair message starts a new candidate generation. Its finality and
      // acceptance are journaled separately, so a previous completion is never
      // mistaken for the repaired output.
      const repairs = boundRepairs(id);
      const generation = repairs === 0 ? id : `${id}-repair-${repairs}`;
      const acceptanceId = `${generation}-accept`;
      let prior;
      if (binding.phase !== "ground") {
        try { prior = options.journal.lookup(acceptanceId); }
        catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
      }
      if (prior?.state === "bound" && prior.terminal !== undefined) {
        if (prior.remoteId !== saved.remoteId || prior.binding !== saved.binding) {
          return { status: "failed", failure: "uncertain", text: "Devin terminal result belongs to another operation" };
        }
        return { status: "failed", failure: "terminal", text: prior.terminal };
      }
      const canRecover = prior?.state === "bound" && Boolean(prior.receipt) && Boolean(options.recoverAccepted);
      if (nowMs() >= binding.deadline && !canRecover) {
        return { status: "failed", failure: "uncertain", text: "Devin operation deadline expired; reconcile the session" };
      }
      const finalization = finalizationState(generation);
      if (finalization === "legacy") {
        return { status: "failed", failure: "uncertain", text: "Devin legacy finalization requires reconciliation" };
      }
      if (finalization === "unknown") {
        return { status: "failed", failure: "uncertain", text: "Devin finalization outcome is unknown; reconcile the session" };
      }
      if (finalization === "missing" && canRecover) {
        // Pre-finality acceptance receipts are not evidence of a completed
        // handoff. They require human reconciliation.
        return { status: "failed", failure: "uncertain", text: "Devin candidate acceptance lacks required finality; reconcile the session" };
      }
      let finalSession: DevinSession | undefined;
      if (finalization === "bound") {
        // The finalization journal already proved this binding. Reuse its
        // handoff without another provider read or finality turn.
        const finalized = await finalizeSession({
          operationId: generation,
          binding,
          operationBinding: saved.binding,
          session: {
            id: saved.remoteId,
            status: "exit",
            detail: null,
            mode: null,
            structuredOutput: null,
            acusConsumed: 0,
            childSessionIds: [],
            securityProfile: { selection: "profile", profileId: binding.profileId },
          },
          allowNew: false,
        });
        if (!finalized.ok) return finalized.result;
        finalSession = finalized.session;
      } else {
        const session = await options.api.get(saved.remoteId);
        if (session.childSessionIds === null || session.childSessionIds.length > 0) {
          return { status: "failed", failure: "uncertain", text: "Devin child-session scope is not confirmed" };
        }
        if (session.securityProfile?.selection !== "profile" || session.securityProfile.profileId !== binding.profileId) {
          return { status: "failed", failure: "uncertain", text: "Devin security profile binding is not confirmed" };
        }
        const active = session.status === "running" &&
          (session.detail === "finished" || session.detail === "waiting_for_user");
        // A finished session can sleep before the runner observes its
        // completion. Its structured output is still the pre-finality
        // snapshot; the finality turn resumes the session and proves end_turn.
        const completedWhileInactive =
          session.status === "suspended" &&
          session.detail === "inactivity" &&
          session.structuredOutput !== null;
        if (active || completedWhileInactive) {
          if (repairs > 0) {
            // A queued message can leave the session reporting its previous
            // completion. Only a changed structured output is a new candidate.
            const previous = finalizedOutput(repairs === 1 ? id : `${id}-repair-${repairs - 1}`);
            const current = session.structuredOutput === null ? null : canonicalJson(session.structuredOutput);
            if (previous !== null && current === previous) {
              if (repairStarted(generation)) {
                return { status: "failed", failure: "terminal",
                  text: "Devin repair finished without changing its structured output" };
              }
              return { status: "running", text: "" };
            }
          }
          const finalized = await finalizeSession({
            operationId: generation,
            binding,
            operationBinding: saved.binding,
            session,
            allowNew: true,
          });
          if (!finalized.ok) return finalized.result;
          finalSession = finalized.session;
        } else {
          if (repairs > 0) markRepairStarted(generation, saved.binding, session.id);
          if (["new", "claimed", "resuming", "running"].includes(session.status)) {
            // Running status details are provider progress hints, not completion
            // authority. A missing or unfamiliar detail must not fail the lease.
            return { status: "running", text: "" };
          }
          return { status: "failed", failure: "uncertain", text: "Devin session needs reconciliation" };
        }
      }
      if (finalSession) {
        // A provider completion is only a handoff. The client must validate identity and candidate independently.
        if (binding.phase === "ground") {
          const accepted = await options.accept({ operationId: id, binding, session: finalSession });
          if (accepted.status === "failed" && accepted.failure === "terminal") return accepted;
          if (accepted.status === "running") {
            return { status: "failed", failure: "uncertain", text: "Devin grounding acceptance is not settled" };
          }
          return nowMs() < binding.deadline ? accepted
            : { status: "failed", failure: "uncertain", text: "Devin grounding exceeded its deadline; reconcile the session" };
        }
        const fingerprint = createHash("sha256").update(canonicalJson({ binding: saved.binding,
          session: finalSession.id, output: finalSession.structuredOutput })).digest("hex");
        const reserved = options.journal.reserve(acceptanceId, fingerprint, saved.binding);
        if (reserved.state === "bound") {
          const accepted = options.journal.lookup(acceptanceId);
          if (accepted.state !== "bound" || accepted.remoteId !== finalSession.id || !accepted.receipt || !options.recoverAccepted) {
            return { status: "failed", failure: "uncertain", text: "Devin candidate acceptance requires reconciliation" };
          }
          const recovered = await options.recoverAccepted({ operationId: id, binding, session: finalSession, receipt: accepted.receipt });
          if (!options.journal.matchesReceipt(accepted.receipt, recovered)) {
            return { status: "failed", failure: "uncertain", text: "Devin candidate receipt no longer matches" };
          }
          return recovered;
        }
        if (reserved.state === "unknown") {
          return { status: "failed", failure: "uncertain", text: "Devin candidate acceptance requires reconciliation" };
        }
        if (nowMs() >= binding.deadline) {
          return { status: "failed", failure: "uncertain", text: "Devin operation deadline expired; reconcile the session" };
        }
        const accepted = await options.accept({ operationId: id, binding, session: finalSession });
        if (accepted.status === "finished") {
          if (nowMs() >= binding.deadline) {
            return { status: "failed", failure: "uncertain", text: "Devin candidate exceeded its deadline; reconcile the session" };
          }
          options.journal.bind(acceptanceId, fingerprint, finalSession.id, accepted);
          return accepted;
        }
        if (accepted.status === "failed" && accepted.failure === "repair") {
          const attempt = repairs + 1;
          if (attempt > maxCandidateRepairs) {
            const text = truncateUtf8(accepted.text, WORKER_JOURNAL_MAX_TERMINAL_BYTES);
            options.journal.bindTerminal(acceptanceId, fingerprint, finalSession.id, text);
            return { status: "failed", failure: "terminal", text };
          }
          await options.api.sendRepairOnce({
            operationId: id,
            binding: saved.binding,
            message: repairMessage(accepted.repair),
            attempt,
            maxAttempts: maxCandidateRepairs,
            journal: options.journal,
            assertReady: options.repairReady ?? (async () => {}),
          });
          return { status: "running", text: "" };
        }
        if (accepted.status === "failed" && accepted.failure === "terminal") {
          const text = truncateUtf8(accepted.text, WORKER_JOURNAL_MAX_TERMINAL_BYTES);
          options.journal.bindTerminal(acceptanceId, fingerprint, finalSession.id, text);
          return text === accepted.text ? accepted : { ...accepted, text };
        }
        return { status: "failed", failure: "uncertain", text: "Devin candidate acceptance is not settled" };
      }
      return { status: "failed", failure: "uncertain", text: "Devin session needs reconciliation" };
    },
  };
}