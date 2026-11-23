import { criteriaRevision, isJsonValue } from "./ticket-revision.ts";
import type { JsonValue, Ticket, TicketAttachment, TicketComment } from "./types.js";

/**
 * Turns Jira issue JSON into a Ticket, whatever fetched it: REST, an MCP tool, or a relay.
 * The shape must match the Jira issue payload. A missing required field throws.
 */
export type JiraTicketOptions = {
  approvalFieldId: string;
  /**
   * Some transports drop an empty `attachment` or `issuelinks` list instead of
   * returning `[]`. Set this to read an absent list as empty. A present value that
   * is not a list still throws.
   */
  omittedEmptyLists?: boolean;
};

export function jiraObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Jira issue is missing ${label}`);
  }
  return value as Record<string, unknown>;
}

export function jiraString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Jira issue is missing ${label}`);
  return value;
}

export function jiraList(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Jira issue is missing ${label}`);
  return value;
}

export function jiraText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  if (Array.isArray(value)) return value.map(jiraText).join("");
  const node = value as Record<string, unknown>;
  if (typeof node.text === "string") return node.text;
  if (node.type === "hardBreak") return "\n";
  const content = Array.isArray(node.content) ? node.content.map(jiraText).join("") : "";
  return ["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(String(node.type))
    ? `${content}\n`
    : content;
}

export function jiraIssueKey(issue: unknown): string {
  return jiraString(jiraObject(issue, "issue data").key, "issue key");
}

export function jiraComment(row: unknown): TicketComment {
  const comment = jiraObject(row, "comment");
  if (!Object.prototype.hasOwnProperty.call(comment, "body")) throw new Error("Jira comment is missing body");
  return {
    body: jiraText(comment.body),
    createdAt: typeof comment.created === "string" ? comment.created : undefined,
  };
}

function jsonField(fields: Record<string, unknown>, name: string): JsonValue {
  if (!Object.prototype.hasOwnProperty.call(fields, name)) throw new Error(`Jira issue is missing configured field ${name}`);
  const value = fields[name];
  if (!isJsonValue(value)) throw new Error(`Jira configured field ${name} is not JSON`);
  return value;
}

export function jiraIssueToTicket(
  issue: Record<string, unknown>,
  comments: TicketComment[],
  opts: JiraTicketOptions,
): Ticket {
  const key = jiraIssueKey(issue);
  const id = jiraString(issue.id, "issue ID");
  const issueFields = jiraObject(issue.fields, "issue fields");
  const optionalList = (name: string): unknown =>
    opts.omittedEmptyLists && issueFields[name] === undefined ? [] : issueFields[name];
  if (!Object.prototype.hasOwnProperty.call(issueFields, "description")) {
    throw new Error("Jira issue is missing description field");
  }
  const title = jiraString(issueFields.summary, "summary");
  const body = jiraText(issueFields.description);
  const issueTypeField = jiraObject(issueFields.issuetype, "issue type");
  const issueType = jiraString(issueTypeField.name, "issue type name");
  const issueTypeId = jiraString(issueTypeField.id, "issue type ID");
  const stateName = jiraString(jiraObject(issueFields.status, "status").name, "status name");
  if (!Object.prototype.hasOwnProperty.call(issueFields, "assignee")) {
    throw new Error("Jira issue is missing assignee field");
  }
  const assignee = issueFields.assignee === null ? null : jiraObject(issueFields.assignee, "assignee");
  const assigneeValue = assignee && [assignee.accountId, assignee.key, assignee.name, assignee.id]
    .find((value) => typeof value === "string" || typeof value === "number");
  if (assignee && assigneeValue === undefined) throw new Error("Jira assignee is missing an identifier");
  const labels = jiraList(issueFields.labels, "labels").map((label) => jiraString(label, "label"));
  const approval = { [opts.approvalFieldId]: jsonField(issueFields, opts.approvalFieldId) };
  const attachments: TicketAttachment[] = jiraList(optionalList("attachment"), "attachments").map((value) => {
    const attachment = jiraObject(value, "attachment metadata");
    const rawId = attachment.id;
    if (typeof rawId !== "string" && typeof rawId !== "number") throw new Error("Jira attachment is missing ID");
    return {
      id: String(rawId),
      filename: jiraString(attachment.filename, "attachment filename"),
      mimeType: jiraString(attachment.mimeType, "attachment MIME type"),
      sourceUrl: jiraString(attachment.content, "attachment source URL"),
    };
  });
  const links: JsonValue[] = [];
  const blockedBy: Ticket["blockedBy"] = [];
  const seenBlockers = new Set<string>();
  for (const value of jiraList(optionalList("issuelinks"), "issue links")) {
    const link = jiraObject(value, "issue link");
    const rawId = link.id;
    if (typeof rawId !== "string" && typeof rawId !== "number") throw new Error("Jira issue link is missing ID");
    const type = jiraObject(link.type, "issue link type");
    const typeName = jiraString(type.name, "issue link type name");
    const inward = jiraString(type.inward, "inward link name");
    const outward = jiraString(type.outward, "outward link name");
    const inwardIssue = link.inwardIssue === undefined ? null : jiraObject(link.inwardIssue, "inward linked issue");
    const outwardIssue = link.outwardIssue === undefined ? null : jiraObject(link.outwardIssue, "outward linked issue");
    if (Boolean(inwardIssue) === Boolean(outwardIssue)) throw new Error("Jira issue link has ambiguous direction");
    const direction = inwardIssue ? "inward" : "outward";
    const linkedIssue = inwardIssue ?? outwardIssue!;
    const linkedKey = jiraString(linkedIssue.key, "linked issue key");
    const relation = direction === "inward" ? inward : outward;
    links.push({
      id: String(rawId),
      type: typeName,
      direction,
      relation,
      issueKey: linkedKey,
    });
    if (["is blocked by", "blocked by"].includes(relation.trim().toLowerCase())) {
      const linkedFields = jiraObject(linkedIssue.fields, "blocking issue fields");
      const blockerStatus = jiraString(jiraObject(linkedFields.status, "blocking issue status").name, "blocking issue status name");
      if (!seenBlockers.has(linkedKey)) {
        seenBlockers.add(linkedKey);
        blockedBy.push({ identifier: linkedKey, stateName: blockerStatus });
      }
    }
  }
  return {
    id,
    identifier: key,
    title,
    body,
    stateName,
    labels,
    issueType,
    assigneeId: assigneeValue === undefined ? null : String(assigneeValue),
    fieldValues: approval,
    attachments,
    criteriaRevision: criteriaRevision({
      title,
      description: body,
      issueType,
      issueTypeIdentity: issueTypeId,
      fieldValues: approval,
      links,
      attachments,
    }),
    blockedBy,
    comments,
  };
}
