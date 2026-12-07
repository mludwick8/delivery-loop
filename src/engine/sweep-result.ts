/** One ticket row from the controller's final sweep report. */
export type SweepTicketResult = {
  identifier?: string;
  outcome?: string;
  detail?: string;
  reasonCode?: string;
};

export type SweepStatus = "completed" | "blocked" | "failed";

const RETRY_OUTCOMES = new Set([
  "worker-running",
  "skipped-lease",
  "quality-pending",
  "quality-unscheduled",
  "trunk-waiting",
  "journey-missing",
  "skipped-page",
  "land-blocked",
]);

const SUCCESS_OUTCOMES = new Set([
  "landed",
  "already-complete",
  "verdict",
  "skipped-graph",
]);

function resultRows(value: unknown): SweepTicketResult[] | null {
  if (!Array.isArray(value)) return null;
  const rows: SweepTicketResult[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (row.identifier !== undefined && typeof row.identifier !== "string") return null;
    if (row.outcome !== undefined && typeof row.outcome !== "string") return null;
    if (row.detail !== undefined && typeof row.detail !== "string") return null;
    if (row.reasonCode !== undefined && typeof row.reasonCode !== "string") return null;
    rows.push({
      ...(typeof row.identifier === "string" ? { identifier: row.identifier } : {}),
      ...(typeof row.outcome === "string" ? { outcome: row.outcome } : {}),
      ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
      ...(typeof row.reasonCode === "string" ? { reasonCode: row.reasonCode } : {}),
    });
  }
  return rows;
}

/** Parse the controller's final JSON array without trusting earlier log output. */
export function parseSweepResults(stdout: string): SweepTicketResult[] | null {
  const start = stdout.lastIndexOf("\n[\n");
  if (start < 0) return null;
  try {
    return resultRows(JSON.parse(stdout.slice(start + 1)));
  } catch {
    return null;
  }
}

/** A known remote run is resumable by the next sweep; an uncertain one is not. */
export function sweepNeedsAnotherPass(results: readonly SweepTicketResult[] | null): boolean {
  return (
    Array.isArray(results) &&
    results.some((result) => RETRY_OUTCOMES.has(result.outcome ?? ""))
  );
}

export function sweepStatus(results: readonly SweepTicketResult[] | null): SweepStatus {
  if (!Array.isArray(results)) return "failed";
  if (results.length === 0) return "completed";
  if (results.some((result) => RETRY_OUTCOMES.has(result.outcome ?? ""))) {
    return "blocked";
  }
  if (
    results.some(
      (result) =>
        result.outcome === "blocked" ||
        result.outcome === "worker-uncertain" ||
        result.outcome === "worker-failed" ||
        result.outcome === "policy-error",
    )
  ) {
    return "blocked";
  }
  return results.every((result) => SUCCESS_OUTCOMES.has(result.outcome ?? ""))
    ? "completed"
    : "failed";
}
