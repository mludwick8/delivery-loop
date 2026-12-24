import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

import { readCatalog } from "../design/check.ts";
import { parseFigmaTarget } from "../engine/design-gate.ts";
import { readClaimDocument, type ClaimDocument, type DesignClaim } from "./claim-contract.ts";

function revisionOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function claimId(repo: string, route: string, kind: DesignClaim["kind"], name: string): string {
  return `${repo}:${route}:${kind}:${name}`;
}

export function emitTextClaims(input: {
  repo: string;
  route: string;
  locator: string;
  text: string;
}): ClaimDocument {
  const claims: DesignClaim[] = [];
  for (const line of input.text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(copy|token|primitive|layout|presence)\s*:\s*(.+)$/.exec(trimmed);
    if (!match) continue;
    const kind = match[1] as DesignClaim["kind"];
    const expected = match[2]!.trim();
    claims.push({
      id: claimId(input.repo, input.route, kind, expected),
      place: { repo: input.repo, route: input.route },
      kind,
      expected,
    });
  }
  if (claims.length === 0) {
    const expected = input.text.trim();
    if (!expected) throw new Error("text spec is empty");
    claims.push({
      id: claimId(input.repo, input.route, "copy", "spec"),
      place: { repo: input.repo, route: input.route },
      kind: "copy",
      expected,
    });
  }
  return readClaimDocument({
    source: { kind: "text", locator: input.locator, revision: revisionOf(input.text) },
    claims,
  });
}

export function emitPrimitiveClaims(input: { repo: string; route: string; catalogPath: string }): ClaimDocument {
  const catalogText = readFileSync(input.catalogPath, "utf8");
  const catalog = readCatalog(input.catalogPath);
  const claims: DesignClaim[] = catalog.primitives.map((primitive) => ({
    id: claimId(input.repo, input.route, "primitive", primitive.name),
    place: { repo: input.repo, route: input.route },
    kind: "primitive",
    expected: primitive.name,
  }));
  return readClaimDocument({
    source: { kind: "primitives", locator: input.catalogPath, revision: revisionOf(catalogText) },
    claims,
  });
}

export function emitFrameClaims(input: {
  repo: string;
  route: string;
  locator: string;
  frame: unknown;
}): ClaimDocument {
  const texts = collectFrameText(input.frame);
  if (texts.length === 0) throw new Error("frame has no text claims");
  const revision = revisionOf(JSON.stringify(input.frame));
  return readClaimDocument({
    source: { kind: "frame", locator: input.locator, revision },
    claims: texts.map((expected, index) => ({
      id: claimId(input.repo, input.route, "copy", `frame-${index + 1}`),
      place: { repo: input.repo, route: input.route },
      kind: "copy" as const,
      expected,
    })),
  });
}

function collectFrameText(value: unknown, acc: string[] = []): string[] {
  if (!value || typeof value !== "object") return acc;
  if (Array.isArray(value)) {
    for (const item of value) collectFrameText(item, acc);
    return acc;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.characters === "string" && record.characters.trim()) acc.push(record.characters.trim());
  for (const child of Object.values(record)) collectFrameText(child, acc);
  return acc;
}

export function emitPacketClaims(input: {
  repo: string;
  route: string;
  locator: string;
  entries: { name: string; bytes: Buffer }[];
}): ClaimDocument {
  const claimFile = input.entries.find((entry) => /(^|\/)design-claims\.json$/.test(entry.name));
  if (claimFile) {
    const document = readClaimDocument(JSON.parse(claimFile.bytes.toString("utf8")));
    return readClaimDocument({
      source: { kind: "packet", locator: input.locator, revision: revisionOf(claimFile.bytes.toString("utf8")) },
      claims: document.claims.map((claim) => ({
        ...claim,
        place: { repo: input.repo, route: claim.place.route || input.route },
      })),
    });
  }
  const textFile = input.entries.find((entry) => /\.(txt|md)$/.test(entry.name));
  if (!textFile) throw new Error("packet has no claim document or text spec");
  const emitted = emitTextClaims({
    repo: input.repo,
    route: input.route,
    locator: input.locator,
    text: textFile.bytes.toString("utf8"),
  });
  return readClaimDocument({
    source: { kind: "packet", locator: input.locator, revision: emitted.source.revision },
    claims: emitted.claims,
  });
}

export function readZipEntries(bytes: Buffer): { name: string; bytes: Buffer }[] {
  const entries: { name: string; bytes: Buffer }[] = [];
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (bytes.readUInt32LE(offset) !== 0x04034b50) break;
    const method = bytes.readUInt16LE(offset + 8);
    const compressed = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const start = offset + 30 + nameLength + extraLength;
    const payload = bytes.subarray(start, start + compressed);
    let body: Buffer;
    if (method === 0) body = Buffer.from(payload);
    else if (method === 8) body = inflateRawSync(payload);
    else throw new Error(`packet entry ${name} uses an unsupported compression method`);
    if (!name.endsWith("/")) entries.push({ name, bytes: body });
    offset = start + compressed;
  }
  if (entries.length === 0) throw new Error("packet zip is unreadable");
  return entries;
}

export async function fetchFigmaFrameJson(url: string, token: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const target = parseFigmaTarget(url);
  if (!target) throw new Error("frame locator is not a Figma URL");
  if (!token.trim()) throw new Error("FIGMA_ACCESS_TOKEN is unset");
  const path = target.nodeId
    ? `/v1/files/${encodeURIComponent(target.fileKey)}/nodes?ids=${encodeURIComponent(target.nodeId)}`
    : `/v1/files/${encodeURIComponent(target.fileKey)}`;
  const response = await fetchImpl(`https://api.figma.com${path}`, {
    headers: { "X-Figma-Token": token },
  });
  if (!response.ok) throw new Error(`figma read failed: ${response.status}`);
  return response.json();
}
