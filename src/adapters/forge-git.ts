import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { CompareStatus, ForgeAdapter } from "./types.js";

export type GitRun = (
  args: string[],
  cwd: string,
  env?: Record<string, string | undefined>,
) => { status: number | null; stdout?: string };

function defaultGit(
  args: string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): { status: number | null; stdout: string } {
  const capture = args[0] === "rev-parse" || args[0] === "merge-base" || args[0] === "ls-remote";
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
  };
}

/** Checkout for a repo URL. A nested clone wins. Otherwise the workspace root. */
export function gitCheckoutDir(cwd: string, repoUrl: string): string {
  const name = repoUrl.replace(/\.git$/, "").split("/").filter(Boolean).pop() ?? "";
  const nested = name ? join(cwd, name) : cwd;
  return existsSync(join(nested, ".git")) ? nested : cwd;
}

/**
 * Code host for any git remote. There is no pull-request API.
 * The runner merges the branch. A workflow check is refused by the pack.
 */
export function gitForge(opts: {
  cwd: string;
  run?: GitRun;
  checkoutDir?: (repoUrl: string) => string;
}): ForgeAdapter {
  const run = opts.run ?? defaultGit;
  const dirFor = opts.checkoutDir ?? ((repoUrl: string) => gitCheckoutDir(opts.cwd, repoUrl));
  return {
    async openPullRequest(input) {
      return {
        number: 0,
        url: `${input.repoUrl}#${input.head}`,
        headSha: "",
        branch: input.head,
        created: true,
      };
    },
    async quality() {
      return {
        state: "failure",
        detail: "git forge has no workflow; set check: command so the runner executes qualityCommand",
      };
    },
    async requestQualityRun() {
      return null;
    },
    async mergeability() {
      return { state: "clean", headSha: "" };
    },
    async updateBranch() {},
    async deleteBranch(input) {
      const branch = input.branch.trim();
      const expected = input.expectedSha.trim().toLowerCase();
      const cwd = dirFor(input.repoUrl);
      if (!branch) throw new Error("git delete branch needs a branch");
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected)) {
        throw new Error("git delete branch needs a full expected commit sha");
      }
      if (run(["check-ref-format", `refs/heads/${branch}`], cwd).status !== 0) {
        throw new Error(`git delete branch received an invalid branch: ${branch}`);
      }
      const listed = run(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], cwd);
      if (listed.status !== 0) throw new Error(`git ls-remote failed for ${branch}`);
      const tip = listed.stdout?.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (!tip) return "absent";
      if (tip !== expected) throw new Error(`git delete branch ${branch} no longer matches expected sha`);
      // The lease is the compare-and-swap: the remote refuses if the branch moved after the read.
      const pushed = run(
        ["push", "--porcelain", `--force-with-lease=refs/heads/${branch}:${expected}`, "origin", `:refs/heads/${branch}`],
        cwd,
      );
      if (pushed.status !== 0) throw new Error(`git delete branch ${branch} failed; the branch may have moved`);
      return "deleted";
    },
    async compare(input): Promise<CompareStatus> {
      const cwd = dirFor(input.repoUrl);
      const base = run(["rev-parse", input.base], cwd);
      const head = run(["rev-parse", input.head], cwd);
      const baseSha = base.stdout?.trim() ?? "";
      const headSha = head.stdout?.trim() ?? "";
      if (base.status !== 0 || head.status !== 0 || !baseSha || !headSha) return "unknown";
      if (baseSha === headSha) return "identical";
      const headContainsBase = run(["merge-base", "--is-ancestor", baseSha, headSha], cwd);
      if (headContainsBase.status === 0) return "ahead";
      const baseContainsHead = run(["merge-base", "--is-ancestor", headSha, baseSha], cwd);
      if (baseContainsHead.status === 0) return "behind";
      return "diverged";
    },
    async directLand(input) {
      const branch = input.branch.trim();
      const base = input.base.trim();
      const headSha = input.expectedHeadSha.trim().toLowerCase();
      const baseSha = input.expectedBaseSha.trim().toLowerCase();
      const cwd = dirFor(input.repoUrl);
      if (!branch || !base || branch === base) {
        throw new Error("git direct land needs distinct source and target branches");
      }
      if (
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha) ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)
      ) {
        throw new Error("git direct land needs full expected commit shas");
      }
      for (const ref of [branch, base]) {
        if (run(["check-ref-format", `refs/heads/${ref}`], cwd).status !== 0) {
          throw new Error(`git direct land received an invalid branch: ${ref}`);
        }
      }
      for (const ref of [branch, base]) {
        const fetched = run(
          ["fetch", "--no-tags", "origin", `+refs/heads/${ref}:refs/remotes/origin/${ref}`],
          cwd,
        );
        if (fetched.status !== 0) throw new Error(`git fetch failed for ${ref}`);
      }
      const remoteHead = run(["rev-parse", `refs/remotes/origin/${branch}^{commit}`], cwd);
      const remoteBase = run(["rev-parse", `refs/remotes/origin/${base}^{commit}`], cwd);
      if (remoteHead.status !== 0 || remoteHead.stdout?.trim().toLowerCase() !== headSha) {
        throw new Error(`git direct land source branch ${branch} no longer matches expected head`);
      }
      if (remoteBase.status !== 0 || remoteBase.stdout?.trim().toLowerCase() !== baseSha) {
        throw new Error(`git direct land target branch ${base} no longer matches expected base`);
      }
      const fastForward = run(["merge-base", "--is-ancestor", baseSha, headSha], cwd);
      if (fastForward.status !== 0) {
        throw new Error(`git direct land candidate is not a fast-forward of ${base}`);
      }
      // The explicit lease is the atomic CAS; the ancestry check makes its update a fast-forward.
      const pushed = run(
        [
          "push",
          "--porcelain",
          `--force-with-lease=refs/heads/${base}:${baseSha}`,
          "origin",
          `${headSha}:refs/heads/${base}`,
        ],
        cwd,
      );
      if (pushed.status !== 0) {
        throw new Error(`git direct land push refused for ${base}; its expected base may have changed`);
      }
      return headSha;
    },
    async squashMerge(input) {
      const branch = input.branch?.trim();
      const base = input.base?.trim();
      if (!branch || !base) throw new Error("git merge needs the branch and the trunk");
      const cwd = dirFor(input.repoUrl);
      const fetch = run(["fetch", "origin", branch], cwd);
      if (fetch.status !== 0) throw new Error(`git fetch failed for ${branch}`);
      const checkout = run(["checkout", base], cwd);
      if (checkout.status !== 0) throw new Error(`git checkout failed for ${base}`);
      const merge = run(["merge", "--no-ff", branch], cwd);
      if (merge.status !== 0) throw new Error(`git merge failed for ${branch}`);
      const rev = run(["rev-parse", "HEAD"], cwd);
      const sha = rev.stdout?.trim() ?? "";
      if (rev.status !== 0 || !sha) throw new Error("git rev-parse failed after merge");
      return sha;
    },
    async dispatch() {
      throw new Error("git forge has no workflow to dispatch; the runner executes commands");
    },
  };
}
