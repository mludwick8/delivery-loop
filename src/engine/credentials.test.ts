import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { engineNameHits } from "./engine-names.ts";
import type { ProjectPack } from "../schema/pack.ts";
import { ownerHealPrompt } from "./stall.ts";
import {
  credentialAuditFailed,
  formatCredentialAudit,
  inspectCredentials,
  reacquireEnv,
  stageAskpassEnv,
  stageGitPassword,
  type CredentialInspection,
} from "./credentials.ts";
import { providerCredentialProbe } from "../adapters/credential-probes.ts";

const pack: ProjectPack = {
  schemaVersion: 2,
  tracker: "github",
  worker: "http",
  identity: "mint",
  repos: [{ name: "api", url: "https://github.com/acme/api", trunk: "main" }],
  qualityCommand: "npm test",
  qualityWorkflow: "quality",
  invariantsFile: "invariants.md",
  eligibility: { mode: "none" },
  landingStrategy: "pull-request",
  promotionStages: [],
  status: { intake: "Todo", complete: "Dev Complete" },
  connectors: [],
  commitActorTokenEnv: "COMMIT_ACTOR_TOKEN",
  design: { figmaTokenEnv: "FIGMA_ACCESS_TOKEN", repos: [] },
  workerHttp: {
    startUrl: "https://host.example/start",
    startHeaders: { "X-Worker": "WORKER_HEADER_ENV" },
  },
};

const secret = "super-secret-mint";
const actorSecret = "super-secret-actor";

function mintStdout(expiresAt: string): string {
  return JSON.stringify({ token: secret, expires_at: expiresAt });
}

describe("credential audit", () => {
  it("warns inside the window, fails when expired or rejected, and reports unknown expiry", async () => {
    const now = Date.parse("2026-11-12T00:00:00.000Z");
    const env = {
      DELIVERY_LOOP_GITHUB_MINT: "mint-command",
      DELIVERY_LOOP_CREDENTIAL_EXPIRY_DAYS: "14",
      COMMIT_ACTOR_TOKEN: actorSecret,
      FIGMA_ACCESS_TOKEN: "super-secret-figma",
      WORKER_HEADER_ENV: "super-secret-header",
    };
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (href.includes("api.github.com")) return new Response("unauthorized", { status: 401 });
      if (href.includes("api.figma.com")) return new Response(JSON.stringify({ handle: "ok" }), { status: 200 });
      throw new Error(`unexpected identity call ${href}`);
    };
    const warned = await inspectCredentials({
      pack,
      env,
      nowMs: now,
      runMint: () => ({ status: 0, stdout: mintStdout("2026-11-20T00:00:00.000Z") }),
      fetch: fetchImpl,
      probe: providerCredentialProbe,
    });
    const warnText = formatCredentialAudit(warned);
    assert.match(warnText, /credential DELIVERY_LOOP_GITHUB_MINT warn expiry 2026-11-20T00:00:00.000Z/);
    assert.match(warnText, /credential COMMIT_ACTOR_TOKEN invalid expiry unknown/);
    assert.match(warnText, /credential FIGMA_ACCESS_TOKEN unknown expiry unknown/);
    assert.match(warnText, /credential WORKER_HEADER_ENV unknown expiry unknown/);
    assert.equal(warnText.includes(secret), false);
    assert.equal(warnText.includes(actorSecret), false);
    assert.equal(warnText.includes("super-secret-figma"), false);
    assert.equal(warnText.includes("super-secret-header"), false);
    assert.equal(credentialAuditFailed(warned), true);
    assert.deepEqual(calls.sort(), ["https://api.figma.com/v1/me", "https://api.github.com/user"]);

    const expired = await inspectCredentials({
      pack,
      env,
      nowMs: now,
      runMint: () => ({ status: 0, stdout: mintStdout("2026-11-01T00:00:00.000Z") }),
      fetch: async () => new Response("{}", { status: 200 }),
      probe: providerCredentialProbe,
    });
    const expiredRow = expired.find((row) => row.name === "DELIVERY_LOOP_GITHUB_MINT") as CredentialInspection;
    assert.equal(expiredRow.state, "expired");
    assert.equal(credentialAuditFailed(expired), true);
    assert.equal(formatCredentialAudit(expired).includes(secret), false);
  });
});

describe("stage git password", () => {
  it("uses only the minted token when identity is mint", () => {
    const password = stageGitPassword(
      pack,
      { DELIVERY_LOOP_GITHUB_MINT: "mint-command", GH_TOKEN: "other-token" },
      () => ({ status: 0, stdout: mintStdout("2026-12-01T00:00:00.000Z") }),
      Date.parse("2026-11-12T00:00:00.000Z"),
    );
    assert.equal(password, secret);
    const stage = { GH_TOKEN: "other-token", ...stageAskpassEnv(password) };
    assert.equal(stage.GH_TOKEN, secret);
    assert.equal(stage.GITHUB_TOKEN, secret);
    assert.equal(stage.DELIVERY_LOOP_GIT_PASSWORD, secret);
    assert.throws(
      () => stageGitPassword(pack, { GH_TOKEN: "other-token" }, () => ({ status: 1, stdout: "" })),
      /stage: DELIVERY_LOOP_GITHUB_MINT is required/,
    );
  });
});

describe("heal prompt", () => {
  it("names commitActorTokenEnv from config", () => {
    const prompt = ownerHealPrompt({ reason: "no", tokenEnv: "COMMIT_ACTOR_TOKEN" });
    assert.match(prompt, /COMMIT_ACTOR_TOKEN/);
    assert.equal(/madmaxme/i.test(prompt), false);
  });
});

describe("credential replacement", () => {
  it("runs one mint command with the slot and writes only that slot", () => {
    const env: NodeJS.ProcessEnv = {
      DELIVERY_LOOP_MINT: "mint",
      SLOT_A: "Bearer stale",
      SLOT_B: "other",
    };
    const calls: string[] = [];
    const renew = reacquireEnv("SLOT_A", env, (command) => {
      calls.push(command);
      return { status: 0, stdout: "Bearer fresh\n" };
    });
    assert.equal(renew?.(), true);
    assert.deepEqual(calls, ["mint SLOT_A"]);
    assert.equal(env.SLOT_A, "Bearer fresh");
    assert.equal(env.SLOT_B, "other");
    assert.equal(reacquireEnv("SLOT_B", {}), undefined);
    const again = reacquireEnv("SLOT_B", env, (command) => {
      calls.push(command);
      return { status: 1, stdout: "Bearer nope" };
    });
    assert.equal(again?.(), false);
    assert.deepEqual(calls, ["mint SLOT_A", "mint SLOT_B"]);
    assert.equal(env.SLOT_B, "other");
  });
});

describe("engine names", () => {
  it("reports a client name in source and ignores the same name in a test file", () => {
    const root = mkdtempSync(join(tmpdir(), "engine-names-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "owner.ts"), "export const repo = \"Madmaxme/delivery-loop\";\n");
    writeFileSync(join(root, "src", "owner.test.ts"), "export const repo = \"Madmaxme/delivery-loop\";\n");
    assert.deepEqual(engineNameHits(root), ["src/owner.ts"]);
    writeFileSync(join(root, "src", "owner.ts"), "export const repo = \"acme/api\";\n");
    assert.deepEqual(engineNameHits(root), []);
    assert.deepEqual(engineNameHits(join(import.meta.dirname, "../..")), []);
  });
});
