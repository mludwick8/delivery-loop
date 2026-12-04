import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { workerJournal } from "./worker-journal.ts";

it("reserves once and reuses the bound remote identity after restart", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "delivery-worker-journal-")));
  const fingerprint = "a".repeat(64);
  try {
    const journal = workerJournal(directory);
    assert.deepEqual(journal.reserve("one", fingerprint), { state: "new" });
    assert.deepEqual(journal.lookup("one"), { state: "unknown" });
    assert.deepEqual(journal.reserve("one", fingerprint), { state: "unknown" });
    writeFileSync(join(directory, "one.lock"), "", { mode: 0o600 });
    assert.throws(() => journal.bind("one", fingerprint, "session-1"));
    assert.deepEqual(journal.reserve("one", fingerprint), { state: "unknown" });
    unlinkSync(join(directory, "one.lock"));
    journal.bind("one", fingerprint, "session-1");
    assert.deepEqual(workerJournal(directory).lookup("one"), { state: "bound", remoteId: "session-1" });
    assert.deepEqual(workerJournal(directory).reserve("one", fingerprint), { state: "bound", remoteId: "session-1" });
    assert.throws(() => journal.reserve("one", "b".repeat(64)), /another request/);
    assert.throws(() => journal.bind("one", fingerprint, "session-2"), /another session/);
    assert(!readFileSync(join(directory, "one.json"), "utf8").includes("prompt"));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("fails closed on invalid, insecure, linked, or incomplete records", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "delivery-worker-journal-")));
  const fingerprint = "a".repeat(64);
  try {
    const journal = workerJournal(directory);
    assert.throws(() => journal.reserve("../bad", fingerprint), /operation ID/);
    assert.throws(() => journal.reserve("oversized", fingerprint, "\u0001".repeat(2000)), /too large/);
    assert.throws(() => journal.reserve("oversized-id", fingerprint, "\u0001".repeat(1320)), /too large/);
    writeFileSync(join(directory, "partial.json"), "{", { mode: 0o600 });
    assert.throws(() => journal.reserve("partial", fingerprint));
    symlinkSync(join(directory, "partial.json"), join(directory, "linked.json"));
    assert.throws(() => journal.reserve("linked", fingerprint));
    writeFileSync(join(directory, "insecure.json"), "{}", { mode: 0o600 });
    chmodSync(join(directory, "insecure.json"), 0o644);
    assert.throws(() => journal.reserve("insecure", fingerprint), /private/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("persists a finalized handoff once and rejects replacement output", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "delivery-worker-output-")));
  const fingerprint = "a".repeat(64);
  const output = JSON.stringify({ text: "handoff", base_sha: "b".repeat(40) });
  try {
    const journal = workerJournal(directory);
    journal.reserve("op-final", fingerprint, "binding");
    assert.throws(() => journal.bindOutput("op-final", fingerprint, "session-1", "{"), /output/);
    assert.throws(() => journal.bindOutput("op-final", fingerprint, "session-1", "[]"), /output/);
    journal.bindOutput("op-final", fingerprint, "session-1", output);
    assert.deepEqual(workerJournal(directory).lookup("op-final"),
      { state: "bound", remoteId: "session-1", binding: "binding", output });
    journal.bindOutput("op-final", fingerprint, "session-1", output);
    assert.throws(() => journal.bindOutput("op-final", fingerprint, "session-1", JSON.stringify({ text: "changed" })), /output changed/);
    assert.throws(() => journal.bindOutput("op-final", fingerprint, "session-2", output), /another session/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("persists a terminal failure once and replays it", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "delivery-worker-terminal-")));
  const fingerprint = "a".repeat(64);
  try {
    const journal = workerJournal(directory);
    journal.reserve("accept", fingerprint, "binding");
    journal.bindTerminal("accept", fingerprint, "session-1", "policy rejected");
    assert.deepEqual(workerJournal(directory).lookup("accept"),
      { state: "bound", remoteId: "session-1", binding: "binding", terminal: "policy rejected" });
    journal.bindTerminal("accept", fingerprint, "session-1", "policy rejected");
    assert.throws(() => journal.bindTerminal("accept", fingerprint, "session-1", "changed"), /terminal result changed/);
    assert.throws(() => journal.bindTerminal("accept", fingerprint, "session-2", "policy rejected"), /another session/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("accepts a finalization output that fills the bounded record", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "delivery-worker-output-boundary-")));
  const fingerprint = "a".repeat(64);
  const output = JSON.stringify({ text: "x".repeat(1024 * 1024 - 64) });
  try {
    const journal = workerJournal(directory);
    journal.reserve("op-final", fingerprint, "binding");
    journal.bindOutput("op-final", fingerprint, "session-1", output);
    const saved = workerJournal(directory).lookup("op-final");
    assert.equal(saved.state, "bound");
    if (saved.state === "bound") assert.equal(saved.output, output);
    const escaped = JSON.stringify({ text: '"\\'.repeat(200_000) });
    assert(Buffer.byteLength(escaped) <= 1024 * 1024);
    journal.reserve("escaped", fingerprint, "binding");
    journal.bindOutput("escaped", fingerprint, "session-1", escaped);
    const escapedSaved = workerJournal(directory).lookup("escaped");
    assert.equal(escapedSaved.state, "bound");
    if (escapedSaved.state === "bound") assert.equal(escapedSaved.output, escaped);
    assert.throws(() => journal.bindOutput("op-final", fingerprint, "session-1",
      JSON.stringify({ text: "x".repeat(1024 * 1024) })), /output/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("atomically persists only bounded completed receipts in private runner state", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "delivery-worker-receipt-")));
  const fingerprint = "a".repeat(64);
  const receipt = { status: "finished" as const, text: "handoff", branch: "work/item", head: "b".repeat(40),
    branches: [{ repoUrl: "https://example.invalid/repo", branch: "work/item" }] };
  const { text, ...metadata } = receipt;
  const storedReceipt = { ...metadata, textHash: createHash("sha256").update(text).digest("hex") };
  try {
    const journal = workerJournal(directory);
    journal.reserve("accept", fingerprint, "binding");
    assert.throws(() => journal.bind("accept", fingerprint, "session-1", { status: "running", text: "" }), /receipt/);
    assert.throws(() => journal.bind("accept", fingerprint, "session-1", { status: "finished", text: "x".repeat(128 * 1024 + 1) }), /receipt/);
    assert.deepEqual(journal.lookup("accept"), { state: "unknown", binding: "binding" });
    journal.bind("accept", fingerprint, "session-1", receipt);
    assert.equal(statSync(join(directory, "accept.json")).mode & 0o777, 0o600);
    assert.deepEqual(workerJournal(directory).lookup("accept"), { state: "bound", remoteId: "session-1", binding: "binding", receipt: storedReceipt });
    assert(!readFileSync(join(directory, "accept.json"), "utf8").includes("handoff"));
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { workerJournal } from ${JSON.stringify(new URL("./worker-journal.ts", import.meta.url).href)}; process.stdout.write(JSON.stringify(workerJournal(process.argv[1]).lookup("accept")));`, directory], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { state: "bound", remoteId: "session-1", binding: "binding", receipt: storedReceipt });
    assert.throws(() => journal.bind("accept", fingerprint, "session-1", { ...receipt, head: "c".repeat(40) }), /receipt changed/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
