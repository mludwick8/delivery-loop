export const FAILURE_GATES = [
  "openapi-drift",
  "wire-shape",
  "codegen-drift",
  "ui-primitives",
  "device-proof",
  "design-compare",
] as const;

export const FAILURE_ADAPTERS = [
  "openapi-emit",
  "wire-shape-snapshot",
  "client-codegen",
  "design-catalog",
  "device-proof",
  "frame",
  "text",
  "packet",
  "primitives",
] as const;

export const FAILURE_REASON_CODES = [
  "claim-mismatch",
  "claim-missing",
  "source-unreadable",
  "emit-missing",
  "capture-missing",
  "capture-unpainted",
  "boot-failed",
  "sha-mismatch",
  "contract-drift",
] as const;

export type FailureGate = (typeof FAILURE_GATES)[number];
export type FailureAdapter = (typeof FAILURE_ADAPTERS)[number];
export type FailureReasonCode = (typeof FAILURE_REASON_CODES)[number];

export type QualityFailureTrace = {
  gate: FailureGate;
  adapter: FailureAdapter;
  reasonCode: FailureReasonCode;
  claim: string;
  expected: string;
  actual: string;
  sha: string;
  repo: string;
};

const TRACE_KEYS = ["gate", "adapter", "reasonCode", "claim", "expected", "actual", "sha", "repo"] as const;

function isGate(value: unknown): value is FailureGate {
  return typeof value === "string" && (FAILURE_GATES as readonly string[]).includes(value);
}

function isAdapter(value: unknown): value is FailureAdapter {
  return typeof value === "string" && (FAILURE_ADAPTERS as readonly string[]).includes(value);
}

function isReason(value: unknown): value is FailureReasonCode {
  return typeof value === "string" && (FAILURE_REASON_CODES as readonly string[]).includes(value);
}

export function readFailureTrace(raw: unknown): QualityFailureTrace[] {
  if (!Array.isArray(raw)) throw new Error("quality failure trace must be a JSON array");
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`quality failure trace[${index}] is not an object`);
    }
    const record = item as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== TRACE_KEYS.length || TRACE_KEYS.some((key) => !keys.includes(key))) {
      throw new Error(`quality failure trace[${index}] has unknown or missing keys`);
    }
    if (!isGate(record.gate) || !isAdapter(record.adapter) || !isReason(record.reasonCode)) {
      throw new Error(`quality failure trace[${index}] has an unknown enum`);
    }
    for (const key of ["claim", "expected", "actual", "sha", "repo"] as const) {
      if (typeof record[key] !== "string") throw new Error(`quality failure trace[${index}].${key} must be a string`);
    }
    return {
      gate: record.gate,
      adapter: record.adapter,
      reasonCode: record.reasonCode,
      claim: record.claim as string,
      expected: record.expected as string,
      actual: record.actual as string,
      sha: record.sha as string,
      repo: record.repo as string,
    };
  });
}

export function parseFailureTraceText(text: string): QualityFailureTrace[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("quality failure trace is empty");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("quality failure trace is not JSON");
  }
  return readFailureTrace(parsed);
}

export function writeFailureTrace(records: QualityFailureTrace[]): string {
  return `${JSON.stringify(readFailureTrace(records), null, 2)}\n`;
}

export function failureTrace(
  gate: FailureGate,
  adapter: FailureAdapter,
  reasonCode: FailureReasonCode,
  claim: string,
  expected: string,
  actual: string,
  sha: string,
  repo: string,
): QualityFailureTrace {
  return readFailureTrace([{ gate, adapter, reasonCode, claim, expected, actual, sha, repo }])[0]!;
}
