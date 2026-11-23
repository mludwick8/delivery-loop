import { createHash } from "node:crypto";
import type { JsonValue, TicketAttachment } from "./types.js";

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return Boolean(value) && typeof value === "object" && Object.values(value).every(isJsonValue);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").trim();
}

export function criteriaRevision(input: {
  title: string;
  description: string;
  issueType: string | null;
  issueTypeIdentity?: string | null;
  fieldValues: Record<string, JsonValue>;
  links: unknown[];
  attachments: TicketAttachment[];
}): string {
  const links = input.links.map(canonicalJson).sort();
  const attachments = input.attachments
    .map(({ id, filename, mimeType }) => ({ id, filename, mimeType }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const content = {
    title: normalizeText(input.title),
    description: normalizeText(input.description),
    issueType: input.issueType,
    issueTypeIdentity: input.issueTypeIdentity ?? null,
    fields: input.fieldValues,
    links,
    attachments,
  };
  return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

