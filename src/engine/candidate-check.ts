import type { AcceptanceCriterion } from "./packet.ts";

/**
 * A check that gates completion must be shown, before the change lands, to behave as the
 * criterion says it should on the app as it is now. A `pass` criterion covers behavior that
 * already exists, so its check must pass. A `fail` criterion covers new behavior, so its check
 * must fail, or it cannot tell the change from no change. This module is the one owner of that
 * rule. The engine's own land gate and any adapter that repairs inside a worker session call it.
 * It never produces acceptance proof.
 */
export type BaselineExpectation = "pass" | "fail";

/**
 * JSON the engine puts in the file named by `DELIVERY_LOOP_CANDIDATE_INPUT`. The command runs
 * from the client's own checkout, never from the candidate's tree, because the candidate is what
 * is being checked. `candidateDir` is an isolated checkout of `headSha` with no dependencies.
 */
export type CandidateCheckInput = {
  ticketId: string;
  criteriaRevision: string;
  repo: string;
  branch: string;
  headSha: string;
  trunkSha: string;
  candidateDir: string;
  criteria: { id: string; baseline: BaselineExpectation }[];
};

/** The last line of the command's stdout is one JSON object of this shape. */
export type CandidateCheckOutput =
  | { outcome: "checked"; results: { id: string; passed: boolean }[] }
  | { outcome: "skipped"; reason: string };

export type BaselineMismatch = {
  id: string;
  expected: BaselineExpectation;
  actual: BaselineExpectation;
  message: string;
};

export type BaselineVerdict =
  | { kind: "ok"; checked: string[] }
  | { kind: "skipped"; reason: string }
  | { kind: "mismatch"; mismatches: BaselineMismatch[] };

export function baselineCriteria(
  criteria: readonly AcceptanceCriterion[],
): { id: string; baseline: BaselineExpectation }[] {
  return criteria.flatMap((criterion) =>
    criterion.baseline ? [{ id: criterion.id, baseline: criterion.baseline }] : [],
  );
}

export function parseCandidateCheckOutput(stdout: string): CandidateCheckOutput {
  const line = stdout.split("\n").map((item) => item.trim()).filter(Boolean).at(-1) ?? "";
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("Candidate check must print one JSON object on its last line");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Candidate check output is not an object");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (record.outcome === "skipped" && keys === "outcome,reason") {
    if (typeof record.reason !== "string" || !record.reason.trim()) {
      throw new Error("A skipped candidate check must say why");
    }
    return { outcome: "skipped", reason: record.reason.trim().slice(0, 300) };
  }
  if (record.outcome === "checked" && keys === "outcome,results" && Array.isArray(record.results)) {
    const results = record.results.map((row) => {
      const item = row as Record<string, unknown> | null;
      if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.passed !== "boolean" ||
        Object.keys(item).sort().join(",") !== "id,passed") {
        throw new Error("Candidate check results must be { id, passed }");
      }
      return { id: item.id, passed: item.passed };
    });
    return { outcome: "checked", results };
  }
  throw new Error("Candidate check output must be { outcome: checked, results } or { outcome: skipped, reason }");
}

export function baselineMessage(id: string, expected: BaselineExpectation): string {
  return expected === "pass"
    ? `Criterion ${id} failed on the app as it is now, before this change. It covers behavior that already exists, so its check assumes something that is not true of the real data or UI. Fix the check, not the product.`
    : `Criterion ${id} passed on the app as it is now, before this change. It covers new behavior, so a check that passes without the change cannot detect it. Make it assert the new behavior.`;
}

/**
 * Compares what the command reported with what each criterion declared. A command that omits,
 * repeats or invents a criterion has not checked the candidate, so that is an error, not a pass.
 */
export function evaluateBaseline(
  criteria: readonly AcceptanceCriterion[],
  output: CandidateCheckOutput,
): BaselineVerdict {
  if (output.outcome === "skipped") return { kind: "skipped", reason: output.reason };
  const expected = new Map(baselineCriteria(criteria).map((row) => [row.id, row.baseline]));
  const seen = new Set<string>();
  for (const result of output.results) {
    if (!expected.has(result.id)) throw new Error(`Candidate check reported criterion ${result.id}, which declares no baseline`);
    if (seen.has(result.id)) throw new Error(`Candidate check reported criterion ${result.id} twice`);
    seen.add(result.id);
  }
  const missing = [...expected.keys()].filter((id) => !seen.has(id));
  if (missing.length > 0) throw new Error(`Candidate check did not report criterion ${missing.join(", ")}`);
  const mismatches: BaselineMismatch[] = [];
  for (const result of output.results) {
    const want = expected.get(result.id)!;
    const actual: BaselineExpectation = result.passed ? "pass" : "fail";
    if (actual !== want) mismatches.push({ id: result.id, expected: want, actual, message: baselineMessage(result.id, want) });
  }
  return mismatches.length > 0 ? { kind: "mismatch", mismatches } : { kind: "ok", checked: [...expected.keys()] };
}
