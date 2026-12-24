import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { parseClaimDocumentText, type ClaimDocument, type DesignClaim } from "./claim-contract.ts";
import { failureTrace, writeFailureTrace, type QualityFailureTrace } from "./failure-trace.ts";

export type CaptureRecord = {
  route: string;
  png: string;
  sha: string;
  painted: boolean;
  text?: string;
};

export type CompareInput = {
  repo: string;
  sha: string;
  claimsPath: string;
  captures: CaptureRecord[];
};

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

export function readCaptureText(png: string): string {
  const result = spawnSync("tesseract", [png, "stdout", "--psm", "6"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || "capture text is unreadable");
  }
  return result.stdout;
}

function captureFor(claim: DesignClaim, captures: CaptureRecord[]): CaptureRecord | undefined {
  return captures.find((capture) => capture.route === claim.place.route);
}

function claimMatches(claim: DesignClaim, captureText: string): boolean {
  const haystack = normalize(captureText);
  const needle = normalize(claim.expected);
  if (claim.kind === "token") return haystack.includes(needle) || captureText.toLowerCase().includes(claim.expected.toLowerCase());
  return haystack.includes(needle);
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
    if (!capture.painted || !existsSync(capture.png)) {
      failures.push(failureTrace("design-compare", adapter, capture.painted ? "capture-missing" : "capture-unpainted", claim.id, "painted screenshot", capture.png, input.sha, input.repo));
      continue;
    }
    let text = capture.text;
    if (text === undefined) {
      try {
        text = readCaptureText(capture.png);
      } catch (error) {
        failures.push(failureTrace("design-compare", adapter, "source-unreadable", claim.id, claim.expected, error instanceof Error ? error.message : "unreadable", input.sha, input.repo));
        continue;
      }
    }
    if (!claimMatches(claim, text)) {
      failures.push(failureTrace("design-compare", adapter, "claim-mismatch", claim.id, claim.expected, text.trim().slice(0, 200) || "empty capture text", input.sha, input.repo));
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
