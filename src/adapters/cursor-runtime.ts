/** Statuses worth one recreate. A capacity refusal is not one of them. */
const RETRIABLE_AGENT_RUN_STATUSES = new Set([
  "error",
  "cancelled",
  "startup_error",
]);

/**
 * Cursor refused to start an agent because the account spend limit, included
 * usage, or prepaid balance is exhausted. Retrying the same key cannot succeed.
 * A rate limit, an authentication failure, and a network failure stay false.
 */
export function isAgentCapacityRefusal(
  notes: string | null | undefined,
): boolean {
  const n = (notes ?? "").toLowerCase();
  return (
    n.includes("usage_limit_exceeded") ||
    n.includes("usage-based pricing") ||
    n.includes("on-demand usage") ||
    n.includes("hard limit") ||
    n.includes("spend limit") ||
    n.includes("prepaid balance")
  );
}

export function shouldRetryAgentRun(input: {
  status: string;
  notes?: string | null;
}): boolean {
  if (isAgentCapacityRefusal(input.notes)) return false;
  return RETRIABLE_AGENT_RUN_STATUSES.has(input.status);
}

/**
 * Primary key, then one fallback. Blanks and duplicates drop out so a missing
 * fallback is a one-key list and a copied primary cannot switch to itself.
 */
export function orderedCursorApiKeys(
  primary: string | null | undefined,
  fallback: string | null | undefined,
): string[] {
  const keys: string[] = [];
  for (const raw of [primary, fallback]) {
    const key = (raw ?? "").trim();
    if (!key || keys.includes(key)) continue;
    keys.push(key);
  }
  return keys;
}
/**
 * Cursor sweep and dispatch model. Medium effort, standard 256k context.
 * Fast stays off: it bills at twice the standard token rate.
 */
export const HARNESS_AGENT_MODEL = {
  id: "grok-4.7",
  params: [
    { id: "context", value: "256k" },
    { id: "reasoning_effort", value: "medium" },
    { id: "fast", value: "false" },
  ],
} as const;
