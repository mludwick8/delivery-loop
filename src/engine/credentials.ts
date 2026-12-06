import { fileURLToPath } from "node:url";

import { interpretMintOutput, runMintCommand, type MintRun } from "../adapters/github-mint.ts";
import { noteMint, type CredentialReacquire } from "./credential-log.ts";
import type { FetchLike } from "../adapters/types.ts";
import type { ProjectPack } from "../schema/pack.ts";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Env names the pack points at. `mint` and `gh-token` are sources, not env names. */
export function referencedCredentialEnvs(pack: ProjectPack): string[] {
  const names = new Set<string>();
  if (pack.commitActorTokenEnv?.trim()) names.add(pack.commitActorTokenEnv.trim());
  if (pack.design?.figmaTokenEnv?.trim()) names.add(pack.design.figmaTokenEnv.trim());
  if (pack.jira?.authHeaderEnv?.trim()) names.add(pack.jira.authHeaderEnv.trim());
  for (const map of [pack.workerHttp?.startHeaders, pack.workerHttp?.statusHeaders]) {
    for (const source of Object.values(map ?? {})) {
      if (source !== "mint" && source !== "gh-token" && ENV_NAME.test(source)) names.add(source);
    }
  }
  if (pack.identity === "mint") names.add("DELIVERY_LOOP_GITHUB_MINT");
  return [...names];
}

/**
 * Stop before a step when a referenced env is missing or empty.
 * The error names the env. It does not include the value.
 */
export function assertReferencedCredentials(pack: ProjectPack, env: NodeJS.ProcessEnv = process.env): void {
  for (const name of referencedCredentialEnvs(pack)) {
    if (!env[name]?.trim()) throw new Error(`missing env ${name}`);
  }
}

export function credentialWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DELIVERY_LOOP_CREDENTIAL_EXPIRY_DAYS?.trim();
  if (!raw) return 14 * DAY_MS;
  if (!/^\d+$/.test(raw)) throw new Error("DELIVERY_LOOP_CREDENTIAL_EXPIRY_DAYS is not a non-negative integer");
  return Number(raw) * DAY_MS;
}

export type CredentialInspection = {
  name: string;
  state: "ok" | "warn" | "expired" | "invalid" | "unknown";
  expiry: string;
};

export function formatCredentialAudit(rows: readonly CredentialInspection[]): string {
  return rows.map((row) => `credential ${row.name} ${row.state} expiry ${row.expiry}`).join("\n");
}

export function credentialAuditFailed(rows: readonly CredentialInspection[]): boolean {
  return rows.some((row) => row.state === "expired" || row.state === "invalid");
}

function classifyExpiry(expiresAtMs: number, nowMs: number, windowMs: number): Pick<CredentialInspection, "state" | "expiry"> {
  const expiry = new Date(expiresAtMs).toISOString();
  if (expiresAtMs <= nowMs) return { state: "expired", expiry };
  if (expiresAtMs - nowMs <= windowMs) return { state: "warn", expiry };
  return { state: "ok", expiry };
}

function expiryFromBody(body: string): number | null {
  try {
    const parsed = JSON.parse(body) as { expires_at?: unknown; expiresAt?: unknown };
    const raw = typeof parsed.expires_at === "string" ? parsed.expires_at : typeof parsed.expiresAt === "string" ? parsed.expiresAt : "";
    if (!raw) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function rowFromIdentity(name: string, status: number, body: string, nowMs: number, windowMs: number): CredentialInspection {
  if (status === 401) return { name, state: "invalid", expiry: "unknown" };
  const expiresAtMs = expiryFromBody(body);
  if (expiresAtMs === null) return { name, state: "unknown", expiry: "unknown" };
  return { name, ...classifyExpiry(expiresAtMs, nowMs, windowMs) };
}

export type CredentialProbe = (
  pack: ProjectPack,
  name: string,
  value: string,
  fetchImpl: FetchLike,
) => Promise<{ status: number; body: string } | null>;

/**
 * Expiry or validity for credentials the engine can inspect.
 * The result names the env. It does not include the value.
 * A provider with no expiry is `unknown`.
 */
export async function inspectCredentials(input: {
  pack: ProjectPack;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  runMint?: (command: string) => MintRun;
  fetch?: FetchLike;
  /** Adapter-supplied provider inspection. The engine core owns only generic expiry logic. */
  probe?: CredentialProbe;
}): Promise<CredentialInspection[]> {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const windowMs = credentialWindowMs(env);
  const fetchImpl = input.fetch ?? fetch;
  const rows: CredentialInspection[] = [];
  const command = env.DELIVERY_LOOP_GITHUB_MINT?.trim() ?? "";
  if (input.pack.identity === "mint" || command) {
    if (!command) {
      rows.push({ name: "DELIVERY_LOOP_GITHUB_MINT", state: "invalid", expiry: "unknown" });
    } else {
      const result = (input.runMint ?? runMintCommand)(command);
      const minted = result.status === 0 ? interpretMintOutput(result.stdout, nowMs) : null;
      if (!minted || minted.expiresAtMs <= nowMs) {
        rows.push({ name: "DELIVERY_LOOP_GITHUB_MINT", state: minted ? "expired" : "invalid", expiry: minted ? new Date(minted.expiresAtMs).toISOString() : "unknown" });
      } else {
        rows.push({ name: "DELIVERY_LOOP_GITHUB_MINT", ...classifyExpiry(minted.expiresAtMs, nowMs, windowMs) });
      }
    }
  }
  for (const name of referencedCredentialEnvs(input.pack)) {
    if (name === "DELIVERY_LOOP_GITHUB_MINT") continue;
    const value = env[name]?.trim() ?? "";
    if (!value) {
      rows.push({ name, state: "invalid", expiry: "unknown" });
      continue;
    }
    const call = input.probe
      ? await input.probe(input.pack, name, value, fetchImpl)
      : null;
    if (!call) {
      rows.push({ name, state: "unknown", expiry: "unknown" });
      continue;
    }
    rows.push(rowFromIdentity(name, call.status, call.body, nowMs, windowMs));
  }
  return rows;
}

/** Password for stage git. A mint identity uses only the minted token. */
export function stageGitPassword(
  pack: ProjectPack,
  env: NodeJS.ProcessEnv = process.env,
  runMint: (command: string) => MintRun = runMintCommand,
  nowMs = Date.now(),
): string {
  if (pack.identity !== "mint") return env.GH_TOKEN ?? env.GITHUB_TOKEN ?? "";
  const command = env.DELIVERY_LOOP_GITHUB_MINT?.trim() ?? "";
  if (!command) throw new Error("stage: DELIVERY_LOOP_GITHUB_MINT is required");
  const result = runMint(command);
  const minted = result.status === 0 ? interpretMintOutput(result.stdout, nowMs) : null;
  if (!minted || minted.expiresAtMs <= nowMs) {
    throw new Error("stage: DELIVERY_LOOP_GITHUB_MINT did not return an installation token that is still valid.");
  }
  return minted.token;
}

/** One shell command for every credential. The slot name is its only argument. */
export const CREDENTIAL_MINT_ENV = "DELIVERY_LOOP_MINT";

/**
 * One replacement for `envName`. Absent when `DELIVERY_LOOP_MINT` is unset.
 * The command is run as `<DELIVERY_LOOP_MINT> <envName>`. Its stdout is the
 * new value of that slot. The value is not logged. A command that exits
 * non-zero leaves the slot unchanged.
 */
export function reacquireEnv(
  envName: string,
  env: NodeJS.ProcessEnv = process.env,
  runMint: (command: string) => MintRun = runMintCommand,
): CredentialReacquire | undefined {
  if (!ENV_NAME.test(envName)) return undefined;
  const command = env[CREDENTIAL_MINT_ENV]?.trim() ?? "";
  if (!command) return undefined;
  return () => {
    const result = runMint(`${command} ${envName}`);
    const minted = result.status === 0 ? interpretMintOutput(result.stdout, Date.now()) : null;
    const token = minted?.token ?? "";
    noteMint({ exitStatus: result.status, ok: Boolean(token), refresh: true });
    if (!token) return false;
    env[envName] = token;
    return true;
  };
}

/**
 * The presented value, or the env value after a mint command exists.
 * Call `current` inside the request so a 401 retry sends the replacement.
 */
export function liveCredential(
  envName: string,
  presented: string,
  env: NodeJS.ProcessEnv = process.env,
): { current: () => string; reacquire?: CredentialReacquire } {
  const reacquire = reacquireEnv(envName, env);
  return {
    current: () => {
      if (!reacquire) return presented;
      return env[envName]?.trim() || presented;
    },
    reacquire,
  };
}

export function gitAskpassPath(): string {
  return fileURLToPath(new URL("../../scripts/git-askpass.sh", import.meta.url));
}

/**
 * Stage git calls authenticate through this helper. The password is not logged.
 * GH_TOKEN is the same password. A checkout askpass that only reads GH_TOKEN
 * then sends this mint, not a token left in the parent from an earlier hour.
 */
export function stageAskpassEnv(password: string): NodeJS.ProcessEnv {
  const path = gitAskpassPath();
  const env: NodeJS.ProcessEnv = {
    GIT_ASKPASS: path,
    DELIVERY_LOOP_GIT_ASKPASS: path,
    DELIVERY_LOOP_GIT_PASSWORD: password,
    GIT_TERMINAL_PROMPT: "0",
  };
  if (password) {
    env.GH_TOKEN = password;
    env.GITHUB_TOKEN = password;
  }
  return env;
}
