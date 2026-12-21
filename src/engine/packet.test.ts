import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  artifactsBlockBuild,
  artifactsBlockHandoff,
  citedCommitShas,
  handoffText,
  invariantExists,
  parseArtifacts,
  journeyEvidenceBlocksBuild,
  journeyEvidenceProven,
  journeyRequiresProof,
  parseJourneyEvidence,
  parseJourneyProofs,
  parsePriorRequest,
  parseVerdict,
  readHandoff,
  acceptanceMatrixText,
  parseWorkOrder,
  publishedHandoff,
  citesQuery,
  diagnosisSettled,
  intakeAnswerBody,
  intakeAnswerCurrent,
  investigationBlocksBuild,
  priorRequestBlocksBuild,
  parkStateForVerdict,
  foreignRingJoin,
  joinedEvidenceNote,
  readHandoff,
  verdictForGround,
  type HandoffDraft,
} from "./packet.ts";

function handoff(patch?: (draft: HandoffDraft) => void): string {
  return handoffText(patch);
}

const PACKET = handoff((draft) => {
  draft.workOrder!.decision = "Keep the charge idempotent by extending the existing handler.";
  draft.workOrder!.stop = "The same handler is the only charge path.";
  draft.workOrder!.criteria = [
    { id: "one-charge", text: "Repeating a request creates only one charge.", source: "Issue description" },
  ];
});

describe("prior request", () => {
  it("allows none, kept, and replaced with any ticket id", () => {
    assert.deepEqual(parsePriorRequest(handoff((d) => { d.priorRequest = { kind: "none" }; })), { kind: "none" });
    assert.deepEqual(parsePriorRequest(handoff((d) => { d.priorRequest = { kind: "kept" }; })), { kind: "kept" });
    assert.deepEqual(parsePriorRequest(handoff((d) => { d.priorRequest = { kind: "replaced", identifier: "ACME-100" }; })), {
      kind: "replaced",
      identifier: "ACME-100",
    });
    assert.equal(priorRequestBlocksBuild(handoff((d) => { d.priorRequest = { kind: "none" }; })), null);
    assert.equal(priorRequestBlocksBuild(handoff((d) => { d.priorRequest = { kind: "replaced", identifier: "API-9" }; })), null);
  });

  it("records ask as allowed, and still blocks a missing field and replaced without an id", () => {
    assert.equal(priorRequestBlocksBuild(handoff((d) => { d.priorRequest = { kind: "ask" }; })), null);
    assert.equal(priorRequestBlocksBuild(handoff((d) => { d.priorRequest = { kind: "kept" }; })), null);
    assert.equal(priorRequestBlocksBuild(handoff((d) => { d.priorRequest = { kind: "replaced", identifier: "" }; })), "replaced");
    assert.equal(priorRequestBlocksBuild(handoff((d) => { d.priorRequest = null; })), "missing");
  });

  it("rejects a prose line", () => {
    assert.equal(parsePriorRequest("**Prior request:** none — cleanup"), null);
    assert.equal(readHandoff("**Prior request:** kept"), null);
  });
});

describe("investigation", () => {
  it("lets a handoff build when it did not cite a query", () => {
    assert.equal(citesQuery(handoff((d) => { d.evidence = "not-applicable"; })), false);
    assert.equal(citesQuery("**Runtime evidence:** blocked"), false);
    assert.equal(investigationBlocksBuild(handoff()), null);
  });

  it("blocks a cited query that names no killed alternative", () => {
    assert.equal(citesQuery(handoff((d) => { d.evidence = "queried"; })), true);
    assert.equal(citesQuery("**Runtime evidence:** queried — outbox"), false);
    assert.equal(investigationBlocksBuild(handoff((d) => { d.evidence = "queried"; })), "unkilled");
    assert.equal(investigationBlocksBuild(handoff((d) => {
      d.evidence = "queried";
      d.killedAlternatives = ["none"];
    })), "unkilled");
    assert.equal(investigationBlocksBuild(handoff((d) => {
      d.evidence = "queried";
      d.killedAlternatives = ["not-applicable"];
    })), "unkilled");
    assert.equal(investigationBlocksBuild(handoff((d) => {
      d.evidence = "queried";
      d.killedAlternatives = ["the table said sent"];
    })), "unkilled");
  });

  it("allows a cited query once a probe killed an alternative", () => {
    const text = handoff((d) => {
      d.evidence = "queried";
      d.killedAlternatives = ["the outside system already failed — probe: replayed the request and the outside system accepted it"];
    });
    assert.equal(investigationBlocksBuild(text), null);
  });
});

describe("journey evidence", () => {
  it("blocks a missing field and lets a blocked field build", () => {
    assert.equal(parseJourneyEvidence(handoff((d) => { d.journeyEvidence = "recorded"; })), "recorded");
    assert.equal(parseJourneyEvidence(handoff((d) => { d.journeyEvidence = "not-applicable"; })), "not-applicable");
    assert.equal(parseJourneyEvidence(handoff((d) => { d.journeyEvidence = "blocked"; })), "blocked");
    assert.equal(journeyEvidenceBlocksBuild(handoff((d) => { d.journeyEvidence = "not-applicable"; })), null);
    assert.equal(journeyEvidenceBlocksBuild(handoff((d) => { d.journeyEvidence = "blocked"; })), null);
    assert.equal(journeyRequiresProof(handoff((d) => { d.journeyEvidence = "blocked"; })), true);
    assert.equal(journeyRequiresProof(handoff((d) => { d.journeyEvidence = "recorded"; })), true);
    assert.equal(journeyRequiresProof(handoff((d) => { d.journeyEvidence = "not-applicable"; })), false);
    assert.deepEqual(citedCommitShas(handoff((d) => { d.citedCommits = ["8e7ddff9"]; })), ["8e7ddff9"]);
    assert.deepEqual(citedCommitShas("api `8e7ddff9` is on trunk. The word cafe is not."), []);
    assert.equal(journeyEvidenceBlocksBuild(handoff((d) => { d.journeyEvidence = null; })), "missing");
  });

  it("reads a recording URL and a route-test path, and ignores a sentence", () => {
    const text = JSON.stringify([
      { kind: "recording", url: "https://example.test/artifacts/signup.mp4" },
      { kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" },
    ]);
    assert.deepEqual(parseJourneyProofs(text), [
      { kind: "recording", url: "https://example.test/artifacts/signup.mp4" },
      { kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" },
    ]);
    assert.deepEqual(parseJourneyProofs(JSON.stringify([
      { kind: "recording", url: "https://us.posthog.com/project/456367/replay/0190abcd" },
    ])), [
      { kind: "recording", url: "https://us.posthog.com/project/456367/replay/0190abcd" },
    ]);
    assert.deepEqual(parseJourneyProofs(JSON.stringify([
      { kind: "recording", url: "https://cloud-agent-artifacts.s3.us-east-1.amazonaws.com/screenshot.png?X-Amz-Expires=900" },
    ])), []);
    assert.deepEqual(parseJourneyProofs("the journey was walked"), []);
  });

  it("accepts not-applicable and a receipt that contains the recording", () => {
    const declared = handoff((d) => {
      d.journeyEvidence = "recorded";
      d.journeyProofs = [{ kind: "recording", url: "https://example.test/walk.png" }];
    });
    assert.equal(journeyEvidenceProven(handoff((d) => { d.journeyEvidence = "not-applicable"; }), "", () => false), true);
    assert.equal(journeyEvidenceProven(declared, declared, () => false, undefined, true), true);
    assert.equal(journeyEvidenceProven(declared, declared, () => false), false);
    assert.equal(journeyEvidenceProven(declared, "walked the journey", () => false, undefined, true), false);
  });

  it("keeps the stronger journey evidence when ground and the build receipt disagree", () => {
    const skip = handoff((d) => { d.journeyEvidence = "not-applicable"; });
    const raised = handoff((d) => {
      d.journeyEvidence = "recorded";
      d.journeyProofs = [{ kind: "recording", url: "https://example.test/walk.png" }];
    });
    const blocked = handoff((d) => { d.journeyEvidence = "blocked"; });
    assert.equal(journeyRequiresProof(`${skip}\n${raised}`), true);
    assert.equal(journeyRequiresProof(`${raised}\n${skip}`), true);
    assert.equal(journeyRequiresProof(`${skip}\n${blocked}`), true);
    assert.equal(journeyEvidenceProven(skip, raised, () => false, undefined, true), true);
    assert.equal(journeyEvidenceProven(skip, blocked, () => false, undefined, true), false);
    assert.equal(journeyEvidenceProven(raised, skip, () => false, undefined, true), false);
    assert.equal(journeyEvidenceProven(`${skip}\n${raised}`, raised, () => false, undefined, true), true);
  });

  it("accepts a route test only when the file is on the commit", () => {
    const declared = handoff((d) => {
      d.journeyEvidence = "recorded";
      d.journeyProofs = [{ kind: "route-test", repo: "api", path: "integration_test/signup_route_test.dart" }];
    });
    assert.equal(
      journeyEvidenceProven(
        declared,
        "",
        (repo, path) => repo === "api" && path === "integration_test/signup_route_test.dart",
        undefined,
        true,
      ),
      true,
    );
    assert.equal(journeyEvidenceProven(declared, declared, () => false, undefined, true), false);
    assert.equal(
      journeyEvidenceProven(
        declared,
        "",
        (repo, path) => repo === "api" && path === "integration_test/signup_route_test.dart",
      ),
      false,
    );
  });

  it("accepts a blocked line when the route test is on the commit", () => {
    const declared = handoff((d) => {
      d.journeyEvidence = "blocked";
      d.journeyProofs = [{
        kind: "route-test",
        repo: "operator-app",
        path: "test/e2e/create_booking_client_name_lookup_journey_test.dart",
      }];
    });
    const spec = "{e2e,integration_test,journey,test/e2e}/**";
    assert.equal(
      journeyEvidenceProven(
        declared,
        declared,
        (repo, path) =>
          repo === "operator-app" && path === "test/e2e/create_booking_client_name_lookup_journey_test.dart",
        spec,
        true,
      ),
      true,
    );
    assert.equal(journeyEvidenceProven(declared, declared, () => false, spec, true), false);
  });

  it("keeps blocked journey evidence when a pretty-printed ground is joined to a build receipt", () => {
    const declared = JSON.stringify(JSON.parse(handoff((d) => {
      d.journeyEvidence = "blocked";
      d.journeyProofs = [];
    })), null, 2);
    const receipt = "The route test is on the commit.\nJourney proof is not recorded.";
    const stdout = JSON.stringify([{
      kind: "route-test",
      repo: "api",
      path: "test/e2e/storefront-name-save.spec.ts",
    }]);
    const spec = "{e2e,integration_test,journey,test/e2e}/**";
    assert.equal(parseJourneyEvidence(declared), "blocked");
    assert.equal(
      journeyEvidenceProven(
        declared,
        `${receipt}\n${stdout}`,
        (repo, path) => repo === "api" && path === "test/e2e/storefront-name-save.spec.ts",
        spec,
        true,
      ),
      true,
    );
    assert.equal(journeyEvidenceProven(declared, `${receipt}\n${stdout}`, () => false, spec, true), false);
  });

  it("reads journey evidence from each fence when a receipt repeats the ground", () => {
    const body = JSON.stringify(JSON.parse(handoff((d) => {
      d.journeyEvidence = "blocked";
      d.journeyProofs = [];
    })), null, 2);
    const fenced = `Audit\n\n\`\`\`json\n${body}\n\`\`\``;
    const receipt = `${fenced}\n\n${fenced}\n\nbuild finished`;
    const stdout = JSON.stringify([{
      kind: "route-test",
      repo: "operator-app",
      path: "integration_test/choose_navigation_app_sheet_test.dart",
    }]);
    const spec = "{e2e,integration_test,journey,test/e2e}/**";
    const joined = `${fenced}\n${receipt}\n${stdout}`;
    // This fork reads one handoff out of prose, so the join resolves directly.
    assert.equal(parseJourneyEvidence(joined), "blocked");
    assert.equal(parseJourneyEvidence(receipt), "blocked");
    assert.equal(
      journeyEvidenceProven(
        joined,
        `${receipt}\n${stdout}`,
        (repo, path) => repo === "operator-app" && path === "integration_test/choose_navigation_app_sheet_test.dart",
        spec,
        true,
      ),
      true,
    );
    assert.equal(journeyEvidenceProven(joined, `${receipt}\n${stdout}`, () => false, spec, true), false);
  });

  it("accepts a journey spec and leaves an api unit spec out", () => {
    const text = JSON.stringify([
      { kind: "route-test", repo: "api", path: "test/pay.spec.ts" },
      { kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" },
    ]);
    assert.deepEqual(parseJourneyProofs(text), [
      { kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" },
    ]);
    const unit = handoff((d) => {
      d.journeyEvidence = "recorded";
      d.journeyProofs = [{ kind: "route-test", repo: "api", path: "test/pay.spec.ts" }];
    });
    assert.equal(journeyEvidenceProven(unit, unit, () => true, undefined, true), false);
    const journey = handoff((d) => {
      d.journeyEvidence = "recorded";
      d.journeyProofs = [{ kind: "route-test", repo: "api", path: "e2e/signup.spec.ts" }];
    });
    assert.equal(
      journeyEvidenceProven(journey, "", (repo, path) => repo === "api" && path === "e2e/signup.spec.ts", undefined, true),
      true,
    );
  });

  it("keeps an already-shipped journey in intake until the proof is real", () => {
    const text = handoff((d) => {
      d.verdict = "ALREADY SHIPPED";
      d.workOrder = null;
      d.repos = ["api"];
      d.journeyEvidence = "recorded";
    });
    const input = { verdict: "ALREADY SHIPPED" as const, text, priorComments: [], completeStatus: "Delivery Complete", trunkCommit: true };
    assert.equal(parkStateForVerdict(input), null);
    assert.equal(parkStateForVerdict({ ...input, journeyProven: true }), "Delivery Complete");
    assert.equal(
      parkStateForVerdict({
        ...input,
        text: handoff((d) => {
          d.verdict = "ALREADY SHIPPED";
          d.workOrder = null;
          d.repos = ["api"];
          d.journeyEvidence = "not-applicable";
        }),
      }),
      "Delivery Complete",
    );
  });

  it("cancels a card that names another ticket as the incident owner", () => {
    const text = handoff((d) => { d.ringJoin = "QUI-1900"; });
    assert.equal(foreignRingJoin(text, "QUI-1901"), "QUI-1900");
    assert.equal(foreignRingJoin(text, "QUI-1900"), null);
    assert.equal(foreignRingJoin(handoff((d) => { d.ringJoin = "none"; }), "QUI-1901"), null);
    assert.equal(verdictForGround("QUI-1901", text), "DUPLICATE");
    assert.equal(parseVerdict(handoff((d) => { d.verdict = "DUPLICATE"; })), "DUPLICATE");
    assert.equal(
      parkStateForVerdict({
        verdict: "DUPLICATE",
        text,
        priorComments: [],
        completeStatus: "Deployed to Dev",
      }),
      "Canceled",
    );
    const note = joinedEvidenceNote("QUI-1901", "Payment failed", "stripe:in_1 stack", text);
    assert.match(note, /^Evidence kept from QUI-1901\./);
    assert.match(note, /Payment failed/);
    assert.match(note, /stripe:in_1 stack/);
    assert.match(note, /\*\*RING join:\*\* QUI-1900/);
  });

  it("parks on the install hold name and stops when that name is missing", () => {
    const text = handoff((d) => {
      d.verdict = "NEEDS RESCOPE";
      d.harnessPacket = true;
      d.comment = "no safe default remains.";
    });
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
    const missing = handoff((d) => { d.workOrder!.criteria = []; });
    assert.equal(parseWorkOrder(missing), null);
    const duplicate = handoff((d) => {
      const row = d.workOrder!.criteria[0]!;
      d.workOrder!.criteria = [row, { ...row }];
    });
    assert.equal(parseWorkOrder(duplicate), null);
  });

  it("rejects a packet that does not cite an invariant", () => {
    assert.equal(parseWorkOrder(handoff((d) => { d.workOrder = null; d.repos = ["api"]; })), null);
    assert.equal(parseWorkOrder("**Verdict:** BUILDABLE\n**Repos:** `api`"), null);
  });

  it("keeps the first text that is an acceptance matrix", () => {
    const note = handoff((d) => {
      d.verdict = "ALREADY SHIPPED";
      d.workOrder = null;
      d.repos = [];
      d.comment = "Trunk already has the fix.";
    });
    assert.equal(acceptanceMatrixText([note, PACKET]), PACKET);
    assert.equal(acceptanceMatrixText([PACKET, note]), PACKET);
    assert.equal(acceptanceMatrixText([note, "no packet"]), null);
  });

  it("reads one fenced object and ignores a bare mention of BUILDABLE", () => {
    const body = handoff((d) => {
      d.comment = "Codebase audit";
      d.workOrder!.repos = ["api", "customer-web"];
      d.workOrder!.invariant = "billing/commission-resolution";
      d.workOrder!.decision = "Keep the one commission snapshot (billing/commission-resolution).";
      d.workOrder!.criteria = [
        { id: "commission", text: "Keep the single commission snapshot.", source: "Grounding decision" },
      ];
    });
    const wrapped = `The prompt says BUILDABLE, NEEDS DIAGNOSIS.\n\n\`\`\`json\n${body}\n\`\`\``;
    assert.equal(parseVerdict(wrapped), "BUILDABLE");
    const order = parseWorkOrder(wrapped);
    assert.deepEqual(order?.repos, ["api", "customer-web"]);
    const published = publishedHandoff(wrapped);
    assert.match(published, /Keep the one commission snapshot/);
    assert.equal(parseWorkOrder(published), null);
    assert.equal(publishedHandoff(published), published);
    assert.equal(order?.invariant, "billing/commission-resolution");
    const scoped = handoff((d) => {
      d.workOrder!.criteria = [
        { id: "commission", text: "Keep the single commission snapshot.", source: "Grounding decision", stages: ["dev"], repos: ["api"] },
        { id: "handset", text: "Keep the handset path.", source: "Grounding decision", repos: ["mobile"] },
      ];
    });
    assert.deepEqual(parseWorkOrder(scoped)?.criteria, [
      { id: "commission", text: "Keep the single commission snapshot.", source: "Grounding decision", stages: ["dev"], repos: ["api"] },
      { id: "handset", text: "Keep the handset path.", source: "Grounding decision", repos: ["mobile"] },
    ]);
    const doubled = handoff((d) => {
      d.workOrder!.criteria = [
        { id: "commission", text: "Keep the single commission snapshot.", source: "Grounding decision", stages: ["dev", "dev"], repos: ["api"] },
      ];
    });
    assert.equal(parseWorkOrder(doubled), null);
    assert.equal(order?.validation[0], "npm test");
    assert.equal(parseVerdict("The prompt lists BUILDABLE as a choice."), null);
  });

  it("finds one valid handoff among prose and other fenced JSON", () => {
    const body = handoff((d) => {
      d.comment = "Codebase audit";
    });
    const wrapped = [
      "I inspected the repository.",
      "```json",
      '{"unrelated":true}',
      "```",
      "The final handoff follows.",
      "```json",
      body,
      "```",
    ].join("\n");
    assert.equal(parseWorkOrder(wrapped)?.repos[0], "api");
  });

  it("rejects two distinct valid handoff objects", () => {
    const other = handoff((d) => {
      d.comment = "Different handoff";
    });
    const wrapped = `\`\`\`json\n${handoff()}\n\`\`\`\n\`\`\`json\n${other}\n\`\`\``;
    assert.equal(parseWorkOrder(wrapped), null);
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

  it("treats a queried diagnosis as a finished answer for this criteria revision", () => {
    const queried = handoff((draft) => {
      draft.verdict = "NEEDS DIAGNOSIS";
      draft.evidence = "queried";
    });
    const unread = handoff((draft) => {
      draft.verdict = "NEEDS DIAGNOSIS";
      draft.evidence = null;
    });
    assert.equal(diagnosisSettled(queried), true);
    assert.equal(diagnosisSettled(unread), false);
    assert.equal(diagnosisSettled(handoff()), false);
    const revision = "a".repeat(64);
    const body = intakeAnswerBody(revision);
    assert.equal(intakeAnswerCurrent(body, revision), true);
    assert.equal(intakeAnswerCurrent(body, "b".repeat(64)), false);
  });
});

describe("baseline and effects criterion fields", () => {
  const criteria = (rows: unknown) => {
    const handoff = handoffText((draft) => {
      draft.workOrder!.criteria = rows as never;
    });
    return readHandoff(handoff)?.workOrder?.criteria;
  };

  it("reads baseline and effects and omits absent defaults", () => {
    const parsed = criteria([
      { id: "kept", text: "Existing behavior.", source: "Issue", baseline: "pass" },
      { id: "added", text: "New behavior.", source: "Issue", baseline: "fail", effects: "write" },
      { id: "plain", text: "Not checked early.", source: "Issue" },
    ]);
    assert.deepEqual(parsed?.map((row) => row.baseline), ["pass", "fail", undefined]);
    assert.deepEqual(parsed?.map((row) => row.effects), [undefined, "write", undefined]);
  });

  it("rejects unknown baseline or effects values", () => {
    for (const patch of [{ baseline: "sometimes" }, { effects: "destroy" }]) {
      const handoff = handoffText((draft) => {
        draft.workOrder!.criteria = [
          { id: "a", text: "Text.", source: "Issue", ...patch },
        ] as never;
      });
      assert.equal(readHandoff(handoff)?.workOrder, null);
    }
  });

  it("keeps stage and repo scope together with the execution contract", () => {
    const parsed = criteria([
      {
        id: "a",
        text: "Text.",
        source: "Issue",
        baseline: "fail",
        effects: "write",
        stages: ["dev"],
        repos: ["api"],
      },
    ]);
    assert.deepEqual(parsed?.[0], {
      id: "a",
      text: "Text.",
      source: "Issue",
      baseline: "fail",
      effects: "write",
      stages: ["dev"],
      repos: ["api"],
    });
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

  it("accepts the typed handoff field and rejects a false empty account", () => {
    const handoff = readHandoff(handoffText((draft) => {
      draft.artifacts = { state: "inspected", detail: "all three files" };
    }));
    assert.deepEqual(handoff?.artifacts, { state: "inspected", detail: "all three files" });
    assert.equal(handoff && artifactsBlockHandoff(handoff, 3), null);
    const none = readHandoff(handoffText((draft) => {
      draft.artifacts = { state: "none", detail: "" };
    }));
    assert.equal(none && artifactsBlockHandoff(none, 1), "contradicted");
  });
});
