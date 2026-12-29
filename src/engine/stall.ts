import { engineHealBumpInstruction } from "./engine-heal.ts";
import { readJsonRecord } from "./packet.js";
import { sameHypothesis, type QualityCause } from "./quality-cause.js";

/**
 * Where a required step that returned no is fixed.
 * The cause still comes from quality-cause. This only names the owner.
 * `change` is the ticket branch. `install` is the checkout that owns the
 * command, including production promote and store continue.
 * `runner` is the package that executes the loop.
 * `wait` is an existing path. `person` is a cause this table cannot name.
 * A repeated no keeps the owner from the first time. The next page edits it again.
 */
export type StallOwner = "change" | "install" | "runner" | "wait" | "person";

export function stallOwner(input: {
  kind: "quality" | "conflict" | "unscheduled" | "ship";
  cause?: QualityCause;
  healsAlready: number;
}): StallOwner {
  void input.healsAlready;
  if (input.kind === "ship") return "install";
  if (input.kind === "unscheduled" || input.kind === "conflict") return "runner";
  if (input.cause === "flake" || input.cause === "trunk") return "wait";
  if (input.cause === "environment") return "install";
  if (input.cause === "contract" || input.cause === "change") return "change";
  return "person";
}

/**
 * The last line of a step that returned no.
 * The same command can fail for a new reason. That is a new no.
 * A long token is not part of the reason.
 * The line is not classified. The heal names what to do.
 */
export function shipNoSignature(tail: string): string {
  const lines = tail.split(/\n/).map((line) => line.trim()).filter(Boolean);
  const picked = lines.at(-1) ?? "";
  return picked.replace(/[A-Za-z0-9_-]{24,}/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

/** What the heal decided. The runner does not keep its own list of failures. */
export type HealVerdict = "edit" | "wait" | "login";

export type HealChoice =
  | { heal: "wait" }
  | { heal: "login" }
  | { heal: "edit"; cause: string; owner: string };

export type HealDiagnosis = { cause: string; owner: string };

export type OwnerChangeKind = "changed" | "missing" | "new-file" | "comment-only" | "test-only";

export const HEAL_DECISION_JSON =
  '{ "heal": "edit", "cause": "<line copied from the failure>", "owner": "<repo>/<path>" } or { "heal": "wait" } or { "heal": "login" }';

export const HEAL_EDIT_RULE = [
  "Read the failure.",
  "Quote one line from it as `cause`.",
  "Name the file that already owns that behavior as `owner`.",
  "Change that file.",
  "A new file, a comment-only diff, or a test that only accepts the failure does not count.",
  "If that file cannot hold the rule, change the file that does.",
  "Do not add a second implementation beside it.",
  "When this failure was already healed, quote a different line from this failure or name a different existing file, and change that file.",
  "A reworded cause is not a new edit.",
].join(" ");

export const UNCHANGED_APPROACH =
  "The edit did not quote a new line from this failure and change the file that owns it, so the check is not run again. The next page heals again.";

function collapseSpace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function quotedCause(cause: string, failure: string): string | null {
  const line = collapseSpace(cause);
  if (line.length < 12) return null;
  if (!collapseSpace(failure).includes(line)) return null;
  return line;
}

export function parseHealOwner(
  owner: string,
  repoNames: readonly string[],
): { repo: string; path: string } | null {
  const trimmed = owner.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const repo = trimmed.slice(0, slash);
  const path = trimmed.slice(slash + 1);
  if (!path || path.startsWith("/") || path.split("/").some((part) => !part || part === "." || part === "..")) return null;
  if (repo !== "runner" && !repoNames.includes(repo)) return null;
  return { repo, path };
}

export function healChoice(text: string, failure: string, repoNames: readonly string[]): HealChoice | null {
  const record = readJsonRecord(text);
  const heal = record?.heal;
  if (heal === "wait" || heal === "login") return { heal };
  if (heal !== "edit" || !record) return null;
  if (typeof record.cause !== "string" || typeof record.owner !== "string") return null;
  const cause = quotedCause(record.cause, failure);
  const parsed = parseHealOwner(record.owner, repoNames);
  if (!cause || !parsed) return null;
  return { heal: "edit", cause, owner: `${parsed.repo}/${parsed.path}` };
}

export function recordedDiagnosis(
  markers: readonly { kind: string; body: string }[],
  key: string,
): HealDiagnosis | null {
  let diagnosis: HealDiagnosis | null = null;
  for (const marker of markers) {
    if (marker.kind !== "owner-heal") continue;
    const body = readJsonRecord(marker.body);
    if (!body || body.key !== key) continue;
    const cause = typeof body.cause === "string" ? collapseSpace(body.cause) : "";
    const owner = typeof body.owner === "string" ? body.owner.trim() : "";
    diagnosis = cause && owner ? { cause, owner } : null;
  }
  return diagnosis;
}

export function differentFailureLine(stored: string, next: string): boolean {
  if (sameHypothesis(stored, next)) return false;
  const previous = collapseSpace(stored).toLowerCase();
  const line = collapseSpace(next).toLowerCase();
  if (!previous || !line) return false;
  if (previous.includes(line) || line.includes(previous)) return false;
  return true;
}

export function editCounts(prior: HealDiagnosis | null, next: HealDiagnosis, diff: OwnerChangeKind): boolean {
  if (diff !== "changed") return false;
  if (!prior) return true;
  if (prior.owner.trim() === next.owner.trim() && !differentFailureLine(prior.cause, next.cause)) return false;
  return differentFailureLine(prior.cause, next.cause) || prior.owner.trim() !== next.owner.trim();
}

export function isTestPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  if (
    normalized.includes("/test/") || normalized.startsWith("test/")
    || normalized.includes("/tests/") || normalized.startsWith("tests/")
    || normalized.includes("/__tests__/") || normalized.startsWith("__tests__/")
  ) return true;
  if (normalized.endsWith(".test.ts") || normalized.endsWith(".spec.ts") || normalized.endsWith("_test.go")) return true;
  return /^test_.*\.py$/.test(base);
}

function isCommentOrBlank(content: string): boolean {
  const text = content.trim();
  if (!text) return true;
  return text.startsWith("//")
    || text.startsWith("#")
    || text.startsWith("/*")
    || text.startsWith("*/")
    || text.startsWith("*")
    || text.startsWith("--");
}

function isDiffMeta(raw: string): boolean {
  return raw.startsWith("diff --git ")
    || raw.startsWith("index ")
    || raw.startsWith("@@")
    || raw.startsWith("--- a/")
    || raw.startsWith("+++ b/")
    || raw.startsWith("--- /dev/null")
    || raw.startsWith("+++ /dev/null");
}

function changedDiffLines(patch: string): string[] {
  const lines: string[] = [];
  for (const raw of patch.split("\n")) {
    if (isDiffMeta(raw)) continue;
    if (raw.startsWith("+") || raw.startsWith("-")) lines.push(raw.slice(1));
  }
  return lines;
}

export function classifyOwnerDiff(input: {
  path: string;
  patch: string | null;
  existedOnParent: boolean;
  changedPaths: readonly string[];
  /** A test may own the failure when the client independently reviews changes to tests. */
  testsMayOwn?: boolean;
}): OwnerChangeKind {
  const testOnly = (path: string) => !input.testsMayOwn && isTestPath(path);
  if (testOnly(input.path)) return "test-only";
  const listed = input.changedPaths.includes(input.path);
  const patch = input.patch ?? "";
  const lines = changedDiffLines(patch);
  if (!listed && lines.length === 0) {
    if (input.changedPaths.length > 0 && input.changedPaths.every(testOnly)) return "test-only";
    return "missing";
  }
  if (!input.existedOnParent) return "new-file";
  if (lines.length > 0 && lines.every((line) => isCommentOrBlank(line))) return "comment-only";
  return "changed";
}

/**
 * Failure type stored on an owner-heal marker. The key prefix is the source of the type.
 * `other` is a heal key that matches none of those prefixes.
 */
export const HEAL_FAILURE_TYPES = [
  "quality-red",
  "merge-conflict",
  "promote-failed",
  "ship-failed",
  "quality-pending",
  "quality-unscheduled",
  "runner-blocked",
  "other",
] as const;

export type HealFailureType = (typeof HEAL_FAILURE_TYPES)[number];

/** The failure type recorded for a heal key. The signature stays in the key. */
export function failureTypeForHealKey(key: string): HealFailureType {
  if (key.startsWith("heal:quality:") || key.startsWith("heal:design:")) return "quality-red";
  if (key.startsWith("heal:merge:")) return "merge-conflict";
  if (key.startsWith("heal:promote:")) return "promote-failed";
  if (key.startsWith("install:")) return "ship-failed";
  if (key.startsWith("heal:pending:")) return "quality-pending";
  if (key.startsWith("heal:unscheduled:")) return "quality-unscheduled";
  if (key.startsWith("runner:")) return "runner-blocked";
  return "other";
}

export function ownerHealPrompt(input: {
  reason: string;
  tokenEnv?: string;
  issue?: string;
  releaseTags?: readonly string[];
  previousCause?: string | null;
  previousOwner?: string | null;
  repoNames?: readonly string[];
}): string {
  const token = input.tokenEnv?.trim();
  const branch = input.issue?.trim() ? `engine-heal/${input.issue.trim()}` : "engine-heal/<ticket>";
  const bumped = engineHealBumpInstruction(input.releaseTags);
  const previousCause = input.previousCause?.trim() || "";
  const previousOwner = input.previousOwner?.trim() || "";
  const where = [
    "Edit the owner of the behavior that returned no.",
    "That owner may be the ticket branch, this checkout, a repo the command ships, or the package that executes this loop.",
    "When the owner is the package that executes this loop, open a pull request. Do not merge it to main.",
    `Name the branch \`${branch}\` and label the pull request \`engine-heal\`.`,
    bumped,
    "The pull_request quality check gates that head. The engine-heal workflow does not push a commit. It waits until that check is green, squash-merges, reads the version from the merged package.json, and tags that commit. A pull request without the bump gets a comment and stops. Clients install the tag. They do not install main.",
    "When the owner is anything else, land that owner's trunk before you finish.",
    "This step runs again when you return.",
    "An open pull request is not landed.",
    token
      ? `Push the runner package with the token in \`${token}\`. Do not use GITHUB_TOKEN. An installation token must not merge that package.`
      : "Push the runner package with the commit-actor token. Do not use GITHUB_TOKEN. An installation token must not merge that package.",
  ].join(" ");
  const names = (input.repoNames ?? []).map((name) => name.trim()).filter(Boolean);
  const named = names.length > 0
    ? `Name the owner as \`<repo>/<path>\`, where \`<repo>\` is exactly one of: ${names.map((name) => `\`${name}\``).join(", ")}, or \`runner\` for this package.`
    : "";
  const decide = [
    `End with one JSON object ${HEAL_DECISION_JSON}. One fence is accepted. Any other text is not a decision.`,
    HEAL_EDIT_RULE,
    named,
    "wait and login stay as they are, with no cause and no owner.",
    "edit lands that trunk, unless the owner is the package that executes this loop. That edit opens the engine-heal pull request and does not merge to main.",
    "A cause that is not a line from this failure, or an owner that is not one repo and path, is not a decision.",
    "The same cause and the same owner do not run the check again, and the next page heals again.",
    "wait means the step is not broken. Do not edit. The step runs again.",
    "login means the login was rejected. Do not edit. The login is replaced and the step runs again.",
  ].join(" ");
  const quoted = previousCause && previousOwner
    ? `The previous edit quoted "${previousCause}" in \`${previousOwner}\`.`
    : "";
  return [
    "A required step returned no. Fix that owner so this no cannot happen again. One heal decides. There is no list of failure phrases.",
    input.reason,
    where,
    quoted,
    decide,
    "One code path. A note, a watcher, or a ticket exception is not the fix.",
  ].filter((part) => part.trim()).join("\n\n");
}
