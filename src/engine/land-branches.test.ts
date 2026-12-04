import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { confirmLandBranches, fetchTrunkTip, renderBranch } from "./land-branches.ts";

const repos = [{ name: "api", url: "https://github.com/acme/api", trunk: "main" }];

describe("land branches", () => {
  it("renders the install template", () => {
    assert.equal(renderBranch("cursor/{issue}-{repo}", "API-1", "api"), "cursor/api-1-api");
  });

  it("uses the template branch when origin has it and the worker reported nothing", () => {
    const landed = confirmLandBranches({
      issue: "API-1",
      repos: ["api"],
      packRepos: repos,
      template: "cursor/{issue}-{repo}",
      text: "",
      reported: [],
      lookup: (_url, branch) => (branch === "cursor/api-1-api" ? "abc1234" : null),
    });
    assert.equal(landed?.[0]?.branch, "cursor/api-1-api");
    assert.equal(landed?.[0]?.sha, "abc1234");
  });

  it("prefers a handoff branch that origin confirms", () => {
    const landed = confirmLandBranches({
      issue: "API-1",
      repos: ["api"],
      packRepos: repos,
      template: "cursor/{issue}-{repo}",
      text: "ARTIFACTS:\n- repo: api\n  branch: feature/pay\n",
      reported: [],
      lookup: (_url, branch) => (branch === "feature/pay" ? "def5678" : null),
    });
    assert.equal(landed?.[0]?.branch, "feature/pay");
  });

  it("returns nothing when origin does not have the branch", () => {
    assert.equal(
      confirmLandBranches({
        issue: "API-1",
        repos: ["api"],
        packRepos: repos,
        template: "cursor/{issue}-{repo}",
        text: "",
        reported: [],
        lookup: () => null,
      }),
      null,
    );
  });
});

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  const run = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

describe("fetch trunk tip", () => {
  it("returns the remote tip while the local trunk stays behind", () => {
    const root = mkdtempSync(join(tmpdir(), "dl-trunk-"));
    scratch.push(root);
    const remote = join(root, "remote.git");
    const seed = join(root, "seed");
    const clone = join(root, "clone");
    git(root, "init", "--bare", "-b", "main", remote);
    git(root, "clone", remote, seed);
    git(seed, "commit", "--allow-empty", "-m", "base");
    git(seed, "push", "origin", "HEAD:main");
    git(root, "clone", remote, clone);
    git(seed, "commit", "--allow-empty", "-m", "API-1 shipped");
    git(seed, "push", "origin", "HEAD:main");
    const shipped = git(seed, "rev-parse", "HEAD");
    assert.notEqual(git(clone, "rev-parse", "main"), shipped);
    assert.equal(fetchTrunkTip(clone, "main"), shipped);
    assert.notEqual(git(clone, "rev-parse", "main"), shipped);
  });

  it("returns null when the remote cannot be fetched", () => {
    const root = mkdtempSync(join(tmpdir(), "dl-trunk-"));
    scratch.push(root);
    git(root, "init", "-b", "main");
    assert.equal(fetchTrunkTip(root, "main"), null);
  });
});
