import { spawnSync } from "node:child_process";

import { classifyBranch, STALE_BRANCH_DAYS, type BranchPull, type BranchRecord } from "../src/engine/branch-hygiene.ts";

type BranchJson = { name?: string; protected?: boolean; sha?: string };
type PullJson = {
  number?: number;
  head?: string;
  state?: string;
  merged_at?: string | null;
  updated_at?: string;
  closed_at?: string | null;
};

function run(args: string[]): string {
  const result = spawnSync("gh", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || "gh failed").trim());
  }
  return result.stdout;
}

function rows<T>(args: string[]): T[] {
  return run(args)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

function repoName(): string {
  if (process.env.GITHUB_REPOSITORY?.includes("/")) return process.env.GITHUB_REPOSITORY;
  return run(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
}

function usage(): never {
  console.error(
    "Usage: npx tsx scripts/branch-hygiene.ts [--dry-run|--execute] [--max-deletions N] [--stale-days N]",
  );
  process.exit(1);
}

const args = process.argv.slice(2);
let execute = false;
let maxDeletions = 50;
let staleDays = STALE_BRANCH_DAYS;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--execute") execute = true;
  else if (arg === "--dry-run") execute = false;
  else if (arg === "--max-deletions") {
    maxDeletions = Number(args[i + 1]);
    i += 1;
  } else if (arg === "--stale-days") {
    staleDays = Number(args[i + 1]);
    i += 1;
  } else usage();
}
if (!Number.isInteger(maxDeletions) || maxDeletions < 1) usage();
if (!Number.isInteger(staleDays) || staleDays < 1) usage();

const repo = repoName();
const defaultBranch = run([
  "repo",
  "view",
  repo,
  "--json",
  "defaultBranchRef",
  "--jq",
  ".defaultBranchRef.name",
]).trim();
const branches = rows<BranchJson>([
  "api",
  "--paginate",
  `repos/${repo}/branches?per_page=100`,
  "--jq",
  ".[] | {name,protected,sha:.commit.sha}",
]);
const pulls = rows<PullJson>([
  "api",
  "--paginate",
  `repos/${repo}/pulls?state=all&per_page=100`,
  "--jq",
  ".[] | {number,head:.head.ref,state,merged_at,updated_at,closed_at}",
]);

function rank(pull: PullJson): [number, number] {
  return [pull.state === "open" ? 1 : 0, Date.parse(pull.updated_at ?? "") || 0];
}

const byHead = new Map<string, PullJson>();
for (const pull of pulls) {
  if (!pull.head) continue;
  const current = byHead.get(pull.head);
  if (!current || rank(pull) >= rank(current)) byHead.set(pull.head, pull);
}

const now = Date.now();
let deleted = 0;
let kept = 0;
let failed = 0;
let deferred = 0;

for (const branch of branches) {
  const name = branch.name ?? "";
  if (!name) continue;
  if (deleted >= maxDeletions) {
    deferred += 1;
    continue;
  }
  const pull = byHead.get(name);
  const record: BranchRecord = {
    name,
    protected: branch.protected === true,
    isDefault: name === defaultBranch,
    pull: pull
      ? ({
          number: Number(pull.number),
          state: pull.state === "open" ? "open" : "closed",
          merged: Boolean(pull.merged_at),
          updatedAt: pull.updated_at ?? "",
          closedAt: pull.closed_at ?? null,
        } satisfies BranchPull)
      : null,
    tipAt: null,
  };
  let decision = classifyBranch(record, now, staleDays);
  if (decision.action === "keep" && decision.reason === "commit date unavailable" && branch.sha) {
    const tipAt = run(["api", `repos/${repo}/commits/${branch.sha}`, "--jq", ".commit.committer.date"]).trim();
    decision = classifyBranch({ ...record, tipAt }, now, staleDays);
  }
  if (decision.action === "keep") {
    console.log(`keep ${name} (${decision.reason})`);
    kept += 1;
    continue;
  }
  if (!execute) {
    console.log(`would ${decision.action} ${name} (${decision.reason})`);
    deleted += 1;
    continue;
  }
  try {
    if (decision.action === "close-and-delete") {
      run(["pr", "close", String(decision.number), "--repo", repo]);
    }
    run(["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${encodeURIComponent(name)}`]);
    console.log(`deleted ${name} (${decision.reason})`);
    deleted += 1;
  } catch (error) {
    failed += 1;
    console.error(`fail ${name}: ${error instanceof Error ? error.message : "delete failed"}`);
  }
}

console.log(`summary deleted=${deleted} kept=${kept} deferred=${deferred} failed=${failed} dry_run=${!execute}`);
if (failed > 0) process.exit(1);
