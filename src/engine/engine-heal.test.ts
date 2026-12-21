import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import {
  engineHealBumpInstruction,
  engineHealMergeArgs,
  engineHealBumpVersion,
  engineHealQualityState,
  engineHealTag,
  highestReleaseVersion,
  isEngineHealPull,
  nextPatchVersion,
  planEngineHealRelease,
  releaseTagExists,
  shouldMergeEngineHeal,
} from "./engine-heal.ts";

const open = {
  pullState: "OPEN" as const,
  tagExists: false,
  branch: "engine-heal/APP-1",
  branchTip: "abc111",
  prNumber: 41,
};

describe("engine heal release", () => {
  it("merges only a green pull request that targets this package", () => {
    const base = {
      event: "pull_request",
      conclusion: "success",
      headRepo: "Madmaxme/delivery-loop",
      baseRepo: "Madmaxme/delivery-loop",
    };
    assert.equal(shouldMergeEngineHeal({ ...base, branch: "engine-heal/APP-1", labels: [] }), true);
    assert.equal(shouldMergeEngineHeal({ ...base, branch: "feature", labels: ["engine-heal"] }), true);
    assert.equal(shouldMergeEngineHeal({ ...base, branch: "cursor/methodology", labels: [] }), false);
    assert.equal(shouldMergeEngineHeal({ ...base, branch: "engine-heal-notes", labels: [] }), false);
    assert.equal(
      shouldMergeEngineHeal({ ...base, conclusion: "failure", branch: "engine-heal/APP-1" }),
      false,
    );
    assert.equal(
      shouldMergeEngineHeal({ ...base, event: "push", branch: "engine-heal/APP-1" }),
      false,
    );
    assert.equal(
      shouldMergeEngineHeal({
        ...base,
        branch: "engine-heal/APP-1",
        headRepo: "other/delivery-loop",
      }),
      false,
    );
    assert.equal(isEngineHealPull({ branch: "engine-heal/APP-1" }), true);
  });

  it("takes the next patch after the highest tag and stops when that tag exists", () => {
    assert.equal(nextPatchVersion("1.0.0"), "1.0.1");
    assert.equal(nextPatchVersion("1.2.9"), "1.2.10");
    assert.throws(() => nextPatchVersion("1.0"), /bad version/);
    assert.equal(highestReleaseVersion(["refs/tags/v1.0.0", "refs/tags/v1.0.0^{}", "refs/tags/v0.9.0"]), "1.0.0");
    assert.equal(engineHealBumpVersion(["v1.0.0"]), "1.0.1");
    assert.equal(engineHealBumpVersion(["refs/tags/v1.0.0", "refs/tags/v1.0.2"]), "1.0.3");
    assert.equal(engineHealTag("1.0.1"), "v1.0.1");
    assert.equal(releaseTagExists("1.0.1", ["refs/tags/v1.0.1"]), true);
    assert.throws(() => engineHealBumpVersion([]), /no release tag/);
    assert.match(engineHealBumpInstruction(["v1.0.0"]), /Set package.json and package-lock.json to 1.0.1/);
    assert.match(engineHealBumpInstruction(), /v1\.0\.0 becomes 1\.0\.1/);
  });

  it("comments when the pull request has no bump and does not push one", () => {
    const missing = planEngineHealRelease({
      ...open,
      qualityOnTip: "success",
      mainVersion: "1.0.0",
      tipVersion: "1.0.0",
    });
    assert.equal(missing.action, "comment");
    if (missing.action !== "comment") return;
    assert.match(missing.body, /does not bump package.json/);
    assert.match(missing.body, /does not push a commit/);
  });

  it("comments when the bumped version is already tagged", () => {
    const collision = planEngineHealRelease({
      ...open,
      qualityOnTip: "success",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
      tagExists: true,
    });
    assert.equal(collision.action, "comment");
    if (collision.action !== "comment") return;
    assert.match(collision.body, /Tag v1\.0\.1 already exists/);
  });

  it("waits for pull_request quality on the bumped tip and does not merge before that", () => {
    const waiting = planEngineHealRelease({
      ...open,
      qualityOnTip: "none",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
      branchTip: "def222",
    });
    assert.deepEqual(waiting, { action: "wait-for-quality", branch: "engine-heal/APP-1", sha: "def222" });
    const pending = planEngineHealRelease({
      ...open,
      qualityOnTip: "pending",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
      branchTip: "def222",
    });
    assert.equal(pending.action, "wait-for-quality");
    const failed = planEngineHealRelease({
      ...open,
      qualityOnTip: "failure",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
    });
    assert.equal(failed.action, "fail");
  });

  it("pins the squash merge to the green head sha", () => {
    const sha = "a".repeat(40);
    assert.deepEqual(engineHealMergeArgs("acme/loop", 4, sha), [
      "pr",
      "merge",
      "4",
      "--repo",
      "acme/loop",
      "--squash",
      "--match-head-commit",
      sha,
      "--delete-branch",
    ]);
    assert.throws(() => engineHealMergeArgs("acme/loop", 4, "def222"), /head sha/);
  });

  it("squash-merges only when the bumped tip is green, then tags that version", () => {
    const merge = planEngineHealRelease({
      ...open,
      qualityOnTip: "success",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
      branchTip: "def222",
    });
    assert.deepEqual(merge, { action: "merge-and-tag", version: "1.0.1", tag: "v1.0.1" });
    const behind = planEngineHealRelease({
      ...open,
      qualityOnTip: "success",
      mainVersion: "1.0.2",
      tipVersion: "1.0.1",
    });
    assert.equal(behind.action, "comment");
  });

  it("accepts an explicit major release over main and rejects duplicate tags", () => {
    assert.equal(engineHealBumpVersion(["v4.7.11"]), "4.7.12");
    const release = planEngineHealRelease({
      ...open,
      qualityOnTip: "success",
      mainVersion: "1.0.5",
      tipVersion: "2.0.0",
      branchTip: "def222",
    });
    assert.deepEqual(release, { action: "merge-and-tag", version: "2.0.0", tag: "v2.0.0" });

    const duplicate = planEngineHealRelease({
      ...open,
      qualityOnTip: "success",
      mainVersion: "1.0.5",
      tipVersion: "2.0.0",
      tagExists: true,
      branchTip: "def222",
    });
    assert.equal(duplicate.action, "comment");
    if (duplicate.action === "comment") assert.match(duplicate.body, /Tag v2\.0\.0 already exists/);
  });

  it("tags a merged pull request and does not open another bump", () => {
    const tag = planEngineHealRelease({
      ...open,
      pullState: "MERGED",
      qualityOnTip: "success",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
    });
    assert.deepEqual(tag, { action: "tag-merged", version: "1.0.1", tag: "v1.0.1" });
    const done = planEngineHealRelease({
      ...open,
      pullState: "MERGED",
      qualityOnTip: "success",
      mainVersion: "1.0.0",
      tipVersion: "1.0.1",
      tagExists: true,
    });
    assert.equal(done.action, "skip");
    const closed = planEngineHealRelease({
      ...open,
      pullState: "CLOSED",
      qualityOnTip: "success",
      mainVersion: "1.0.0",
      tipVersion: "1.0.0",
    });
    assert.equal(closed.action, "skip");
  });

  it("comments on a missing bump and does not push a commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-heal-"));
    const log = join(dir, "commands.log");
    writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "gh $@" >> "${log}"
case "$1 $2" in
  "pr list") echo '[{"number":41,"state":"OPEN","headRefName":"engine-heal/APP-1","labels":[{"name":"engine-heal"}]}]' ;;
  "run list") echo '[{"databaseId":9,"status":"completed","conclusion":"success","event":"pull_request","headSha":"abc111"}]' ;;
  "pr comment") echo commented ;;
  *) echo "unexpected gh $@" >&2; exit 1 ;;
esac
`);
    writeFileSync(join(dir, "git"), `#!/bin/sh
echo "git $@" >> "${log}"
case "$1" in
  fetch) exit 0 ;;
  rev-parse) echo abc111 ;;
  show) echo '{"version":"1.0.0"}' ;;
  ls-remote) exit 0 ;;
  push) echo pushed >> "${log}"; exit 1 ;;
  *) exit 0 ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    chmodSync(join(dir, "git"), 0o755);
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/engine-heal.ts"], {
      cwd: join(import.meta.dirname, "../.."),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        HEAL_EVENT: "pull_request",
        HEAL_CONCLUSION: "success",
        HEAL_BRANCH: "engine-heal/APP-1",
        HEAL_HEAD_REPO: "Madmaxme/delivery-loop",
        HEAL_BASE_REPO: "Madmaxme/delivery-loop",
        HEAL_SHA: "abc111",
      },
    });
    const commands = readFileSync(log, "utf8");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /does not bump package.json/);
    assert.match(commands, /gh pr comment 41/);
    assert.equal(commands.includes("git push"), false);
    assert.equal(commands.includes("gh pr merge"), false);
  });

  it("reads the quality check on the tip", () => {
    assert.equal(engineHealQualityState([]), "none");
    assert.equal(engineHealQualityState([{ status: "completed", conclusion: "success" }]), "success");
    assert.equal(
      engineHealQualityState([
        { status: "completed", conclusion: "failure" },
        { status: "completed", conclusion: "success" },
      ]),
      "success",
    );
    assert.equal(engineHealQualityState([{ status: "in_progress", conclusion: "" }]), "pending");
    assert.equal(engineHealQualityState([{ status: "action_required", conclusion: "" }]), "pending");
    assert.equal(engineHealQualityState([{ status: "completed", conclusion: "failure" }]), "failure");
  });
});
