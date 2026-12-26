import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { deflateRawSync } from "node:zlib";

import { emitPacketClaims, emitTextClaims, readZipEntries } from "./claim-adapters.ts";
import { parseClaimDocumentText, writeClaimDocument } from "./claim-contract.ts";
import { emitClaims, emitDrift } from "./claim-emit.ts";
import { runDesignCompare } from "./design-compare.ts";
import { parseFailureTraceText, writeFailureTrace } from "./failure-trace.ts";

function storedZip(name: string, body: string, method = 0): Buffer {
  const nameBytes = Buffer.from(name);
  const raw = Buffer.from(body);
  const data = method === 8 ? deflateRawSync(raw) : raw;
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(method, 8);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(raw.length, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  return Buffer.concat([header, nameBytes, data]);
}

describe("quality failure trace", () => {
  it("accepts the closed record and rejects free text", () => {
    const text = writeFailureTrace([{
      gate: "design-compare",
      adapter: "text",
      reasonCode: "claim-mismatch",
      claim: "customer-web:/book:copy:primary-button",
      expected: "Book a wash",
      actual: "Continue",
      sha: "aaa111",
      repo: "customer-web",
    }]);
    const records = parseFailureTraceText(text);
    assert.equal(records[0]?.expected, "Book a wash");
    assert.throws(() => parseFailureTraceText("Continue"), /not JSON/);
    assert.throws(() => parseFailureTraceText(JSON.stringify([{ gate: "design-compare" }])), /unknown or missing/);
  });
});

describe("claim adapters", () => {
  it("writes the same claim shape from text and packet", () => {
    const text = emitTextClaims({
      repo: "customer-web",
      route: "/book",
      locator: "ticket-spec",
      text: "copy: Book a wash\n",
    });
    assert.equal(text.claims[0]?.expected, "Book a wash");
    assert.equal(text.source.kind, "text");
    const zip = storedZip("spec.txt", "copy: Book a wash\n");
    const packet = emitPacketClaims({
      repo: "customer-web",
      route: "/book",
      locator: "linear-zip",
      entries: readZipEntries(zip),
    });
    assert.equal(packet.source.kind, "packet");
    assert.equal(packet.claims[0]?.expected, "Book a wash");
    assert.equal(packet.claims[0]?.kind, text.claims[0]?.kind);
    const deflated = emitPacketClaims({
      repo: "customer-web",
      route: "/book",
      locator: "linear-zip",
      entries: readZipEntries(storedZip("spec.txt", "copy: Book a wash\n", 8)),
    });
    assert.equal(deflated.claims[0]?.expected, "Book a wash");
  });
});

describe("design-compare", () => {
  it("fails a copy mismatch and writes the shared trace", () => {
    const dir = mkdtempSync(join(tmpdir(), "design-compare-"));
    const claimsPath = join(dir, "design-claims.json");
    const png = join(dir, "browser.png");
    writeFileSync(png, "png");
    writeFileSync(claimsPath, writeClaimDocument(emitTextClaims({
      repo: "customer-web",
      route: "/book",
      locator: "ticket-spec",
      text: "copy: Book a wash\n",
    })));
    const result = runDesignCompare({
      repo: "customer-web",
      sha: "aaa111",
      claimsPath,
      captures: [{ route: "/book", png, sha: "aaa111", painted: true, verdict: "fail", saw: "Continue" }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.trace[0]?.reasonCode, "claim-mismatch");
    assert.equal(result.trace[0]?.actual, "Continue");
    const missing = runDesignCompare({
      repo: "customer-web",
      sha: "aaa111",
      claimsPath,
      captures: [{ route: "/book", png, sha: "aaa111", painted: true, text: "Book a wash" }],
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.trace[0]?.actual, "no agent verdict");
    const passed = runDesignCompare({
      repo: "customer-web",
      sha: "bbb222",
      claimsPath,
      captures: [{ route: "/book", png, sha: "bbb222", painted: true, verdict: "ok", saw: "Book a wash" }],
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.trace.length, 0);
  });

  it("fails when the committed emit drifts from the regenerated emit", () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-drift-"));
    const source = join(dir, "spec.txt");
    const committed = join(dir, "design-claims.json");
    writeFileSync(source, "copy: Book a wash\n");
    const regenerated = emitClaims({
      adapter: "text",
      repo: "customer-web",
      route: "/book",
      locator: source,
      sourcePath: source,
    });
    writeFileSync(committed, writeClaimDocument(regenerated));
    assert.equal(emitDrift(committed, regenerated), false);
    writeFileSync(source, "copy: Continue\n");
    const drifted = emitClaims({
      adapter: "text",
      repo: "customer-web",
      route: "/book",
      locator: source,
      sourcePath: source,
    });
    assert.equal(emitDrift(committed, drifted), true);
    parseClaimDocumentText(writeClaimDocument(regenerated));
  });
});
