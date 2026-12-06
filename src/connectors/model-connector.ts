import {
  MODEL_PHASES,
  WORKER_PHASES,
  type AuthorAdapter,
  type ModelConnector,
  type ModelPhase,
  type WorkerAdapter,
  type WorkerPhase,
} from "../adapters/types.ts";

function validPhases(phases: readonly WorkerPhase[]): boolean {
  return (
    Array.isArray(phases) &&
    phases.length === new Set(phases).size &&
    phases.every((phase) => WORKER_PHASES.includes(phase))
  );
}

/**
 * Fail closed when one selected connector cannot perform every required
 * model-driven phase. The caller chooses the connector; this function never
 * substitutes another provider.
 */
export function requireModelConnector(
  connector: ModelConnector,
  required: readonly ModelPhase[] = MODEL_PHASES,
): ModelConnector {
  if (!connector || typeof connector.kind !== "string" || !connector.kind.trim()) {
    throw new Error("Model connector kind is required");
  }
  if (!validPhases(connector.phases)) {
    throw new Error(`Model connector ${connector.kind} declares invalid phases`);
  }
  const worker: WorkerAdapter = connector.worker;
  if (
    !worker ||
    typeof worker.start !== "function" ||
    typeof worker.join !== "function" ||
    typeof worker.contractFor !== "function"
  ) {
    throw new Error(`Model connector ${connector.kind} has no worker adapter`);
  }
  const author: AuthorAdapter | undefined = connector.author;
  if (
    author !== undefined &&
    (typeof author.kind !== "string" || typeof author.start !== "function")
  ) {
    throw new Error(`Model connector ${connector.kind} has an invalid author adapter`);
  }
  for (const phase of required) {
    if (phase === "author") {
      if (!author) {
        throw new Error(
          `Model connector ${connector.kind} cannot author acceptance; refusing fallback`,
        );
      }
      continue;
    }
    if (!connector.phases.includes(phase)) {
      throw new Error(
        `Model connector ${connector.kind} cannot run ${phase}; refusing fallback`,
      );
    }
  }
  return connector;
}

/** Expose only the phases the connector claimed, with no fallback. */
export function workerForPhases(
  connector: ModelConnector,
  required: readonly WorkerPhase[],
): WorkerAdapter {
  requireModelConnector(connector, required);
  return connector.worker;
}