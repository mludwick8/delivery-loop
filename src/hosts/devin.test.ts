import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  commandLine,
  loadSessionSecrets,
  outputStatus,
  runnerPrompt,
  runDevinHost,
  type DevinHostConfig,
} from "./devin.ts";

const base = {
  apiKey: "api-key-value",
  organization: "org-test",
  repository: "owner/repo",
  checkoutDirectory: "/home/ubuntu/repos/example",
  entryCommand: ["node", "scripts/runner.mjs", "--ticket", "T-1"],
  resultPath: "/home/ubuntu/.state/result.json",
  title: "Delivery Loop runner T-1",
  secrets: [{ key: "TOKEN", value: "secret-value", sensitive: true as const }],
};

describe("Devin host", () => {
  it("builds a prompt without secret values and rejects secret-bearing commands", () => {
    const prompt = runnerPrompt(base);
    assert.match(prompt, /node scripts\/runner\.mjs --ticket T-1/);
    assert.doesNotMatch(prompt, /secret-value|api-key-value/);
    assert.equal(
      commandLine(["node", "script with space.mjs"]),
      "node 'script with space.mjs'",
    );
    assert.throws(
      () =>
        runnerPrompt({
          ...base,
          entryCommand: ["node", "script.mjs", "secret-value"],
          secrets: base.secrets,
        }),
      /must not contain a secret/,
    );
  });

  it("loads bounded session secrets from a file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "devin-host-secrets-"));
    try {
      const path = join(directory, "secrets.json");
      await writeFile(path, JSON.stringify({ TOKEN: "secret-value" }), { mode: 0o600 });
      assert.deepEqual(await loadSessionSecrets(path), [
        { key: "TOKEN", value: "secret-value", sensitive: true },
      ]);
      await writeFile(path, JSON.stringify({ "bad-key": "x" }));
      await assert.rejects(loadSessionSecrets(path), /Invalid host secret/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("ignores progress-only structured output", () => {
    assert.equal(
      outputStatus({
        structured_output: {
          status: "blocked",
          summary: "still running",
          result: { in_progress: true },
        },
      }),
      null,
    );
    assert.deepEqual(
      outputStatus({
        structured_output: {
          status: "completed",
          summary: "done",
          result: { ticket: "T-1" },
        },
      }),
      { status: "completed", summary: "done", result: { ticket: "T-1" } },
    );
  });

  it("creates a session and returns its terminal structured result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "devin-host-run-"));
    const resultFile = join(directory, "result.json");
    const sessionIdFile = join(directory, "session.json");
    const requests: { url: string; init?: RequestInit }[] = [];
    const responses = [
      {
        session_id: "session-1",
        url: "https://devin.test/session-1",
        status: "new",
      },
      { session_id: "session-1", status: "running", structured_output: null },
      {
        session_id: "session-1",
        status: "exit",
        structured_output: {
          status: "completed",
          summary: "landed",
          result: { ticket: "T-1", status: "completed" },
        },
      },
    ];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      const body = responses.shift();
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const config: DevinHostConfig = {
        ...base,
        resultFile,
        sessionIdFile,
        pollMs: 1000,
        timeoutMs: 10_000,
      };
      const output = await runDevinHost(config, {
        fetch: fetchImpl,
        now: (() => {
          let now = 0;
          return () => (now += 100);
        })(),
        sleep: async () => {},
      });
      assert.equal(output.status, "completed");
      assert.equal(requests.length, 3);
      assert.equal(requests[0]?.url, "https://api.devin.ai/v3/organizations/org-test/sessions");
      const create = JSON.parse(String(requests[0]?.init?.body));
      assert.deepEqual(create.repos, ["owner/repo"]);
      assert.deepEqual(create.session_secrets, base.secrets);
      assert.doesNotMatch(create.prompt, /secret-value|api-key-value/);
      const saved = JSON.parse(await readFile(resultFile, "utf8"));
      assert.equal(saved.result.ticket, "T-1");
      const session = JSON.parse(await readFile(sessionIdFile, "utf8"));
      assert.equal(session.sessionId, "session-1");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
