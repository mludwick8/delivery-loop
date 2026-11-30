import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  artifactsBlockBuild,
  citedCommitShas,
  invariantExists,
  parseArtifacts,
  journeyEvidenceBlocksBuild,
  journeyEvidenceProven,
  journeyRequiresProof,
  parseJourneyEvidence,
  parseJourneyProofs,
  parsePriorRequest,
  parseVerdict,
  parseWorkOrder,
  publishedHandoff,
  citesQuery,
  investigationBlocksBuild,
  priorRequestBlocksBuild,
  parkStateForVerdict,
  foreignRingJoin,
  verdictForGround,
} from "./packet.ts";

const PACKET = `
**Verdict:** BUILDABLE
<!-- BUILD_PACKET
**Repos:** \`api\`
**Allowlist:** \`api/src/pay.ts\`
**Invariant:** \`charges-are-idempotent\`
**Decision:** Keep the charge idempotent by extending the existing handler.
**Symbols:** \`api/src/pay.ts#charge\`
**Validation:** \`npm test\`
**Stop:** The same handler is the only charge path.
## Acceptance criteria
| ID | Text | Source |
| --- | --- | --- |
| one-charge | Repeating a request creates only one charge. | Issue description |
BUILD_PACKET -->
`;

describe("prior request", () => {
  it("allows none, kept, and replaced with any ticket id", () => {
    assert.deepEqual(parsePriorRequest("**Prior request:** none — cleanup"), { kind: "none" });
    assert.deepEqual(parsePriorRequest("**Prior request:** kept"), { kind: "kept" });
    assert.deepEqual(parsePriorRequest("**Prior request:** replaced ACME-100 — undo"), {
      kind: "replaced",
      identifier: "ACME-100",
    });
    assert.equal(priorRequestBlocksBuild("**Prior request:** none"), null);
    assert.equal(priorRequestBlocksBuild("**Prior request:** replaced API-9"), null);
  });

  it("records ask as allowed, and still blocks a missing line and replaced without an id", () => {
    assert.equal(priorRequestBlocksBuild("**Prior request:** ask — keep the rule"), null);
    assert.equal(priorRequestBlocksBuild("**Prior request:** kept"), null);
    assert.equal(priorRequestBlocksBuild("**Prior request:** replaced — no id"), "replaced");
    assert.equal(priorRequestBlocksBuild("**Verdict:** BUILDABLE"), "missing");
  });
});

describe("investigation", () => {
  it("lets a handoff build when it did not cite a query", () => {
    assert.equal(citesQuery("**Evidence:** not-applicable"), false);
    assert.equal(citesQuery("**Runtime evidence:** blocked"), false);
    assert.equal(investigationBlocksBuild("**Verdict:** BUILDABLE"), null);
  });

  it("blocks a cited query that names no killed alternative", () => {
    assert.equal(citesQuery("**Evidence:** queried"), true);
    assert.equal(citesQuery("**Runtime evidence:** queried — outbox"), true);
    assert.equal(investigationBlocksBuild("**Evidence:** queried"), "unkilled");
    assert.equal(investigationBlocksBuild("**Runtime evidence:** queried\n**Killed alternatives:** none"), "unkilled");
    assert.equal(
      investigationBlocksBuild("**Evidence:** queried\n**Killed alternatives:** not-applicable"),
      "unkilled",
    );
    assert.equal(
      investigationBlocksBuild("**Evidence:** queried\n**Killed alternatives:** the table said sent"),
      "unkilled",
    );
  });

  it("allows a cited query once a probe killed an alternative", () => {
    const text = [
      "**Evidence:** queried",
      "**Killed alternatives:** the outside system already failed — probe: replayed the request and the outside system accepted it",
    ].join("\n");
    assert.equal(investigationBlocksBuild(text), null);
  });
});

describe("journey evidence", () => {
  it("blocks a missing line and lets a blocked line build", () => {
    assert.equal(parseJourneyEvidence("**Journey evidence:** recorded"), "recorded");
    assert.equal(parseJourneyEvidence("**Journey evidence:** not-applicable"), "not-applicable");
    assert.equal(parseJourneyEvidence("**Journey evidence:** blocked"), "blocked");
    assert.equal(journeyEvidenceBlocksBuild("**Journey evidence:** not-applicable"), null);
    assert.equal(journeyEvidenceBlocksBuild("**Journey evidence:** blocked"), null);
    assert.equal(journeyRequiresProof("**Journey evidence:** blocked"), true);
    assert.equal(journeyRequiresProof("**Journey evidence:** recorded"), true);
    assert.equal(journeyRequiresProof("**Journey evidence:** not-applicable"), false);
    assert.deepEqual(citedCommitShas("api `8e7ddff9` is on trunk. The word cafe is not."), ["8e7ddff9"]);
    assert.deepEqual(citedCommitShas("no backtick sha"), []);
    assert.equal(journeyEvidenceBlocksBuild("**Verdict:** BUILDABLE"), "missing");
  });

  it("reads a recording URL and a route-test path, and ignores a sentence", () => {
    const text = [
      "**Journey proof:** `https://example.test/artifacts/signup.mp4`",
      "**Journey proof:** `api/integration_test/signup_route_test.dart`",
      "**Journey proof:** the journey was walked",
    ].join("\n");
    assert.deepEqual(parseJourneyProofs(text), [
      { kind: "recording", url: "https://example.test/artifacts/signup.mp4" },
      { kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" },
    ]);
    assert.deepEqual(parseJourneyProofs("**Journey proof:** `https://us.posthog.com/project/456367/replay/0190abcd`"), [
      { kind: "recording", url: "https://us.posthog.com/project/456367/replay/0190abcd" },
    ]);
    assert.deepEqual(
      parseJourneyProofs("**Journey proof:** `https://cloud-agent-artifacts.s3.us-east-1.amazonaws.com/screenshot.png?X-Amz-Expires=900`"),
      [],
    );
  });

  it("accepts not-applicable and a receipt that contains the recording", () => {
    const declared = "**Journey evidence:** recorded\n**Journey proof:** `https://example.test/walk.png`";
    assert.equal(journeyEvidenceProven("**Journey evidence:** not-applicable", "", () => false), true);
    assert.equal(journeyEvidenceProven(declared, declared, () => false), true);
    assert.equal(journeyEvidenceProven(declared, "walked the journey", () => false), false);
  });

  it("accepts a route test only when the file is on the commit", () => {
    const declared =
      "**Journey evidence:** recorded\n**Journey proof:** `api/integration_test/signup_route_test.dart`";
    assert.equal(
      journeyEvidenceProven(
        declared,
        "",
        (repo, path) => repo === "api" && path === "integration_test/signup_route_test.dart",
      ),
      true,
    );
    assert.equal(journeyEvidenceProven(declared, declared, () => false), false);
  });

  it("accepts a blocked line when the route test is on the commit", () => {
    const declared =
      "**Journey evidence:** blocked\n**Journey proof:** `operator-app/test/e2e/create_booking_client_name_lookup_journey_test.dart`";
    assert.equal(
      journeyEvidenceProven(
        declared,
        declared,
        (repo, path) =>
          repo === "operator-app" && path === "test/e2e/create_booking_client_name_lookup_journey_test.dart",
        "{e2e,integration_test,journey,test/e2e}/**",
      ),
      true,
    );
    assert.equal(journeyEvidenceProven(declared, declared, () => false, "{e2e,integration_test,journey,test/e2e}/**"), false);
  });

  it("accepts a journey spec and leaves an api unit spec out", () => {
    const text = [
      "**Journey proof:** `api/test/pay.spec.ts`",
      "**Journey proof:** `api/e2e/signup.spec.ts`",
    ].join("\n");
    assert.deepEqual(parseJourneyProofs(text), [
      { kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" },
    ]);
    const unit = "**Journey evidence:** recorded\n**Journey proof:** `api/test/pay.spec.ts`";
    assert.equal(journeyEvidenceProven(unit, unit, () => true), false);
    const journey = "**Journey evidence:** recorded\n**Journey proof:** `api/e2e/signup.spec.ts`";
    assert.equal(
      journeyEvidenceProven(journey, "", (repo, path) => repo === "api" && path === "e2e/signup.spec.ts"),
      true,
    );
  });

  it("keeps an already-shipped journey in intake until the proof is real", () => {
    const text = "**Verdict:** ALREADY SHIPPED\n**Repos:** `api`\n**Journey evidence:** recorded\n";
    const input = { verdict: "ALREADY SHIPPED" as const, text, priorComments: [], completeStatus: "Delivery Complete", trunkCommit: true };
    assert.equal(parkStateForVerdict(input), null);
    assert.equal(parkStateForVerdict({ ...input, journeyProven: true }), "Delivery Complete");
    assert.equal(
      parkStateForVerdict({
        ...input,
        text: text.replace("recorded", "not-applicable"),
      }),
      "Delivery Complete",
    );
  });

  it("cancels a card that names another ticket as the incident owner", () => {
    const text = "**Verdict:** BUILDABLE\n**RING join:** QUI-1900\n";
    assert.equal(foreignRingJoin(text, "QUI-1901"), "QUI-1900");
    assert.equal(foreignRingJoin(text, "QUI-1900"), null);
    assert.equal(foreignRingJoin("**RING join:** none", "QUI-1901"), null);
    assert.equal(verdictForGround("QUI-1901", text), "DUPLICATE");
    assert.equal(parseVerdict("**Verdict:** DUPLICATE\n"), "DUPLICATE");
    assert.equal(
      parkStateForVerdict({
        verdict: "DUPLICATE",
        text,
        priorComments: [],
        completeStatus: "Deployed to Dev",
      }),
      "Canceled",
    );
  });

  it("parks on the install hold name and stops when that name is missing", () => {
    const text = "**Verdict:** NEEDS RESCOPE\n**Harness packet:** no safe default remains.";
    const input = { verdict: "NEEDS RESCOPE" as const, text, priorComments: [], completeStatus: "Dev Complete" };
    assert.equal(parkStateForVerdict({ ...input, holdStatus: "Shaping" }), "Shaping");
    assert.throws(() => parkStateForVerdict(input), /status\.hold returned nothing/);
  });
});

describe("work order", () => {
  it("parses a buildable packet", () => {
    assert.equal(parseVerdict(PACKET), "BUILDABLE");
    const order = parseWorkOrder(PACKET);
    assert.ok(order);
    assert.deepEqual(order?.repos, ["api"]);
    assert.equal(order?.invariant, "charges-are-idempotent");
    assert.equal(order?.symbols[0], "api/src/pay.ts#charge");
    assert.deepEqual(order?.criteria, [
      { id: "one-charge", text: "Repeating a request creates only one charge.", source: "Issue description" },
    ]);
  });
  it("rejects missing or duplicate acceptance criteria", () => {
    const criterion = "| one-charge | Repeating a request creates only one charge. | Issue description |\n";
    assert.equal(parseWorkOrder(PACKET.replace(criterion, "")), null);
    assert.equal(parseWorkOrder(PACKET.replace("BUILD_PACKET -->", `${criterion}BUILD_PACKET -->`)), null);
  });

  it("rejects a packet that does not cite an invariant", () => {
    assert.equal(parseWorkOrder("**Verdict:** BUILDABLE\n**Repos:** `api`"), null);
  });

  it("reads a GROUNDING_HANDOFF packet and ignores a bare mention of BUILDABLE", () => {
    const handoff = `
<!-- GROUNDING_HANDOFF
VERDICT: BUILDABLE
TIER: B
COMMENT:
**Codebase audit:** **BUILDABLE**
BUILD_PACKET:
**Repos:** \`api, customer-web\`
**Invariant:** \`billing/commission-resolution\`
**Decision:** Keep the one commission snapshot (\`billing/commission-resolution\`).
**Symbols:** \`api/src/pay.ts#charge\`
## Allowlist
- \`api/src/pay.ts\`
## Validation
\`\`\`bash
npm test
\`\`\`
## Stop
One commission path remains.
## Acceptance criteria
| ID | Text | Source |
| --- | --- | --- |
| commission | Keep the single commission snapshot. | Grounding decision |
GROUNDING_HANDOFF -->
The prompt says BUILDABLE, NEEDS DIAGNOSIS.
`;
    assert.equal(parseVerdict(handoff), "BUILDABLE");
    const order = parseWorkOrder(handoff);
    assert.deepEqual(order?.repos, ["api", "customer-web"]);
    const separate = handoff.replace("**Repos:** `api, customer-web`", "**Repos:** `api` `customer-web`");
    assert.deepEqual(parseWorkOrder(separate)?.repos, ["api", "customer-web"]);
    const published = publishedHandoff(handoff);
    assert.match(published, /^\*\*Codebase audit:\*\* \*\*BUILDABLE\*\*/);
    assert.match(published, /<!-- GROUNDING_HANDOFF/);
    assert.equal(parseWorkOrder(published)?.invariant, "billing/commission-resolution");
    assert.equal(publishedHandoff(published), published);
    assert.equal(order?.invariant, "billing/commission-resolution");
    assert.deepEqual(order?.criteria, [
      { id: "commission", text: "Keep the single commission snapshot.", source: "Grounding decision" },
    ]);
    const scoped = handoff.replace(
      `| ID | Text | Source |
| --- | --- | --- |
| commission | Keep the single commission snapshot. | Grounding decision`,
      `| ID | Text | Source | Stages | Repos |
| --- | --- | --- | --- | --- |
| commission | Keep the single commission snapshot. | Grounding decision | dev | api |
| handset | Keep the handset path. | Grounding decision |  | mobile`,
    );
    assert.deepEqual(parseWorkOrder(scoped)?.criteria, [
      { id: "commission", text: "Keep the single commission snapshot.", source: "Grounding decision", stages: ["dev"], repos: ["api"] },
      { id: "handset", text: "Keep the handset path.", source: "Grounding decision", repos: ["mobile"] },
    ]);
    const duplicate = scoped.replace("| dev | api |", "| dev dev | api |");
    assert.equal(parseWorkOrder(duplicate), null);
    assert.equal(order?.validation[0], "npm test");
    assert.equal(parseVerdict("The prompt lists BUILDABLE as a choice."), null);
  });

  it("matches an invariant heading", () => {
    const doc = "# Invariants\n\n## charges-are-idempotent\n\nKeep it.\n";
    assert.equal(invariantExists(doc, "charges-are-idempotent"), true);
    assert.equal(invariantExists(doc, "other"), false);
  });

  it("resolves prefix/slug from a heading file the pack lists", () => {
    const root = mkdtempSync(join(tmpdir(), "delivery-loop-"));
    mkdirSync(join(root, "rules"));
    writeFileSync(join(root, "rules/billing.md"), "## Commission resolution\n");
    const headings = [{ prefix: "billing", file: "rules/billing.md" }];
    assert.equal(invariantExists("# none\n", "billing/commission-resolution", root, headings), true);
    assert.equal(invariantExists("# none\n", "billing/other", root, headings), false);
    assert.equal(invariantExists("# none\n", "billing/commission-resolution", root, []), false);
  });
});

describe("baseline column", () => {
  const order = (table: string) => [
    "**Repos:** `api`",
    "**Allowlist:** `api/src/pay.ts`",
    "**Invariant:** `charges-are-idempotent`",
    "**Decision:** Extend the charge handler.",
    "**Symbols:** `api/src/pay.ts#charge`",
    "**Validation:** `npm test`",
    "**Stop:** One charge path remains.",
    "## Acceptance criteria",
    table,
  ].join("\n");

  it("reads pass and fail, and leaves an empty cell without an expectation", () => {
    const parsed = parseWorkOrder(order([
      "| ID | Text | Source | Baseline |",
      "| --- | --- | --- | --- |",
      "| kept | Existing behavior. | Issue | pass |",
      "| added | New behavior. | Issue | `fail` |",
      "| plain | Not checked early. | Issue | |",
    ].join("\n")));
    assert.deepEqual(parsed?.criteria.map((row) => row.baseline), ["pass", "fail", undefined]);
  });

  it("rejects an unknown expectation and a repeated column", () => {
    const rows = (value: string) => [
      "| ID | Text | Source | Baseline |",
      "| --- | --- | --- | --- |",
      `| a | Text. | Issue | ${value} |`,
    ].join("\n");
    assert.equal(parseWorkOrder(order(rows("sometimes"))), null);
    assert.equal(parseWorkOrder(order([
      "| ID | Text | Source | Baseline | Baseline |",
      "| --- | --- | --- | --- | --- |",
      "| a | Text. | Issue | pass | pass |",
    ].join("\n"))), null);
  });

  it("reads it together with Stages and Repos in any order", () => {
    const parsed = parseWorkOrder(order([
      "| ID | Text | Source | Baseline | Stages | Repos |",
      "| --- | --- | --- | --- | --- | --- |",
      "| a | Text. | Issue | fail | dev | api |",
    ].join("\n")));
    assert.deepEqual(parsed?.criteria[0], { id: "a", text: "Text.", source: "Issue", baseline: "fail", stages: ["dev"], repos: ["api"] });
  });
});

describe("effects column", () => {
  const order = (table: string) => [
    "**Repos:** `api`",
    "**Allowlist:** `api/src/pay.ts`",
    "**Invariant:** `charges-are-idempotent`",
    "**Decision:** Extend the charge handler.",
    "**Symbols:** `api/src/pay.ts#charge`",
    "**Validation:** `npm test`",
    "**Stop:** One charge path remains.",
    "## Acceptance criteria",
    table,
  ].join("\n");

  it("reads read and write, and leaves an empty cell as the default", () => {
    const parsed = parseWorkOrder(order([
      "| ID | Text | Source | Effects |",
      "| --- | --- | --- | --- |",
      "| a | Observes. | Issue | read |",
      "| b | Uploads. | Issue | `write` |",
      "| c | Plain. | Issue | |",
    ].join("\n")));
    assert.deepEqual(parsed?.criteria.map((row) => row.effects), ["read", "write", undefined]);
  });

  it("rejects an unknown value and reads it with Baseline, Stages and Repos in any order", () => {
    assert.equal(parseWorkOrder(order([
      "| ID | Text | Source | Effects |",
      "| --- | --- | --- | --- |",
      "| a | Text. | Issue | destroy |",
    ].join("\n"))), null);
    const parsed = parseWorkOrder(order([
      "| ID | Text | Source | Effects | Baseline | Stages | Repos |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| a | Text. | Issue | write | fail | dev | api |",
    ].join("\n")));
    assert.deepEqual(parsed?.criteria[0], { id: "a", text: "Text.", source: "Issue", effects: "write", baseline: "fail", stages: ["dev"], repos: ["api"] });
  });
});

describe("artifacts line", () => {
  it("reads inspected, none and blocked with the reason on the same line", () => {
    assert.deepEqual(parseArtifacts("x\n**Artifacts:** inspected\ny"), { state: "inspected", detail: "" });
    assert.deepEqual(parseArtifacts("**Artifacts:** none"), { state: "none", detail: "" });
    assert.deepEqual(parseArtifacts("**Artifacts:**   BLOCKED  a.zip is encrypted, b.url needs a login "), {
      state: "blocked",
      detail: "a.zip is encrypted, b.url needs a login",
    });
    assert.equal(parseArtifacts("**Artifacts:** maybe"), null);
    assert.equal(parseArtifacts("no line"), null);
  });

  it("asks for the line only when the tracker reports attachments, and refuses none against them", () => {
    assert.equal(artifactsBlockBuild("no line", 0), null);
    assert.equal(artifactsBlockBuild("no line", 2), "missing");
    assert.equal(artifactsBlockBuild("**Artifacts:** none", 0), null);
    assert.equal(artifactsBlockBuild("**Artifacts:** none", 1), "contradicted");
    assert.equal(artifactsBlockBuild("**Artifacts:** inspected", 3), null);
  });
});
