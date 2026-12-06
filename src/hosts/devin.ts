import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export type HostRunStatus = "completed" | "failed" | "blocked";

export type HostRunOutput = {
  status: HostRunStatus;
  summary: string;
  result: Record<string, unknown>;
};

export type HostSecret = {
  key: string;
  value: string;
  sensitive: true;
};

export type DevinHostConfig = {
  apiKey: string;
  organization: string;
  baseUrl?: string;
  /** Repository slug, for example `owner/repo`. */
  repository: string;
  /** Absolute checkout directory inside the hosted VM. */
  checkoutDirectory: string;
  /** Program and arguments the hosted agent runs exactly once. */
  entryCommand: readonly string[];
  /** Absolute path where the entry command writes its terminal JSON result. */
  resultPath: string;
  title: string;
  tags?: readonly string[];
  sessionId?: string;
  sessionIdFile?: string;
  resultFile?: string;
  timeoutMs?: number;
  pollMs?: number;
  secrets: readonly HostSecret[];
};

export type DevinHostDependencies = {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const SECRET_KEY = /^[A-Z][A-Z0-9_]{0,127}$/;
const ORGANIZATION = /^[A-Za-z0-9_-]+$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function text(value: unknown, label: string, max = 500): string {
  assert(typeof value === "string", `${label} required`);
  const trimmed = value.trim();
  assert(trimmed && trimmed.length <= max, `${label} required`);
  assert(!/[\0\r\n]/.test(trimmed), `${label} must be one line`);
  return trimmed;
}

function absolutePath(value: unknown, label: string): string {
  const path = text(value, label, 4096);
  assert(isAbsolute(path) && resolve(path) === path, `${label} must be absolute`);
  return path;
}

function validateSecrets(value: unknown): HostSecret[] {
  assert(Array.isArray(value), "Host secrets must be an array");
  assert(value.length <= 64, "Too many host secrets");
  const seen = new Set<string>();
  return value.map((item) => {
    assert(item && typeof item === "object" && !Array.isArray(item), "Invalid host secret");
    const row = item as Record<string, unknown>;
    const key = typeof row.key === "string" ? row.key : "";
    const secret = typeof row.value === "string" ? row.value : "";
    assert(SECRET_KEY.test(key) && !seen.has(key), `Invalid host secret: ${key}`);
    assert(secret.length > 0 && secret.length <= 65_536, `Invalid host secret: ${key}`);
    seen.add(key);
    return { key, value: secret, sensitive: true };
  });
}

function shellWord(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function commandLine(command: readonly string[]): string {
  assert(Array.isArray(command) && command.length > 0, "Host entry command required");
  return command
    .map((part) => {
      const value = text(part, "Host entry command part", 4096);
      assert(!/[\0\r\n]/.test(value), "Host entry command must be one line");
      return shellWord(value);
    })
    .join(" ");
}

function assertNoSecretInCommand(command: readonly string[], secrets: readonly HostSecret[]): void {
  const line = commandLine(command);
  for (const secret of secrets) {
    assert(!line.includes(secret.value), "Host entry command must not contain a secret");
  }
}

/** Prompt text never includes secret values. */
export function runnerPrompt(config: {
  checkoutDirectory: string;
  entryCommand: readonly string[];
  resultPath: string;
  secrets?: readonly HostSecret[];
}): string {
  const checkout = absolutePath(config.checkoutDirectory, "Checkout directory");
  const resultPath = absolutePath(config.resultPath, "Result path");
  if (config.secrets) assertNoSecretInCommand(config.entryCommand, config.secrets);
  return [
    "You are a dedicated Delivery Loop runner host.",
    "Do not implement product work yourself, do not use another coding agent, and do not run delivery commands other than the entry command.",
    `The repository is already cloned at ${checkout}.`,
    "Run exactly this command with every provided session secret bound to the command environment:",
    commandLine(config.entryCommand),
    "The command prepares private runtime state and runs until it settles. Do not interrupt it or run extra delivery commands.",
    "Never print, echo, inspect, or copy a secret value.",
    `When the command exits, read ${resultPath} and return its status, a one-line summary, and the parsed JSON result.`,
  ].join("\n\n");
}

export async function loadSessionSecrets(path: string): Promise<HostSecret[]> {
  assert(path, "--secrets-file is required");
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  assert(value && typeof value === "object" && !Array.isArray(value), "Host secrets must be a JSON object");
  return validateSecrets(
    Object.entries(value).map(([key, secret]) => ({ key, value: secret, sensitive: true })),
  );
}

export function outputStatus(session: unknown): HostRunOutput | null {
  if (!session || typeof session !== "object" || Array.isArray(session)) return null;
  const output = (session as { structured_output?: unknown }).structured_output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const row = output as Record<string, unknown>;
  if (row.status !== "completed" && row.status !== "failed" && row.status !== "blocked") {
    return null;
  }
  if (typeof row.summary !== "string") return null;
  if (!row.result || typeof row.result !== "object" || Array.isArray(row.result)) return null;
  if ((row.result as { in_progress?: unknown }).in_progress === true) return null;
  return { status: row.status, summary: row.summary, result: row.result as Record<string, unknown> };
}

type DevinSession = {
  session_id?: string;
  url?: string;
  status?: string;
  status_detail?: string | null;
  structured_output?: unknown;
};

async function request(
  fetchImpl: typeof fetch,
  apiKey: string,
  baseUrl: string,
  path: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  assert(response.ok, `Devin host request failed (HTTP ${response.status})`);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Devin host returned invalid JSON");
  }
}

function sessionPath(organization: string, sessionId: string): string {
  return `/v3/organizations/${organization}/sessions/${sessionId}`;
}

async function recentMessages(
  fetchImpl: typeof fetch,
  apiKey: string,
  baseUrl: string,
  organization: string,
  sessionId: string,
): Promise<unknown[]> {
  try {
    const result = await request(
      fetchImpl,
      apiKey,
      baseUrl,
      `${sessionPath(organization, sessionId)}/messages`,
    );
    const rows = (result as { items?: unknown }).items;
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function writeJson(path: string | undefined, value: unknown): Promise<void> {
  if (!path) return;
  await writeFile(path, JSON.stringify(value, null, 2), { mode: 0o600 });
}

/**
 * Create or observe a Devin VM session that runs one configured entry command.
 * The host owns session lifecycle only; the entry command owns delivery.
 */
export async function runDevinHost(
  config: DevinHostConfig,
  dependencies: DevinHostDependencies = {},
): Promise<HostRunOutput> {
  const apiKey = text(config.apiKey, "Devin API key", 4096);
  const organization = text(config.organization, "Devin organization", 100);
  assert(ORGANIZATION.test(organization), "Devin organization invalid");
  const baseUrl = config.baseUrl ?? "https://api.devin.ai";
  assert(baseUrl === "https://api.devin.ai", "Devin host uses the documented API origin");
  const repository = text(config.repository, "Repository", 200);
  assert(REPOSITORY.test(repository), "Repository must be owner/repo");
  const checkoutDirectory = absolutePath(config.checkoutDirectory, "Checkout directory");
  const resultPath = absolutePath(config.resultPath, "Result path");
  const title = text(config.title, "Session title", 200);
  const secrets = validateSecrets(config.secrets);
  assertNoSecretInCommand(config.entryCommand, secrets);
  const timeoutMs = config.timeoutMs ?? 5 * 60 * 60 * 1000;
  const pollMs = config.pollMs ?? 30_000;
  assert(
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 12 * 60 * 60 * 1000,
    "Host timeout invalid",
  );
  assert(
    Number.isSafeInteger(pollMs) && pollMs >= 1000 && pollMs <= 300_000,
    "Host poll interval invalid",
  );
  const fetchImpl = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  let sessionId = config.sessionId;
  if (sessionId) text(sessionId, "Session id", 100);

  if (!sessionId) {
    const session = (await request(fetchImpl, apiKey, baseUrl, `/v3/organizations/${organization}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        title,
        prompt: runnerPrompt({
          checkoutDirectory,
          entryCommand: config.entryCommand,
          resultPath,
          secrets,
        }),
        repos: [repository],
        memory_enabled: false,
        resumable: true,
        secret_ids: [],
        session_secrets: secrets,
        tags: [...(config.tags ?? []), "delivery-loop-runner"],
        structured_output_required: true,
        structured_output_schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: ["completed", "failed", "blocked"] },
            summary: { type: "string" },
            result: { type: "object", additionalProperties: true },
          },
          required: ["status", "summary", "result"],
        },
      }),
    })) as DevinSession;
    assert(
      typeof session.session_id === "string" && session.session_id,
      "Devin did not return a runner session",
    );
    sessionId = session.session_id;
    await writeJson(config.sessionIdFile, {
      sessionId,
      url: session.url,
      repository,
      startedAt: new Date(now()).toISOString(),
    });
    console.log(`Devin-hosted runner session: ${sessionId}`);
    if (session.url) console.log(session.url);
  }

  const deadline = now() + timeoutMs;
  for (;;) {
    const session = (await request(
      fetchImpl,
      apiKey,
      baseUrl,
      sessionPath(organization, sessionId),
    )) as DevinSession;
    const output = outputStatus(session);
    if (output) {
      await writeJson(config.resultFile, output);
      console.log(JSON.stringify(output, null, 2));
      return output;
    }
    if (session.status === "error" || session.status === "exit") {
      const recent = await recentMessages(fetchImpl, apiKey, baseUrl, organization, sessionId);
      await writeJson(config.resultFile, { session, messages: recent.slice(-5) });
      throw new Error(
        `Devin-hosted runner ended without a result: ${session.status_detail ?? session.status}`,
      );
    }
    if (session.status === "suspended") {
      const recent = await recentMessages(fetchImpl, apiKey, baseUrl, organization, sessionId);
      await writeJson(config.resultFile, { session, messages: recent.slice(-5) });
      throw new Error(
        `Devin-hosted runner suspended: ${session.status_detail ?? "unknown"}`,
      );
    }
    if (session.status === "running" && session.status_detail === "waiting_for_approval") {
      const recent = await recentMessages(fetchImpl, apiKey, baseUrl, organization, sessionId);
      await writeJson(config.resultFile, { session, messages: recent.slice(-5) });
      throw new Error("Devin-hosted runner is waiting for approval");
    }
    if (session.status === "running" && session.status_detail === "waiting_for_user") {
      const recent = await recentMessages(fetchImpl, apiKey, baseUrl, organization, sessionId);
      await writeJson(config.resultFile, { session, messages: recent.slice(-5) });
      throw new Error("Devin-hosted runner stopped for input without a structured result");
    }
    assert(now() < deadline, "Devin-hosted runner timed out");
    console.log(
      `runner ${session.status ?? "unknown"}${session.status_detail ? `/${session.status_detail}` : ""}`,
    );
    await wait(pollMs);
  }
}
