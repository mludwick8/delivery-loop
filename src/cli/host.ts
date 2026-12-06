import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  loadSessionSecrets,
  runDevinHost,
  type DevinHostConfig,
} from "../hosts/devin.ts";

function arg(name: string, argv: readonly string[]): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  assert(typeof value === "string" && value.trim(), `${label} must be a string`);
  return value;
}

function optionalNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  assert(Number.isSafeInteger(value) && (value as number) > 0, `${label} must be positive`);
  return value as number;
}

async function devin(argv: readonly string[]): Promise<void> {
  const configPath = arg("--config", argv);
  assert(configPath, "host devin requires --config <path>");
  const raw: unknown = JSON.parse(await readFile(configPath, "utf8"));
  assert(raw && typeof raw === "object" && !Array.isArray(raw), "Host config must be an object");
  const row = raw as Record<string, unknown>;
  const apiKey = process.env.DEVIN_API_KEY?.trim();
  assert(apiKey, "DEVIN_API_KEY is required");
  const secretsFile = optionalString(row.secretsFile, "secretsFile");
  assert(secretsFile, "secretsFile is required");
  const secrets = await loadSessionSecrets(secretsFile);
  const entryCommand = row.entryCommand;
  assert(
    Array.isArray(entryCommand) && entryCommand.every((part) => typeof part === "string"),
    "entryCommand must be a string array",
  );
  const config: DevinHostConfig = {
    apiKey,
    organization: optionalString(row.organization, "organization") ?? "",
    baseUrl: optionalString(row.baseUrl, "baseUrl"),
    repository: optionalString(row.repository, "repository") ?? "",
    checkoutDirectory: optionalString(row.checkoutDirectory, "checkoutDirectory") ?? "",
    entryCommand,
    resultPath: optionalString(row.resultPath, "resultPath") ?? "",
    title: optionalString(row.title, "title") ?? "",
    tags: Array.isArray(row.tags)
      ? row.tags.map((tag) => optionalString(tag, "tag") ?? "")
      : undefined,
    sessionId: optionalString(row.sessionId, "sessionId"),
    sessionIdFile: optionalString(row.sessionIdFile, "sessionIdFile"),
    resultFile: optionalString(row.resultFile, "resultFile"),
    timeoutMs: optionalNumber(row.timeoutMs, "timeoutMs"),
    pollMs: optionalNumber(row.pollMs, "pollMs"),
    secrets,
  };
  const output = await runDevinHost(config);
  if (output.status !== "completed") process.exitCode = 1;
}

const [command, ...rest] = process.argv.slice(2);
if (command === "devin") {
  await devin(rest);
} else {
  console.error("Usage: delivery-loop-host devin --config <path>");
  process.exitCode = command ? 1 : 0;
}
