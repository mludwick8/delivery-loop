import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { devinApi } from "./devin-api.ts";
import { devinWorker } from "./devin-worker.ts";
import { workerJournal } from "./worker-journal.ts";
import { stageWorkerPatch } from "./worker-patch.ts";

it("carries a bounded Devin patch through runner-owned state for different clients", async () => {
  for (const { client, file, before, after } of [
    { client: "alpha", file: "owner.txt", before: "before", after: "after" },
    { client: "beta", file: "config/settings.json", before: '{"enabled":false}', after: '{"enabled":true}' },
  ]) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "devin-handoff-")));
    const repo = join(root, "repo");
    const state = join(root, "state");
    mkdirSync(repo);
    mkdirSync(state, { mode: 0o700 });
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.invalid");
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), `${before}\n`);
      git("add", file);
      git("commit", "-m", "Base");
      const base = git("rev-parse", "HEAD");
      const patch = `diff --git a/${file} b/${file}
--- a/${file}
+++ b/${file}
@@ -1 +1 @@
-${before}
+${after}
`;
      const calls: string[] = [];
      const api = devinApi({
        baseUrl: "https://devin.example", organization: "org-test", token: "test-token", timeoutMs: 1000,
        fetch: async (_url, init) => {
          calls.push(init?.method ?? "GET");
          return Response.json({
            session_id: "session-1", status: "running", status_detail: "finished", devin_mode: "normal",
            acus_consumed: 0.1, child_session_ids: [], security_profile: { selection: "profile", profile_id: "read-only" }, structured_output: { base_sha: base, patch },
          });
        },
      });
      const input = { prompt: "Change owner", repoUrl: `https://github.com/example/${client}`, baseRef: "main",
        phase: "build" as const, criteriaRevision: "revision-1", identifier: "TEST-1", onDispatch: async () => {} };
      const deadline = Date.now() + 60_000;
      const worker = () => devinWorker({ api, journal: workerJournal(state), newId: () => "operation-1", maxRuntimeMs: 120_000,
        turns: { run: async () => ({ stopReason: "end_turn", output: { base_sha: base, patch } }) },
        finalize: { prompt: "Finalize the existing handoff", schema: { type: "object" } },
        prepare: async () => ({ request: { prompt: input.prompt, repo: `example/${client}`, profileId: "read-only", maxAcu: 1, schema: { type: "object" } },
          binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: base, revision: input.criteriaRevision, identifier: input.identifier, phase: input.phase, actor: "runner", deadline,
            profileId: "read-only", providerRepo: `example/${client}`, maxAcu: 1, maxRuntimeMs: 120_000 } }),
        accept: async ({ binding, session }) => {
          // Test policy only. A real client must apply its own admission and candidate checks.
          assert.equal(session.mode, "normal");
          assert.equal(session.structuredOutput?.base_sha, binding.baseSha);
          assert.equal(typeof session.structuredOutput?.patch, "string");
          if (typeof session.structuredOutput?.patch !== "string") throw new Error("Missing patch");
          assert.deepEqual(stageWorkerPatch({ directory: repo, base: binding.baseSha, patch: session.structuredOutput.patch,
            maxBytes: 4096, allowsPath: (path) => path === file }).paths, [file]);
          return { status: "finished", text: "validated fixture" };
        },
      });
      const created = await worker().start(input);
      assert.deepEqual(await worker().join(created.runId, { criteriaRevision: input.criteriaRevision, identifier: input.identifier }),
        { status: "finished", text: "validated fixture" });
      assert.equal(readFileSync(join(repo, file), "utf8"), `${after}\n`);
      assert.equal(git("rev-parse", "HEAD"), base);
      assert.deepEqual(calls, ["POST", "GET"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
