import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { WorkerResult } from "../adapters/types.ts";
import type { TraceConfig } from "../schema/pack.ts";

/** Classification of an owner edit, when a client records one. */
export type OwnerChangeKind = "changed" | "missing" | "new-file" | "comment-only" | "test-only";

/** One finished worker run. The ticket loop does not read this back. */
export type RunObservation = {
  schemaVersion: 1;
  install: string;
  ticket: string;
  phase: string;
  engineRef: string;
  runId: string;
  status: "finished" | "failed";
  head?: string;
  branches?: { repoUrl: string; branch: string }[];
  vendor?: string;
  vendorRunId?: string;
  heal?: {
    key: string;
    choice: "edit" | "wait" | "login" | "unparsed" | "unchanged";
    counted: boolean;
    cause?: string;
    owner?: string;
    ownerChange?: OwnerChangeKind;
  };
};

export type TraceSink = {
  record(observation: RunObservation): Promise<void>;
};

export const noopTraceSink: TraceSink = {
  async record() {},
};

const VENDOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const VENDOR_RUN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CURSOR_RUN = /^bc-[A-Za-z0-9-]+$/;

let cachedEngineRef: string | undefined;

export function engineRef(): string {
  if (cachedEngineRef) return cachedEngineRef;
  const packagePath = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");
  const version = (JSON.parse(readFileSync(packagePath, "utf8")) as { version: string }).version;
  cachedEngineRef = `v${version}`;
  return cachedEngineRef;
}

export function vendorOf(runId: string, result?: WorkerResult): { vendor?: string; vendorRunId?: string } {
  const vendor = result?.vendor?.trim() ?? "";
  const vendorRunId = result?.vendorRunId?.trim() ?? "";
  if (VENDOR.test(vendor) && VENDOR_RUN.test(vendorRunId)) return { vendor, vendorRunId };
  if (CURSOR_RUN.test(runId)) return { vendor: "cursor", vendorRunId: runId };
  return {};
}

export function buildRunObservation(input: {
  install: string;
  ticket: string;
  phase: string;
  runId: string;
  status: "finished" | "failed";
  engineRef?: string;
  result?: WorkerResult;
  heal?: RunObservation["heal"];
}): RunObservation {
  const vendor = vendorOf(input.runId, input.result);
  const head = input.result?.head?.trim() ?? "";
  const branches = input.result?.branches?.filter((row) => row.repoUrl && row.branch);
  return {
    schemaVersion: 1,
    install: input.install,
    ticket: input.ticket,
    phase: input.phase,
    engineRef: input.engineRef ?? engineRef(),
    runId: input.runId,
    status: input.status,
    ...(head ? { head } : {}),
    ...(branches && branches.length > 0 ? { branches } : {}),
    ...vendor,
    ...(input.heal ? { heal: input.heal } : {}),
  };
}

export type ObjectPut = (input: { bucket: string; key: string; body: string }) => Promise<void>;

/** Prefix the install's bucket policy allows the delivery role to write. */
export const RECEIPT_KEY_PREFIX = "receipts";

export function receiptObjectKey(observation: RunObservation): string {
  const part = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return `${RECEIPT_KEY_PREFIX}/${part(observation.ticket)}/${part(observation.phase)}/${part(observation.runId)}.json`;
}

async function putReceiptObject(input: { bucket: string; key: string; body: string }): Promise<void> {
  const { PutObjectCommand, S3Client } = await import("@aws-sdk/client-s3");
  const client = new S3Client({ region: process.env.AWS_REGION?.trim() || "us-east-1" });
  await client.send(new PutObjectCommand({
    Bucket: input.bucket,
    Key: input.key,
    Body: input.body,
    ContentType: "application/json",
  }));
}

export function traceSink(
  config: TraceConfig | undefined,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
  putObject: ObjectPut = putReceiptObject,
): TraceSink {
  if (!config || config.kind === "none") return noopTraceSink;
  if (config.kind === "s3") {
    const bucketEnv = config.bucketEnv;
    return {
      async record(observation) {
        const bucket = env[bucketEnv]?.trim() ?? "";
        if (!bucket) return;
        await putObject({
          bucket,
          key: receiptObjectKey(observation),
          body: JSON.stringify(observation),
        });
      },
    };
  }
  const urlEnv = config.urlEnv;
  return {
    async record(observation) {
      const url = env[urlEnv]?.trim() ?? "";
      if (!url) return;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(observation),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`trace sink status ${response.status}`);
    },
  };
}

/** A sink failure stays here. The ticket still moves. */
export async function recordTrace(sink: TraceSink, observation: RunObservation): Promise<void> {
  try {
    await sink.record(observation);
  } catch {
    return;
  }
}
