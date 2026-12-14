import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { workerResultFromStatusBody } from "../adapters/workers.ts";
import { buildRunObservation, engineRef, receiptObjectKey, recordTrace, traceSink } from "./trace.ts";

describe("worker receipt", () => {
  it("keeps vendor ids from the status file and leaves the worker text out", () => {
    const result = workerResultFromStatusBody({
      status: "finished",
      head: "abc",
      vendor: "cursor",
      vendorRunId: "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337",
      text: "secret worker text",
      prompt: "do not copy",
    });
    assert.equal(result?.vendor, "cursor");
    assert.equal(result?.vendorRunId, "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337");
    const observation = buildRunObservation({
      install: "https://github.com/acme/workspace",
      ticket: "QUI-1",
      phase: "ground",
      runId: "run-1",
      status: "finished",
      result: result ?? undefined,
    });
    const encoded = JSON.stringify(observation);
    assert.equal(encoded.includes("secret worker text"), false);
    assert.equal(encoded.includes("do not copy"), false);
    assert.equal(observation.vendorRunId, "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337");
    assert.equal(observation.engineRef, engineRef());
    const version = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")) as { version: string }).version;
    assert.equal(observation.engineRef, `v${version}`);
  });

  it("reads a cursor run id from the delivery run id", () => {
    const observation = buildRunObservation({
      install: "https://github.com/acme/workspace",
      ticket: "QUI-1",
      phase: "build",
      runId: "bc-01a267e5-f7b5-7250-8b14-f0bc9dcbd337",
      status: "finished",
    });
    assert.equal(observation.vendor, "cursor");
    assert.equal(observation.vendorRunId, observation.runId);
  });

  it("posts a receipt and drops it when the sink fails or the url is empty", async () => {
    const bodies: string[] = [];
    const sink = traceSink({ kind: "http", urlEnv: "DELIVERY_LOOP_TRACE_URL" }, {
      DELIVERY_LOOP_TRACE_URL: "https://trace.example/receipts",
    }, async (_url, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    });
    const observation = buildRunObservation({
      install: "https://github.com/acme/workspace",
      ticket: "QUI-1",
      phase: "heal",
      runId: "run-1",
      status: "finished",
      heal: { key: "heal:quality:api:red", choice: "edit", counted: true, cause: "quality failure", owner: "api/src/owner.ts", ownerChange: "changed" },
    });
    await recordTrace(sink, observation);
    assert.equal(bodies.length, 1);
    assert.equal(JSON.parse(bodies[0] ?? "{}").heal.counted, true);
    const empty = traceSink({ kind: "http", urlEnv: "DELIVERY_LOOP_TRACE_URL" }, {}, async () => {
      throw new Error("should not post");
    });
    await recordTrace(empty, observation);
    const failing = traceSink({ kind: "http", urlEnv: "DELIVERY_LOOP_TRACE_URL" }, {
      DELIVERY_LOOP_TRACE_URL: "https://trace.example/receipts",
    }, async () => new Response(null, { status: 500 }));
    await recordTrace(failing, observation);
  });

  it("puts one object per run and drops the receipt when the bucket name is empty", async () => {
    const puts: { bucket: string; key: string; body: string }[] = [];
    const observation = buildRunObservation({
      install: "https://github.com/acme/workspace",
      ticket: "QUI-1",
      phase: "heal",
      runId: "run-1",
      status: "finished",
      heal: { key: "heal:quality:api:red", choice: "unchanged", counted: false, cause: "quality failure", owner: "api/src/owner.ts", ownerChange: "comment-only" },
    });
    assert.equal(receiptObjectKey(observation), "receipts/QUI-1/heal/run-1.json");
    const sink = traceSink(
      { kind: "s3", bucketEnv: "DELIVERY_LOOP_TRACE_BUCKET" },
      { DELIVERY_LOOP_TRACE_BUCKET: "qws-delivery-receipts" },
      fetch,
      async (input) => { puts.push(input); },
    );
    await recordTrace(sink, observation);
    assert.equal(puts.length, 1);
    assert.equal(puts[0]?.bucket, "qws-delivery-receipts");
    assert.equal(puts[0]?.key, "receipts/QUI-1/heal/run-1.json");
    assert.equal(JSON.parse(puts[0]?.body ?? "{}").heal.counted, false);
    const empty = traceSink(
      { kind: "s3", bucketEnv: "DELIVERY_LOOP_TRACE_BUCKET" },
      {},
      fetch,
      async () => { throw new Error("should not put"); },
    );
    await recordTrace(empty, observation);
    const failing = traceSink(
      { kind: "s3", bucketEnv: "DELIVERY_LOOP_TRACE_BUCKET" },
      { DELIVERY_LOOP_TRACE_BUCKET: "qws-delivery-receipts" },
      fetch,
      async () => { throw new Error("put failed"); },
    );
    await recordTrace(failing, observation);
  });
});
