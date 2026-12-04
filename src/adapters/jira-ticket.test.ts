import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { jiraComment, jiraIssueToTicket } from "./jira-ticket.ts";

const options = { approvalFieldId: "customfield_1" };

function issue(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "10001",
    key: "APP-1",
    fields: {
      summary: "Title",
      description: "Body",
      issuetype: { id: "1", name: "Story" },
      status: { name: "To Do" },
      assignee: null,
      labels: ["a"],
      attachment: [],
      issuelinks: [],
      customfield_1: { value: "Approved" },
      ...fields,
    },
  };
}

function without(name: string): Record<string, unknown> {
  const row = issue();
  delete (row.fields as Record<string, unknown>)[name];
  return row;
}

describe("jiraIssueToTicket", () => {
  it("builds a ticket from a complete issue", () => {
    const ticket = jiraIssueToTicket(issue(), [], options);
    assert.equal(ticket.identifier, "APP-1");
    assert.deepEqual(ticket.attachments, []);
    assert.deepEqual(ticket.fieldValues, { customfield_1: { value: "Approved" } });
    assert.match(ticket.criteriaRevision, /^[0-9a-f]{64}$/);
  });

  it("throws on an omitted list unless the transport drops empty lists", () => {
    for (const name of ["attachment", "issuelinks"]) {
      assert.throws(() => jiraIssueToTicket(without(name), [], options), /missing/);
    }
    const lenient = { ...options, omittedEmptyLists: true };
    const dropped = issue();
    delete (dropped.fields as Record<string, unknown>).attachment;
    delete (dropped.fields as Record<string, unknown>).issuelinks;
    const ticket = jiraIssueToTicket(dropped, [], lenient);
    assert.deepEqual(ticket.attachments, []);
    assert.deepEqual(ticket.blockedBy, []);
    assert.equal(ticket.criteriaRevision, jiraIssueToTicket(issue(), [], options).criteriaRevision);
  });

  it("still rejects a present value that is not a list", () => {
    const lenient = { ...options, omittedEmptyLists: true };
    assert.throws(() => jiraIssueToTicket(issue({ attachment: "none" }), [], lenient), /missing attachments/);
    assert.throws(() => jiraIssueToTicket(issue({ issuelinks: null }), [], lenient), /missing issue links/);
  });

  it("rejects missing required fields and keeps other lists strict", () => {
    assert.throws(() => jiraIssueToTicket(without("summary"), [], options), /missing summary/);
    assert.throws(() => jiraIssueToTicket(without("labels"), [], { ...options, omittedEmptyLists: true }), /missing labels/);
    assert.throws(() => jiraIssueToTicket(without("customfield_1"), [], options), /configured field/);
  });

  it("reads a blocker link", () => {
    const ticket = jiraIssueToTicket(issue({
      issuelinks: [{
        id: "7",
        type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
        inwardIssue: { key: "APP-2", fields: { status: { name: "In Progress" } } },
      }],
    }), [], options);
    assert.deepEqual(ticket.blockedBy, [{ identifier: "APP-2", stateName: "In Progress" }]);
  });
});

describe("jiraComment", () => {
  it("reads ADF bodies and requires a body", () => {
    const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] };
    assert.deepEqual(jiraComment({ body, created: "2026-01-01T00:00:00Z" }), { body: "hi\n", createdAt: "2026-01-01T00:00:00Z" });
    assert.throws(() => jiraComment({}), /missing body/);
  });
});
