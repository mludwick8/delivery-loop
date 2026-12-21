import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { linearTracker } from "./trackers.ts";

/**
 * Linear schema, introspected 2026-11-12 against api.linear.app:
 * IDComparator.eq is ID. IssueLabelCreateInput.teamId is String.
 */
const schema = {
  "IDComparator.eq": "ID",
  "IssueLabelCreateInput.teamId": "String",
} as const;

describe("Linear label team id", () => {
  it("looks up a label with ID and creates one with String", async () => {
    const queries: string[] = [];
    const linear = linearTracker({
      apiKey: "k",
      team: "APP",
      intakeState: "Todo",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
        queries.push(body.query);
        if (body.query.includes("issues(filter")) {
          return Response.json({
            data: {
              issues: {
                nodes: [{
                  id: "uuid",
                  identifier: "APP-1",
                  title: "Fix",
                  description: "body",
                  state: { name: "Todo" },
                  labels: { nodes: [] },
                  comments: { nodes: [] },
                  inverseRelations: { nodes: [] },
                }],
              },
            },
          });
        }
        if (body.query.includes("issue(id:")) {
          return Response.json({ data: { issue: { labels: { nodes: [] } } } });
        }
        if (body.query.includes("teams(filter")) {
          return Response.json({ data: { teams: { nodes: [{ id: "team-1" }] } } });
        }
        if (body.query.includes("issueLabels")) {
          assert.equal(body.variables.teamId, "team-1");
          return Response.json({ data: { issueLabels: { nodes: [] } } });
        }
        if (body.query.includes("issueLabelCreate")) {
          assert.equal(body.variables.teamId, "team-1");
          assert.equal(body.variables.name, "needs-proof");
          return Response.json({ data: { issueLabelCreate: { issueLabel: { id: "label-1" } } } });
        }
        if (body.query.includes("issueUpdate")) {
          return Response.json({ data: { issueUpdate: { success: true } } });
        }
        return Response.json({ data: {} });
      },
    });
    await linear.addLabel("APP-1", "needs-proof");
    const lookup = queries.find((query) => query.includes("issueLabels"));
    const create = queries.find((query) => query.includes("issueLabelCreate"));
    assert.ok(lookup);
    assert.ok(create);
    assert.match(lookup ?? "", new RegExp(`\\$teamId: ${schema["IDComparator.eq"]}!`));
    assert.match(create ?? "", new RegExp(`\\$teamId: ${schema["IssueLabelCreateInput.teamId"]}!`));
  });
});
