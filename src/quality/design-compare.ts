import { existsSync, readFileSync } from "node:fs";

import { parseClaimDocumentText, type ClaimDocument, type DesignClaim } from "./claim-contract.ts";
import { failureTrace, writeFailureTrace, type QualityFailureTrace } from "./failure-trace.ts";

export type CaptureRecord = {
  route: string;
  png: string;
  sha: string;
  painted: boolean;
  verdict?: "ok" | "fail";
  saw?: string;
  text?: string;
};

export type CompareInput = {
  repo: string;
  sha: string;
  claimsPath: string;
  captures: CaptureRecord[];
};

function captureFor(claim: DesignClaim, captures: CaptureRecord[]): CaptureRecord | undefined {
  return captures.find((capture) => capture.route === claim.place.route);
}

export function compareClaims(document: ClaimDocument, input: CompareInput): QualityFailureTrace[] {
  const failures: QualityFailureTrace[] = [];
  const adapter = document.source.kind;
  if (document.claims.length === 0) {
    failures.push(failureTrace("design-compare", adapter, "claim-missing", "claims", "one or more claims", "none", input.sha, input.repo));
    return failures;
  }
  for (const claim of document.claims) {
    if (claim.place.repo !== input.repo) {
      failures.push(failureTrace("design-compare", adapter, "claim-mismatch", claim.id, input.repo, claim.place.repo, input.sha, input.repo));
      continue;
    }
    const capture = captureFor(claim, input.captures);
    if (!capture) {
      failures.push(failureTrace("design-compare", adapter, "capture-missing", claim.id, claim.place.route, "missing", input.sha, input.repo));
      continue;
    }
    if (capture.sha !== input.sha) {
      failures.push(failureTrace("design-compare", adapter, "sha-mismatch", claim.id, input.sha, capture.sha, input.sha, input.repo));
      continue;
    }
    if (!existsSync(capture.png)) {
      failures.push(failureTrace("design-compare", adapter, "capture-missing", claim.id, "screenshot", capture.png, input.sha, input.repo));
      continue;
    }
    if (capture.verdict !== "ok") {
      failures.push(failureTrace(
        "design-compare",
        adapter,
        "claim-mismatch",
        claim.id,
        claim.expected,
        capture.saw?.trim() || capture.verdict || "no agent verdict",
        input.sha,
        input.repo,
      ));
    }
  }
  return failures;
}

export function runDesignCompare(input: CompareInput): { ok: boolean; trace: QualityFailureTrace[]; text: string } {
  if (!existsSync(input.claimsPath)) {
    const trace = [failureTrace("design-compare", "primitives", "emit-missing", "design-claims", input.claimsPath, "missing", input.sha, input.repo)];
    return { ok: false, trace, text: writeFailureTrace(trace) };
  }
  let document: ClaimDocument;
  try {
    document = parseClaimDocumentText(readFileSync(input.claimsPath, "utf8"));
  } catch (error) {
    const trace = [failureTrace("design-compare", "primitives", "source-unreadable", "design-claims", "claim document", error instanceof Error ? error.message : "unreadable", input.sha, input.repo)];
    return { ok: false, trace, text: writeFailureTrace(trace) };
  }
  const trace = compareClaims(document, input);
  return { ok: trace.length === 0, trace, text: writeFailureTrace(trace) };
}
