import { readFileSync } from "node:fs";

import { emitFrameClaims, emitPacketClaims, emitPrimitiveClaims, emitTextClaims, readZipEntries } from "./claim-adapters.ts";
import { claimDocumentsEqual, parseClaimDocumentText, writeClaimDocument, type ClaimDocument } from "./claim-contract.ts";

export type EmitRequest = {
  adapter: "frame" | "text" | "packet" | "primitives";
  repo: string;
  route: string;
  locator: string;
  catalogPath?: string;
  sourcePath?: string;
  frame?: unknown;
};

export function emitClaims(request: EmitRequest): ClaimDocument {
  if (request.adapter === "primitives") {
    if (!request.catalogPath) throw new Error("primitives adapter needs a catalog");
    return emitPrimitiveClaims({ repo: request.repo, route: request.route, catalogPath: request.catalogPath });
  }
  if (request.adapter === "text") {
    if (!request.sourcePath) throw new Error("text adapter needs a source file");
    return emitTextClaims({
      repo: request.repo,
      route: request.route,
      locator: request.locator,
      text: readFileSync(request.sourcePath, "utf8"),
    });
  }
  if (request.adapter === "packet") {
    if (!request.sourcePath) throw new Error("packet adapter needs a zip");
    return emitPacketClaims({
      repo: request.repo,
      route: request.route,
      locator: request.locator,
      entries: readZipEntries(readFileSync(request.sourcePath)),
    });
  }
  if (request.frame === undefined) throw new Error("frame adapter needs frame JSON");
  return emitFrameClaims({
    repo: request.repo,
    route: request.route,
    locator: request.locator,
    frame: request.frame,
  });
}

export function emitDrift(committedPath: string, regenerated: ClaimDocument): boolean {
  const committed = parseClaimDocumentText(readFileSync(committedPath, "utf8"));
  return !claimDocumentsEqual(committed, regenerated);
}

export { writeClaimDocument };
