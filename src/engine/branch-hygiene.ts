/** How long an untouched worker branch stays before it is stale. */
export const STALE_BRANCH_DAYS = 14;

export type BranchPull = {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  updatedAt: string;
  closedAt: string | null;
};

export type BranchRecord = {
  name: string;
  protected: boolean;
  isDefault: boolean;
  pull: BranchPull | null;
  tipAt: string | null;
};

export type BranchAction =
  | { action: "keep"; reason: string }
  | { action: "delete"; reason: string }
  | { action: "close-and-delete"; reason: string; number: number };

function isCursorBranch(name: string): boolean {
  return name.startsWith("cursor/");
}

function epoch(iso: string | null): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/**
 * One decision for a remote branch.
 * The default branch and a protected branch stay.
 * A merged pull request's head is deleted.
 * A worker branch with no open work is deleted after it has been quiet for staleDays.
 * Any other name stays. Close and delete are separate actions.
 */
export function classifyBranch(
  branch: BranchRecord,
  nowMs: number,
  staleDays: number,
): BranchAction {
  if (branch.isDefault) return { action: "keep", reason: "default branch" };
  if (branch.protected) return { action: "keep", reason: "protected" };
  const cutoff = nowMs - staleDays * 86_400_000;
  const pull = branch.pull;
  if (pull?.state === "open") {
    if (!isCursorBranch(branch.name)) return { action: "keep", reason: "open pull request" };
    const updated = epoch(pull.updatedAt);
    if (updated === null) return { action: "keep", reason: "open pull request date unreadable" };
    if (updated > cutoff) return { action: "keep", reason: "open cursor pull request is active" };
    return {
      action: "close-and-delete",
      reason: "stale open cursor pull request",
      number: pull.number,
    };
  }
  if (pull?.merged) return { action: "delete", reason: "merged pull request" };
  if (isCursorBranch(branch.name)) {
    let age = pull?.closedAt ? epoch(pull.closedAt) : null;
    if (age === null || age <= cutoff) {
      const tip = epoch(branch.tipAt);
      if (tip === null) return { action: "keep", reason: "commit date unavailable" };
      if (age === null || tip > age) age = tip;
    }
    if (age !== null && age <= cutoff) return { action: "delete", reason: "stale cursor branch" };
    return { action: "keep", reason: "cursor branch is active" };
  }
  return { action: "keep", reason: "not a cursor branch" };
}
