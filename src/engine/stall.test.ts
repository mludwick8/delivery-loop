import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  classifyOwnerDiff,
  differentFailureLine,
  editCounts,
  failureTypeForHealKey,
  healChoice,
  HEAL_DECISION_JSON,
  HEAL_EDIT_RULE,
  ownerHealPrompt,
  recordedDiagnosis,
  shipNoSignature,
  stallOwner,
  UNCHANGED_APPROACH,
} from "./stall.ts";

describe("stall", () => {
  it("sorts a no with the existing causes", () => {
    assert.equal(stallOwner({ kind: "quality", cause: "change", healsAlready: 0 }), "change");
    assert.equal(stallOwner({ kind: "quality", cause: "contract", healsAlready: 0 }), "change");
    assert.equal(stallOwner({ kind: "quality", cause: "environment", healsAlready: 0 }), "install");
    assert.equal(stallOwner({ kind: "quality", cause: "flake", healsAlready: 0 }), "wait");
    assert.equal(stallOwner({ kind: "quality", cause: "trunk", healsAlready: 0 }), "wait");
    assert.equal(stallOwner({ kind: "unscheduled", healsAlready: 0 }), "runner");
    assert.equal(stallOwner({ kind: "conflict", healsAlready: 0 }), "runner");
    assert.equal(stallOwner({ kind: "ship", healsAlready: 0 }), "install");
  });

  it("keeps the same owner when the no happens again", () => {
    assert.equal(stallOwner({ kind: "ship", healsAlready: 1 }), "install");
    assert.equal(stallOwner({ kind: "conflict", healsAlready: 1 }), "runner");
    assert.equal(stallOwner({ kind: "quality", cause: "environment", healsAlready: 1 }), "install");
  });

  it("maps a heal key to the type stored on the marker", () => {
    assert.equal(failureTypeForHealKey("heal:quality:api:red"), "quality-red");
    assert.equal(failureTypeForHealKey("heal:merge:conflict"), "merge-conflict");
    assert.equal(failureTypeForHealKey("heal:promote:stage-one"), "promote-failed");
    assert.equal(failureTypeForHealKey("install:continue:store"), "ship-failed");
    assert.equal(failureTypeForHealKey("heal:pending:still"), "quality-pending");
    assert.equal(failureTypeForHealKey("heal:unscheduled:none"), "quality-unscheduled");
    assert.equal(failureTypeForHealKey("runner:conflict"), "runner-blocked");
    assert.equal(failureTypeForHealKey("custom:key"), "other");
  });

  it("treats a different failure of the same command as a new no", () => {
    const social = shipNoSignature("waiting for build\nmissing required attribute socialMedia");
    const other = shipNoSignature("missing required attribute exportCompliance");
    assert.match(social, /socialMedia/);
    assert.match(other, /exportCompliance/);
    assert.notEqual(social, other);
    assert.equal(shipNoSignature(""), "");
    assert.equal(shipNoSignature("ok"), "ok");
    assert.equal(shipNoSignature("error token abcdefghijklmnopqrstuvwxyz123456"), "error token");
    const failure = "Quality returned no on `api` branch `delivery/api-1`.\nquality failure";
    const repos = ["api"];
    assert.deepEqual(healChoice("{\"heal\":\"wait\"}", failure, repos), { heal: "wait" });
    assert.deepEqual(healChoice("{\"heal\":\"login\"}", failure, repos), { heal: "login" });
    assert.equal(healChoice("{\"heal\":\"edit\"}", failure, repos), null);
    assert.equal(healChoice("{\"heal\":\"edit\",\"approach\":\"fix the owner\"}", failure, repos), null);
    assert.equal(healChoice("{\"heal\":\"edit\",\"cause\":\"not in the failure text\",\"owner\":\"api/src/owner.ts\"}", failure, repos), null);
    assert.equal(healChoice("{\"heal\":\"edit\",\"cause\":\"too short\",\"owner\":\"api/src/owner.ts\"}", failure, repos), null);
    assert.deepEqual(
      healChoice("{\"heal\":\"edit\",\"cause\":\" quality   failure \",\"owner\":\"api/src/owner.ts\"}", failure, repos),
      { heal: "edit", cause: "quality failure", owner: "api/src/owner.ts" },
    );
    assert.equal(healChoice("{\"heal\":\"edit\",\"cause\":\"quality failure\",\"owner\":\"other/src/owner.ts\"}", failure, repos), null);
    assert.equal(healChoice("{\"heal\":\"edit\",\"cause\":\"quality failure\",\"owner\":\"api/../owner.ts\"}", failure, repos), null);
    assert.deepEqual(
      healChoice("{\"heal\":\"edit\",\"cause\":\"quality failure\",\"owner\":\"runner/src/engine/stall.ts\"}", failure, repos),
      { heal: "edit", cause: "quality failure", owner: "runner/src/engine/stall.ts" },
    );
    assert.equal(healChoice("**Verdict:** BUILDABLE", failure, repos), null);
    assert.deepEqual(healChoice("```json\n{\"heal\":\"wait\"}\n```", failure, repos), { heal: "wait" });
    assert.equal(differentFailureLine("quality failure", "Quality failure"), false);
    assert.equal(differentFailureLine("quality failure on the branch", "quality failure"), false);
    assert.equal(differentFailureLine("quality failure", "Quality returned no on `api` branch `delivery/api-1`."), true);
    assert.equal(editCounts(null, { cause: "quality failure", owner: "api/src/owner.ts" }, "changed"), true);
    assert.equal(editCounts(null, { cause: "quality failure", owner: "api/src/owner.ts" }, "missing"), false);
    assert.equal(
      editCounts(
        { cause: "quality failure", owner: "api/src/owner.ts" },
        { cause: "quality   failure", owner: "api/src/owner.ts" },
        "changed",
      ),
      false,
    );
    assert.equal(
      editCounts(
        { cause: "quality failure", owner: "api/src/owner.ts" },
        { cause: "Quality returned no on `api` branch `delivery/api-1`.", owner: "api/src/owner.ts" },
        "changed",
      ),
      true,
    );
    assert.equal(
      editCounts(
        { cause: "quality failure", owner: "api/src/owner.ts" },
        { cause: "quality failure", owner: "api/src/other.ts" },
        "changed",
      ),
      true,
    );
    const markers = [
      { kind: "owner-heal", body: JSON.stringify({ key: "heal:quality:api:red", cause: "quality failure", owner: "api/src/owner.ts" }) },
      { kind: "owner-heal", body: JSON.stringify({ key: "other", cause: "quality failure", owner: "api/src/other.ts" }) },
      { kind: "owner-heal", body: JSON.stringify({ key: "heal:quality:api:red", type: "quality-red", reason: "no" }) },
    ];
    assert.equal(recordedDiagnosis(markers, "heal:quality:api:red"), null);
    assert.deepEqual(recordedDiagnosis(markers, "other"), { cause: "quality failure", owner: "api/src/other.ts" });
    assert.deepEqual(recordedDiagnosis(markers.slice(0, 1), "heal:quality:api:red"), { cause: "quality failure", owner: "api/src/owner.ts" });
    assert.equal(classifyOwnerDiff({ path: "src/owner.ts", patch: null, existedOnParent: true, changedPaths: ["src/owner.test.ts"] }), "test-only");
    assert.equal(classifyOwnerDiff({ path: "src/owner.test.ts", patch: "+real\n", existedOnParent: true, changedPaths: ["src/owner.test.ts"] }), "test-only");
    assert.equal(classifyOwnerDiff({ path: "src/owner.ts", patch: null, existedOnParent: true, changedPaths: [] }), "missing");
    assert.equal(classifyOwnerDiff({ path: "src/new.ts", patch: "+real\n", existedOnParent: false, changedPaths: ["src/new.ts"] }), "new-file");
    assert.equal(
      classifyOwnerDiff({
        path: "src/owner.ts",
        patch: "--- a/src/owner.ts\n+++ b/src/owner.ts\n@@ -1 +1 @@\n+// note\n+\n+ * kept\n+-- sql\n",
        existedOnParent: true,
        changedPaths: ["src/owner.ts"],
      }),
      "comment-only",
    );
    assert.equal(
      classifyOwnerDiff({
        path: "src/owner.ts",
        patch: "--- a/src/owner.ts\n+++ b/src/owner.ts\n@@ -1 +1 @@\n-old\n+return the owner\n",
        existedOnParent: true,
        changedPaths: ["src/owner.ts"],
      }),
      "changed",
    );
  });

  it("names the repos an owner path may use", () => {
    const prompt = ownerHealPrompt({ reason: "quality failure", repoNames: ["api", "web"] });
    assert.match(prompt, /`<repo>\/<path>`/);
    assert.match(prompt, /`api`, `web`/);
    assert.equal(ownerHealPrompt({ reason: "quality failure" }).includes("<repo>/<path>"), true);
  });

  it("quotes the stored cause and owner and matches the conduct heal bullet", () => {
    const prompt = ownerHealPrompt({
      reason: "quality failure",
      previousCause: "quality failure",
      previousOwner: "api/src/owner.ts",
    });
    assert.match(prompt, /The previous edit quoted "quality failure" in `api\/src\/owner.ts`/);
    assert.equal(prompt.includes(HEAL_EDIT_RULE), true);
    assert.equal(prompt.includes(HEAL_DECISION_JSON), true);
    assert.equal(prompt.includes("approach"), false);
    assert.equal(
      UNCHANGED_APPROACH,
      "The edit did not quote a new line from this failure and change the file that owns it, so the check is not run again. The next page heals again.",
    );
    const first = ownerHealPrompt({ reason: "quality failure" });
    assert.equal(first.includes("previous edit"), false);
    const skill = readFileSync(join(import.meta.dirname, "../../conduct/conduct/SKILL.md"), "utf8");
    assert.equal(skill.includes(HEAL_EDIT_RULE), true);
    assert.equal(skill.includes(HEAL_DECISION_JSON), true);
    assert.equal(skill.includes("approach"), false);
  });
});
