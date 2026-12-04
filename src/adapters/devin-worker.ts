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
import { DELIVERY_LEASE_TTL_MS } from "../engine/linear-harness-policy.ts";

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
  maxAcu?: number;
  maxRuntimeMs: number;
  /** Opaque client digest of the exact accepted requirements used by this operation. */
  acceptanceDigest?: string;
};

export type DevinFinalization = {
  prompt: string;
  schema: Record<string, unknown>;
};

export type DevinFinalizeInput = {
  operationId: string;
  binding: Binding;
  session: DevinSession;
};

type FinalizeOption = DevinFinalization | ((input: DevinFinalizeInput) => DevinFinalization | Promise<DevinFinalization>);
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
      (row.maxAcu !== undefined && (typeof row.maxAcu !== "number" || !Number.isSafeInteger(row.maxAcu) || row.maxAcu <= 0)) ||
      typeof row.maxRuntimeMs !== "number" || !Number.isSafeInteger(row.maxRuntimeMs) || row.maxRuntimeMs <= 0 ||
      (row.acceptanceDigest !== undefined && (typeof row.acceptanceDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.acceptanceDigest))) ||
      !["ground", "build", "owner-heal", "repair"].includes(String(row.phase))) {
    throw new Error("Invalid Devin operation binding");
  }
  return { repoUrl: row.repoUrl, baseRef: row.baseRef, baseSha: row.baseSha,
    revision: row.revision, identifier: row.identifier, actor: row.actor, deadline: row.deadline,
    profileId: row.profileId, providerRepo: row.providerRepo, ...(row.maxAcu === undefined ? {} : { maxAcu: row.maxAcu }), maxRuntimeMs: row.maxRuntimeMs,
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

function finalization(value: unknown): DevinFinalization {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Devin finalization request");
  const row = value as Record<string, unknown>;
  if (typeof row.prompt !== "string" || !row.prompt.trim() || Buffer.byteLength(row.prompt) > 64 * 1024 ||
      !row.schema || typeof row.schema !== "object" || Array.isArray(row.schema)) {
    throw new Error("Invalid Devin finalization request");
  }
  let schemaBytes: number;
  try { schemaBytes = Buffer.byteLength(JSON.stringify(row.schema)); } catch { throw new Error("Invalid Devin finalization request"); }
  if (schemaBytes > 64 * 1024) throw new Error("Invalid Devin finalization request");
  return { prompt: row.prompt, schema: row.schema as Record<string, unknown> };
}

function runnerFor(turns: TurnsOption): DevinTurnRunner {
  if (typeof turns === "function") return turns;
  if (turns && typeof turns === "object" && typeof turns.run === "function") return turns.run.bind(turns);
  throw new Error("Devin worker requires a native turn runner");
}

/** Transport adapter. The client owns admission and independent result validation. */
export function devinWorker(options: {
  api: ReturnType<typeof devinApi>;
  journal: ReturnType<typeof workerJournal>;
  prepare(input: WorkerStart, operationId: string): Promise<{ request: DevinCreateRequest; binding: Binding }>;
  accept(input: { operationId: string; binding: Binding; session: DevinSession }): Promise<WorkerResult>;
  /** Read-only revalidation of the original candidate, current policy and proof before reuse. */
  recoverAccepted?(input: { operationId: string; binding: Binding; session: DevinSession; receipt: WorkerReceipt }): Promise<WorkerResult>;
  /** Native ACP turn transport used to obtain explicit end_turn finality. */
  turns: TurnsOption;
  /** Finalization prompt and JSON Schema. A function may derive them from the bound operation. */
  finalize: FinalizeOption;
  maxRuntimeMs: number;
  nowMs?: () => number;
  newId?: () => string;
}): WorkerAdapter {
  if (!Number.isSafeInteger(options.maxRuntimeMs) || options.maxRuntimeMs <= 0 || options.maxRuntimeMs > DELIVERY_LEASE_TTL_MS) {
    throw new Error("Devin worker runtime must fit within the delivery lease");
  }
  const runTurn = runnerFor(options.turns);
  const staticFinalization = typeof options.finalize === "function"
    ? null
    : finalization(options.finalize);
  const nowMs = options.nowMs ?? Date.now;
  const finalizeFor = async (input: DevinFinalizeInput): Promise<DevinFinalization> => {
    if (staticFinalization) return staticFinalization;
    if (typeof options.finalize !== "function") throw new Error("Devin worker requires a finalization request");
    return finalization(await options.finalize(input));
  };

  const finalizeSession = async (input: {
    operationId: string;
    binding: Binding;
    operationBinding: string;
    session: DevinSession;
    allowNew: boolean;
  }): Promise<{ ok: true; session: DevinSession } | { ok: false; result: WorkerResult }> => {
    const { operationId, binding, operationBinding, session, allowNew } = input;
    const id = `${operationId}-final`;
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
    // Reuse is independent of the current REST projection and of a dynamic
    // finalize callback. The immutable stored output is the authority.
    if (existing?.state === "bound") return storedSession(existing);
    if (existing?.state === "unknown") {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin finalization outcome is unknown; reconcile the session" } };
    }
    if (!allowNew) {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: "Devin accepted finalization is missing; reconcile the session" } };
    }
    const prior = session.structuredOutput === null ? null : outputRecord(session.structuredOutput);
    const request = await finalizeFor({ operationId, binding, session });
    const fingerprint = createHash("sha256").update(canonicalJson({
      kind: "devin-finalization-v1",
      binding: operationBinding,
      session: session.id,
      output: prior,
      prompt: request.prompt,
      schema: request.schema,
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
        prompt: request.prompt,
        schema: request.schema,
        signal: AbortSignal.timeout(remaining),
      }), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (outcome.stopReason !== "end_turn") {
      return { ok: false, result: { status: "failed", failure: "uncertain", text: `Devin finalization stopped with ${outcome.stopReason}` } };
    }
    const finalized = outputRecord(outcome.output);
    // Persist the final turn's own output before acceptance. A restart uses this
    // exact handoff, even if the provider later changes its REST projection.
    options.journal.bindOutput(id, fingerprint, session.id, canonicalJson(finalized));
    return { ok: true, session: { ...session, structuredOutput: finalized } };
  };

  const finalizationState = (operationId: string): "missing" | "unknown" | "bound" => {
    try { return options.journal.lookup(`${operationId}-final`).state; }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
      throw error;
    }
  };

  return {
    kind: "devin",
    leaseScope: options.api.leaseScope,
    requiresAtomicLease: true,
    runnerPublishesCandidate: true,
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
      const acceptanceId = `${id}-accept`;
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
      const session = await options.api.get(saved.remoteId);
      if (session.childSessionIds === null || session.childSessionIds.length > 0) {
        return { status: "failed", failure: "uncertain", text: "Devin child-session scope is not confirmed" };
      }
      if (session.securityProfile?.selection !== "profile" || session.securityProfile.profileId !== binding.profileId) {
        return { status: "failed", failure: "uncertain", text: "Devin security profile binding is not confirmed" };
      }
      const active = session.status === "running" &&
        (session.detail === "finished" || session.detail === "waiting_for_user");
      const recoverable = canRecover &&
        (session.status === "exit" || (session.status === "suspended" && session.detail === "inactivity"));
      const finalization = finalizationState(id);
      let finalSession: DevinSession | undefined;
      if (finalization === "bound" && (!canRecover || active || recoverable)) {
        // A completed final turn remains usable even if the provider session
        // later exits or clears its REST projection. Accepted build receipts
        // keep their existing recovery states.
        const finalized = await finalizeSession({
          operationId: id,
          binding,
          operationBinding: saved.binding,
          session,
          allowNew: false,
        });
        if (!finalized.ok) return finalized.result;
        finalSession = finalized.session;
      } else if (finalization === "unknown") {
        return { status: "failed", failure: "uncertain", text: "Devin finalization outcome is unknown; reconcile the session" };
      } else if (active) {
        const finalized = await finalizeSession({
          operationId: id,
          binding,
          operationBinding: saved.binding,
          session,
          allowNew: true,
        });
        if (!finalized.ok) return finalized.result;
        finalSession = finalized.session;
      } else if (recoverable) {
        // Compatibility for an acceptance receipt written before native
        // finalization existed. Fresh completion never uses this path.
        finalSession = session;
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
          session: session.id, output: finalSession.structuredOutput })).digest("hex");
        const reserved = options.journal.reserve(acceptanceId, fingerprint, saved.binding);
        if (reserved.state === "bound") {
          const accepted = options.journal.lookup(acceptanceId);
          if (accepted.state !== "bound" || accepted.remoteId !== session.id || !accepted.receipt || !options.recoverAccepted) {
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
          options.journal.bind(acceptanceId, fingerprint, session.id, accepted);
          return accepted;
        }
        if (accepted.status === "failed" && accepted.failure === "terminal") {
          const text = truncateUtf8(accepted.text, WORKER_JOURNAL_MAX_TERMINAL_BYTES);
          options.journal.bindTerminal(acceptanceId, fingerprint, session.id, text);
          return text === accepted.text ? accepted : { ...accepted, text };
        }
        return { status: "failed", failure: "uncertain", text: "Devin candidate acceptance is not settled" };
      }
      if (["new", "claimed", "resuming", "running"].includes(session.status)) {
        // Running status details are provider progress hints, not completion
        // authority. A missing or unfamiliar detail must not fail the lease.
        return { status: "running", text: "" };
      }
      return { status: "failed", failure: "uncertain", text: "Devin session needs reconciliation" };
    },
  };
}