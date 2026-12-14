import { createHash, randomUUID } from "node:crypto";
import "./credential-vocabulary.ts";

import { credentialFetch, noteCredential, type CredentialNoteFn, type CredentialReacquire } from "../engine/credential-log.ts";
import { liveCredential, reacquireEnv } from "../engine/credentials.ts";
import {
  isAgentCapacityRefusal,
  orderedCursorApiKeys,
} from "./cursor-runtime.ts";
import {
  DEFAULT_WORKER_HTTP_MAX_WAIT_MS,
  DEFAULT_WORKER_HTTP_POLL_MS,
  type WorkerHttpHeaders,
  type WorkerHttpRequest,
  type WorkerHttpStatusStore,
} from "../schema/pack.ts";
import type { InstallationToken } from "./github-mint.ts";
import type { FetchLike, WorkerAdapter, WorkerResult, WorkerStart } from "./types.js";

async function poll(
  read: () => Promise<WorkerResult>,
  opts?: { attempts?: number; sleepMs?: number },
): Promise<WorkerResult> {
  const attempts = opts?.attempts ?? 30;
  for (let i = 0; i < attempts; i++) {
    const result = await read();
    if (result.status !== "running") return result;
    if (opts?.sleepMs) await new Promise((r) => setTimeout(r, opts.sleepMs));
  }
  // The last read was still running, so the worker may still be active.
  return { status: "failed", text: "worker join timed out" };
}

function terminalFailure(text: string): WorkerResult {
  return { status: "failed", failure: "terminal", text };
}

function uncertainFailure(text: string): WorkerResult {
  return { status: "failed", failure: "uncertain", text };
}

const HTTP_PENDING = new Set(["pending", "running"]);

export type WorkerHttpToken = {
  /** Minted installation token when that command is set, otherwise the forge token. */
  mint(): Promise<InstallationToken>;
  /** Forge token, or the minted token when the runner identity is mint. The value is not written. */
  forge(): InstallationToken | Promise<InstallationToken>;
  /** Drops the minted installation token so the next `mint` replaces it. */
  invalidate?(): void;
};

function headerToken(name: string, value: string): string {
  if (name.toLowerCase() !== "authorization") return value;
  if (/^(Bearer|Basic|Token)\s+\S+/i.test(value)) return value;
  return `Bearer ${value}`;
}

function credentialSlot(slots: string[]): string {
  if (slots.includes("mint")) return "mint";
  if (slots.includes("gh-token")) return "gh-token";
  return "worker-http";
}

async function resolveHeaderMap(
  map: WorkerHttpHeaders | undefined,
  legacyToken: string | undefined,
  env: Record<string, string | undefined>,
  tokens: WorkerHttpToken | undefined,
): Promise<{ headers: Record<string, string>; slot: string }> {
  const headers: Record<string, string> = {};
  const slots: string[] = [];
  for (const [name, source] of Object.entries(map ?? {})) {
    let value = "";
    let slot = "worker-http";
    if (source === "mint") {
      const minted = await tokens?.mint();
      value = minted?.token ?? "";
      slot = minted?.slot ?? "mint";
    } else if (source === "gh-token") {
      const forge = await Promise.resolve(tokens?.forge());
      value = forge?.token ?? "";
      slot = forge?.slot ?? "gh-token";
    } else {
      value = env[source] ?? "";
    }
    if (!value) throw new Error(`worker http header ${name} is missing source ${source}`);
    headers[name] = headerToken(name, value);
    slots.push(slot);
  }
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "authorization") && legacyToken) {
    headers.Authorization = headerToken("Authorization", legacyToken);
    slots.push("worker-http");
  }
  return { headers, slot: credentialSlot(slots) };
}

function headerReacquire(
  map: WorkerHttpHeaders | undefined,
  env: Record<string, string | undefined>,
  tokens: WorkerHttpToken | undefined,
): CredentialReacquire | undefined {
  const steps: CredentialReacquire[] = [];
  const sources = new Set(Object.values(map ?? {}));
  if ((sources.has("mint") || sources.has("gh-token")) && tokens?.invalidate) {
    steps.push(async () => {
      tokens.invalidate?.();
      await tokens.mint();
      return true;
    });
  }
  for (const source of sources) {
    if (source === "mint" || source === "gh-token") continue;
    const renew = reacquireEnv(source, env);
    if (renew) steps.push(renew);
  }
  if (steps.length === 0) return undefined;
  return async () => {
    let ok = false;
    for (const step of steps) {
      if (await step()) ok = true;
    }
    return ok;
  };
}

/** `{id}` is replaced. A path with no placeholder gains the id as its last segment. */
export function workerHttpStatusUrl(template: string, id: string): string {
  const encoded = encodeURIComponent(id);
  if (template.includes("{id}")) return template.replaceAll("{id}", encoded);
  return `${template.replace(/\/$/, "")}/${encoded}`;
}

function parseBranches(value: unknown): WorkerResult["branches"] {
  if (!Array.isArray(value)) return undefined;
  const rows: { repoUrl: string; branch: string }[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const record = row as { repoUrl?: unknown; branch?: unknown };
    if (typeof record.repoUrl !== "string" || typeof record.branch !== "string") continue;
    rows.push({ repoUrl: record.repoUrl, branch: record.branch });
  }
  return rows.length > 0 ? rows : undefined;
}

function resultRecord(value: unknown): Record<string, unknown> | null {
  let record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!record) return null;
  if (typeof record.status !== "string" && record.encoding === "base64" && typeof record.content === "string") {
    try {
      const decoded = Buffer.from(record.content.replace(/\s+/g, ""), "base64").toString("utf8");
      const parsed = JSON.parse(decoded) as unknown;
      record =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return record;
}

export type WorkerHttpFiles = {
  /** Returns the write status and the forge login recorded on the commit, when it has one. */
  write(input: {
    repo: string;
    branch: string;
    path: string;
    text: string;
    message?: string;
  }): Promise<{ status: number; actor: string }>;
  read(input: { repo: string; branch: string; path: string }): Promise<{ status: number; text: string }>;
};

export type WorkerHttpIssueClient = {
  open(input: {
    repo: string;
    title: string;
    body: string;
    labels?: string[];
  }): Promise<{ status: number; number: number }>;
  assign(input: { repo: string; number: number; assignee: string }): Promise<number>;
  /** Login when the seed commit did not record one. */
  actor(): Promise<string>;
};

/** GitHub issue body limit. A larger start record is stored as a file. */
export const WORKER_REQUEST_BODY_MAX = 65536;

export function workerHttpRequestPath(recordPath: string): string {
  if (recordPath.endsWith(".json")) return `${recordPath.slice(0, -".json".length)}.request.json`;
  return `${recordPath}.request.json`;
}

export function fencedJson(value: unknown): string {
  return "```json\n" + JSON.stringify(value) + "\n```";
}

export function workerHttpStorePath(template: string, id: string): string {
  const safe = /^[A-Za-z0-9._-]+$/.test(id) ? id : encodeURIComponent(id);
  return template.replaceAll("{id}", safe);
}

function pendingWorkerRecord(input: {
  id: string;
  repoUrl: string;
  baseRef: string;
  requestedAt: string;
  phase?: WorkerStart["phase"];
}): string {
  return JSON.stringify({
    status: "pending",
    id: input.id,
    repoUrl: input.repoUrl,
    baseRef: input.baseRef,
    requestedAt: input.requestedAt,
    ...(input.phase ? { phase: input.phase } : {}),
  });
}

/**
 * A finished run that used another model than the one requested is failed.
 * A worker that reports no model passes unless the client requires the echo.
 */
export function modelAccountability(
  result: WorkerResult,
  requested: string | undefined,
  requireEcho = false,
): WorkerResult {
  const want = requested?.trim() ?? "";
  if (!want || result.status !== "finished") return result;
  if (result.model === undefined) {
    return requireEcho
      ? terminalFailure(`worker did not report its model; requested ${want}`)
      : result;
  }
  if (result.model !== want) {
    return terminalFailure(`worker used model ${result.model}; requested ${want}`);
  }
  return result;
}

/** A terminal result, or null while the status is still pending or running. */
function classifyHttpResult(parsed: unknown): WorkerResult | null {
  const result = workerResultFromStatusBody(parsed);
  if (!result) return { status: "failed", text: "http worker status is not a result" };
  if (HTTP_PENDING.has(result.status)) return null;
  if (result.status === "finished" || result.status === "failed") return result;
  return { status: "failed", text: `http worker status ${result.status}` };
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { httpStatus?: unknown }).httpStatus;
  return typeof value === "number" ? value : undefined;
}

/** Status body, or the decoded document when the store wraps it. */
export function workerResultFromStatusBody(body: unknown): WorkerResult | null {
  const record = resultRecord(body);
  if (!record || typeof record.status !== "string") return null;
  const vendor = typeof record.vendor === "string" ? record.vendor : undefined;
  const vendorRunId = typeof record.vendorRunId === "string" ? record.vendorRunId : undefined;
  return {
    status: record.status as WorkerResult["status"],
    ...(record.failure === "terminal" || record.failure === "uncertain" ? { failure: record.failure } : {}),
    branch: typeof record.branch === "string" ? record.branch : undefined,
    head: typeof record.head === "string" ? record.head : undefined,
    branches: parseBranches(record.branches),
    ...(typeof record.model === "string" && record.model.trim() ? { model: record.model.trim() } : {}),
    ...(vendor ? { vendor } : {}),
    ...(vendorRunId ? { vendorRunId } : {}),
    text: typeof record.text === "string" ? record.text : "",
  };
}

export function httpWorker(opts: {
  startUrl?: string;
  statusUrl?: string;
  /** `workerModel`. Absent omits `model` from the start body. */
  model?: string;
  /** Fail a finished run whose status does not report the model it used. */
  requireModelEcho?: boolean;
  pollMs?: number;
  maxWaitMs?: number;
  /** Legacy Authorization when the header maps omit it. */
  token?: string;
  startHeaders?: WorkerHttpHeaders;
  statusHeaders?: WorkerHttpHeaders;
  statusStore?: WorkerHttpStatusStore;
  /** Forge issue that replaces `startUrl`. Requires `statusStore`. */
  request?: WorkerHttpRequest;
  /** Forge file reads and writes. Required when `statusStore` is set. */
  files?: WorkerHttpFiles;
  /** Forge issue create and assign. Required when `request` is set. */
  issues?: WorkerHttpIssueClient;
  env?: Record<string, string | undefined>;
  tokens?: WorkerHttpToken;
  fetch?: FetchLike;
  credentialNote?: CredentialNoteFn;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  newId?: () => string;
}): WorkerAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const pollMs = opts.pollMs ?? DEFAULT_WORKER_HTTP_POLL_MS;
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_WORKER_HTTP_MAX_WAIT_MS;
  const nowMs = opts.nowMs ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const modelId = opts.model?.trim() || "";
  const note = opts.credentialNote;
  const scope = createHash("sha256").update(JSON.stringify({ startUrl: opts.startUrl ?? null,
    statusUrl: opts.statusUrl ?? null, statusStore: opts.statusStore ?? null, request: opts.request ?? null })).digest("hex");
  const headerEnvNames = [
    ...Object.values(opts.startHeaders ?? {}),
    ...Object.values(opts.statusHeaders ?? {}),
  ].filter((source) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(source));
  return {
    kind: "http",
    credentialEnvironment: {
      excludeNames: ["WORKER_HTTP_TOKEN", ...headerEnvNames],
    },
    contractFor: () => ({ lease: "none", publication: "worker", scope }),
    async start(input: WorkerStart) {
      if (input.phase !== undefined && !["ground", "build", "owner-heal", "repair"].includes(input.phase)) {
        throw new Error("Invalid worker phase");
      }
      const id = (opts.newId ?? randomUUID)();
      const storePath = opts.statusStore ? workerHttpStorePath(opts.statusStore.path, id) : "";
      let actor = "";
      if (opts.statusStore) {
        if (!opts.files) throw new Error("http worker seed failed: forge has no file store");
        let written: { status: number; actor: string };
        try {
          written = await opts.files.write({
            repo: opts.statusStore.repo,
            branch: opts.statusStore.branch,
            path: storePath,
            text: pendingWorkerRecord({
              id,
              repoUrl: input.repoUrl,
              baseRef: input.baseRef,
              requestedAt: new Date(nowMs()).toISOString(),
              phase: input.phase,
            }),
          });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("http worker seed failed")) throw error;
          const failed = statusOf(error);
          throw new Error(failed ? `http worker seed failed: ${failed}` : "http worker seed failed");
        }
        if (written.status < 200 || written.status > 299) throw new Error(`http worker seed failed: ${written.status}`);
        actor = written.actor;
      }
      if (opts.request) {
        if (!opts.statusStore || !opts.files || !opts.issues) {
          throw new Error("http worker request failed: forge issue needs a status store");
        }
        if (!actor) actor = await opts.issues.actor();
        const payload: Record<string, unknown> = {
          id,
          prompt: input.prompt,
          repoUrl: input.repoUrl,
          baseRef: input.baseRef,
        };
        if (input.phase) payload.phase = input.phase;
        if (modelId) payload.model = { id: modelId };
        payload.statusStore = {
          repo: opts.statusStore.repo,
          branch: opts.statusStore.branch,
          path: storePath,
        };
        payload.requestedBy = actor;
        if (opts.request.trustedRequesters?.length) payload.trustedRequesters = opts.request.trustedRequesters;
        let issueBody = fencedJson(payload);
        if (issueBody.length > WORKER_REQUEST_BODY_MAX) {
          const requestPath = workerHttpRequestPath(storePath);
          const stored = await opts.files.write({
            repo: opts.statusStore.repo,
            branch: opts.statusStore.branch,
            path: requestPath,
            text: JSON.stringify(payload),
            message: "record a worker request",
          });
          if (stored.status < 200 || stored.status > 299) {
            throw new Error(`http worker request failed: ${stored.status}`);
          }
          issueBody = requestPath;
        }
        await input.onDispatch?.(id);
        const opened = await opts.issues.open({
          repo: opts.request.repo,
          title: `worker-request ${id}`,
          body: issueBody,
          labels: opts.request.labels,
        });
        if (opened.status < 200 || opened.status > 299 || !opened.number) {
          throw new Error(`http worker request failed: ${opened.status}`);
        }
        const assigned = await opts.issues.assign({
          repo: opts.request.repo,
          number: opened.number,
          assignee: opts.request.assignee,
        });
        if (assigned < 200 || assigned > 299) throw new Error(`http worker request failed: ${assigned}`);
        return { runId: id };
      }
      if (!opts.startUrl) throw new Error("http worker start failed: no start");
      const body: Record<string, unknown> = {
        id,
        prompt: input.prompt,
        repoUrl: input.repoUrl,
        baseRef: input.baseRef,
      };
      if (input.phase) body.phase = input.phase;
      if (modelId) body.model = { id: modelId };
      if (opts.statusStore) {
        body.statusStore = {
          repo: opts.statusStore.repo,
          branch: opts.statusStore.branch,
          path: storePath,
        };
      }
      const preview = await resolveHeaderMap(opts.startHeaders, opts.token, env, opts.tokens);
      await input.onDispatch?.(id);
      const response = await credentialFetch(
        preview.slot,
        "worker-http-start",
        async () => {
          const auth = await resolveHeaderMap(opts.startHeaders, opts.token, env, opts.tokens);
          return fetchImpl(opts.startUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...auth.headers },
            body: JSON.stringify(body),
          });
        },
        note ?? noteCredential,
        undefined,
      );
      await response.text().catch(() => undefined);
      if (!response.ok) throw new Error(`HTTP worker start failed: ${response.status}`);
      return { runId: id };
    },
    async join(runId: string) {
      const url = workerHttpStatusUrl(opts.statusUrl ?? "", runId);
      const storePath = opts.statusStore ? workerHttpStorePath(opts.statusStore.path, runId) : "";
      const started = nowMs();
      for (;;) {
        if (opts.statusStore && opts.files) {
          const read = await opts.files.read({
            repo: opts.statusStore.repo,
            branch: opts.statusStore.branch,
            path: storePath,
          });
          if (read.status < 200 || read.status > 299) {
            return { status: "failed", text: `http worker status failed: ${read.status}` };
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(read.text);
          } catch {
            return { status: "failed", text: "http worker status is not a result" };
          }
          const stored = classifyHttpResult(parsed);
          if (stored) return modelAccountability(stored, modelId, opts.requireModelEcho);
          if (nowMs() - started >= maxWaitMs) {
            return { status: "failed", text: "http worker join exceeded maxWaitMs" };
          }
          const remaining = maxWaitMs - (nowMs() - started);
          await sleep(Math.min(pollMs, remaining));
          continue;
        }
        const preview = await resolveHeaderMap(opts.statusHeaders, opts.token, env, opts.tokens);
        const response = await credentialFetch(
          preview.slot,
          "worker-http-status",
          async () => {
            const auth = await resolveHeaderMap(opts.statusHeaders, opts.token, env, opts.tokens);
            return fetchImpl(url, { headers: auth.headers });
          },
          note ?? noteCredential,
          undefined,
          headerReacquire(opts.statusHeaders, env, opts.tokens),
        );
        if (!response.ok) {
          await response.text().catch(() => undefined);
          return { status: "failed", text: `http worker status failed: ${response.status}` };
        }
        let parsed: unknown;
        try {
          parsed = await response.json();
        } catch {
          return { status: "failed", text: "http worker status is not a result" };
        }
        const result = workerResultFromStatusBody(parsed);
        if (!result) return { status: "failed", text: "http worker status is not a result" };
        if (!HTTP_PENDING.has(result.status)) {
          if (result.status === "finished" || result.status === "failed") {
            return modelAccountability(result, modelId, opts.requireModelEcho);
          }
          return { status: "failed", text: `http worker status ${result.status}` };
        }
        if (nowMs() - started >= maxWaitMs) {
          return { status: "failed", text: "http worker join exceeded maxWaitMs" };
        }
        const remaining = maxWaitMs - (nowMs() - started);
        await sleep(Math.min(pollMs, remaining));
      }
    },
  };
}

export function copilotWorker(opts: {
  token: string;
  owner: string;
  repo: string;
  fetch?: FetchLike;
}): WorkerAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const live = liveCredential("GH_TOKEN", opts.token);
  function headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${live.current()}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2026-03-10",
      "Content-Type": "application/json",
    };
  }
  const base = `https://api.github.com/agents/repos/${opts.owner}/${opts.repo}/tasks`;
  const scope = createHash("sha256").update(JSON.stringify({
    base,
    token: opts.token,
  })).digest("hex");
  return {
    kind: "copilot",
    credentialEnvironment: {
      deploymentNames: ["GH_TOKEN", "GITHUB_TOKEN"],
    },
    contractFor: () => ({ lease: "none", publication: "worker", scope }),
    async start(input) {
      const response = await credentialFetch(
        "gh-token",
        "copilot",
        () =>
          fetchImpl(base, {
            method: "POST",
            headers: headers(),
            body: JSON.stringify({
              prompt: input.prompt,
              base_ref: input.baseRef,
              create_pull_request: false,
            }),
          }),
        undefined,
        undefined,
        live.reacquire,
      );
      if (!response.ok) throw new Error(`Copilot task failed: ${response.status} ${await response.text()}`);
      const json = (await response.json()) as { id: string };
      return { runId: json.id };
    },
    async join(runId) {
      return poll(async () => {
        const response = await credentialFetch(
          "gh-token",
          "copilot",
          () => fetchImpl(`${base}/${runId}`, { headers: headers() }),
          undefined,
          undefined,
          live.reacquire,
        );
        if (!response.ok) throw new Error(`Copilot status failed: ${response.status}`);
        const json = (await response.json()) as {
          state: string;
          head_ref?: string;
          head_sha?: string;
          summary?: string;
        };
        const state = json.state;
        if (state === "completed") {
          return {
            status: "finished",
            branch: json.head_ref,
            head: json.head_sha,
            text: json.summary ?? "",
          };
        }
        if (state === "failed" || state === "cancelled" || state === "timed_out") {
          return terminalFailure(state);
        }
        return { status: "running", text: state };
      });
    },
  };
}

export function codexWorker(opts: { apiKey: string; fetch?: FetchLike }): WorkerAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const live = liveCredential("OPENAI_API_KEY", opts.apiKey);
  function headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${live.current()}`,
      "Content-Type": "application/json",
      "OpenAI-Beta": "agents=v1",
    };
  }
  const scope = createHash("sha256").update(JSON.stringify({
    endpoint: "https://api.openai.com/v1/agents/sessions",
    apiKey: opts.apiKey,
  })).digest("hex");
  return {
    kind: "codex",
    credentialEnvironment: {
      excludeNames: ["OPENAI_API_KEY"],
    },
    contractFor: () => ({ lease: "none", publication: "worker", scope }),
    async start(input) {
      const response = await credentialFetch("codex", "codex", () =>
        fetchImpl("https://api.openai.com/v1/agents/sessions", {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
          agent: { model: "gpt-5.4", instructions: "Follow the work order. Do not widen the change." },
          environment: {
            type: "hosted",
            repository: input.repoUrl,
            ref: input.baseRef,
          },
          input: [{ role: "user", content: [{ type: "input_text", text: input.prompt }] }],
        }),
      }),
      undefined,
      undefined,
      live.reacquire,
      );
      if (!response.ok) throw new Error(`Codex session failed: ${response.status} ${await response.text()}`);
      const json = (await response.json()) as { id: string };
      return { runId: json.id };
    },
    async join(runId) {
      return poll(async () => {
        const response = await credentialFetch(
          "codex",
          "codex",
          () =>
            fetchImpl(`https://api.openai.com/v1/agents/sessions/${runId}`, {
              headers: headers(),
            }),
          undefined,
          undefined,
          live.reacquire,
        );
        if (!response.ok) throw new Error(`Codex status failed: ${response.status}`);
        const json = (await response.json()) as {
          status: string;
          output_text?: string;
          branch?: string;
          head?: string;
        };
        if (json.status === "completed" || json.status === "idle") {
          return {
            status: "finished",
            branch: json.branch,
            head: json.head,
            text: json.output_text ?? "",
          };
        }
        if (["failed", "cancelled", "expired"].includes(json.status)) {
          return terminalFailure(json.status);
        }
        return { status: "running", text: json.status };
      });
    },
  };
}

export function claudeWorker(opts: { apiKey: string; fetch?: FetchLike }): WorkerAdapter {
  const fetchImpl = opts.fetch ?? fetch;
  const live = liveCredential("ANTHROPIC_API_KEY", opts.apiKey);
  function headers(): Record<string, string> {
    return {
      "x-api-key": live.current(),
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    };
  }
  const scope = createHash("sha256").update(JSON.stringify({
    endpoint: "https://api.anthropic.com/v1/sessions",
    apiKey: opts.apiKey,
  })).digest("hex");
  return {
    kind: "claude",
    credentialEnvironment: {
      excludeNames: ["ANTHROPIC_API_KEY"],
    },
    contractFor: () => ({ lease: "none", publication: "worker", scope }),
    async start(input) {
      const response = await credentialFetch("claude", "claude", () =>
        fetchImpl("https://api.anthropic.com/v1/sessions", {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
          model: "claude-sonnet-4-5",
          task: input.prompt,
          environment: { type: "repository", url: input.repoUrl, ref: input.baseRef },
        }),
      }),
      undefined,
      undefined,
      live.reacquire,
      );
      if (!response.ok) throw new Error(`Claude session failed: ${response.status} ${await response.text()}`);
      const json = (await response.json()) as { id: string };
      return { runId: json.id };
    },
    async join(runId) {
      return poll(async () => {
        const response = await credentialFetch(
          "claude",
          "claude",
          () =>
            fetchImpl(`https://api.anthropic.com/v1/sessions/${runId}`, {
              headers: headers(),
            }),
          undefined,
          undefined,
          live.reacquire,
        );
        if (!response.ok) throw new Error(`Claude status failed: ${response.status}`);
        const json = (await response.json()) as {
          status: string;
          output?: string;
          branch?: string;
          head?: string;
        };
        if (json.status === "completed" || json.status === "succeeded") {
          return {
            status: "finished",
            branch: json.branch,
            head: json.head,
            text: json.output ?? "",
          };
        }
        if (["failed", "cancelled", "expired"].includes(json.status)) {
          return terminalFailure(json.status);
        }
        return { status: "running", text: json.status };
      });
    },
  };
}

export type CursorRunResult = {
  status?: string;
  result?: unknown;
  git?: {
    branches?: { repoUrl?: string; branch?: string; prUrl?: string }[];
  };
};

/** One wait before the second attempt on the same key slot. */
export const CURSOR_LAUNCH_RETRY_MS = 1000;

export const CURSOR_ACCOUNT_DEFAULT_MODEL = "cursor worker model is the account default";

export type CursorSdk = {
  create(options: {
    apiKey: string;
    model?: { id: string };
    cloud: { repos: { url: string; startingRef: string }[]; autoCreatePR: boolean };
  }): Promise<{
    agentId: string;
    send(prompt: string): Promise<{ id?: string; wait(): Promise<CursorRunResult> }>;
    [Symbol.asyncDispose](): Promise<void>;
  }>;
  messages: { list(agentId: string): Promise<unknown> };
  /** Cloud agent metadata. Older injected SDKs may omit it. */
  get?(agentId: string, options?: { apiKey?: string }): Promise<{ status?: "running" | "finished" | "error" }>;
};

const CLOSED_HANDOFF =
  /<!--\s*(?:GROUNDING_HANDOFF|BUILD_HANDOFF)\b[\s\S]*?\b(?:GROUNDING_HANDOFF|BUILD_HANDOFF)\s*-->|\*\*Verdict:\*\*/i;

function textBlocks(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const record = message as { text?: unknown; content?: unknown };
  if (typeof record.text === "string" && record.text.trim()) return record.text;
  if (!Array.isArray(record.content)) return "";
  const bits: string[] = [];
  for (const block of record.content) {
    if (!block || typeof block !== "object") continue;
    const item = block as { type?: string; text?: unknown };
    if (item.type === "text" && typeof item.text === "string") bits.push(item.text);
  }
  return bits.join("");
}

export function assistantTextFromMessages(messages: unknown): string {
  const list = Array.isArray(messages)
    ? messages
    : messages && typeof messages === "object" && Array.isArray((messages as { messages?: unknown }).messages)
      ? (messages as { messages: unknown[] }).messages
      : [];
  const parts: string[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { type?: string; message?: unknown };
    if ((row.type ?? "").toLowerCase() !== "assistant") continue;
    const text = textBlocks(row.message);
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

/**
 * The run receipt is the assistant transcript. `wait()` returns a RunResult
 * whose `result` string is that transcript; `Agent.messages` is the same
 * text when the result string is empty. The RunResult object itself is not
 * the receipt.
 */
export function cursorReceiptText(done: CursorRunResult, messages: unknown): string {
  const stored = assistantTextFromMessages(messages);
  const result = typeof done.result === "string" ? done.result : "";
  if (stored.trim() && CLOSED_HANDOFF.test(stored) && stored.length >= result.length) {
    return stored;
  }
  if (result.trim()) return result;
  return stored;
}

export function cursorBranches(done: CursorRunResult): { repoUrl: string; branch: string }[] {
  const rows = done.git?.branches ?? [];
  const out: { repoUrl: string; branch: string }[] = [];
  for (const row of rows) {
    if (!row.repoUrl || !row.branch) continue;
    out.push({ repoUrl: row.repoUrl, branch: row.branch });
  }
  return out;
}

type CursorLiveRun = {
  agentId: string;
  wait(): Promise<CursorRunResult>;
  dispose(): Promise<void>;
  repoUrl: string;
};

export type CursorKeySlotName = "primary" | "fallback";

export type CursorKeySlot = {
  slot: CursorKeySlotName;
  apiKey: string;
};

/**
 * Primary slot, then one fallback. A blank primary is an empty list.
 * `orderedCursorApiKeys` drops a blank or duplicate fallback.
 */
export function cursorKeySlots(
  primary: string | null | undefined,
  fallback: string | null | undefined,
): CursorKeySlot[] {
  if (!(primary ?? "").trim()) return [];
  return orderedCursorApiKeys(primary, fallback).map((apiKey, index) => ({
    slot: index === 0 ? "primary" : "fallback",
    apiKey,
  }));
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  const ordered = [...secrets].filter((secret) => secret.length > 0).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of ordered) {
    if (out.includes(secret)) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function launchStatus(error: unknown): number {
  if (error && typeof error === "object") {
    const record = error as { status?: unknown; statusCode?: unknown; httpStatus?: unknown };
    for (const value of [record.httpStatus, record.status, record.statusCode]) {
      if (typeof value === "number" && value >= 100 && value <= 599) return value;
    }
  }
  return 0;
}

function isLaunchServerError(status: number): boolean {
  return status >= 500 && status <= 599;
}

export function cursorWorker(opts: {
  apiKey?: string;
  slots?: CursorKeySlot[];
  /** Model id from `workerModel`. Absent omits the model. */
  model?: string;
  sdk?: CursorSdk;
  log?: (line: string) => void;
  credentialNote?: CredentialNoteFn;
  sleep?: (ms: number) => Promise<void>;
  /** Env names that hold the cursor key slots when the pack renamed them. */
  credentialEnvNames?: readonly string[];
}): WorkerAdapter {
  const live = new Map<string, CursorLiveRun>();
  const slots = (opts.slots ?? cursorKeySlots(opts.apiKey, undefined)).slice(0, 2);
  const log = opts.log ?? ((line: string) => console.error(`[delivery-loop] ${line}`));
  const emit: CredentialNoteFn = opts.credentialNote ?? ((call) => noteCredential(call, log));
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const modelId = opts.model?.trim() || "";
  const scope = createHash("sha256").update(JSON.stringify({
    model: modelId,
    keys: slots.map((slot) => slot.apiKey),
  })).digest("hex");
  return {
    kind: "cursor",
    credentialEnvironment: {
      excludeNames:
        opts.credentialEnvNames ?? [
          "CURSOR_API_KEY",
          "CURSOR_API_KEY_FALLBACK",
        ],
    },
    contractFor: () => ({ lease: "none", publication: "worker", scope }),
    resumeRun(leaseId) {
      return JSON.stringify({ agentId: leaseId, runId: leaseId, status: "running" });
    },
    async start(input) {
      if (slots.length === 0) throw new Error("CURSOR_API_KEY is required");
      if (!modelId) log(CURSOR_ACCOUNT_DEFAULT_MODEL);
      const sdk =
        opts.sdk ??
        ((await import("@cursor/sdk")) as { Agent: CursorSdk }).Agent;
      const secrets = slots.map((slot) => slot.apiKey);
      let failure: Error | undefined;
      let capacityRefusals = 0;
      for (let i = 0; i < slots.length; i++) {
        const current = slots[i];
        let retried = false;
        for (;;) {
          try {
            const agent = await sdk.create({
              apiKey: current.apiKey,
              ...(modelId ? { model: { id: modelId } } : {}),
              cloud: {
                repos: [{ url: input.repoUrl, startingRef: input.baseRef }],
                autoCreatePR: false,
              },
            });
            let run: Awaited<ReturnType<(typeof agent)["send"]>>;
            try {
              run = await agent.send(input.prompt);
            } catch (error) {
              await agent[Symbol.asyncDispose]().catch(() => undefined);
              throw error;
            }
            emit({
              slot: current.slot,
              endpoint: "cursor-launch",
              status: 200,
              detail: modelId || undefined,
            });
            const runKey = run.id?.trim() || agent.agentId;
            live.set(runKey, {
              agentId: agent.agentId,
              wait: () => run.wait(),
              dispose: () => agent[Symbol.asyncDispose](),
              repoUrl: input.repoUrl,
            });
            return {
              runId: JSON.stringify({
                agentId: agent.agentId,
                runId: runKey,
                status: "running",
              }),
            };
          } catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
            const status = launchStatus(error);
            emit({
              slot: current.slot,
              endpoint: "cursor-launch",
              status,
              detail: modelId || undefined,
            });
            if (status === 401 && !retried) {
              const envName = current.slot === "fallback" ? "CURSOR_API_KEY_FALLBACK" : "CURSOR_API_KEY";
              const renew = reacquireEnv(envName);
              const next = renew?.() ? process.env[envName]?.trim() : "";
              if (next) {
                current.apiKey = next;
                secrets.push(next);
                retried = true;
                continue;
              }
            }
            if (isLaunchServerError(status)) {
              if (!retried) {
                retried = true;
                await sleep(CURSOR_LAUNCH_RETRY_MS);
                continue;
              }
              const last = i + 1 >= slots.length;
              if (last) {
                failure = new Error(`Cursor worker launch failed on the ${current.slot} key slot: ${message}`);
              }
              break;
            }
            if (!isAgentCapacityRefusal(message)) {
              throw new Error(`Cursor worker launch failed on the ${current.slot} key slot: ${message}`);
            }
            capacityRefusals += 1;
            const last = i + 1 >= slots.length;
            if (last && slots.length > 1 && capacityRefusals === slots.length) {
              failure = new Error(`Cursor worker launch failed: both key slots are out of capacity. ${message}`);
              break;
            }
            if (last) {
              failure = new Error(
                `Cursor worker launch failed on the ${current.slot} key slot: the account is out of capacity. ${message}`,
              );
              break;
            }
            break;
          }
        }
      }
      throw failure ?? new Error("Cursor worker launch failed.");
    },
    async join(runId) {
      const stored = JSON.parse(runId) as {
        agentId?: string;
        runId?: string;
        status?: string;
        branch?: string;
        head?: string;
        branches?: { repoUrl: string; branch: string }[];
        text?: string;
      };
      if (stored.status !== "running") {
        const status = stored.status ?? "";
        if (["finished", "completed", "success"].includes(status)) {
          return {
            status: "finished",
            branch: stored.branch,
            head: stored.head,
            branches: stored.branches,
            text: stored.text ?? "",
          };
        }
        const failure = ["failed", "error", "cancelled", "timed_out", "expired"].includes(status)
          ? terminalFailure(status)
          : uncertainFailure(`Cursor run status is ${status || "unknown"}`);
        return {
          ...failure,
          branch: stored.branch,
          head: stored.head,
          branches: stored.branches,
          text: stored.text || failure.text,
        };
      }
      const handle = stored.runId ? live.get(stored.runId) : undefined;
      const sdk =
        opts.sdk ??
        ((await import("@cursor/sdk")) as { Agent: CursorSdk }).Agent;
      if (!handle) {
        if (!stored.agentId) return uncertainFailure("Cursor agent identity is missing");
        if (sdk.get) {
          let info: { status?: "running" | "finished" | "error" };
          try {
            info = await sdk.get(stored.agentId, { apiKey: slots[0]?.apiKey });
          } catch {
            return uncertainFailure("Cursor agent status is unavailable");
          }
          if (info.status === "running") return { status: "running", text: "" };
          if (info.status === "error") return terminalFailure("error");
          if (info.status === "finished") {
            let messages: unknown;
            try {
              messages = await sdk.messages.list(stored.agentId);
            } catch {
              return terminalFailure("Cursor finished without a readable handoff");
            }
            const text = assistantTextFromMessages(messages);
            return text.trim() && CLOSED_HANDOFF.test(text)
              ? { status: "finished", text }
              : terminalFailure("Cursor finished without a handoff");
          }
        }
        let messages: unknown;
        try {
          messages = await sdk.messages.list(stored.agentId);
        } catch {
          return uncertainFailure("Cursor transcript is unavailable");
        }
        const text = assistantTextFromMessages(messages);
        if (text.trim() && CLOSED_HANDOFF.test(text)) {
          return { status: "finished", text };
        }
        return { status: "running", text };
      }
      const done = await handle.wait();
      let messages: unknown = [];
      try {
        messages = await sdk.messages.list(handle.agentId);
      } catch {
        messages = [];
      }
      await handle.dispose().catch(() => undefined);
      live.delete(stored.runId ?? "");
      const text = cursorReceiptText(done, messages);
      const branches = cursorBranches(done);
      const own = branches.find((row) => sameGithubRepo(row.repoUrl, handle.repoUrl));
      const status = done.status ?? "";
      const outcome = ["finished", "completed", "success"].includes(status)
        ? { status: "finished" as const, text }
        : ["failed", "error", "cancelled", "timed_out", "expired"].includes(status)
          ? terminalFailure(status)
          : uncertainFailure(`Cursor run status is ${status || "unknown"}`);
      return {
        ...outcome,
        branch: own?.branch ?? branches[0]?.branch,
        branches,
        text: outcome.text || text,
      };
    },
  };
}

function sameGithubRepo(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const match = value.match(/github\.com[:/]([^/]+)\/([^/.]+)/i);
    return match ? `${match[1]}/${match[2]}`.toLowerCase() : value.replace(/\.git$/, "").toLowerCase();
  };
  return normalize(a) === normalize(b);
}
